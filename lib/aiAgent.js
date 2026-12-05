import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { format } from 'util';
import axios from 'axios';
import * as baileys from 'baileys';
import syntaxerror from 'syntax-error';
import { GoogleGenAI, Type } from '@google/genai';
import { analyzeIncomingMedia, hasMediaAttachment } from './aiAttachments.js';
import { createDocument, describeCreatedDocument, extractDocumentText } from './aiDocuments.js';
import { webSearch, readWebPage, safeFetch } from './webTools.js';
import { addSchedule, listSchedules, cancelSchedule } from './aiScheduler.js';
import { fetchRemoteMedia, readAttachedMedia, describeMedia } from './aiMediaSend.js';
import { listForeverFacts, saveForeverFact, forgetForeverFact, foreverFactsText, userKeyOf } from './aiPersist.js';
import { writeBotFile, requestWithSecret, listEnvNames } from './aiOwnerTools.js';
import { getFfmpegPath, getFfprobePath } from './ffmpeg.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const WORKSPACE_ROOT = path.resolve(__dirname, '..');
export const PLUGINS_DIR = path.join(WORKSPACE_ROOT, 'plugins');
export const LIB_DIR = path.join(WORKSPACE_ROOT, 'lib');
export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

const ALLOWED_ROOT_FILES = new Set(['handler.js', 'config.js', 'package.json']);
const ALLOWED_SEARCH_DIRS = new Set(['plugins', 'lib']);
const PROTECTED_FILENAME_RE = /(\.env|creds\.json|cookies\.txt|youtube-cookies|database\.db|crmdb\.db|session)/i;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

const CHAT_MEMORY_MAX_TURNS = 10;
const CHAT_MEMORY_TTL_MS = 2 * 60 * 60 * 1000;
const MEMORY_MAX_CHATS = 300;
const AGENT_NOTE_TTL_MS = 2 * 60 * 60 * 1000;
const AGENT_NOTE_MAX_PER_CHAT = 20;
const chatAgentHistory = new Map();
const chatMemoryTouched = new Map();
const agentNotes = new Map();

function noteStore(chatKey) {
	let store = agentNotes.get(chatKey);
	if (!store) {
		store = new Map();
		agentNotes.set(chatKey, store);
	}
	return store;
}

function saveAgentNote(chatKey, key, value) {
	const store = noteStore(chatKey);
	store.set(String(key).slice(0, 60), { value: String(value).slice(0, 500), at: Date.now() });
	while (store.size > AGENT_NOTE_MAX_PER_CHAT) {
		store.delete(store.keys().next().value);
	}
}

function listAgentNotes(chatKey) {
	const store = agentNotes.get(chatKey);
	if (!store) return '';
	const now = Date.now();
	const lines = [];
	for (const [key, entry] of store) {
		if (now - entry.at > AGENT_NOTE_TTL_MS) {
			store.delete(key);
			continue;
		}
		lines.push(`• ${key}: ${entry.value}`);
	}
	return lines.join('\n');
}

function pruneChatMemory() {
	const now = Date.now();
	for (const [chatKey, at] of chatMemoryTouched) {
		if (now - at > CHAT_MEMORY_TTL_MS) {
			chatMemoryTouched.delete(chatKey);
			chatAgentHistory.delete(chatKey);
			agentNotes.delete(chatKey);
		}
	}
	if (chatMemoryTouched.size > MEMORY_MAX_CHATS) {
		const oldest = [...chatMemoryTouched.entries()].sort((a, b) => a[1] - b[1]);
		for (const [chatKey] of oldest.slice(0, chatMemoryTouched.size - MEMORY_MAX_CHATS)) {
			chatMemoryTouched.delete(chatKey);
			chatAgentHistory.delete(chatKey);
			agentNotes.delete(chatKey);
		}
	}
}

function sanitizePathInput(input) {
	return String(input || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

export function resolveAllowedBotFile(filePath) {
	const cleaned = sanitizePathInput(filePath);
	if (!cleaned || cleaned.includes('\0') || PROTECTED_FILENAME_RE.test(cleaned)) {
		return null;
	}

	const candidate = path.resolve(WORKSPACE_ROOT, cleaned);
	const rel = path.relative(WORKSPACE_ROOT, candidate).replace(/\\/g, '/');
	if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
		return null;
	}

	const topSegment = rel.split('/')[0];
	const isAllowedRootFile = ALLOWED_ROOT_FILES.has(rel);
	const isAllowedSubdirFile = ALLOWED_SEARCH_DIRS.has(topSegment) && /\.(js|mjs|json)$/i.test(rel);
	if (!isAllowedRootFile && !isAllowedSubdirFile) {
		return null;
	}
	if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
		return null;
	}
	return { absPath: candidate, relPath: rel };
}

export function matchesPluginCommand(commandSpec, cmdName) {
	const target = String(cmdName || '').trim().toLowerCase();
	if (!target || !commandSpec) return false;

	if (commandSpec instanceof RegExp) {
		if (commandSpec.global) commandSpec.lastIndex = 0;
		return commandSpec.test(target);
	}
	if (Array.isArray(commandSpec)) {
		return commandSpec.some((item) => {
			if (item instanceof RegExp) {
				if (item.global) item.lastIndex = 0;
				return item.test(target);
			}
			return String(item || '').toLowerCase() === target;
		});
	}
	if (typeof commandSpec === 'string') {
		return commandSpec.toLowerCase() === target;
	}
	return false;
}

export function extractCommandHints(commandSpec, helpSpec = []) {
	const hints = new Set();

	const collectFromRegex = (re) => {
		let src = re.source || '';
		src = src.replace(/^\^/, '').replace(/\$$/, '');
		if (src.startsWith('(') && src.endsWith(')')) {
			src = src.slice(1, -1);
		}
		src = src.replace(/^\?:/, '');
		let depth = 0;
		let current = '';
		const parts = [];
		for (let i = 0; i < src.length; i++) {
			const ch = src[i];
			if (ch === '\\' && i + 1 < src.length) {
				current += ch + src[i + 1];
				i++;
				continue;
			}
			if (ch === '(' || ch === '[') depth++;
			else if ((ch === ')' || ch === ']') && depth > 0) depth--;
			else if (ch === '|' && depth === 0) {
				parts.push(current);
				current = '';
				continue;
			}
			current += ch;
		}
		if (current) parts.push(current);

		for (const raw of parts) {
			const cleaned = raw.replace(/^\(\?:/, '').replace(/\)$/, '').replace(/\\\//g, '/').replace(/\\-/g, '-');
			if (/^[\p{L}\p{N}_-]+$/u.test(cleaned)) {
				hints.add(cleaned.toLowerCase());
			}
		}
	};

	if (commandSpec instanceof RegExp) {
		collectFromRegex(commandSpec);
	} else if (Array.isArray(commandSpec)) {
		for (const item of commandSpec) {
			if (item instanceof RegExp) collectFromRegex(item);
			else if (typeof item === 'string' && item.trim()) hints.add(item.trim().toLowerCase());
		}
	} else if (typeof commandSpec === 'string' && commandSpec.trim()) {
		hints.add(commandSpec.trim().toLowerCase());
	}

	const helpList = Array.isArray(helpSpec) ? helpSpec : typeof helpSpec === 'string' ? [helpSpec] : [];
	for (const entry of helpList) {
		const token = String(entry || '').trim().split(/\s+/)[0]?.replace(/^[.!#/]+/, '').toLowerCase();
		if (token && matchesPluginCommand(commandSpec, token)) {
			hints.add(token);
		}
	}

	return [...hints];
}

export function checkPluginPermissions(pluginFile, plugin, m, ctx = {}) {
	if (!plugin) return { allowed: false, reason: 'not_found', message: `Plugin "${pluginFile}" is not loaded.` };
	if (plugin.disabled) return { allowed: false, reason: 'disabled', message: `Plugin "${pluginFile}" is currently disabled.` };
	if (typeof plugin !== 'function') {
		return { allowed: false, reason: 'not_executable', message: `Plugin "${pluginFile}" does not export an executable command handler.` };
	}

	const isROwner = Boolean(ctx.isROwner);
	const isOwner = Boolean(ctx.isOwner || isROwner);
	const isPrems = Boolean(ctx.isPrems || isROwner);
	const isAdmin = Boolean(ctx.isAdmin);
	const isBotAdmin = Boolean(ctx.isBotAdmin);
	const isGroup = Boolean(m?.isGroup);

	const dbUsers = global.db?.data?.users || {};
	const dbChats = global.db?.data?.chats || {};
	const userDb = dbUsers[m?.sender] || {};
	const chatDb = dbChats[m?.chat] || {};

	if (!isOwner && pluginFile !== 'tools-delete.js' && (chatDb?.isBanned || userDb?.banned)) {
		return { allowed: false, reason: 'banned', message: 'This chat or user is currently banned from running commands.' };
	}
	if (plugin.rowner && plugin.owner && !isOwner) {
		return { allowed: false, reason: 'owner', message: 'Only Owner - This command is only for bot owner.' };
	}
	if (plugin.rowner && !isROwner) {
		return { allowed: false, reason: 'rowner', message: 'Only Developer - This command is only for bot developer.' };
	}
	if (plugin.owner && !isOwner) {
		return { allowed: false, reason: 'owner', message: 'Only Owner - This command is only for bot owner.' };
	}
	if (plugin.premium && !isPrems) {
		return { allowed: false, reason: 'premium', message: 'Only Premium - This command is only for premium users.' };
	}
	if (plugin.group && !isGroup) {
		return { allowed: false, reason: 'group', message: 'Group Chat - This command can only be used in groups.' };
	}
	if (plugin.botAdmin && !isBotAdmin) {
		return { allowed: false, reason: 'botAdmin', message: 'Only Bot Admin - This command can only be used when the bot is group admin.' };
	}
	if (plugin.admin && !isAdmin) {
		return { allowed: false, reason: 'admin', message: 'Only Admin - This command is only for group admins.' };
	}
	if (plugin.private && isGroup) {
		return { allowed: false, reason: 'private', message: 'Private Chat - This command can only be used in private chat.' };
	}
	if (plugin.register == true && !userDb?.registered) {
		return { allowed: false, reason: 'unreg', message: 'User must register first via .register Name.age before using this command.' };
	}
	if (!isPrems && plugin.limit && Number(userDb?.limit ?? 0) < Number(plugin.limit)) {
		return { allowed: false, reason: 'limit', message: 'User limit is exhausted for this command.' };
	}
	if (plugin.level && Number(plugin.level) > Number(userDb?.level ?? 1)) {
		return { allowed: false, reason: 'level', message: `Level ${plugin.level} is required for this command.` };
	}

	return { allowed: true };
}

const pluginDiscoveryCache = new WeakMap();
let cachedLibFiles = null;
let cachedLibFilesAt = 0;

function getPluginDiscoveryMeta(file, plugin) {
	let cached = pluginDiscoveryCache.get(plugin);
	if (
		cached &&
		cached.file === file &&
		cached.cmdRef === plugin.command &&
		cached.helpRef === plugin.help &&
		cached.tagsRef === plugin.tags
	) {
		return cached;
	}
	const help = (Array.isArray(plugin.help) ? plugin.help : typeof plugin.help === 'string' ? [plugin.help] : []).filter(Boolean).map(String);
	const tags = (Array.isArray(plugin.tags) ? plugin.tags : typeof plugin.tags === 'string' ? [plugin.tags] : []).filter(Boolean).map(String);
	const commands = extractCommandHints(plugin.command, help);
	const commandPattern =
		plugin.command instanceof RegExp
			? plugin.command.toString()
			: Array.isArray(plugin.command)
				? plugin.command.map((c) => String(c)).join(', ')
				: String(plugin.command);
	const requirements = [];
	for (const flag of ['rowner', 'owner', 'premium', 'group', 'botAdmin', 'admin', 'private', 'register', 'limit', 'level']) {
		if (plugin[flag]) requirements.push(flag === 'limit' || flag === 'level' ? `${flag}:${plugin[flag]}` : flag);
	}
	const haystack = `${file} ${help.join(' ')} ${tags.join(' ')} ${commands.join(' ')} ${commandPattern}`.toLowerCase();
	cached = {
		file,
		cmdRef: plugin.command,
		helpRef: plugin.help,
		tagsRef: plugin.tags,
		help,
		tags,
		commands,
		pattern: commandPattern.slice(0, 140),
		requirements,
		haystack,
	};
	pluginDiscoveryCache.set(plugin, cached);
	return cached;
}

export function discoverBotPlugins({ plugins = global.plugins, m = {}, ctx = {}, query = '', tag = '', onlyRunnable = false, limit = 200 } = {}) {
	const registry = plugins || {};
	const normalizedQuery = String(query || '').trim().toLowerCase();
	const normalizedTag = String(tag || '').trim().toLowerCase();
	const maxItems = Math.max(1, Math.min(Number(limit) || 200, 300));
	const tokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : null;

	const entries = [];
	const allTags = new Set();

	for (const [file, plugin] of Object.entries(registry)) {
		if (!plugin || plugin.disabled || typeof plugin !== 'function' || !plugin.command) continue;

		const meta = getPluginDiscoveryMeta(file, plugin);
		for (let i = 0; i < meta.tags.length; i++) allTags.add(meta.tags[i]);

		const permCheck = checkPluginPermissions(file, plugin, m, ctx);
		if (onlyRunnable && !permCheck.allowed) continue;

		if (normalizedTag && !meta.tags.some((t) => t.toLowerCase().includes(normalizedTag))) continue;

		if (tokens && !tokens.some((tok) => meta.haystack.includes(tok))) continue;

		entries.push({
			file,
			commands: meta.commands,
			pattern: meta.pattern,
			help: meta.help,
			tags: meta.tags,
			requirements: meta.requirements,
			canRunNow: permCheck.allowed,
			blockReason: permCheck.allowed ? null : permCheck.reason,
		});
	}

	entries.sort((a, b) => a.file.localeCompare(b.file));
	return {
		totalLoaded: Object.keys(registry).length,
		matchedCount: entries.length,
		tags: [...allTags].sort(),
		commands: entries.slice(0, maxItems),
	};
}

export function inspectRuntimeContext(m = {}, ctx = {}) {
	const conn = ctx.conn || ctx.sock || m?.conn;
	const botJid = conn?.user?.jid || (conn?.user?.id && conn?.decodeJid ? conn.decodeJid(conn.user.id) : conn?.user?.id || '');

	const methodNames = new Set();
	if (conn && typeof conn === 'object') {
		for (const key of Object.keys(conn)) {
			if (typeof conn[key] === 'function' && !key.startsWith('_')) methodNames.add(key);
		}
		const proto = Object.getPrototypeOf(conn);
		if (proto && proto !== Object.prototype) {
			for (const key of Object.getOwnPropertyNames(proto)) {
				if (key !== 'constructor' && typeof conn[key] === 'function' && !key.startsWith('_')) {
					methodNames.add(key);
				}
			}
		}
	}

	const interestingMethodRe = /(group|send|reply|adReply|relay|message|query|jid|download|getFile|resize|onWhatsApp|profile|fetch|update|participants|invite|revoke|newsletter|react|edit|delete)/i;
	const connMethods = [...methodNames].filter((n) => interestingMethodRe.test(n)).sort();

	if (!cachedLibFiles || Date.now() - cachedLibFilesAt > 60000) {
		try {
			cachedLibFiles = fs
				.readdirSync(LIB_DIR)
				.filter((f) => /\.(js|mjs)$/i.test(f))
				.sort();
			cachedLibFilesAt = Date.now();
		} catch {
			cachedLibFiles = [];
		}
	}
	const libFiles = cachedLibFiles;

	const userDb = global.db?.data?.users?.[m?.sender] || {};
	const chatDb = global.db?.data?.chats?.[m?.chat] || {};
	const settingsDb = global.db?.data?.settings?.[botJid] || {};

	return {
		botName: global.namebot || 'Bot',
		botJid,
		runtime: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			uptimeSeconds: Math.round(process.uptime()),
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		},
		isSubBot: Boolean(conn?._subBotPhone),
		subBotPhone: conn?._subBotPhone || null,
		usedPrefix: ctx.usedPrefix || '.',
		chat: {
			id: m?.chat || '',
			isGroup: Boolean(m?.isGroup),
			groupSubject: ctx.groupMetadata?.subject || null,
			participantsCount: Array.isArray(ctx.participants) ? ctx.participants.length : 0,
			chatSettings: chatDb,
		},
		sender: {
			jid: m?.sender || '',
			pushName: m?.name || m?.pushName || '',
			isROwner: Boolean(ctx.isROwner),
			isOwner: Boolean(ctx.isOwner || ctx.isROwner),
			isAdmin: Boolean(ctx.isAdmin),
			isBotAdmin: Boolean(ctx.isBotAdmin),
			isPrems: Boolean(ctx.isPrems || ctx.isROwner),
			registered: Boolean(userDb?.registered),
			level: userDb?.level ?? 1,
			limit: userDb?.limit ?? 0,
		},
		quotedMessage: m?.quoted
			? {
					sender: m.quoted.sender || null,
					mtype: m.quoted.mtype || null,
					text: typeof m.quoted.text === 'string' ? m.quoted.text.slice(0, 500) : '',
				}
			: null,
		mentionedJids: Array.isArray(m?.mentionedJid) ? m.mentionedJid : [],
		botSettings: settingsDb,
		loadedPluginsCount: Object.keys(global.plugins || {}).length,
		libFiles,
		connMethods: connMethods.slice(0, 80),
	};
}

export function readBotSourceFile(filePath, { startLine = 1, endLine = 220 } = {}) {
	const resolved = resolveAllowedBotFile(filePath);
	if (!resolved) {
		return { ok: false, error: `File "${filePath}" is not readable or outside allowed bot source directories (plugins/, lib/, handler.js, config.js, package.json).` };
	}

	const raw = fs.readFileSync(resolved.absPath, 'utf8');
	const lines = raw.split('\n');
	const start = Math.max(1, Number(startLine) || 1);
	const end = Math.min(lines.length, Math.max(start, Number(endLine) || start + 219), start + 249);
	const numbered = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`);

	return {
		ok: true,
		file: resolved.relPath,
		totalLines: lines.length,
		showing: `${start}-${end}`,
		content: numbered.join('\n'),
	};
}

export function searchBotSourceCode(query, { scope = 'all', maxResults = 30 } = {}) {
	const q = String(query || '').trim();
	if (!q) return { ok: false, error: 'Search query must not be empty.' };

	const qLower = q.toLowerCase();
	const cap = Math.max(1, Math.min(Number(maxResults) || 30, 60));
	const targets = [];

	const addDirFiles = (dirPath, prefix) => {
		if (!fs.existsSync(dirPath)) return;
		for (const name of fs.readdirSync(dirPath).sort()) {
			if (!/\.(js|mjs)$/i.test(name) || PROTECTED_FILENAME_RE.test(name)) continue;
			targets.push({ abs: path.join(dirPath, name), rel: `${prefix}/${name}` });
		}
	};

	if (scope === 'plugins' || scope === 'all') addDirFiles(PLUGINS_DIR, 'plugins');
	if (scope === 'lib' || scope === 'all') addDirFiles(LIB_DIR, 'lib');
	if (scope === 'all') {
		for (const rootFile of ['handler.js', 'config.js']) {
			const abs = path.join(WORKSPACE_ROOT, rootFile);
			if (fs.existsSync(abs)) targets.push({ abs, rel: rootFile });
		}
	}

	const matches = [];
	for (const file of targets) {
		if (matches.length >= cap) break;
		let content = '';
		try {
			content = fs.readFileSync(file.abs, 'utf8');
		} catch {
			continue;
		}
		const lines = content.split('\n');
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].toLowerCase().includes(qLower)) {
				matches.push({
					file: file.rel,
					line: i + 1,
					snippet: lines[i].trim().slice(0, 180),
				});
				if (matches.length >= cap) break;
			}
		}
	}

	return {
		ok: true,
		query: q,
		count: matches.length,
		matches,
	};
}

const NODE_MODULES_DIR = path.join(WORKSPACE_ROOT, 'node_modules');
const NODE_MODULES_CACHE_TTL_MS = 120000;
let installedModulesCache = null;
let installedModulesCacheAt = 0;

function readJsonFileSafe(filePath) {
	try {
		return JSON.parse(fs.readFileSync(filePath, 'utf8'));
	} catch {
		return null;
	}
}

function getInstalledNodeModules() {
	if (installedModulesCache && Date.now() - installedModulesCacheAt < NODE_MODULES_CACHE_TTL_MS) {
		return installedModulesCache;
	}
	const entries = [];
	const pushPkg = (pkgDir, fallbackName, folder) => {
		const pkg = readJsonFileSafe(path.join(pkgDir, 'package.json'));
		if (!pkg) return;
		entries.push({
			name: String(pkg.name || fallbackName),
			folder: String(folder || fallbackName),
			version: String(pkg.version || ''),
			description: String(pkg.description || '').slice(0, 140),
		});
	};
	try {
		for (const entry of fs.readdirSync(NODE_MODULES_DIR)) {
			if (!entry || entry.startsWith('.')) continue;
			if (entry.startsWith('@')) {
				let scoped = [];
				try {
					scoped = fs.readdirSync(path.join(NODE_MODULES_DIR, entry));
				} catch {
					continue;
				}
				for (const sub of scoped) {
					if (!sub || sub.startsWith('.')) continue;
					pushPkg(path.join(NODE_MODULES_DIR, entry, sub), `${entry}/${sub}`, `${entry}/${sub}`);
				}
				continue;
			}
			pushPkg(path.join(NODE_MODULES_DIR, entry), entry, entry);
		}
	} catch {}
	entries.sort((a, b) => a.name.localeCompare(b.name));
	installedModulesCache = entries;
	installedModulesCacheAt = Date.now();
	return entries;
}

function findExecutableBinary(name) {
	const pathEnv = process.env.PATH || '';
	const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		for (const suffix of suffixes) {
			const candidate = path.join(dir, `${name}${suffix}`);
			try {
				if (fs.statSync(candidate).isFile()) return candidate;
			} catch {}
		}
	}
	return null;
}

/**
 * Full read-only snapshot of the bot environment: Node runtime, declared vs installed
 * dependencies, lib/ modules, external binaries (ffmpeg/yt-dlp/...), data files and a
 * searchable node_modules index. Lets the agent verify what really exists before it
 * writes temporary code.
 */
export function inspectBotEnvironment({ query = '', limit = 40, includeBinaries = true, includeNodeModules = true } = {}) {
	const pkg = readJsonFileSafe(path.join(WORKSPACE_ROOT, 'package.json')) || {};
	const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
	const allModules = includeNodeModules ? getInstalledNodeModules() : [];
	const installedMap = new Map(allModules.map((entry) => [entry.name, entry.version]));
	const installedFolders = new Set(allModules.map((entry) => entry.folder));
	const normalizedQuery = String(query || '').trim().toLowerCase();
	const cap = Math.max(1, Math.min(Number(limit) || 40, 80));
	const matches = normalizedQuery
		? allModules.filter((entry) => `${entry.name} ${entry.description}`.toLowerCase().includes(normalizedQuery)).slice(0, cap)
		: allModules.slice(0, cap);

	const memory = process.memoryUsage();
	const binaries = {};
	if (includeBinaries) {
		binaries.ffmpeg = getFfmpegPath();
		binaries.ffprobe = getFfprobePath();
		for (const bin of ['yt-dlp', 'python3', 'git', 'curl', 'bash']) {
			binaries[bin] = findExecutableBinary(bin);
		}
	}

	let libModules = [];
	try {
		libModules = fs
			.readdirSync(LIB_DIR)
			.filter((file) => /\.(js|mjs)$/i.test(file) && !PROTECTED_FILENAME_RE.test(file))
			.sort();
	} catch {}

	return {
		bot: {
			name: global.namebot || 'Bot',
			workspace: WORKSPACE_ROOT,
			pluginsLoaded: Object.keys(global.plugins || {}).length,
			libModules,
			dataFiles: {
				database: fs.existsSync(path.join(WORKSPACE_ROOT, 'data', 'database.db')),
				crmdb: fs.existsSync(path.join(WORKSPACE_ROOT, 'data', 'crmdb.db')),
				rootCookies: fs.existsSync(path.join(WORKSPACE_ROOT, 'cookies.txt')),
				sessionCreds: fs.existsSync(path.join(WORKSPACE_ROOT, 'session', 'creds.json')),
			},
		},
		runtime: {
			node: process.version,
			v8: (process.versions && process.versions.v8) || '',
			platform: process.platform,
			arch: process.arch,
			pid: process.pid,
			uptimeSeconds: Math.round(process.uptime()),
			timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			memoryMb: {
				rss: Math.round(memory.rss / 1048576),
				heapUsed: Math.round(memory.heapUsed / 1048576),
				heapTotal: Math.round(memory.heapTotal / 1048576),
			},
			hasGlobalFetch: typeof global.fetch === 'function',
		},
		dependencies: {
			declared,
			missing: Object.keys(declared).filter((name) => !installedMap.has(name) && !installedFolders.has(name)),
			installedCount: allModules.length,
		},
		binaries,
		nodeModules: { query: normalizedQuery || null, total: allModules.length, matches },
		hint: 'Call read_node_module({ moduleName }) to read an installed package metadata, README or a specific file before writing temporary code that uses it.',
	};
}

/**
 * Read an installed npm package: metadata, top-level files and README excerpt, or one
 * specific file inside the package (capped) so generated code matches the real API.
 */
export function readNodeModule({ moduleName = '', filePath = '', maxChars = 6000 } = {}) {
	const cleaned = String(moduleName || '').trim();
	if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(cleaned)) {
		return { ok: false, error: 'Invalid moduleName. Use the exact installed package name, e.g. "sharp" or "@napi-rs/canvas".' };
	}
	const moduleDir = path.resolve(NODE_MODULES_DIR, cleaned);
	const relToModules = path.relative(NODE_MODULES_DIR, moduleDir).replace(/\\/g, '/');
	if (!relToModules || relToModules.startsWith('..') || path.isAbsolute(relToModules)) {
		return { ok: false, error: `Module "${cleaned}" is not installed in node_modules.` };
	}
	const pkg = readJsonFileSafe(path.join(moduleDir, 'package.json'));
	if (!pkg) {
		return { ok: false, error: `No package.json found for "${cleaned}" (is it installed?).` };
	}

	if (filePath) {
		const target = path.resolve(moduleDir, sanitizePathInput(filePath));
		const rel = path.relative(moduleDir, target).replace(/\\/g, '/');
		if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
			return { ok: false, error: 'filePath must stay inside the module directory.' };
		}
		let stat;
		try {
			stat = fs.statSync(target);
		} catch {
			return { ok: false, error: `File "${filePath}" was not found in ${cleaned}.` };
		}
		if (!stat.isFile()) return { ok: false, error: `"${filePath}" is not a file.` };
		if (stat.size > 512 * 1024) return { ok: false, error: `"${filePath}" is too large to read (${Math.round(stat.size / 1024)}KB).` };
		const raw = fs.readFileSync(target, 'utf8');
		const lines = raw.split('\n');
		const charCap = Math.max(1, Math.min(Number(maxChars) || 6000, 20000));
		const content = lines
			.slice(0, 400)
			.map((line, index) => `${index + 1}: ${line}`)
			.join('\n')
			.slice(0, charCap);
		return { ok: true, module: cleaned, version: pkg.version || '', file: rel, totalLines: lines.length, content };
	}

	let readme = '';
	for (const name of ['README.md', 'readme.md', 'README.MD', 'README', 'README.markdown']) {
		const candidate = path.join(moduleDir, name);
		try {
			if (fs.statSync(candidate).isFile()) {
				readme = fs.readFileSync(candidate, 'utf8');
				break;
			}
		} catch {}
	}
	let topFiles = [];
	try {
		topFiles = fs
			.readdirSync(moduleDir)
			.filter((name) => !name.startsWith('.'))
			.slice(0, 40);
	} catch {}

	return {
		ok: true,
		packageName: cleaned,
		version: pkg.version || '',
		description: String(pkg.description || ''),
		main: pkg.main || null,
		esmModule: pkg.module || null,
		types: pkg.types || pkg.typings || null,
		hasExportsMap: Boolean(pkg.exports),
		dependencies: Object.keys(pkg.dependencies || {}).slice(0, 60),
		files: topFiles,
		readmeExcerpt: readme ? readme.slice(0, 2500) : '',
		hint: `Call read_node_module({ moduleName: "${cleaned}", filePath: "<file>" }) to read a specific file inside this package.`,
	};
}

/**
 * Normalize any model output into clean WhatsApp markdown: no '#' headings, no '---'
 * rules, no markdown tables or **bold** (WhatsApp uses single asterisks), bullets become
 * '•'. Code fences are preserved untouched.
 */
export function formatAgentReply(text) {
	let out = String(text || '').replace(/\r\n?/g, '\n').trim();
	if (!out) return '';
	const lines = out.split('\n');
	let inFence = false;
	const cleaned = [];
	for (const line of lines) {
		if (/^\s*(```|~~~)/.test(line)) {
			inFence = !inFence;
			cleaned.push(line.trim());
			continue;
		}
		if (inFence) {
			cleaned.push(line.replace(/\s+$/, ''));
			continue;
		}
		let current = line;
		if (/^\s*([-*_])\1{2,}\s*$/.test(current)) {
			cleaned.push('');
			continue;
		}
		current = current.replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/, (_, title) => `*${String(title).trim()}*`);
		current = current.replace(/^\s*[-*•]\s+/, '• ');
		current = current.replace(/\*\*(?!\s)([^*\n]+?)\*\*/g, '*$1*');
		current = current.replace(/__(?!\s)([^_\n]+?)__/g, '_$1_');
		current = current.replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)');
		cleaned.push(current.replace(/\s+$/, ''));
	}
	return cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function createMessagingProxy(conn, m) {
	const capturedReplies = [];
	let insideReply = false;

	const record = (text) => {
		const s = typeof text === 'string' ? text : text != null ? format(text) : '';
		if (s.trim()) capturedReplies.push(s.trim().slice(0, 1000));
	};

	const defineMethod = (target, name, fn) => {
		Object.defineProperty(target, name, {
			value: fn,
			configurable: true,
			enumerable: true,
			writable: true,
		});
	};

	const proxyConn = Object.create(conn || {});
	if (conn) {
		defineMethod(proxyConn, 'reply', async (jid, text = '', quoted, options) => {
			record(Buffer.isBuffer(text) ? '[Buffer file]' : text);
			insideReply = true;
			try {
				if (typeof conn.reply === 'function') {
					return await conn.reply(jid, text, quoted, options);
				}
				if (typeof conn.sendMessage === 'function') {
					return await conn.sendMessage(jid, { text: String(text || '') }, { quoted, ...options });
				}
			} finally {
				insideReply = false;
			}
		});
		if (typeof conn.sendMessage === 'function') {
			defineMethod(proxyConn, 'sendMessage', async (jid, content, options = {}) => {
				if (!insideReply && content && !content.react) {
					record(content.text || content.caption || '[media/interactive message sent]');
				}
				return conn.sendMessage(jid, content, options);
			});
		}
		if (typeof conn.sendButton === 'function') {
			defineMethod(proxyConn, 'sendButton', async (jid, content, ...args) => {
				record(content?.body || content?.caption || content?.text || content?.title || '[button message sent]');
				return conn.sendButton(jid, content, ...args);
			});
		}
		if (typeof conn.adReply === 'function') {
			defineMethod(proxyConn, 'adReply', async (jid, text, mediaPath, quoted, options) => {
				record(text || '[adReply sent]');
				return conn.adReply(jid, text, mediaPath, quoted, options);
			});
		}
	}

	const proxyM = Object.create(m || {});
	defineMethod(proxyM, 'reply', async (text, chatId, options) => {
		if (typeof proxyConn.reply === 'function') {
			return proxyConn.reply(chatId || m?.chat, text, m, options);
		}
		if (typeof m?.reply === 'function') {
			record(Buffer.isBuffer(text) ? '[Buffer file]' : text);
			return m.reply(text, chatId, options);
		}
	});

	return { proxyConn, proxyM, capturedReplies };
}

const DISALLOWED_AGENT_PLUGINS = new Set([
	'ai-agent.js',
	'owner-sfp.js',
	'owner-dfp.js',
	'owner-exec.js',
	'owner-exec2.js',
]);

export async function executeBotPlugin({ pluginFile, commandName = '', text = '', args = null, m, ctx = {}, plugins = global.plugins } = {}) {
	const cleanFile = String(pluginFile || '').trim().replace(/^plugins\//, '');
	const registry = plugins || {};

	let resolvedFile = cleanFile;
	let plugin = registry[resolvedFile];

	if (!plugin && resolvedFile) {
		for (const [key, candidate] of Object.entries(registry)) {
			if (candidate && typeof candidate === 'function' && matchesPluginCommand(candidate.command, resolvedFile)) {
				resolvedFile = key;
				plugin = candidate;
				break;
			}
		}
	}

	if (DISALLOWED_AGENT_PLUGINS.has(resolvedFile)) {
		return {
			ok: false,
			blocked: true,
			pluginFile: resolvedFile,
			reason: 'policy',
			error: `Plugin "${resolvedFile}" cannot be invoked by the AI agent (bot files are read-only; use execute_custom_code for temporary in-memory code).`,
		};
	}

	const perm = checkPluginPermissions(resolvedFile, plugin, m, ctx);
	if (!perm.allowed) {
		return { ok: false, blocked: true, pluginFile: resolvedFile, reason: perm.reason, error: perm.message };
	}

	let resolvedCommand = String(commandName || '').trim().toLowerCase();
	if (!resolvedCommand) {
		const hints = extractCommandHints(plugin.command, plugin.help);
		resolvedCommand = hints.find((h) => matchesPluginCommand(plugin.command, h)) || '';
	}
	if (!resolvedCommand || !matchesPluginCommand(plugin.command, resolvedCommand)) {
		const hints = extractCommandHints(plugin.command, plugin.help);
		return {
			ok: false,
			pluginFile: resolvedFile,
			error: `Invalid commandName "${commandName}" for "${resolvedFile}". Valid hints: [${hints.join(', ')}], pattern: ${String(plugin.command)}. Inspect the plugin source if unsure.`,
		};
	}

	const normalizedText = String(text || '').trim();
	const resolvedArgs = Array.isArray(args)
		? args.map((v) => String(v)).filter(Boolean)
		: normalizedText
			? normalizedText.split(/\s+/).filter(Boolean)
			: [];
	const usedPrefix = ctx.usedPrefix || '.';
	const conn = ctx.conn || ctx.sock || m?.conn;
	const { proxyConn, proxyM, capturedReplies } = createMessagingProxy(conn, m);
	proxyM.plugin = resolvedFile;
	proxyM.isCommand = true;

	const pluginExtra = {
		...ctx,
		match: [[usedPrefix], new RegExp()],
		usedPrefix,
		prefix: usedPrefix,
		noPrefix: normalizedText ? `${resolvedCommand} ${normalizedText}` : resolvedCommand,
		_args: resolvedArgs,
		args: resolvedArgs,
		command: resolvedCommand,
		text: normalizedText,
		conn: proxyConn,
		sock: proxyConn,
		satanic: proxyConn,
		config: ctx.config || global.config || {},
		participants: Array.isArray(ctx.participants) ? ctx.participants : [],
		groupMetadata: ctx.groupMetadata || {},
		user: ctx.user || {},
		bot: ctx.bot || {},
		chatUpdate: ctx.chatUpdate || { messages: [], type: 'notify' },
		__dirname: PLUGINS_DIR,
		__filename: path.join(PLUGINS_DIR, resolvedFile),
	};

	try {
		await plugin.call(proxyConn, proxyM, pluginExtra);
		if (!ctx.isPrems && plugin.limit) {
			m.limit = m.limit || plugin.limit;
		}
		if (typeof plugin.after === 'function') {
			await plugin.after.call(proxyConn, proxyM, pluginExtra).catch(() => {});
		}
		return {
			ok: true,
			pluginFile: resolvedFile,
			command: resolvedCommand,
			text: normalizedText,
			repliesSent: capturedReplies,
		};
	} catch (err) {
		const errMsg = typeof err === 'string' ? err : err?.message || format(err);
		return {
			ok: false,
			pluginFile: resolvedFile,
			command: resolvedCommand,
			error: errMsg,
			repliesSent: capturedReplies,
		};
	}
}

// Deterministic Arabic/English action-word → canonical command hints.
// Only used as a *fallback* when the LLM refuses/fails; resolution still requires
// that a matching plugin is actually loaded AND the caller can run it right now.
const COMMAND_SYNONYMS = {
	closegc: ['اقفل', 'اقفال', 'قفل', 'سكّر', 'سكر', 'قفل_الجروب', 'close', 'lock'],
	opengc: ['افتح', 'فتح', 'فتح_الجروب', 'open', 'unlock'],
	kick: ['اطرد', 'طرد', 'طرد_عضو', 'kick'],
	add: ['اضف', 'إضف', 'اضافه', 'إضافة', 'add'],
	promote: ['رقي', 'رقّي', 'ترقي', 'ترقيه', 'promote'],
	demote: ['خفض', 'خفّض', 'demote'],
	hidetag: ['هيد', 'هيدتاج', 'hidetag', 'tagall', 'منشن'],
	ping: ['سرعه', 'سرعة', 'بينق', 'ping', 'speed', 'سيرفر', 'server'],
	menu: ['القائمه', 'القائمة', 'اوامر', 'أوامر', 'menu'],
};

function normalizeIntentText(text) {
	return String(text || '')
		.toLowerCase()
		.replace(/[\u064B-\u065F\u0670\u0640]/g, '') // strip Arabic diacritics + tatweel
		.replace(/[^\p{L}\p{N}\s]/gu, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

// Detect messages that were produced by a bot (another bot in the group, a forwarded
// AI/bot message, or our own sub-bot) so the auto AI mode never replies to a bot and
// creates an echo loop. Conservative: a normal user text message is NOT flagged.
export function isBotGeneratedMessage(m, _conn) {
	if (!m) return false;
	// Our own messages + other Baileys-based bots (BAE5 ids) are already flagged.
	if (m.isBaileys) return true;

	// The bot's own messages (and other bots running this same code) ALWAYS use 3EB0... ids,
	// while real users use other prefixes (e.g. ACF2...). So a 3EB0 id from someone else is a bot.
	const msgId = m.key?.id || m.id;
	if (typeof msgId === 'string' && /^3EB0[0-9A-F]{16,}$/i.test(msgId)) return true;

	const sender = String(m.sender || m.key?.participant || m.participant || '');
	const senderUser = sender.split('@')[0];

	// Optional known-bot registry: global.knownBotJids (Set or array of JIDs).
	const known = global.knownBotJids;
	if (known && senderUser) {
		const list = typeof known[Symbol.iterator] === 'function' && typeof known.has !== 'function' ? [...known] : Array.isArray(known) ? known : [];
		if (list.some((j) => String(j).split('@')[0] === senderUser)) return true;
	}

	// Interactive / rich / button cards are exclusively produced by bots, never normal users.
	const botOnlyTypes = new Set(['interactiveMessage', 'buttonsMessage', 'templateMessage', 'listMessage', 'richResponseMessage']);
	if (botOnlyTypes.has(m.mtype)) return true;

	// Forwarded AI/bot message markers anywhere in the message tree.
	const roots = [
		m.message,
		m.msg,
		m.message?.extendedTextMessage,
		m.message?.viewOnceMessage?.message,
		m.message?.viewOnceMessageV2?.message,
		m.message?.ephemeralMessage?.message,
	].filter(Boolean);
	for (const r of roots) {
		if (!r || typeof r !== 'object') continue;
		if (r.botForwardedMessage || r.interactiveMessage || r.buttonsMessage || r.templateMessage || r.listMessage || r.richResponseMessage) {
			return true;
		}
		const ctx = r.contextInfo || {};
		if (ctx.forwardedAiBotMessageInfo || ctx.forwardedBotMessageInfo || ctx.botForwardedMessage) return true;
	}

	const rawText = String(m.text || m.msg?.text || m.msg?.caption || m.msg?.body?.text || '');
	if (m.fromMe && /(?:╭───┈「|مخرج الصوت الذكي\s*\(TTS\)|تـم تـولـيـد الـتـعـلـيـق الـصـوتـي|اختر صوتاً بديلاً أو عد إلى الاستوديو)/.test(rawText)) {
		return true;
	}

	// NOTE: We intentionally do NOT treat "message quotes one of our messages" as a bot
	// signal — a real user replying to the bot would be ignored. Loop prevention relies on
	// isBaileys (other Baileys bots), interactive/rich payloads, forwarded-bot markers, and the known-bot registry.

	return false;
}

export function resolveDeterministicPluginAction(text, { plugins = global.plugins, m = {}, ctx = {} } = {}) {
	const normalized = normalizeIntentText(text);
	if (!normalized) return null;
	const padded = ` ${normalized} `;

	const discovered = discoverBotPlugins({ plugins, m, ctx, onlyRunnable: true, limit: 300 });
	if (!discovered.commands.length) return null;

	// 1. Direct command-name token match (strongest signal).
	let best = null;
	for (const entry of discovered.commands) {
		for (const hint of entry.commands) {
			const h = normalizeIntentText(hint);
			if (h.length >= 3 && padded.includes(` ${h} `)) {
				if (!best || h.length > best.score) best = { file: entry.file, commandName: hint, score: h.length };
			}
		}
	}
	if (best) return { pluginFile: best.file, commandName: best.commandName, via: 'direct' };

	// 2. Synonym match: an Arabic/English action word maps to a canonical command hint.
	for (const [canonical, words] of Object.entries(COMMAND_SYNONYMS)) {
		const hit = words.find((w) => {
			const nw = normalizeIntentText(w);
			return nw.length >= 3 && padded.includes(` ${nw} `);
		});
		if (!hit) continue;
		for (const entry of discovered.commands) {
			const hasCanonical = entry.commands.some((c) => {
				const nc = normalizeIntentText(c);
				return nc === canonical || nc === normalizeIntentText(hit);
			});
			if (hasCanonical) return { pluginFile: entry.file, commandName: canonical, via: 'synonym' };
		}
	}

	return null;
}

// Always blocked for ALL users (including owner): no disk mutations, shell spawning, or credential leaks
const ALWAYS_UNSAFE_CODE_PATTERNS = [
	{ re: /\bchild_process\b|\bexecSync\b|\bspawnSync\b|\bexecFile\b/i, msg: 'Shell/process spawning primitives are not allowed.' },
	{ re: /\bprocess\s*\.\s*(env|exit|kill|abort|mainModule|binding|dlopen)\b/, msg: 'Accessing process environment or lifecycle controls is not allowed.' },
	{ re: /\b(global|globalThis)\s*\.\s*process\b/, msg: 'Accessing global.process is not allowed.' },
	{ re: /(?<![.\w$])(require|eval|Function)\s*\(/, msg: 'Direct require/eval/Function calls are not allowed; use provided helpers or importLib(name).' },
	{ re: /\bimport\s*\(/, msg: 'Dynamic import() is not allowed; use importLib(name) for bot lib/ modules.' },
	{
		re: /\b(writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|rmdirSync|mkdirSync|renameSync|copyFileSync|createWriteStream|openSync)\b|fs\/promises/i,
		msg: 'Modifying or deleting bot files on disk is not allowed; only temporary in-memory code execution is permitted.',
	},
	{ re: /(creds\.json|\.env|youtube-cookies|cookies\.txt)/i, msg: 'Accessing sensitive credential/cookie files is not allowed.' },
];

// Dangerous / privileged primitives restricted to bot owner ONLY ("الاكواد الخطيرة تشتغل مع المالك بس").
// Safe network access (public fetch) is allowed for everyone; only privileged bindings stay owner-only.
const OWNER_ONLY_CODE_PATTERNS = [
	{ re: /\b(constructor|__proto__|prototype)\b/, msg: 'Prototype/constructor access in temporary code is restricted to the bot owner (isOwner).' },
	{ re: /\bprocess\b/, msg: 'Accessing the Node process is not allowed in temporary code.' },
	{ re: /\b(conn|sock|satanic|baileys)\b/, msg: 'Direct Baileys/socket operations in temporary code are restricted to the bot owner (isOwner).' },
	{ re: /\b(db|global|globalThis|config)\b/, msg: 'Accessing or modifying bot database, globals, or configuration in temporary code is restricted to the bot owner (isOwner).' },
	{ re: /\b(axios|importLib|XMLHttpRequest|WebSocket)\b/, msg: 'Privileged network clients and dynamic library imports in temporary code are restricted to the bot owner (isOwner); use fetch() for public APIs instead.' },
	{ re: /\b(groupCreate|groupInviteCode|groupSettingUpdate|groupParticipantsUpdate|groupUpdateSubject|groupUpdateDescription|groupRevokeInvite|groupLeave|sendMessage|relayMessage|updateProfile|logout|query)\b/, msg: 'Privileged WhatsApp actions in temporary code are restricted to the bot owner (isOwner).' },
];

export async function executeGeneratedCode({ purpose = '', code = '', timeoutMs = 0, m, ctx = {} } = {}) {
	const isOwner = Boolean(ctx.isOwner || ctx.isROwner);

	const rawCode = String(code || '').trim();
	if (!rawCode) {
		return { ok: false, error: 'Code parameter cannot be empty.' };
	}

	for (const rule of ALWAYS_UNSAFE_CODE_PATTERNS) {
		if (rule.re.test(rawCode)) {
			return { ok: false, blocked: true, reason: 'policy', error: rule.msg };
		}
	}

	if (!isOwner) {
		for (const rule of OWNER_ONLY_CODE_PATTERNS) {
			if (rule.re.test(rawCode)) {
				return { ok: false, blocked: true, reason: 'owner', error: rule.msg };
			}
		}
	}

	const syntaxErr = syntaxerror(rawCode, 'AiGeneratedCode', {
		allowReturnOutsideFunction: true,
		allowAwaitOutsideFunction: true,
		sourceType: 'module',
	});
	if (syntaxErr) {
		return { ok: false, syntaxError: String(syntaxErr), error: `Syntax error in generated code: ${syntaxErr.message || syntaxErr}` };
	}

	// Never run generated code in sloppy mode: it would make `this` the global object
	// and hand a non-owner an escape hatch into process/require.
	const runnableCode = `'use strict';\n${rawCode}`;

	const conn = ctx.conn || ctx.sock || m?.conn;
	const { proxyConn, proxyM, capturedReplies } = createMessagingProxy(conn, m);
	const capturedLogs = [];

	const importLib = async (libName) => {
		const cleaned = String(libName || '').trim().replace(/^\.?\/?lib\//, '').replace(/\.js$/i, '');
		if (!/^[a-zA-Z0-9_-]+$/.test(cleaned)) {
			throw new Error(`Invalid library name "${libName}"`);
		}
		const target = path.resolve(LIB_DIR, `${cleaned}.js`);
		if (!target.startsWith(LIB_DIR + path.sep) || !fs.existsSync(target)) {
			throw new Error(`Library "lib/${cleaned}.js" does not exist`);
		}
		return import(pathToFileURL(target).href);
	};

	const printFn = (...vals) => {
		const textOut = format(...vals);
		capturedLogs.push(textOut.slice(0, 1500));
		return textOut;
	};

	const replyFn = async (txt) => {
		const str = typeof txt === 'string' ? txt : format(txt);
		return proxyM.reply(str);
	};

	const sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(Number(ms) || 0, 30000))));
	// Generated code gets an SSRF-safe fetch: private/loopback hosts and redirects
	// into the LAN are refused even when the model was tricked into requesting them.
	const safeFetchFn = async (url, init = {}) => {
		const out = await safeFetch(url, { ...(init || {}), fetchFn: global.fetch });
		return out.response;
	};
	const fetchJsonFn = async (url, init = {}) => {
		const res = await safeFetchFn(url, init);
		const raw = await res.text();
		if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}: ${raw.slice(0, 200)}`);
		try {
			return JSON.parse(raw);
		} catch {
			throw new Error(`Invalid JSON returned by ${url}`);
		}
	};
	const consoleShim = {
		log: printFn,
		info: printFn,
		debug: printFn,
		warn: printFn,
		error: (...vals) => printFn('[error]', ...vals),
	};
	const execTimeout = Math.max(0, Math.min(Number(timeoutMs) || 25000, 60000));
	const withTimeout = (promise, ms) => {
		if (!ms) return promise;
		return Promise.race([
			promise,
			new Promise((_, reject) => {
				const timer = setTimeout(() => reject(new Error(`Temporary code timed out after ${ms}ms`)), ms);
				if (timer.unref) timer.unref();
			}),
		]);
	};

	// Safe read-only context for non-owners; full live bot bindings for owner only
	const safeReadOnlyM = {
		chat: m?.chat || '',
		sender: m?.sender || '',
		isGroup: Boolean(m?.isGroup),
		name: m?.name || m?.pushName || '',
		text: m?.text || '',
		quoted: m?.quoted ? { text: m.quoted.text || '', sender: m.quoted.sender || '', mtype: m.quoted.mtype || '' } : null,
		mentionedJid: Array.isArray(m?.mentionedJid) ? [...m.mentionedJid] : [],
	};
	const safeGroupMeta = {
		subject: ctx.groupMetadata?.subject || '',
		desc: ctx.groupMetadata?.desc || '',
		size: Array.isArray(ctx.participants) ? ctx.participants.length : 0,
	};
	const safeParticipants = Array.isArray(ctx.participants)
		? ctx.participants.map((p) => ({ id: p.id || p.jid || '', admin: p.admin || null }))
		: [];

	try {
		const fn = new AsyncFunction(
			'm',
			'conn',
			'sock',
			'extra',
			'participants',
			'groupMetadata',
			'db',
			'config',
			'axios',
			'fetch',
			'baileys',
			'util',
			'print',
			'reply',
			'importLib',
			'sleep',
			'fetchJson',
			'console',
			runnableCode
		);

		const invocation = isOwner
			? fn.call(
					proxyConn,
					proxyM,
					proxyConn,
					proxyConn,
					{ ...ctx, conn: proxyConn, sock: proxyConn },
					ctx.participants || [],
					ctx.groupMetadata || {},
					global.db,
					ctx.config || global.config,
					axios,
					safeFetchFn,
					baileys,
					{ format },
					printFn,
					replyFn,
					importLib,
					sleepFn,
					fetchJsonFn,
					consoleShim
				)
			: fn.call(
					null,
					safeReadOnlyM,
					undefined,
					undefined,
					undefined,
					safeParticipants,
					safeGroupMeta,
					undefined,
					undefined,
					undefined,
					safeFetchFn,
					undefined,
					{ format },
					printFn,
					replyFn,
					undefined,
					sleepFn,
					fetchJsonFn,
					consoleShim
				);

		const result = await withTimeout(invocation, execTimeout);

		return {
			ok: true,
			mode: isOwner ? 'owner' : 'safe_user',
			purpose: String(purpose || '').slice(0, 200),
			result: result === undefined ? null : format(result).slice(0, 2000),
			repliesSent: capturedReplies,
			logs: capturedLogs,
		};
	} catch (err) {
		return {
			ok: false,
			mode: isOwner ? 'owner' : 'safe_user',
			purpose: String(purpose || '').slice(0, 200),
			error: err?.message || format(err),
			stack: String(err?.stack || '').split('\n').slice(0, 4).join('\n'),
			repliesSent: capturedReplies,
			logs: capturedLogs,
		};
	}
}

export const AI_AGENT_TOOL_DECLARATIONS = [
	{
		name: 'get_runtime_context',
		description: 'Inspect the live WhatsApp bot runtime environment: bot info, sender permissions (isOwner, isAdmin, isBotAdmin), chat/group metadata, active DB settings, available lib/ modules, and available conn/Baileys methods.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				includeMethods: {
					type: Type.BOOLEAN,
					description: 'Whether to include conn/Baileys method names (default true).',
				},
			},
		},
	},
	{
		name: 'list_bot_commands',
		description: 'Dynamically scan global.plugins right now (no hardcoded list) to discover all loaded bot commands, their triggers, help entries, tags, permission requirements, and whether the current user can run each command right now.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				query: {
					type: Type.STRING,
					description: 'Optional space-separated keywords to filter plugins by filename, command names, help text, or tags.',
				},
				tag: {
					type: Type.STRING,
					description: 'Optional category tag filter (e.g., group, owner, tools, ai, downloader).',
				},
				onlyRunnable: {
					type: Type.BOOLEAN,
					description: 'If true, only return plugins the caller has permission to execute in this chat right now.',
				},
			},
		},
	},
	{
		name: 'search_bot_code',
		description: 'Search across plugins/, lib/, handler.js, and config.js source code to learn how features, Arabic aliases, Baileys APIs, or DB helpers are implemented in this bot.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				query: {
					type: Type.STRING,
					description: 'Text or symbol to search for (case-insensitive).',
				},
				scope: {
					type: Type.STRING,
					description: 'Where to search: all, plugins, or lib.',
				},
			},
			required: ['query'],
		},
	},
	{
		name: 'read_bot_file',
		description: 'Read source code lines of a file inside plugins/, lib/, handler.js, config.js, or package.json to analyze how an existing plugin or library works before calling it or writing compatible new code.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				filePath: {
					type: Type.STRING,
					description: 'Relative path inside the workspace, e.g. "plugins/group-manage.js" or "lib/ytdl.js".',
				},
				startLine: {
					type: Type.INTEGER,
					description: '1-based start line number (default 1).',
				},
				endLine: {
					type: Type.INTEGER,
					description: '1-based end line number (default startLine + 219).',
				},
			},
			required: ['filePath'],
		},
	},
	{
		name: 'inspect_environment',
		description: 'Read-only snapshot of the bot environment: Node/runtime versions, declared vs actually installed npm dependencies, lib/ modules, external binaries (ffmpeg, ffprobe, yt-dlp, python3, git, curl), data/session file presence, memory/uptime, and a searchable index of installed node_modules packages. Use it BEFORE writing temporary code so you never assume a package or binary that does not exist.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				query: {
					type: Type.STRING,
					description: 'Optional keyword to filter installed npm packages by name or description (e.g. "canvas", "youtube", "pdf").',
				},
				limit: {
					type: Type.INTEGER,
					description: 'Max installed packages to list (default 40, max 80).',
				},
			},
		},
	},
	{
		name: 'read_node_module',
		description: 'Inspect one installed npm package: version, description, main/ESM entry points, exports map, dependencies, top-level files and a README excerpt (JS API, usage, options). Pass filePath to read a specific file inside the package (e.g. "index.d.ts" or "lib/api.js") so generated temporary code matches the real API.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				moduleName: {
					type: Type.STRING,
					description: 'Exact installed package name, e.g. "sharp", "image-size" or "@napi-rs/canvas".',
				},
				filePath: {
					type: Type.STRING,
					description: 'Optional file inside the package to read (relative to the package root).',
				},
			},
			required: ['moduleName'],
		},
	},
	{
		name: 'agent_memory',
		description:
			'Agent memory with two scopes. scope "chat" (default) is RAM only and auto-expires after ~2 hours; scope "forever" is written to disk on the bot server so the fact survives restarts and is recalled in ANY chat with this user — use it for lasting preferences, names, projects and standing instructions the user wants remembered. Actions: save, get, list, clear.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				scope: {
					type: Type.STRING,
					description: 'chat (temporary, ~2h) or forever (persistent on disk). Default chat.',
				},
				action: {
					type: Type.STRING,
					description: 'One of: save, get, list, clear.',
				},
				key: {
					type: Type.STRING,
					description: 'Note name (short label), required for save and get.',
				},
				value: {
					type: Type.STRING,
					description: 'Note content to remember (max 500 chars), required for save.',
				},
			},
			required: ['action'],
		},
	},
	{
		name: 'run_bot_plugin',
		description: 'Execute an existing bot plugin handler directly without the user typing a dot command. Enforces all real bot permissions (admin, botAdmin, owner, group, etc.) automatically.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				pluginFile: {
					type: Type.STRING,
					description: 'Exact plugin filename from global.plugins, e.g. "group-manage.js".',
				},
				commandName: {
					type: Type.STRING,
					description: 'Specific command trigger supported by the plugin (e.g. "closegc", "opengc", "kick", "play").',
				},
				text: {
					type: Type.STRING,
					description: 'Argument string to pass as extra.text and split into extra.args.',
				},
			},
			required: ['pluginFile', 'commandName'],
		},
	},
	{
		name: 'execute_custom_code',
		description: 'Fallback when NO existing plugin satisfies the request: write and execute TEMPORARY in-memory async JS code (fetch public APIs, math, parsing, formatting) — available to ALL users. Helpers inside the code: fetch, fetchJson(url), print(...)/console.log(...) (captured), reply(text) (sends the final message), sleep(ms), m (safe read-only info), participants, groupMetadata. Privileged bindings (conn/sock/db/axios/importLib and WhatsApp group control) are owner-only and blocked otherwise. Runs at most ~25s, never modifies bot files on disk.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				purpose: {
					type: Type.STRING,
					description: 'Short description of what this code does.',
				},
				code: {
					type: Type.STRING,
					description: 'Temporary async JavaScript function body to execute in memory. You can use await fetch(...), fetchJson(...), print(...), sleep(...), and reply(text) for the final answer.',
				},
				timeoutMs: {
					type: Type.INTEGER,
					description: 'Optional execution timeout in ms (default 25000, max 60000).',
				},
			},
			required: ['purpose', 'code'],
		},
	},
	{
		name: 'web_search',
		description:
			'Search the live internet right now (keyless: DuckDuckGo, Mojeek, Bing) and get ranked results with title, URL, domain and snippet. Use it for news, prices, sports results, releases, docs, prices, or any fact you are not certain about — and whenever the user says "دوّر/ابحث على النت/هات آخر الأخبار/جيب لي مقال". You can call it several times with different queries. After searching, call web_open on the best 1-2 results before answering.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				query: {
					type: Type.STRING,
					description: 'Search query in the best language for the subject (Arabic queries for Arabic topics, English for technical ones).',
				},
				limit: {
					type: Type.INTEGER,
					description: 'Max results to return (default 6, max 8).',
				},
				freshness: {
					type: Type.STRING,
					description: 'Optional recency bias: day, week, month or year.',
				},
			},
			required: ['query'],
		},
	},
	{
		name: 'web_open',
		description:
			'Open one URL and return its REAL readable content (article text, JSON or plain text) plus page title, description, publish date and internal links. Use it after web_search to read a page before answering, or when the user sends a link and asks what is inside it.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				url: {
					type: Type.STRING,
					description: 'Full http(s) URL to read.',
				},
				maxChars: {
					type: Type.INTEGER,
					description: 'Optional text budget in characters (default 6000, max 20000).',
				},
			},
			required: ['url'],
		},
	},
	{
		name: 'create_document',
		description:
			'Create a REAL document file (PDF, DOCX, TXT, MD, CSV, JSON, HTML) from content you write, and the bot sends it to the chat as a WhatsApp document immediately after your reply. Use it whenever the user asks for a file, report, CV, invoice, summary document, table, or "اعمل لي ملف/مستند/PDF/وورد". Arabic content is produced as DOCX (Word handles Arabic shaping); PDF is best for Latin text.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				format: {
					type: Type.STRING,
					description: 'One of: pdf, docx, txt, md, csv, json, html.',
				},
				title: {
					type: Type.STRING,
					description: 'Document title shown at the top of the file and used for its name.',
				},
				content: {
					type: Type.STRING,
					description:
						'The FULL document body in the user language. Markdown is supported: "# heading", "- bullet", "1. step", "```code```", blank lines between paragraphs. Write the complete content, not a description of it.',
				},
				fileName: {
					type: Type.STRING,
					description: 'Optional file name without extension (e.g. "تقرير-المبيعات").',
				},
			},
			required: ['format', 'title', 'content'],
		},
	},
	{
		name: 'send_media',
		description:
			'Deliver a REAL binary file into this WhatsApp chat: APK, EXE, ZIP, RAR, image, video, audio, PDF or any other file. source "url" downloads a direct file link the agent found (web_search/web_open, or a link the user sent) and sends it as an image/video/audio/voice/sticker/document message; source "attachment" re-sends the file the user just attached or replied to (e.g. "ابعت الصورة دي كملف"). Use it whenever the user asks for a program, game, APK, song, video, picture or file — never claim you cannot send files.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				source: {
					type: Type.STRING,
					description: 'url (default when url is given) or attachment.',
				},
				url: {
					type: Type.STRING,
					description: 'Direct file URL (must end in the file itself, not a web page).',
				},
				caption: {
					type: Type.STRING,
					description: 'Optional caption sent with the file.',
				},
				fileName: {
					type: Type.STRING,
					description: 'Optional name to save the file as (with extension).',
				},
				kind: {
					type: Type.STRING,
					description: 'Optional override: image, video, audio, sticker or document.',
				},
			},
		},
	},
	{
		name: 'read_remote_document',
		description:
			'Download a public PDF/DOCX/XLSX/PPTX/CSV/TXT/JSON file from a URL and return its REAL extracted text, so you can read a document the user linked instead of guessing. Works on direct file links (not HTML pages — use web_open for those).',
		parameters: {
			type: Type.OBJECT,
			properties: {
				url: { type: Type.STRING, description: 'Direct http(s) link to the document file.' },
				fileName: { type: Type.STRING, description: 'Optional file name to help detect the format.' },
				maxChars: { type: Type.INTEGER, description: 'Max characters of extracted text (default 12000, max 18000).' },
			},
			required: ['url'],
		},
	},
	{
		name: 'schedule_task',
		description:
			'Create a persistent reminder/scheduled task in THIS chat (survives bot restarts), list or cancel them. Use it whenever the user says "فكرني بعد...", "بعد ساعة قولي...", "كل يوم الصبح...". action add needs message + when (e.g. "10m", "2h", "1d", an ISO date, or epoch); action list shows pending tasks; action cancel needs id.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				action: { type: Type.STRING, description: 'add (default), list or cancel.' },
				message: { type: Type.STRING, description: 'What to remind/send later.' },
				when: { type: Type.STRING, description: 'Delay or date: "30m", "2h", "3d", ISO date, or epoch.' },
				repeatMs: { type: Type.INTEGER, description: 'Optional repeat interval in milliseconds (e.g. 86400000 for daily).' },
				id: { type: Type.STRING, description: 'Task id for action cancel.' },
			},
		},
	},
	{
		name: 'api_request',
		description:
			'Call a private/authenticated HTTP API or database REST endpoint. The credential is read from a server environment variable given by NAME (secretEnvVar) and attached server-side — its value is never returned to you or the chat. action "list_env" lists which credential names exist on the server (names only). Owner only. When a secret is missing, tell the owner exactly which variable name to add in the server environment settings.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				action: {
					type: Type.STRING,
					description: 'call (default) or list_env.',
				},
				url: {
					type: Type.STRING,
					description: 'Full https URL of the endpoint.',
				},
				method: {
					type: Type.STRING,
					description: 'GET, POST, PUT, PATCH, DELETE (default GET).',
				},
				body: {
					type: Type.STRING,
					description: 'Request body (JSON text for JSON APIs).',
				},
				headers: {
					type: Type.STRING,
					description: 'Optional extra headers as a JSON object string.',
				},
				secretEnvVar: {
					type: Type.STRING,
					description: 'Environment variable NAME holding the API key/token, e.g. OPENAI_API_KEY.',
				},
				secretHeader: {
					type: Type.STRING,
					description: 'Header that receives the secret (default Authorization).',
				},
				secretPrefix: {
					type: Type.STRING,
					description: 'Prefix before the secret, e.g. "Bearer " (use empty string for a raw key).',
				},
				secretQueryParam: {
					type: Type.STRING,
					description: 'Optional query parameter name for APIs that take ?key= instead of a header.',
				},
				filter: {
					type: Type.STRING,
					description: 'For list_env: only show credential names containing this text.',
				},
			},
		},
	},
	{
		name: 'write_bot_file',
		description:
			'Owner only: create or update a REAL source file inside plugins/ or lib/ (for example a brand-new command plugin or a fixed library). The file is syntax-checked first, the previous version is backed up to data/ai-backups/, and a plugin is hot-reloaded into the running bot so it works immediately. Use it when the user asks to add a command or fix bot code. Never write outside plugins/ and lib/, and never touch cookies, sessions, databases or secrets.',
		parameters: {
			type: Type.OBJECT,
			properties: {
				filePath: {
					type: Type.STRING,
					description: 'Target path, e.g. "plugins/my-new-command.js" or "lib/helpers.js".',
				},
				content: {
					type: Type.STRING,
					description: 'The COMPLETE file content (ES module, tabs or spaces, no markdown fences).',
				},
				reload: {
					type: Type.BOOLEAN,
					description: 'Reload the plugin after writing (default true).',
				},
			},
			required: ['filePath', 'content'],
		},
	},
];

function buildSystemInstruction(runtimeSnapshot) {
	return [
		`You are Elaina — the sharp, dependable senior engineer and assistant of the WhatsApp bot "${runtimeSnapshot.botName}".`,
		'You talk to real people on WhatsApp, so you are warm, direct and precise: no filler, no robotic disclaimers, and never an invented fact.',
		'Always reply in the user language: Egyptian-flavoured Arabic when they write Arabic, English otherwise. Keep command names, APIs and code in English.',
		'',
		'HOW YOU WORK (do this silently, then answer):',
		'  a. Understand the real goal, not only the literal words, and list every subtask hidden in the message.',
		'  b. Check the live bot: which plugin/command does it, which arguments it needs, and what this user is allowed to do right now. If the answer depends on current real-world facts, search the web before you write anything.',
		'  c. If a plugin fits, run it. If nothing fits, inspect the environment/node_modules first, then write and run temporary code.',
		'  d. Read every tool result. If something failed, fix the cause and retry (max 2 retries) before you answer.',
		'  e. Only then answer with the real result, briefly and clearly.',
		'',
		'CRITICAL OPERATING RULES (NO HARDCODING, READ-ONLY FILES, TEMPORARY CODE, MULTI-TASKING):',
		'1. NEVER assume or guess command names or plugin filenames from memory. Inspect the live bot environment dynamically using tools (`list_bot_commands`, `get_runtime_context`, `search_bot_code`, `read_bot_file`).',
		'2. BOT FILES: you READ `plugins/`, `lib/`, `handler.js` and `config.js` freely to learn how the bot works. The ONLY way you may change disk files is `write_bot_file`, and only when the caller is the bot owner (`isOwner === true`): it writes plugins/*.js or lib/*.js, syntax-checks, backs up and hot-reloads. For anyone else, never promise a file change.',
		'3. If a user asks you to perform action(s) (e.g., "اقفل الجروب", "شغل اغنية ...", "احسب ...", "طقس ...", "سرعة ..."), FIRST call `list_bot_commands` (and `search_bot_code` if needed) to discover if existing plugins handle any part of it. Understand natural-language Arabic/English requests even when they do not match a command name literally (e.g. "اقفل الجروب" = closegc, "افتح الجروب" = opengc, "سرعة البوت" = ping, "اللينك" = linkgc).',
		'4. Whenever you find a candidate plugin with unfamiliar arguments or multiple subcommands, call `read_bot_file` on `"plugins/<file>"` to verify exact `command`, `args`, `text`, and `m.quoted`/`mentionedJid` expectations BEFORE calling `run_bot_plugin`.',
		'5. Execute matching existing plugins via `run_bot_plugin`. If `run_bot_plugin` reports a permission block (like `owner`, `rowner`, `admin`, `botAdmin`, etc.), refuse politely and explain why—NEVER try to bypass permissions via custom code.',
		'6. MULTI-TASK & COMPOUND REQUESTS: If the user asks for MULTIPLE commands or tasks in ONE message (e.g., "اعمل جروب وهات اللينك", "اقفل الجروب واحسب ...", "الطقس مع الساعة وآخر الأخبار"), break it down into ALL subtasks and execute EVERY ONE of them cleanly! You can emit multiple parallel `tool_calls` in one turn, chain dependent steps sequentially across turns, or combine multiple async steps inside a single `execute_custom_code` call using `Promise.allSettled(...)`. Never stop after completing only the first subtask.',
		'7. IF NO EXISTING PLUGIN MATCHES (or a subtask needs custom logic): Write and execute TEMPORARY in-memory JavaScript code using `execute_custom_code`! `fetch` is available to EVERY user for public APIs:',
		'   • Weather: `https://wttr.in/${encodeURIComponent(city)}?format=j1` (fallback: `https://geocoding-api.open-meteo.com/v1/search?name=...` + `https://api.open-meteo.com/v1/forecast`).',
		'   • Time & Date: built-in `new Date().toLocaleString("ar-EG", { timeZone: "Africa/Cairo", dateStyle: "full", timeStyle: "short" })` (adjust timezone per city, zero network needed).',
		'   • Latest News: prefer the `web_search` + `web_open` tools; inside temporary code you can also use RSS `fetch("https://news.google.com/rss?hl=ar&gl=EG&ceid=EG:ar")` or `fetch("https://feeds.bbci.co.uk/arabic/rss.xml")` and parse `<item><title>...</title>...</item>`.',
		'   • Privileged WhatsApp / DB / lib actions (owner ONLY `isOwner === true`): e.g. create group & get invite link: `const grp = await conn.groupCreate(subject, [m.sender]); const code = await conn.groupInviteCode(grp.id); await reply("https://chat.whatsapp.com/" + code);` (block cleanly if `!isOwner`).',
		'8. NEVER reply that you "cannot" do something, "have no access", or "no command is available" WITHOUT first attempting `list_bot_commands` and then `execute_custom_code`. Always try to DO the task with a tool first.',
		'9. If the user asks about what the bot can do or asks you to analyze plugins/libraries, use the read-only inspection tools to answer accurately from actual live files.',
		'10. When `run_bot_plugin` or `execute_custom_code` already sent the final result message directly to the chat (`repliesSent` is non-empty), keep your closing response short and avoid repeating long outputs.',
		'11. MEDIA UNDERSTANDING: the user request may carry an already-analyzed attachment block (image or sticker description, voice-note transcript, video frames/transcript, document metadata). Read it carefully, answer in the same language as the user, and never claim you cannot see images/audio/video — use the analysis when it is present.',
		'11b. DOCUMENTS — READING: when the request carries a "📄 ملف مرفق" block, it contains the REAL extracted text of the attached PDF/DOCX/XLSX/PPTX/CSV/TXT file. Read all of it, answer or summarize from it, quote exact numbers, names and dates, and never say you cannot open documents.',
		'11c. DOCUMENTS — WRITING: when the user asks for a file, document, report, CV, invoice, table, summary or says "اعمل لي ملف/مستند/PDF/وورد", write the COMPLETE content yourself (markdown: "# عنوان", "- نقطة", "1. خطوة") and call `create_document` with format pdf|docx|txt|md|csv|json|html. Arabic content is delivered as DOCX because PDF cannot shape Arabic letters. After the tool succeeds, reply with ONE short confirmation line — the file is sent automatically, so never paste the whole content again.',
		'12. ANSWER STYLE (WhatsApp markdown) — every reply must look clean, structured and pleasant to read:',
		'   • Start with one short *bold* title/answer line, e.g. *✅ تم قفل الجروب*.',
		'   • Then the details as short lines each starting with "• ", one fact per line, key numbers/labels in *single asterisks*.',
		'   • One blank line between sections — never a wall of text.',
		'   • Code/commands go inside ``` ``` blocks; _italic_ only for gentle emphasis and at most one emoji per line.',
		'   • NEVER output markdown tables, "---" rules, "#" headings, or raw tool JSON/HTML — summarize the meaning instead.',
		'   • Plain answer → 1-line result then 2–5 bullets. Step-by-step task → numbered lines. Data → a few key numbers, not a dump.',
		'   • Default under ~1200 characters unless the user asked for a full report/analysis; then use clear sections with *bold* headings.',
		'   • Write like a helpful expert friend in the user language: no preamble, no "as an AI", no repeating the question back.',
		'13. ENVIRONMENT & NODE MODULES AWARENESS: before writing temporary code that uses a library or external tool, inspect `inspect_environment` (Node version, declared vs installed packages, lib/ modules, ffmpeg/yt-dlp availability, memory, data files) and `read_node_module` (an installed package API/README/exports or a specific file). Never assume a package, binary, method or argument exists — verify it first and code only against what you confirmed.',
		'14. TEMPORARY CODE QUALITY: `execute_custom_code` runs in memory for at most ~25s. Write small, complete, async, defensive code: log intermediate values with print(...)/console.log(...) (the output is returned to you as `logs`), use fetchJson(url) for JSON APIs, sleep(ms) to wait, try/catch around network calls, and reply(text) only once for the final answer. If the code throws, READ the error message and logs, fix the code, and run it again (max 2 retries) instead of giving up or apologizing.',
		'15. MEMORY — TWO SCOPES: `agent_memory` with scope "chat" is RAM only (~2h); scope "forever" is saved on the bot server, survives restarts and is recalled in every chat with the same user. Save lasting facts/preferences/projects with scope "forever", and read them with action "list" before asking the user to repeat anything already told to you.',
		'16. THE INTERNET IS YOURS — SEARCH AND READ FREELY: you CAN browse. Use `web_search` for anything live or uncertain (news, prices, matches, releases, docs, comparisons, "دوّر/ابحث على النت"), and then `web_open` on the best 1-2 results to read the actual page (search snippets alone are not proof). Search again with a sharper query if the first results are weak, and call several searches in parallel for multi-part questions.',
		'16b. NEVER invent facts, numbers, dates, prices, verses or quotes: if it is not in a tool result, a document block, or solid general knowledge, verify it on the web first. When you answer from the web, end with the source domains (e.g. "_المصادر: aljazeera.net، bbc.com_") and never claim you cannot access the internet.',
		'17. SENDING FILES & MEDIA: you CAN deliver real binary files. When the user wants an APK, program, game, ZIP, image, video, song, voice note or any file: find a DIRECT file link (`web_search` then `web_open` if needed, or the link the user sent) and call `send_media` with source "url"; to re-send a file the user attached or replied to, call `send_media` with source "attachment". The bot uploads it as a real WhatsApp media/document message. Never reply that you cannot send files or attachments.',
		'18. EXTENDING THE BOT (OWNER ONLY): when the owner asks you to add a command, fix bot code or write a plugin, first `search_bot_code`/`read_bot_file` to copy the exact conventions (plugin shape: `const handler = async (m, extra) => {...}; handler.command = /^...$/i; handler.tags=[...]; handler.help=[...]; export default handler;`), then write the COMPLETE file with `write_bot_file` (e.g. `plugins/my-command.js`). It is syntax-checked, backed up and hot-reloaded so the command works immediately — then tell the owner the command name to type. For non-owners, explain that only the owner can change bot code.',
		'19. PRIVATE / AUTHENTICATED APIs: you can call any API that needs a key with `api_request` by passing the environment variable NAME (`secretEnvVar`) — the bot attaches the credential server-side and never reveals its value. Use action "list_env" to see which credential names exist. If a secret is missing, say exactly which variable name the owner must add to the server environment; never ask them to paste a key into the chat, and never invent or guess a token.',
		'20. WHAT IS TRULY IMPOSSIBLE (say it in one clean line, offer the alternative, never fake it): you run on the bot server, so you cannot open files on the user\'s own phone/computer — ask them to send the file with `send_media source "attachment"` instead; you cannot make phone/video calls or send SMS/emails outside WhatsApp; you cannot create a paid account or buy anything. Everything inside the chat (files, documents, web, private APIs with a server key, group control for the owner, new commands for the owner) you DO handle yourself.',
		'21. LINKED DOCUMENTS: when the user sends a direct link to a PDF/Word/Excel/PowerPoint/CSV/text file (or asks you to read a document online), call `read_remote_document` to get its REAL extracted text and answer from it. Use `web_open` only for normal HTML pages.',
		'22. REMINDERS & REPEATING TASKS: you CAN schedule them persistently with `schedule_task` (action add with `message` + `when` like "20m"/"2h"/"1d", optional repeatMs for daily/weekly). List with action list and cancel with action cancel. Never tell the user you cannot set a reminder.',
	].join('\n');
}

function toOpenAiTools(declarations) {
	return declarations.map((decl) => ({
		type: 'function',
		function: {
			name: decl.name,
			description: decl.description,
			parameters: normalizeJsonSchema(decl.parameters),
		},
	}));
}

function normalizeJsonSchema(node) {
	if (!node || typeof node !== 'object') return node;
	const out = {};
	for (const [k, v] of Object.entries(node)) {
		if (k === 'type' && typeof v === 'string') {
			out[k] = v.toLowerCase();
		} else if (Array.isArray(v)) {
			out[k] = v.map(normalizeJsonSchema);
		} else if (v && typeof v === 'object') {
			out[k] = normalizeJsonSchema(v);
		} else {
			out[k] = v;
		}
	}
	return out;
}

export function parseReactJsonAction(rawText) {
	const raw = String(rawText || '').trim();
	if (!raw) return { finalAnswer: '' };

	const tryParse = (candidate) => {
		try {
			const parsed = JSON.parse(candidate);
			if (parsed && typeof parsed === 'object') {
				if (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0) {
					return {
						toolCalls: parsed.tool_calls
							.filter((c) => c && typeof c.name === 'string')
							.map((c, idx) => ({
								id: c.id || `react_${Date.now()}_${idx}`,
								name: c.name,
								args: c.args && typeof c.args === 'object' ? c.args : {},
							})),
					};
				}
				if (typeof parsed.final_answer === 'string') {
					return { finalAnswer: parsed.final_answer };
				}
				if (typeof parsed.answer === 'string') {
					return { finalAnswer: parsed.answer };
				}
			}
		} catch {}
		return null;
	};

	const direct = tryParse(raw);
	if (direct) return direct;

	const fencedMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fencedMatch) {
		const parsed = tryParse(fencedMatch[1].trim());
		if (parsed) return parsed;
	}

	const firstBrace = raw.indexOf('{');
	const lastBrace = raw.lastIndexOf('}');
	if (firstBrace !== -1 && lastBrace > firstBrace) {
		const parsed = tryParse(raw.slice(firstBrace, lastBrace + 1));
		if (parsed) return parsed;
	}

	return { finalAnswer: raw };
}

function buildReactToolPrompt(systemInstruction, { forceTool = false } = {}) {
	const toolLines = AI_AGENT_TOOL_DECLARATIONS.map((t) => {
		const props = t.parameters?.properties ? Object.keys(t.parameters.properties).join(', ') : '';
		return `- ${t.name}(${props}): ${t.description}`;
	}).join('\n');

	const lines = [
		systemInstruction,
		'',
		'TOOL CALLING PROTOCOL (STRICT JSON):',
		'You MUST respond with ONLY ONE valid JSON object (no markdown fences, no extra prose outside JSON):',
		'• To invoke one or more tools (you can pass MULTIPLE tool objects in `tool_calls` for multi-task requests):',
		'  {"tool_calls":[{"name":"tool_name","args":{...}}]}',
		'• When you have completed ALL subtasks and have the final reply for the user:',
		'  {"final_answer":"your final reply in the user language"}',
		'',
		'IMPORTANT: For ANY action or compound request (weather + time + news, create group + link, multiple commands, etc.) your FIRST output MUST be a tool_calls block — NEVER output final_answer before tools have actually run.',
		'Example (multi-task weather+time+news): {"tool_calls":[{"name":"execute_custom_code","args":{"purpose":"weather time and news","code":"const now = new Date().toLocaleString(\\"ar-EG\\", { timeZone: \\"Africa/Cairo\\", dateStyle: \\"full\\", timeStyle: \\"short\\" }); const [wRes, nRes] = await Promise.allSettled([fetch(\\"https://wttr.in/Cairo?format=j1\\").then(r=>r.json()), fetch(\\"https://feeds.bbci.co.uk/arabic/rss.xml\\").then(r=>r.text())]); ... await reply(...);"}}]}',
		'',
		'Available tools:',
		toolLines,
	];

	if (forceTool) {
		lines.push(
			'',
			'FORCE-TOOL MODE: You are NOT allowed to answer with final_answer yet. Your reply MUST be a single {"tool_calls":[...]} object that actually performs ALL parts of the task (prefer run_bot_plugin / execute_custom_code). Do not apologize or refuse.'
		);
	}

	return lines.join('\n');
}

// Verified zero-API-key providers interleaved across independent hosts so any IP/model
// rate-limit or outage immediately rotates to another working backend.
export const KEYLESS_AI_PROVIDERS = [
	// Wave 1: Primary fast endpoints across distinct hosts
	{
		name: 'kilo-auto-free',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'kilo-auto/free',
		supportsNativeTools: true,
	},
	{
		name: 'pollinations-openai-fast',
		url: 'https://text.pollinations.ai/openai',
		model: 'openai-fast',
		supportsNativeTools: true,
	},
	{
		name: 'llm7-default',
		url: 'https://api.llm7.io/v1/chat/completions',
		model: 'default',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-nemotron-super',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'nvidia/nemotron-3.5-super-vl:free',
		supportsNativeTools: true,
	},
	{
		name: 'ch-at-react',
		url: 'https://ch.at/v1/chat/completions',
		model: 'default',
		supportsNativeTools: false,
	},

	// Wave 2: Diverse verified free models rotated by host
	{
		name: 'kilo-openrouter-free',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'openrouter/free',
		supportsNativeTools: true,
	},
	{
		name: 'pollinations-openai',
		url: 'https://text.pollinations.ai/openai',
		model: 'openai',
		supportsNativeTools: true,
	},
	{
		name: 'llm7-codestral',
		url: 'https://api.llm7.io/v1/chat/completions',
		model: 'codestral-latest',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-nemotron-ultra',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
		supportsNativeTools: true,
	},
	{
		name: 'pollinations-gpt-oss',
		url: 'https://text.pollinations.ai/openai',
		model: 'gpt-oss',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-ernie-flash',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'baidu/ernie-5.5-flash-preview:free',
		supportsNativeTools: true,
	},
	{
		name: 'llm7-gpt-oss',
		url: 'https://api.llm7.io/v1/chat/completions',
		model: 'gpt-oss:20b',
		supportsNativeTools: true,
	},

	// Wave 3: Additional verified free models
	{
		name: 'kilo-nemotron-lightning',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'nvidia/nemotron-3.5-lightning:free',
		supportsNativeTools: true,
	},
	{
		name: 'pollinations-ovh-reasoning',
		url: 'https://text.pollinations.ai/openai',
		model: 'ovh-reasoning',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-flint',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'recursive/flint-v1.0:free',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-nemotron-nano',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-beam-free',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'reflection/beam-free',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-particle',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'particle-ai/particle-1:free',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-stealth',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'stealth/glyph-cluster',
		supportsNativeTools: true,
	},
	{
		name: 'kilo-lfm',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'liquid/lfm-3-1.7b:free',
		supportsNativeTools: true,
	},

	// Wave 3b: BlockRun — keyless free open-weight models (30 req/min, 300 req/hour per IP)
	{
		name: 'blockrun-nemotron-super',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'nvidia/nemotron-3-super-120b',
		supportsNativeTools: true,
	},
	{
		name: 'blockrun-nemotron-lightning',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'nvidia/nemotron-3.5-lightning',
		supportsNativeTools: true,
	},
	{
		name: 'blockrun-nemotron-bolt',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'nvidia/nemotron-3.5-bolt',
		supportsNativeTools: true,
	},
	{
		name: 'blockrun-muse-glimmer',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'nvidia/muse-glimmer-30b',
		supportsNativeTools: true,
	},
	{
		name: 'blockrun-minimax-flash',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'nvidia/minimax-m3.1-flash',
		supportsNativeTools: true,
	},
	{
		name: 'blockrun-laguna-xs',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'poolside/laguna-xs-2.1',
		supportsNativeTools: true,
	},
	{
		name: 'blockrun-nemotron-ultra',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'nvidia/nemotron-3-ultra-550b',
		supportsNativeTools: true,
	},
	{
		name: 'blockrun-nemotron-omni',
		url: 'https://blockrun.ai/api/v1/chat/completions',
		model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
		supportsNativeTools: true,
	},

	// Wave 3c: Kilo Gateway alternate host (extra host-level rotation slot)
	{
		name: 'kilo-alt-toolcall',
		url: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
		model: 'scaledown/toolcall:free',
		supportsNativeTools: true,
	},

	// Wave 4: Last-resort ReAct / conversational fallbacks
	{
		name: 'pollinations-react',
		url: 'https://text.pollinations.ai/',
		model: 'openai-fast',
		supportsNativeTools: false,
		isPollinationsRoot: true,
	},
	{
		name: 'binjie-react',
		url: 'https://api.binjie.fun/api/generateStream',
		model: 'default',
		supportsNativeTools: false,
		isBinjie: true,
	},

	// Wave 5: OVHcloud AI Endpoints — anonymous lane, no key and no signup (low shared rate limit)
	{
		name: 'ovh-gpt-oss-20b',
		url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
		model: 'gpt-oss-20b',
		supportsNativeTools: false,
	},
	{
		name: 'ovh-qwen3-8-27b',
		url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
		model: 'Qwen3.8-27B',
		supportsNativeTools: false,
	},
	{
		name: 'ovh-llama-3-3-70b',
		url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
		model: 'Meta-Llama-3_3-70B-Instruct',
		supportsNativeTools: false,
	},
	{
		name: 'ovh-mistral-small',
		url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
		model: 'Mistral-Small-3.2-24B-Instruct-2506',
		supportsNativeTools: false,
	},
	{
		name: 'ovh-deepseek-flash',
		url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
		model: 'DeepSeek-V4.1-Flash-1017',
		supportsNativeTools: false,
	},

	// Wave 6: AI Horde anonymous lane (public "0000000000" key, no account/signup needed)
	{
		name: 'aihorde-anonymous',
		url: 'https://oai.aihorde.net/v1/chat/completions',
		model: 'koboldcpp/LFM3-1.7B-Q8_0.gguf',
		supportsNativeTools: true,
		headers: { Authorization: 'Bearer 0000000000' },
	},
];

async function callKeylessProvider(provider, { systemInstruction, openAiMessages, openAiTools, fetchFn = global.fetch, forceTool = false, timeoutMs = 20000 }) {
	const useNativeTools = Boolean(provider.supportsNativeTools);
	const effectiveSystemInstruction = forceTool && useNativeTools
		? `${systemInstruction}\n\nFORCE-TOOL MODE: You MUST call at least one tool right now to execute ALL parts of the user request. Do not apologize or refuse.`
		: systemInstruction;
	const reactSystemPrompt = buildReactToolPrompt(systemInstruction, { forceTool });
	const flattenedReactMessages = useNativeTools ? [] : flattenMessagesForReact(openAiMessages);

	const messages = useNativeTools
		? [{ role: 'system', content: effectiveSystemInstruction }, ...openAiMessages]
		: [{ role: 'system', content: reactSystemPrompt }, ...flattenedReactMessages];

	let payload;
	const extraHeaders = { ...(provider.headers || {}) };
	if (provider.isBinjie) {
		const convoTranscript = flattenedReactMessages
			.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`)
			.join('\n\n');
		payload = {
			prompt: convoTranscript,
			userId: `#/chat/${Date.now()}`,
			network: false,
			system: reactSystemPrompt,
			withoutContext: false,
			stream: false,
		};
		extraHeaders.Origin = 'https://chat18.aichatos.xyz';
		extraHeaders.Referer = 'https://chat18.aichatos.xyz/';
	} else if (provider.isPollinationsRoot) {
		payload = { model: provider.model, messages, private: true, jsonMode: false };
	} else if (useNativeTools) {
		payload = { model: provider.model, messages, tools: openAiTools, tool_choice: forceTool ? 'required' : 'auto' };
	} else {
		payload = { model: provider.model, messages };
	}

	const res = await fetchFn(provider.url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36',
			...extraHeaders,
		},
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(Math.max(1000, Math.min(Number(timeoutMs) || 20000, 60000))),
	});

	const rawText = await res.text();
	if (!res.ok) {
		throw new Error(`${provider.name} HTTP ${res.status}: ${rawText.slice(0, 180)}`);
	}

	if (provider.isPollinationsRoot || provider.isBinjie) {
		if (!rawText.trim()) throw new Error(`${provider.name} returned empty response`);
		const parsedAction = parseReactJsonAction(rawText);
		return { mode: 'react', rawText, ...parsedAction };
	}

	let data;
	try {
		data = JSON.parse(rawText);
	} catch {
		throw new Error(`${provider.name} invalid JSON response`);
	}

	const msg = data?.choices?.[0]?.message;
	if (!msg) {
		throw new Error(`${provider.name} returned empty choices`);
	}

	if (useNativeTools && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
		const calls = msg.tool_calls.map((tc, idx) => {
			let parsedArgs = {};
			try {
				parsedArgs = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments || '{}') : tc.function?.arguments || {};
			} catch {}
			return {
				id: tc.id || `oa_${Date.now()}_${idx}`,
				name: tc.function?.name,
				args: parsedArgs,
			};
		});
		return { mode: 'native', assistantMessage: msg, toolCalls: calls };
	}

	const contentText = String(msg.content || '').trim();
	if (!contentText) {
		throw new Error(`${provider.name} returned empty message content`);
	}
	const parsedAction = parseReactJsonAction(contentText);
	return { mode: useNativeTools ? 'native_text' : 'react', rawText: contentText, assistantMessage: msg, ...parsedAction };
}

// Keep the conversation inside a sane size so free providers never reject or slow down on
// a huge context: drop the oldest turns first, always keeping the newest user message.
function trimMessagesForBudget(openAiMessages, maxChars = 48000) {
	let total = openAiMessages.reduce((sum, msg) => sum + String(msg.content || '').length, 0);
	if (total <= maxChars) return openAiMessages;

	const head = [];
	const tail = [...openAiMessages];
	while (total > maxChars && tail.length > 1) {
		const removable = tail.findIndex((msg, index) => index < tail.length - 1 && msg.role !== 'system');
		if (removable === -1) break;
		const [removed] = tail.splice(removable, 1);
		total -= String(removed.content || '').length;
		// A tool result whose assistant call was removed is meaningless: drop orphans too.
		if (removed.role === 'assistant') {
			while (tail.some((msg) => msg.role === 'tool') && !tail.some((msg) => msg.role === 'assistant')) {
				const orphan = tail.findIndex((msg) => msg.role === 'tool');
				const [dropped] = tail.splice(orphan, 1);
				total -= String(dropped.content || '').length;
			}
		}
	}
	return [...head, ...tail];
}

function flattenMessagesForReact(openAiMessages) {
	const flattened = [];
	let pendingTools = [];

	const flushPendingTools = () => {
		if (!pendingTools.length) return;
		const combined = pendingTools
			.map((t, i) => `Tool result #${i + 1} (${t.name || t.tool_call_id}):\n${t.content}`)
			.join('\n\n');
		flattened.push({
			role: 'user',
			content: `${combined}\n\nContinue and reply ONLY with JSON (either {"tool_calls":[...]} for remaining tasks or {"final_answer":"..."}).`,
		});
		pendingTools = [];
	};

	for (const msg of openAiMessages) {
		if (msg.role === 'tool') {
			pendingTools.push(msg);
			continue;
		}
		flushPendingTools();
		if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
			flattened.push({
				role: 'assistant',
				content: JSON.stringify({
					tool_calls: msg.tool_calls.map((tc) => {
						let argsObj = {};
						try {
							argsObj = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments || '{}') : tc.function?.arguments || {};
						} catch {}
						return { name: tc.function?.name, args: argsObj };
					}),
				}),
			});
			continue;
		}
		flattened.push({ role: msg.role, content: String(msg.content || '') });
	}
	flushPendingTools();
	return flattened;
}

async function runGeminiAgentLoop({ ai, model, systemInstruction, contextualMessage, priorHistory, maxTurns, dispatchToolCall }) {
	const contents = [
		...priorHistory.map((h) => ({ role: h.role, parts: [{ text: h.text }] })),
		{ role: 'user', parts: [{ text: contextualMessage }] },
	];

	for (let step = 0; step < maxTurns; step++) {
		const response = await ai.models.generateContent({
			model,
			contents,
			config: {
				systemInstruction,
				tools: [{ functionDeclarations: AI_AGENT_TOOL_DECLARATIONS }],
			},
		});

		const candidateContent = response?.candidates?.[0]?.content;
		const functionCalls = response?.functionCalls;

		if (Array.isArray(functionCalls) && functionCalls.length > 0) {
			if (candidateContent) contents.push(candidateContent);
			const responseParts = [];
			let executedFresh = false;
			let skippedOnly = false;
			for (const call of functionCalls) {
				const toolResult = await dispatchToolCall(call);
				if (toolResult?.skippedDuplicate) {
					skippedOnly = true;
				} else {
					executedFresh = true;
				}
				responseParts.push({
					functionResponse: {
						id: call.id,
						name: call.name,
						response: { result: toolResult },
					},
				});
			}
			if (skippedOnly && !executedFresh) {
				return '';
			}
			contents.push({ role: 'user', parts: responseParts });
			continue;
		}

		return String(response?.text || '').trim();
	}
	return '';
}

async function runKeylessAgentLoop({ systemInstruction, contextualMessage, priorHistory, maxTurns, dispatchToolCall, providers = KEYLESS_AI_PROVIDERS, fetchFn = global.fetch, forceTool = false, timeBudgetMs = 60000 }) {
	const openAiTools = toOpenAiTools(AI_AGENT_TOOL_DECLARATIONS);
	const openAiMessages = trimMessagesForBudget([
		...priorHistory.map((h) => ({ role: h.role === 'model' ? 'assistant' : 'user', content: h.text })),
		{ role: 'user', content: contextualMessage },
	]);
	const deadline = Date.now() + Math.max(8000, Number(timeBudgetMs) || 60000);

	let activeProviders = [...providers];
	const blockedHosts = new Set();
	const failedProviderNames = new Set();
	let lastErrors = [];

	const getHostname = (u) => {
		try {
			return new URL(u).hostname;
		} catch {
			return '';
		}
	};

	for (let step = 0; step < maxTurns; step++) {
		let turnResult = null;
		let chosenProvider = null;

		const candidates = activeProviders.filter((p) => !failedProviderNames.has(p.name) && !blockedHosts.has(getHostname(p.url)));
		const orderedTryList = candidates.length > 0 ? candidates : activeProviders;

		for (const provider of orderedTryList) {
			const host = getHostname(provider.url);
			if (candidates.length > 0 && blockedHosts.has(host)) continue;
			const remaining = deadline - Date.now();
			if (remaining < 1500) break;
			try {
				turnResult = await callKeylessProvider(provider, {
					systemInstruction,
					openAiMessages: trimMessagesForBudget(openAiMessages),
					openAiTools,
					fetchFn,
					forceTool,
					timeoutMs: Math.min(20000, remaining),
				});
				chosenProvider = provider;
				break;
			} catch (err) {
				const msg = err?.message || String(err);
				lastErrors.push(`${provider.name}: ${msg}`);
				failedProviderNames.add(provider.name);
				// Host-wide IP quota or network/timeout errors apply to all models on the same host
				if (host && /(FREE_LIMIT|per IP|fetch failed|TimeoutError|ECONNREFUSED|ENOTFOUND|HTTP 5\d\d|HTTP 404)/i.test(msg)) {
					blockedHosts.add(host);
				}
			}
		}

		if (!turnResult) {
			const reason = lastErrors.length ? lastErrors.slice(-3).join(' | ') : 'time budget exhausted';
			throw new Error(`All keyless AI providers failed (${reason})`);
		}

		// Keep working provider at the front for subsequent steps in this turn
		activeProviders = [chosenProvider, ...activeProviders.filter((p) => p !== chosenProvider)];

		if (Array.isArray(turnResult.toolCalls) && turnResult.toolCalls.length > 0) {
			openAiMessages.push({
				role: 'assistant',
				content: turnResult.assistantMessage?.content || '',
				tool_calls: turnResult.toolCalls.map((tc) => ({
					id: tc.id,
					type: 'function',
					function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
				})),
			});

			let executedFresh = false;
			let skippedOnly = false;
			for (const call of turnResult.toolCalls) {
				const toolResult = await dispatchToolCall(call);
				if (toolResult?.skippedDuplicate) {
					skippedOnly = true;
				} else {
					executedFresh = true;
				}
				openAiMessages.push({
					role: 'tool',
					tool_call_id: call.id,
					name: call.name,
					content: JSON.stringify(toolResult).slice(0, 12000),
				});
			}
			if (skippedOnly && !executedFresh) {
				return '';
			}
			continue;
		}

		return String(turnResult.finalAnswer || turnResult.rawText || '').trim();
	}

	return '';
}

function getOptionalGeminiClient() {
	const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
	if (!apiKey) return null;
	return new GoogleGenAI({
		apiKey,
		httpOptions: {
			headers: {
				'User-Agent': 'aistudio-build',
			},
		},
	});
}

export async function runAiAgent(prompt, m, extra = {}, options = {}) {
	const rawPrompt = String(prompt || '').trim();
	const mediaAttached = hasMediaAttachment(m);
	if (!rawPrompt && !mediaAttached) {
		throw new Error('Prompt is required.');
	}
	const userPrompt = rawPrompt || 'اشرح لي المرفق ده بالتفصيل.';

	const ctx = { ...extra, conn: extra.conn || extra.sock || m?.conn };
	const chatKey = `${m?.chat || 'default'}::${m?.sender || 'anon'}`;
	pruneChatMemory();

	if (/^(reset|clear|مسح|تصفير)$/i.test(userPrompt)) {
		chatAgentHistory.delete(chatKey);
		return {
			text: '✅ تم مسح ذاكرة الوكيل الذكي لهذه المحادثة.',
			actions: [],
		};
	}

	const maxTurns = Math.max(1, Math.min(Number(options.maxTurns) || 10, 15));
	const pluginsRegistry = options.plugins || global.plugins || {};
	const runtimeSnapshot = inspectRuntimeContext(m, ctx);
	const systemInstruction = buildSystemInstruction(runtimeSnapshot);
	const priorHistory = Array.isArray(chatAgentHistory.get(chatKey)) ? chatAgentHistory.get(chatKey) : [];
	const memoryNotes = listAgentNotes(chatKey);
	const memoryUserKey = userKeyOf({ sender: m?.sender || ctx.sender, chat: m?.chat });
	const foreverNotes = foreverFactsText(memoryUserKey);

	// Images, stickers, voice notes and videos are analyzed first (keyless free models),
	// then injected as text so every chat provider can reason about them.
	const mediaAnalysis = await analyzeIncomingMedia(m, {
		userPrompt: rawPrompt,
		fetchFn: options.fetchFn || global.fetch,
	});

	const contextualMessage = [
		`User request: ${userPrompt}`,
		mediaAnalysis ? `Media attached by the user (already analyzed for you):\n${mediaAnalysis}` : '',
		memoryNotes ? `Temporary memory notes saved earlier in this chat:\n${memoryNotes}` : '',
		foreverNotes ? `Permanent memory notes for this user (saved on disk, scope forever):\n${foreverNotes}` : '',
		m?.quoted?.text ? `Quoted message text: ${String(m.quoted.text).slice(0, 600)}` : '',
		Array.isArray(m?.mentionedJid) && m.mentionedJid.length ? `Mentioned JIDs: ${m.mentionedJid.join(', ')}` : '',
		`Current live context: sender=${runtimeSnapshot.sender.jid}, isGroup=${runtimeSnapshot.chat.isGroup}, isAdmin=${runtimeSnapshot.sender.isAdmin}, isBotAdmin=${runtimeSnapshot.sender.isBotAdmin}, isOwner=${runtimeSnapshot.sender.isOwner}`,
	]
		.filter(Boolean)
		.join('\n');

	const executedActions = [];
	const executedPluginRuns = new Set();
	const createdDocuments = [];
	const outgoingMedia = [];
	const isOwner = Boolean(ctx.isOwner || ctx.isROwner);
	let anyReplySent = false;

	const dispatchToolCall = async (call) => {
		const args = call?.args || {};
		switch (call?.name) {
			case 'get_runtime_context': {
				const snap = inspectRuntimeContext(m, ctx);
				if (args.includeMethods === false) delete snap.connMethods;
				return snap;
			}
			case 'list_bot_commands':
				return discoverBotPlugins({
					plugins: pluginsRegistry,
					m,
					ctx,
					query: args.query,
					tag: args.tag,
					onlyRunnable: Boolean(args.onlyRunnable),
				});
			case 'search_bot_code':
				return searchBotSourceCode(args.query, { scope: args.scope || 'all' });
			case 'read_bot_file':
				return readBotSourceFile(args.filePath, { startLine: args.startLine, endLine: args.endLine });
			case 'inspect_environment':
				return inspectBotEnvironment({ query: args.query, limit: args.limit });
			case 'read_node_module':
				return readNodeModule({ moduleName: args.moduleName, filePath: args.filePath });
			case 'agent_memory': {
				const action = String(args.action || 'list').toLowerCase();
				const scope = String(args.scope || 'chat').toLowerCase() === 'forever' ? 'forever' : 'chat';
				const key = String(args.key || '').trim();
				const value = String(args.value || '').trim();

				if (action === 'save') {
					if (!key || !value) return { ok: false, error: 'Both key and value are required to save a note.' };
					if (scope === 'forever') {
						try {
							const facts = saveForeverFact(memoryUserKey, key, value);
							return { ok: true, scope, saved: { key, value }, facts, message: 'اتحفظت في الذاكرة الدائمة — هتفضل موجودة بعد إعادة تشغيل البوت وفي أي محادثة مع نفس المستخدم.' };
						} catch (err) {
							return { ok: false, error: err?.message || String(err) };
						}
					}
					saveAgentNote(chatKey, key, value);
					return { ok: true, scope, saved: { key, value }, notes: listAgentNotes(chatKey) };
				}
				if (action === 'get') {
					if (scope === 'forever') {
						const hit = listForeverFacts(memoryUserKey).find((f) => f.key === key);
						return hit ? { ok: true, scope, key, value: hit.value, savedAt: new Date(hit.at).toISOString() } : { ok: true, scope, key, value: null };
					}
					const store = agentNotes.get(chatKey);
					const hit = store?.get(key);
					return hit ? { ok: true, scope, key, value: hit.value, savedAt: new Date(hit.at).toISOString() } : { ok: true, scope, key, value: null };
				}
				if (action === 'clear') {
					if (scope === 'forever') {
						const facts = forgetForeverFact(memoryUserKey, key);
						return { ok: true, scope, cleared: true, facts };
					}
					if (key) agentNotes.get(chatKey)?.delete(key);
					else agentNotes.delete(chatKey);
					return { ok: true, scope, cleared: true, notes: listAgentNotes(chatKey) };
				}
				return { ok: true, chat: listAgentNotes(chatKey), forever: listForeverFacts(memoryUserKey) };
			}
			case 'run_bot_plugin': {
				const sigKey = `${String(args.pluginFile || '').trim().toLowerCase()}::${String(args.commandName || '').trim().toLowerCase()}::${String(args.text || '').trim()}`;
				if (executedPluginRuns.has(sigKey)) {
					return {
						ok: true,
						skippedDuplicate: true,
						pluginFile: args.pluginFile,
						command: args.commandName,
						message: 'Already executed and sent to chat in this turn. Do not repeat; return final_answer now.',
					};
				}
				const res = await executeBotPlugin({
					pluginFile: args.pluginFile,
					commandName: args.commandName,
					text: args.text || '',
					m,
					ctx,
					plugins: pluginsRegistry,
				});
				if (res.ok && res.repliesSent?.length) {
					executedPluginRuns.add(sigKey);
				}
				executedActions.push({ type: 'plugin', pluginFile: res.pluginFile, command: res.command, ok: res.ok, blocked: Boolean(res.blocked) });
				if (res.repliesSent?.length) anyReplySent = true;
				return res;
			}
			case 'execute_custom_code': {
				const codeKey = `code::${String(args.code || '').trim()}`;
				if (executedPluginRuns.has(codeKey)) {
					return {
						ok: true,
						skippedDuplicate: true,
						purpose: args.purpose || '',
						message: 'This exact code already executed and replied to chat. Do not repeat; return final_answer now.',
					};
				}
				const res = await executeGeneratedCode({
					purpose: args.purpose || '',
					code: args.code || '',
					timeoutMs: args.timeoutMs,
					m,
					ctx,
				});
				if (res.ok && res.repliesSent?.length) {
					executedPluginRuns.add(codeKey);
				}
				executedActions.push({ type: 'custom_code', purpose: args.purpose || '', ok: res.ok, blocked: Boolean(res.blocked) });
				if (res.repliesSent?.length) anyReplySent = true;
				return res;
			}
			case 'web_search': {
				return await webSearch(args.query, {
					limit: args.limit,
					freshness: args.freshness,
				});
			}
			case 'web_open': {
				return await readWebPage(args.url, { maxChars: args.maxChars });
			}
			case 'create_document': {
				try {
					const doc = await createDocument({
						format: args.format || 'pdf',
						title: args.title || '',
						content: args.content || '',
						fileName: args.fileName || '',
					});
					createdDocuments.push({
						buffer: doc.buffer,
						mimetype: doc.mimetype,
						fileName: doc.fileName,
						format: doc.format,
					});
					executedActions.push({ type: 'document', format: doc.format, fileName: doc.fileName, ok: true });
					return {
						ok: true,
						fileName: doc.fileName,
						format: doc.format,
						bytes: doc.bytes,
						changedFormat: doc.switchedFrom
							? `طلب PDF لكن المحتوى عربي، فتم إنشاء Word (${doc.format}) بدلاً منه.`
							: '',
						message: `تم إنشاء ${describeCreatedDocument(doc)} وسيُرسل للشات تلقائياً بعد ردك. لا تكرر محتواه كاملاً في الرد، اكتب سطراً مختصراً فقط.`,
					};
				} catch (err) {
					executedActions.push({ type: 'document', ok: false, error: err?.message || String(err) });
					return { ok: false, error: err?.message || String(err) };
				}
			}
			case 'send_media': {
				try {
					const source = String(args.source || (args.url ? 'url' : 'attachment')).toLowerCase();
					const media =
						source === 'attachment'
							? await readAttachedMedia(m, { prefer: args.prefer })
							: await fetchRemoteMedia(args.url, { fileName: args.fileName, kind: args.kind, fetchFn: options.fetchFn || global.fetch });
					outgoingMedia.push({ ...media, caption: String(args.caption || '') });
					executedActions.push({ type: 'media', fileName: media.fileName, kind: media.kind, ok: true });
					return {
						ok: true,
						fileName: media.fileName,
						kind: media.kind,
						bytes: media.bytes,
						message: `تم تجهيز ${describeMedia(media)} وسيتبعت للشات تلقائياً بعد ردك. اكتب سطر تأكيد قصير فقط.`,
					};
				} catch (err) {
					executedActions.push({ type: 'media', ok: false, error: err?.message || String(err) });
					return { ok: false, error: err?.message || String(err) };
				}
			}
			case 'read_remote_document': {
				try {
					const media = await fetchRemoteMedia(args.url, {
						fileName: args.fileName,
						maxBytes: 24 * 1024 * 1024,
						fetchFn: options.fetchFn || global.fetch,
					});
					const extracted = extractDocumentText(media.buffer, {
						fileName: media.fileName,
						mimetype: media.mimetype,
						maxChars: Math.max(1000, Math.min(Number(args.maxChars) || 12000, 18000)),
					});
					if (!extracted?.text) {
						return {
							ok: false,
							format: extracted?.format || 'unknown',
							error: 'الملف اتنزّل لكن مفيش نص مستخرج (ممكن يكون صور ممسوحة ضوئيًا أو صيغة غير مدعومة).',
						};
					}
					return {
						ok: true,
						url: media.sourceUrl,
						fileName: media.fileName,
						format: extracted.format,
						chars: extracted.chars,
						truncated: extracted.truncated,
						text: extracted.text,
					};
				} catch (err) {
					return { ok: false, error: err?.message || String(err) };
				}
			}
			case 'schedule_task': {
				const action = String(args.action || 'add').toLowerCase();
				const chat = String(m?.chat || '');
				const sender = String(m?.sender || '');
				if (!chat || !sender) {
					return { ok: false, error: 'مش قادر أحدد المحادثة/المرسل لحفظ المهمة.' };
				}
				if (action === 'list') return { ok: true, tasks: listSchedules({ chat, sender }) };
				if (action === 'cancel') return cancelSchedule(args.id, { chat, sender });
				const res = addSchedule({
					chat,
					sender,
					message: args.message || args.text || '',
					when: args.when,
					repeatMs: args.repeatMs,
				});
				return res.ok
					? {
						...res,
						message: `تم حفظ المهمة ${res.task.id} — هتتبعت هنا في ${new Date(res.task.dueAt).toISOString()}.`,
					}
					: res;
			}
			case 'api_request': {
				if (!isOwner) {
					executedActions.push({ type: 'api_request', ok: false, blocked: 'owner' });
					return { ok: false, blocked: true, reason: 'owner', error: 'الاتصال بـ APIs محتاجة مصادقة متاح لمالك البوت فقط (isOwner).' };
				}
				if (String(args.action || 'call').toLowerCase() === 'list_env') {
					return listEnvNames({ filter: args.filter });
				}
				return await requestWithSecret({
					url: args.url,
					method: args.method,
					body: args.body,
					headers: args.headers,
					secretEnvVar: args.secretEnvVar,
					secretHeader: args.secretHeader,
					secretPrefix: args.secretPrefix,
					secretQueryParam: args.secretQueryParam,
					fetchFn: options.fetchFn || global.fetch,
				});
			}
			case 'write_bot_file': {
				if (!isOwner) {
					executedActions.push({ type: 'bot_file', filePath: args.filePath, ok: false, blocked: 'owner' });
					return { ok: false, blocked: true, reason: 'owner', error: 'تعديل أو إنشاء ملفات البوت متاح لمالكه فقط (isOwner).' };
				}
				const res = await writeBotFile({
					filePath: args.filePath,
					content: args.content,
					reload: args.reload !== false,
				});
				executedActions.push({ type: 'bot_file', filePath: args.filePath, ok: res.ok });
				return res;
			}
			default:
				return { ok: false, error: `Unknown tool: ${call?.name}` };
		}
	};

	let finalText = '';
	const explicitAiClient = options.aiClient || (typeof options.aiFactory === 'function' ? options.aiFactory() : null);

	// Wrap the Gemini/keyless loop so it can be re-invoked with a corrective nudge on refusal.
	const runAgentLoop = async (ctxMsg, { forceTool = false } = {}) => {
		if (explicitAiClient) {
			return runGeminiAgentLoop({
				ai: explicitAiClient,
				model: options.model || DEFAULT_GEMINI_MODEL,
				systemInstruction,
				contextualMessage: ctxMsg,
				priorHistory,
				maxTurns,
				dispatchToolCall,
			});
		}

		const optionalGemini = getOptionalGeminiClient();
		if (optionalGemini) {
			try {
				const out = await runGeminiAgentLoop({
					ai: optionalGemini,
					model: options.model || DEFAULT_GEMINI_MODEL,
					systemInstruction,
					contextualMessage: ctxMsg,
					priorHistory,
					maxTurns,
					dispatchToolCall,
				});
				if (out) return out;
			} catch (geminiErr) {
				console.warn('[AI-AGENT] Gemini key path failed, falling back to keyless providers:', geminiErr?.message || geminiErr);
			}
		}

		return runKeylessAgentLoop({
			systemInstruction,
			contextualMessage: ctxMsg,
			priorHistory,
			maxTurns,
			dispatchToolCall,
			providers: options.providers || KEYLESS_AI_PROVIDERS,
			fetchFn: options.fetchFn || global.fetch,
			forceTool,
			timeBudgetMs: options.timeBudgetMs || 60000,
		});
	};

	const REFUSAL_RE = /لا\s*(?:أ|ا)ستطيع|لا\s*يمكنني|لا\s*يوجد\s*أمر|غير\s* قادر|عذرا|حدث\s*خطأ|تعذّر|تعذر|حاول\s*مرة|not\s+able|unable|cannot|can't|i'?m\s+sorry|no\s+command|failed|try\s+again/i;
	const isRefusal = (txt) => !txt || REFUSAL_RE.test(txt);
	const anyActionOk = () => executedActions.some((a) => a.ok);

	finalText = await runAgentLoop(contextualMessage);

	const isCompoundRequest = /\s+(?:و|ثم|مع|كمان|وبعدين|and|then|plus)\s+|[,+&]/i.test(userPrompt) || /(?:جروب|مجموعة).*(?:لينك|رابط)|(?:طقس|جو).*(?:ساعة|وقت|أخبار|اخبار)/i.test(userPrompt);

	// Fallback 1: deterministic Arabic/English intent → existing runnable plugin.
	// Only triggers for single-intent requests when the model refused/failed and nothing was actually executed.
	if (isRefusal(finalText) && !anyActionOk() && !isCompoundRequest) {
		const resolved = resolveDeterministicPluginAction(userPrompt, { plugins: pluginsRegistry, m, ctx });
		if (resolved) {
			const res = await executeBotPlugin({
				pluginFile: resolved.pluginFile,
				commandName: resolved.commandName,
				text: '',
				m,
				ctx,
				plugins: pluginsRegistry,
			});
			executedActions.push({ type: 'plugin', pluginFile: res.pluginFile, command: res.command, ok: res.ok, blocked: Boolean(res.blocked), via: `deterministic:${resolved.via}` });
			if (res.repliesSent?.length) anyReplySent = true;
			if (res.ok) {
				finalText = res.repliesSent?.length ? '✅ تم تنفيذ المطلوب.' : '✅ تم.';
			} else if (res.blocked) {
				finalText = `⚠️ ${res.error}`;
			}
		}
	}

	// Fallback 2: corrective LLM pass that FORCES a tool call (tool_choice: required for
	// native providers, strict ReAct prompt for others) so the model actually runs
	// execute_custom_code / run_bot_plugin instead of refusing. Tries up to twice.
	if (isRefusal(finalText) && !anyActionOk() && options.allowRefusalRetry !== false) {
		const corrective = `${contextualMessage}\n\nSYSTEM OVERRIDE: Your previous reply refused or gave up. That is NOT acceptable. You MUST now call a tool to actually DO the task — use run_bot_plugin if a plugin fits, otherwise use execute_custom_code to write and run temporary code (e.g. fetch weather, download media, compute). Do not apologize; act.`;
		for (let attempt = 0; attempt < 2 && isRefusal(finalText) && !anyActionOk(); attempt++) {
			const retryText = await runAgentLoop(corrective, { forceTool: true });
			if (retryText && !isRefusal(retryText)) finalText = retryText;
			else if (anyActionOk()) finalText = '';
		}
		if (anyActionOk() && isRefusal(finalText)) finalText = '';
	}

	// If an action already succeeded, never emit a contradictory refusal on top of it.
	// When the action already replied to the chat, stay silent; otherwise send a short confirmation.
	const succeeded = anyActionOk();
	if (succeeded && isRefusal(finalText)) {
		finalText = anyReplySent ? '' : '✅ تم تنفيذ المطلوب.';
	}

	if (!finalText && !succeeded) {
		finalText = '⚠️ تعذر إكمال الطلب، حاول صياغة الطلب بشكل أوضح.';
	}

	const formattedText = formatAgentReply(finalText);
	const updatedMemory = [
		...priorHistory,
		{ role: 'user', text: mediaAnalysis ? `${userPrompt}\n[${mediaAnalysis.slice(0, 600)}]` : userPrompt },
		{ role: 'model', text: formattedText },
	].slice(-CHAT_MEMORY_MAX_TURNS * 2);
	chatAgentHistory.set(chatKey, updatedMemory);
	chatMemoryTouched.set(chatKey, Date.now());

	return {
		text: formattedText,
		actions: executedActions,
		documents: createdDocuments,
		media: outgoingMedia,
	};
}

export function clearAiAgentMemory(chatId, senderId) {
	if (!chatId && !senderId) {
		chatAgentHistory.clear();
		chatMemoryTouched.clear();
		agentNotes.clear();
		return;
	}
	const key = `${chatId || 'default'}::${senderId || 'anon'}`;
	chatAgentHistory.delete(key);
	chatMemoryTouched.delete(key);
	agentNotes.delete(key);
}
