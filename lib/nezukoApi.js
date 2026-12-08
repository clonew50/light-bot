/**
 * nezukoApi.js — every endpoint of the Nezuko API directory (72 tools)
 * =====================================================================
 * The catalog (name / path / category / params) is generated once from the
 * provider's own `/api/list` and shipped as lib/nezukoCatalog.json, so the bot
 * keeps working offline-ish and never guesses a path.
 *
 * One entry point, `callApi(name, params)`, builds the request (query string for
 * GET, JSON or multipart for POST), enforces required params, caps size and time,
 * and turns the answer into something both the panel and the bot can render:
 * JSON, plain text, or a cached media file.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeFetch } from './webTools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CATALOG_FILE = path.join(__dirname, 'nezukoCatalog.json');
const CACHE_DIR = path.join(ROOT, 'data', 'tmp', 'panel-api');

const CALL_TIMEOUT_MS = Math.max(5_000, Number(process.env.PANEL_API_TIMEOUT_MS) || 60_000);
const UPLOAD_TIMEOUT_MS = Math.max(5_000, Number(process.env.PANEL_API_TIMEOUT_MS) || 45_000);
const MAX_RESPONSE_BYTES = Math.max(1, Number(process.env.PANEL_API_MAX_MB) || 24) * 1024 * 1024;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MEDIA_TTL_MS = 15 * 60_000;

/** File params: the panel and the bot both pass a public image URL. */
const FILE_PARAMS = new Set(['file', 'image', 'img', 'photo', 'url_file']);

let catalogCache = null;

export function apiBase() {
	return String(process.env.PANEL_REMOTE_BASE || 'https://api.nezuko-wa.web.id').trim().replace(/\/+$/, '');
}

function loadCatalog() {
	if (catalogCache) return catalogCache;
	try {
		catalogCache = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));
	} catch {
		catalogCache = [];
	}
	return catalogCache;
}

export const API_CATEGORIES = {
	ai: 'ذكاء اصطناعي',
	aiimg: 'توليد صور',
	anime: 'أنمي ومانجا',
	download: 'تحميل',
	fun: 'ترفيه',
	games: 'ألعاب',
	info: 'معلومات',
	random: 'عشوائي',
	search: 'بحث',
	stalker: 'حسابات',
	text: 'نصوص',
	tools: 'أدوات',
};

/** Catalog entries, optionally filtered by free text and/or category. */
export function listApis({ q, category } = {}) {
	const needle = String(q || '').trim().toLowerCase();
	const cat = String(category || '').trim().toLowerCase();
	return loadCatalog()
		.filter((item) => !cat || item.category === cat)
		.filter((item) => !needle || `${item.name} ${item.description} ${item.path}`.toLowerCase().includes(needle))
		.map((item) => ({
			name: item.name,
			path: item.path,
			category: item.category,
			method: item.method,
			description: item.description,
			params: item.params,
			provider: item.base ? new URL(item.base).host : new URL(apiBase()).host,
		}));
}

export function findApi(name) {
	const wanted = String(name || '').trim().toLowerCase();
	if (!wanted) return null;
	const catalog = loadCatalog();
	return catalog.find((item) => item.name.toLowerCase() === wanted)
		|| catalog.find((item) => item.path.toLowerCase() === wanted)
		|| catalog.find((item) => item.name.toLowerCase().replace(/[^a-z0-9]/g, '') === wanted.replace(/[^a-z0-9]/g, ''))
		|| null;
}

function truthy(value) {
	return value === true || value === 'true' || value === '1' || value === 'on';
}

function cleanParams(def, params) {
	const input = params && typeof params === 'object' ? params : {};
	const picked = {};
	for (const param of def.params || []) {
		const raw = input[param.name];
		if (raw === undefined || raw === null || String(raw).trim() === '') continue;
		picked[param.name] = param.type === 'boolean' ? (truthy(raw) ? 'true' : 'false') : String(raw).trim();
	}
	const missing = (def.params || []).filter((param) => param.required && !picked[param.name]).map((param) => param.name);
	if (missing.length) throw new Error(`محتاج القيم دي: ${missing.join(', ')}`);
	return picked;
}

async function withTimeout(ms, run) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), ms);
	try {
		return await run(controller.signal);
	} catch (err) {
		if (err?.name === 'AbortError') throw new Error('الطلب أخد وقت أطول من المسموح.');
		throw err;
	} finally {
		clearTimeout(timer);
	}
}

/** Download a public image so it can be re-uploaded to a multipart endpoint. */
async function fetchUpload(url) {
	const { response } = await withTimeout(UPLOAD_TIMEOUT_MS, (signal) => safeFetch(url, { signal }));
	if (!response.ok) throw new Error(`تعذّر تنزيل الصورة المطلوب رفعها (HTTP ${response.status}).`);
	const type = String(response.headers.get('content-type') || 'application/octet-stream').split(';')[0];
	const buffer = Buffer.from(await response.arrayBuffer());
	if (buffer.length > MAX_UPLOAD_BYTES) throw new Error('الصورة أكبر من 8MB.');
	const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : type.includes('gif') ? 'gif' : 'jpg';
	return { buffer, type, name: `upload-${Date.now()}.${ext}` };
}

function mediaExtension(type) {
	if (type.includes('png')) return 'png';
	if (type.includes('webp')) return 'webp';
	if (type.includes('gif')) return 'gif';
	if (type.includes('jpeg') || type.includes('jpg')) return 'jpg';
	if (type.includes('mp4')) return 'mp4';
	if (type.includes('mpeg')) return 'mp3';
	if (type.includes('ogg')) return 'ogg';
	if (type.includes('wav')) return 'wav';
	if (type.includes('pdf')) return 'pdf';
	return 'bin';
}

function sweepMedia() {
	let entries = [];
	try { entries = fs.readdirSync(CACHE_DIR); } catch { return; }
	const now = Date.now();
	for (const name of entries) {
		const full = path.join(CACHE_DIR, name);
		try {
			if (now - fs.statSync(full).mtimeMs > MEDIA_TTL_MS) fs.rmSync(full, { force: true });
		} catch {}
	}
}

export function readCachedMedia(id) {
	const clean = String(id || '').replace(/[^a-z0-9.]/gi, '');
	if (!clean) return null;
	const file = path.join(CACHE_DIR, clean);
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile() || Date.now() - stat.mtimeMs > MEDIA_TTL_MS) return null;
		return { file, size: stat.size };
	} catch {
		return null;
	}
}

/**
 * Call one catalog endpoint. Returns
 * { ok, status, kind: 'json'|'text'|'media', data, text, mediaUrl, contentType }.
 */
export async function callApi(name, params) {
	const def = findApi(name);
	if (!def) throw new Error(`مفيش أداة بالاسم «${name}». اكتب .api list لعرض المتاح.`);
	const values = cleanParams(def, params);

	// Entries may name their own provider host (one catalog, several providers).
	const url = new URL(String(def.base || apiBase()).replace(/\/+$/, '') + def.path);
	for (const [key, value] of Object.entries(def.fixedQuery || {})) url.searchParams.set(key, String(value));
	const fileValues = {};
	for (const [key, value] of Object.entries(values)) {
		if (FILE_PARAMS.has(key) && /^https?:\/\//i.test(value)) fileValues[key] = value;
	}

	let init = { method: def.method, headers: { Accept: 'application/json, */*' } };
	if (def.method === 'POST') {
		const form = Object.keys(fileValues).length > 0;
		if (form) {
			const body = new FormData();
			for (const [key, value] of Object.entries(values)) {
				if (fileValues[key]) {
					const upload = await fetchUpload(value);
					body.append(key, new Blob([upload.buffer], { type: upload.type }), upload.name);
				} else {
					body.append(key, value);
				}
			}
			init.body = body;
		} else {
			init.headers['Content-Type'] = 'application/json';
			init.body = JSON.stringify(values);
		}
	} else {
		for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
	}

	// Some provider endpoints answer slowly by design; the entry can ask for more time.
	const timeoutMs = Math.max(CALL_TIMEOUT_MS, Number(def.timeoutMs) || 0);
	const { response } = await withTimeout(timeoutMs, (signal) => safeFetch(url.href, { ...init, signal }));
	const type = String(response.headers.get('content-type') || '').toLowerCase();
	const length = Number(response.headers.get('content-length')) || 0;
	if (length > MAX_RESPONSE_BYTES) throw new Error('رد الأداة أكبر من الحد المسموح.');

	if (type.includes('application/json') || type.includes('+json')) {
		const text = await response.text();
		let data = null;
		try { data = JSON.parse(text); } catch { data = null; }
		return {
			ok: response.ok && data?.success !== false,
			status: response.status,
			kind: 'json',
			data,
			text: text.slice(0, 200_000),
		};
	}

	if (type.startsWith('text/') || type.includes('xml')) {
		const text = await response.text();
		return { ok: response.ok, status: response.status, kind: 'text', text: text.slice(0, 200_000) };
	}

	// Binary answer (image/audio/pdf): cache it and let the panel/bot stream it.
	const buffer = Buffer.from(await response.arrayBuffer());
	if (buffer.length > MAX_RESPONSE_BYTES) throw new Error('رد الأداة أكبر من الحد المسموح.');
	fs.mkdirSync(CACHE_DIR, { recursive: true });
	sweepMedia();
	const id = `${crypto.randomBytes(8).toString('hex')}.${mediaExtension(type)}`;
	const file = path.join(CACHE_DIR, id);
	fs.writeFileSync(file, buffer);
	return {
		ok: response.ok,
		status: response.status,
		kind: 'media',
		contentType: type.split(';')[0] || 'application/octet-stream',
		mediaUrl: `/api/apis/media?id=${id}`,
		file,
		size: buffer.length,
	};
}

/** Fill positional arguments (bot): ".api weather Cairo" → { city: 'Cairo' }. */
export function paramsFromArgs(def, args = []) {
	const named = {};
	const positional = [];
	for (const arg of args) {
		const match = /^([a-zA-Z_][\w]*)=(.*)$/.exec(String(arg));
		if (match) named[match[1]] = match[2];
		else positional.push(String(arg));
	}
	const defs = def.params || [];
	let index = 0;
	for (const value of positional) {
		const target = defs[index];
		if (!target) break;
		if (named[target.name] === undefined) named[target.name] = value;
		index += 1;
	}
	return named;
}

/** One-line summary of a result, used by the bot. */
export function resultText(result, limit = 3500) {
	if (!result) return 'مفيش نتيجة.';
	if (result.kind === 'media') return `${result.mediaUrl || ''}`.trim();
	if (result.kind === 'json' && result.data) {
		const json = JSON.stringify(result.data, null, 1);
		return json.length > limit ? `${json.slice(0, limit)}\n…` : json;
	}
	const text = String(result.text || '');
	return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
}
