/**
 * publicTools.js — the free tools offered to every visitor of the portal
 * =====================================================================
 * Video search, image search, document reading and document authoring, all
 * without an API key. Downloads themselves reuse lib/panelDownloads.js so there
 * is a single job queue, one code path and the same low-memory streaming.
 *
 * Everything here is reachable by anonymous visitors, so each entry point is
 * rate limited per IP and every outbound fetch goes through the SSRF guards in
 * lib/webTools.js.
 */
import { spawn } from 'node:child_process';
import { createDocument, documentMimetype, extractDocumentText, normalizeDocumentFormat, sanitizeDocumentName, MAX_DOCUMENT_BYTES } from './aiDocuments.js';
import { IMAGE_SOURCES, searchImages } from './imageSearch.js';
import { resolveYtDlp } from './panelDownloads.js';
import { safeFetch } from './webTools.js';
import { generateAiImage } from './aiMedia.js';

const VIDEO_SEARCH_TIMEOUT_MS = 45_000;
const MAX_DOCUMENT_URL_BYTES = Math.min(MAX_DOCUMENT_BYTES, 20 * 1024 * 1024);

/* ============================== rate limits ============================== */

const buckets = new Map();

/**
 * Fixed-window limiter: `limit` calls per `windowMs` for one key.
 * @returns {{ok: boolean, retryAfterSec?: number}}
 */
export function rateLimit(key, limit, windowMs) {
	const now = Date.now();
	const entry = buckets.get(key);
	if (!entry || now - entry.start >= windowMs) {
		buckets.set(key, { start: now, count: 1 });
		if (buckets.size > 2000) {
			for (const [oldKey, value] of buckets) {
				if (now - value.start > windowMs) buckets.delete(oldKey);
			}
		}
		return { ok: true };
	}
	if (entry.count >= limit) {
		return { ok: false, retryAfterSec: Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000)) };
	}
	entry.count += 1;
	return { ok: true };
}

/* ============================== video search ============================== */

function runJson(args, timeoutMs) {
	return new Promise((resolve, reject) => {
		const child = spawn(args[0], args.slice(1), { windowsHide: true });
		let out = '';
		let err = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try { child.kill('SIGKILL'); } catch {}
			reject(new Error('انتهت مهلة البحث.'));
		}, timeoutMs);
		child.stdout.on('data', (chunk) => {
			out += chunk;
			if (out.length > 24 * 1024 * 1024) {
				try { child.kill('SIGKILL'); } catch {}
			}
		});
		child.stderr.on('data', (chunk) => {
			err = (err + chunk).slice(-2000);
		});
		child.on('error', (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0 && out.trim()) {
				try {
					return resolve(JSON.parse(out));
				} catch {
					return reject(new Error('تعذّرت قراءة نتائج البحث.'));
				}
			}
			const last = err.split(/\r?\n/).filter(Boolean).pop() || `codes ${code}`;
			reject(new Error(String(last).replace(/^ERROR:\s*/i, '').slice(0, 200)));
		});
	});
}

function humanDuration(seconds) {
	const total = Math.round(Number(seconds) || 0);
	if (!total) return '';
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

/** Search videos/songs anywhere yt-dlp can read metadata from (YouTube, SoundCloud...). */
export async function searchVideos(query, { limit = 8 } = {}) {
	const clean = String(query || '').trim();
	if (!clean) throw new Error('اكتب كلمة البحث.');
	if (clean.length > 120) throw new Error('كلمة البحث طويلة جدًا.');

	const runner = resolveYtDlp({ refresh: true });
	if (!runner) {
		const err = new Error('محرّك البحث (yt-dlp) غير مثبّت على هذا الخادم.');
		err.code = 'YTDLP_MISSING';
		throw err;
	}

	const count = Math.max(1, Math.min(12, Number(limit) || 8));
	const url = `ytsearch${count}:${clean}`;
	let info;
	try {
		info = await runJson([runner.bin, ...runner.prefix, '--flat-playlist', '--no-warnings', '--no-progress', '-J', url], VIDEO_SEARCH_TIMEOUT_MS);
	} catch (err) {
		throw new Error(String(err?.message || err).slice(0, 200));
	}

	const entries = Array.isArray(info?.entries) ? info.entries.filter(Boolean) : Array.isArray(info?.formats) ? [info] : [];
	const items = entries
		.map((entry) => {
			const id = String(entry.id || '');
			const thumb = entry.thumbnail
				|| entry.thumbnails?.[entry.thumbnails.length - 1]?.url
				|| (entry.thumbnails?.[0]?.url)
				|| (id.startsWith('http') ? '' : '');
			const webpage = entry.webpage_url || entry.url || (entry.ie_key === 'Youtube' && id ? `https://www.youtube.com/watch?v=${id}` : '');
			return {
				id,
				title: String(entry.title || entry.fulltitle || 'بدون عنوان').slice(0, 160),
				url: pageUrl(webpage, id),
				thumbnail: typeof thumb === 'string' ? thumb : '',
				duration: humanDuration(entry.duration),
				durationSeconds: Number(entry.duration) || 0,
				channel: String(entry.uploader || entry.channel || entry.artist || '').slice(0, 80),
				kind: entry.vcodec === 'none' ? 'audio' : 'video',
			};
		})
		.filter((item) => item.title);

	return { ok: true, query: clean, count: items.length, items };
}

function pageUrl(value, id) {
	const text = String(value || '');
	if (/^https?:\/\//i.test(text)) return text;
	if (/^[A-Za-z0-9_-]{11}$/.test(id)) return `https://www.youtube.com/watch?v=${id}`;
	return '';
}

/* ============================== image search ============================== */

/** Sources exposed in the public tools page (general/aesthetic, no adult ids). */
const PUBLIC_IMAGE_SOURCES = [
	'bing', 'ddg', 'pinterest', 'yandex', 'openverse', 'wikimedia',
	'wikipedia', 'flickr', 'nasa', 'artic', 'cleveland', 'wallhaven', 'artstation',
];

export function listImageSources() {
	return PUBLIC_IMAGE_SOURCES
		.filter((id) => IMAGE_SOURCES[id])
		.map((id) => ({ id, label: IMAGE_SOURCES[id].arLabel || IMAGE_SOURCES[id].label }));
}

function toPublicImage(image) {
	return {
		url: image.url,
		thumbnail: image.thumbnail || image.url,
		title: String(image.title || '').slice(0, 120),
		source: image.source || '',
		page: image.page || '',
	};
}

/**
 * Image search for visitors. Honours the requested count, an optional list of
 * sources (merged and de-duplicated) and a safe-search flag. Safe search is
 * enforced by the HTTP layer for anonymous visitors.
 */
export async function searchImagesPublic(query, { count = 12, safeSearch = true, sources = [] } = {}) {
	const target = Math.max(1, Math.min(24, Number(count) || 12));
	const safe = safeSearch !== false;
	const wanted = Array.isArray(sources)
		? sources.map((id) => String(id).trim().toLowerCase()).filter((id) => IMAGE_SOURCES[id]).slice(0, 6)
		: [];

	if (!wanted.length) {
		const result = await searchImages({ query, count: target, validateImages: false, safeSearch: safe });
		return {
			ok: true,
			query: result.query,
			count: result.images.length,
			images: result.images.map(toPublicImage),
			sources: result.usedSources,
			requestedSources: [],
		};
	}

	const perSource = Math.max(2, Math.ceil(target / wanted.length) + 2);
	const settled = await Promise.allSettled(
		wanted.map((id) => searchImages({ query, source: id, count: perSource, validateImages: false, safeSearch: safe })),
	);

	const seen = new Set();
	const images = [];
	const usedSources = new Set();
	for (const entry of settled) {
		if (entry.status !== 'fulfilled') continue;
		for (const source of entry.value.usedSources || []) usedSources.add(source);
		for (const image of entry.value.images || []) {
			if (!image?.url || seen.has(image.url)) continue;
			seen.add(image.url);
			images.push(toPublicImage(image));
			if (images.length >= target) break;
		}
		if (images.length >= target) break;
	}

	if (!images.length) {
		const errors = settled.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason?.message).filter(Boolean);
		throw new Error(errors[0] || 'مافيش نتائج من المصادر المختارة، جرّب مصادر تانية.');
	}

	return {
		ok: true,
		query: String(query || '').trim(),
		count: images.length,
		images,
		sources: [...usedSources],
		requestedSources: wanted,
	};
}

/* ============================== image generation ============================== */

export const IMAGE_ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4'];

export const IMAGE_GEN_MODELS = [
	{ id: 'auto', label: 'تلقائي — أسرع مزوّد متاح' },
	{ id: 'flux', label: 'FLUX — جودة أعلى (أبطأ)' },
	{ id: 'zimage', label: 'Z-Image Turbo — سريع' },
	{ id: 'horde', label: 'AI Horde — بدون أي مفاتيح' },
];

/**
 * Text-to-image for visitors. Uses the same keyless provider chain as the bot
 * (Pollinations, HF spaces, AI Horde) and returns raw image bytes.
 */
export async function generateImagePublic(prompt, { aspect = '1:1', model = 'auto' } = {}) {
	const clean = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 400);
	if (clean.length < 3) throw new Error('اكتب وصفاً أطول للصورة (3 أحرف على الأقل).');
	const wantedAspect = IMAGE_ASPECTS.includes(String(aspect)) ? String(aspect) : '1:1';
	const wantedModel = IMAGE_GEN_MODELS.some((entry) => entry.id === model) ? model : 'auto';
	const result = await generateAiImage({ prompt: clean, aspect: wantedAspect, model: wantedModel });
	if (!result?.buffer?.length) throw new Error('المزوّد رجّع صورة فارغة، جرّب تاني.');
	return {
		buffer: result.buffer,
		mimetype: result.mimetype || 'image/png',
		provider: String(result.provider || ''),
		aspect: wantedAspect,
		prompt: clean,
	};
}

/* ============================== documents ============================== */

/** Read a public document link and return its extracted text. */
export async function readDocumentFromUrl(rawUrl) {
	const { response } = await safeFetch(rawUrl, { maxRedirects: 4 });
	if (!response?.ok) throw new Error(`تعذّر تنزيل الملف (HTTP ${response?.status || '?'}).`);
	const declared = Number(response.headers.get('content-length') || 0);
	if (declared && declared > MAX_DOCUMENT_URL_BYTES) {
		throw new Error('الملف أكبر من الحد المسموح (20 ميجابايت).');
	}
	const buffer = Buffer.from(await response.arrayBuffer());
	if (!buffer.length) throw new Error('الملف فاضي.');
	if (buffer.length > MAX_DOCUMENT_URL_BYTES) throw new Error('الملف أكبر من الحد المسموح (20 ميجابايت).');

	const urlPath = (() => {
		try {
			return decodeURIComponent(new URL(String(rawUrl)).pathname.split('/').pop() || '');
		} catch {
			return '';
		}
	})();
	const extracted = extractDocumentText(buffer, {
		fileName: urlPath,
		mimetype: String(response.headers.get('content-type') || '').split(';')[0],
		maxChars: 20000,
	});
	if (!extracted.text) {
		throw new Error(extracted.note || 'لا يوجد نص قابل للقراءة في هذا الملف (ممكن يكون صور ممسوحة ضوئيًا).');
	}
	return {
		ok: true,
		format: extracted.format,
		chars: extracted.chars,
		truncated: extracted.truncated,
		fileName: urlPath || 'document',
		text: extracted.text,
	};
}

/** Build a real document file visitors can download. */
export async function makePublicDocument({ format, title, content, fileName } = {}) {
	const cleanContent = String(content || '').trim();
	if (cleanContent.length < 2) throw new Error('اكتب محتوى المستند أولًا.');
	if (cleanContent.length > 80000) throw new Error('المحتوى أكبر من الحد المسموح (80 ألف حرف).');
	const fmt = normalizeDocumentFormat(format, 'txt');
	const doc = await createDocument({
		format: fmt,
		title: String(title || '').slice(0, 160),
		content: cleanContent,
		fileName: sanitizeDocumentName(fileName || title || 'document', docFormat(fmt)),
	});
	return {
		ok: true,
		buffer: doc.buffer,
		fileName: doc.fileName,
		mimetype: doc.mimetype || documentMimetype(fmt),
		format: doc.format || fmt,
		bytes: doc.buffer.length,
	};
}

function docFormat(value) {
	return normalizeDocumentFormat(value, 'txt');
}
