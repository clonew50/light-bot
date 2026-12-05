/**
 * aiOwnerTools.js — owner-only powers for the AI agent
 * ---------------------------------------------------
 * 1) writeBotFile(): create/update a real source file inside plugins/ or lib/,
 *    syntax-checked, backed up and hot-reloaded (this is how the agent adds a
 *    brand-new command to the bot).
 * 2) requestWithSecret(): call a private/authenticated API using a credential
 *    that lives in the bot's server environment (by NAME only — the value is
 *    never returned to the model or the chat).
 * 3) listEnvNames(): show which credential names are available, never values.
 *
 * Everything here is gated by the caller (ctx.isOwner) in lib/aiAgent.js.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import syntaxerror from 'syntax-error';
import { safeFetch, inspectPublicUrl } from './webTools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const WORKSPACE_ROOT = path.resolve(__dirname, '..');
export const BACKUP_DIR = path.join(WORKSPACE_ROOT, 'data', 'ai-backups');
export const MAX_WRITE_BYTES = 400 * 1024;

const WRITABLE_RE = /^(plugins|lib)\/([a-z0-9][a-z0-9._-]*)\.js$/i;
const PROTECTED_NAME_RE = /(^|\/)(\.env|creds\.json|cookies?[^/]*\.txt|panel-config\.json|package(-lock)?\.json)/i;
const PROTECTED_WORD_RE = /(cookie|creds|\.env|session|panel-config)/i;

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
// Headers a caller may never forge: they change who the request reaches or how it is framed.
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'expect', 'te', 'trailer', 'proxy-authorization']);
const HEADER_NAME_RE = /^[a-z0-9][a-z0-9!#$%&'*+.^_`|~-]{0,63}$/i;

/** Keep only simple, well-formed headers; drop anything that could rewrite the request. */
function sanitizeHeaders(input = {}) {
	const out = {};
	for (const [rawName, rawValue] of Object.entries(input || {})) {
		const name = String(rawName || '').trim();
		if (!HEADER_NAME_RE.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) continue;
		const value = String(rawValue ?? '');
		if (/[\r\n\0]/.test(value)) continue;
		out[name] = value.slice(0, 2000);
	}
	return out;
}

/** Validate a path the owner asked the agent to write. Returns null when unsafe. */
export function resolveWritableBotFile(filePath = '') {
	const cleaned = String(filePath || '')
		.trim()
		.replace(/\\/g, '/')
		.replace(/^\.?\//, '');
	if (!cleaned || cleaned.includes('\0')) return null;
	if (cleaned.includes('..')) return null;
	if (PROTECTED_NAME_RE.test(cleaned) || PROTECTED_WORD_RE.test(cleaned)) return null;

	const match = cleaned.match(WRITABLE_RE);
	if (!match) return null;

	const absPath = path.resolve(WORKSPACE_ROOT, cleaned);
	const rel = path.relative(WORKSPACE_ROOT, absPath).replace(/\\/g, '/');
	if (rel !== cleaned || path.isAbsolute(rel) || rel.startsWith('..')) return null;

	return { absPath, relPath: rel, fileName: match[2] + '.js', folder: match[1] };
}

function backupExisting(absPath, relPath) {
	try {
		if (!fs.existsSync(absPath)) return '';
		fs.mkdirSync(BACKUP_DIR, { recursive: true });
		const stamp = new Date().toISOString().replace(/[:.]/g, '-');
		const safeName = relPath.replace(/[\\/]/g, '_');
		const target = path.join(BACKUP_DIR, `${stamp}-${safeName}.bak`);
		fs.copyFileSync(absPath, target);
		return path.relative(WORKSPACE_ROOT, target).replace(/\\/g, '/');
	} catch {
		return '';
	}
}

/**
 * Create or update a bot source file (plugins/*.js or lib/*.js).
 * Returns { ok, filePath, bytes, created, backup, reloaded, syntaxError }.
 */
export async function writeBotFile({ filePath = '', content = '', reload = true } = {}) {
	const target = resolveWritableBotFile(filePath);
	if (!target) {
		return {
			ok: false,
			error: 'المسار غير مسموح. الكتابة مسموحة لملفات *.js داخل plugins/ أو lib/ فقط (بدون مجلدات فرعية أو أسماء حساسة مثل cookies/session/.env).',
		};
	}

	const body = String(content ?? '');
	if (!body.trim()) return { ok: false, filePath: target.relPath, error: 'المحتوى فاضي — اكتب الكود الكامل للملف.' };
	if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BYTES) {
		return { ok: false, filePath: target.relPath, error: `الملف أكبر من ${Math.round(MAX_WRITE_BYTES / 1024)} كيلوبايت.` };
	}

	const syntaxErr = syntaxerror(body, target.relPath, {
		sourceType: 'module',
		allowAwaitOutsideFunction: true,
	});
	if (syntaxErr) {
		return {
			ok: false,
			filePath: target.relPath,
			syntaxError: String(syntaxErr.message || syntaxErr),
			error: `فيه خطأ في الصياغة (SyntaxError) ولم يتم حفظ الملف: ${syntaxErr.message || syntaxErr}`,
		};
	}

	const existed = fs.existsSync(target.absPath);
	const backup = backupExisting(target.absPath, target.relPath);

	try {
		fs.mkdirSync(path.dirname(target.absPath), { recursive: true });
		const tmp = `${target.absPath}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, body);
		fs.renameSync(tmp, target.absPath);
	} catch (err) {
		return { ok: false, filePath: target.relPath, error: `تعذّر حفظ الملف: ${err?.message || err}` };
	}

	let reloaded = false;
	let reloadError = '';
	if (reload && target.folder === 'plugins' && typeof global.reload === 'function') {
		try {
			await global.reload(null, target.fileName);
			reloaded = Boolean(global.plugins?.[target.fileName]);
			if (!reloaded) reloadError = 'الملف اتحفظ لكن البوت لم يسجّل البلجن (راجع السجلات).';
		} catch (err) {
			reloadError = err?.message || String(err);
		}
	}

	return {
		ok: true,
		filePath: target.relPath,
		bytes: Buffer.byteLength(body, 'utf8'),
		created: !existed,
		backup,
		reloaded,
		reloadError,
		message: existed
			? `تم تحديث ${target.relPath}${reloaded ? ' وإعادة تحميله في البوت' : ''}.`
			: `تم إنشاء ${target.relPath}${reloaded ? ' وتحويله لبلجن محمّل جاهز للاستخدام' : ''}.`,
	};
}

/** Names only — never values — of environment variables that could hold API credentials. */
export function listEnvNames({ filter = '', max = 40 } = {}) {
	const needle = String(filter || '').toLowerCase();
	const entries = Object.entries(process.env)
		.filter(([_name, value]) => typeof value === 'string' && value)
		.map(([name]) => name)
		.filter((name) => !/(^|_)(PATH|HOME|PWD|SHELL|TERM|LANG|HOSTNAME|USER|SHLVL|OLDPWD|_)$/i.test(name))
		.filter((name) => (needle ? name.toLowerCase().includes(needle) : true))
		.sort((a, b) => a.localeCompare(b))
		.slice(0, Math.max(1, Math.min(Number(max) || 40, 80)));

	return {
		ok: true,
		count: entries.length,
		names: entries,
		note: 'أسماء فقط — القيم لا تظهر أبداً. استخدم writeBotFile لو محتاج تقرأ متغير داخل كود البوت.',
	};
}

/**
 * Call an API that needs authentication, using a secret from the server env.
 * The credential value is attached server-side and never returned.
 */
export async function requestWithSecret({
	url = '',
	method = 'GET',
	body = '',
	headers = '',
	secretEnvVar = '',
	secretHeader = 'Authorization',
	secretPrefix = 'Bearer ',
	secretQueryParam = '',
	timeoutMs = 20000,
	maxChars = 6000,
	fetchFn = global.fetch,
} = {}) {
	const verb = String(method || 'GET').toUpperCase();
	if (!ALLOWED_METHODS.has(verb)) return { ok: false, error: `METHOD ${verb} غير مدعوم.` };

	let parsedHeaders = {};
	if (headers) {
		if (typeof headers === 'object') parsedHeaders = headers;
		else {
			try {
				const parsed = JSON.parse(String(headers));
				if (parsed && typeof parsed === 'object') parsedHeaders = parsed;
				else return { ok: false, error: 'الـ headers لازم تكون JSON object صالح.' };
			} catch {
				return { ok: false, error: 'الـ headers لازم تكون JSON object صالح.' };
			}
		}
	}
	const outHeaders = sanitizeHeaders(parsedHeaders);

	let finalUrl = '';
	const envName = String(secretEnvVar || '').trim();
	let credentialUsed = '';
	if (envName) {
		const secret = String(process.env[envName] || '');
		if (!secret) {
			return {
				ok: false,
				missingSecret: envName,
				error: `المتغير ${envName} غير موجود في بيئة السيرفر. المالك لازم يضيفه في إعدادات البيئة (Secret) وبعدها أعيد المحاولة.`,
			};
		}
		credentialUsed = envName;
		if (secretQueryParam) {
			const inspected = inspectPublicUrl(url);
			if (!inspected.ok) return { ok: false, error: inspected.error };
			const u = new URL(inspected.url);
			u.searchParams.set(String(secretQueryParam), secret);
			finalUrl = u.toString();
		} else {
			const headerName = String(secretHeader || 'Authorization').trim();
			if (!HEADER_NAME_RE.test(headerName) || FORBIDDEN_HEADERS.has(headerName.toLowerCase())) {
				return { ok: false, error: `اسم الهيدر "${headerName}" غير مسموح.` };
			}
			outHeaders[headerName] = `${secretPrefix || ''}${secret}`;
		}
	}

	if (!finalUrl) {
		const inspected = inspectPublicUrl(url);
		if (!inspected.ok) return { ok: false, error: inspected.error };
		finalUrl = inspected.url;
	}

	const hasBody = body !== '' && body != null && verb !== 'GET' && verb !== 'HEAD';
	if (hasBody && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'content-type')) {
		const looksJson = /^\s*[{[]/.test(String(body));
		outHeaders['Content-Type'] = looksJson ? 'application/json' : 'text/plain; charset=utf-8';
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), Math.max(2000, Math.min(Number(timeoutMs) || 20000, 60000)));
	if (timer.unref) timer.unref();

	try {
		// safeFetch validates the URL and every redirect hop (no SSRF into the LAN).
		const out = await safeFetch(finalUrl, {
			fetchFn,
			method: verb,
			headers: outHeaders,
			body: hasBody ? String(body).slice(0, 512 * 1024) : undefined,
			signal: controller.signal,
		});
		const res = out.response;
		const raw = await res.text();
		const limit = Math.max(500, Math.min(Number(maxChars) || 6000, 20000));
		const contentType = String(res.headers?.get?.('content-type') || '').split(';')[0];
		let parsed = null;
		if (/json/i.test(contentType) || /^\s*[{[]/.test(raw)) {
			try {
				parsed = JSON.parse(raw);
			} catch {
				parsed = null;
			}
		}
		return {
			ok: res.ok,
			status: res.status,
			contentType,
			authVia: credentialUsed,
			body: parsed ? JSON.stringify(parsed).slice(0, limit) : raw.slice(0, limit),
			truncated: raw.length > limit,
		};
	} catch (err) {
		return { ok: false, error: `فشل الطلب: ${err?.message || err}` };
	} finally {
		clearTimeout(timer);
	}
}
