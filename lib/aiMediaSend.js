/**
 * aiMediaSend.js — deliver REAL binary files to WhatsApp from the AI agent
 * ------------------------------------------------------------------------
 * The agent could only write text documents before. This module lets it:
 *   • fetch an actual binary (APK, EXE, ZIP, image, video, audio, PDF…) from a
 *     public URL with SSRF protection and a hard size cap,
 *   • re-send the file the user just attached (photo / voice / video / document),
 *   • turn either one into a proper WhatsApp media message payload.
 *
 * No API key, no external service: global fetch + Node buffers.
 */
import { getAttachmentKind } from './aiAttachments.js';
import { safeFetch } from './webTools.js';

export const MAX_MEDIA_BYTES = 48 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 45000;

const USER_AGENT =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const MIME_BY_EXT = {
	apk: 'application/vnd.android.package-archive',
	xapk: 'application/vnd.android.package-archive',
	apks: 'application/vnd.android.package-archive',
	exe: 'application/vnd.microsoft.portable-executable',
	msi: 'application/x-msi',
	appimage: 'application/x-executable',
	deb: 'application/vnd.debian.binary-package',
	zip: 'application/zip',
	rar: 'application/vnd.rar',
	'7z': 'application/x-7z-compressed',
	tar: 'application/x-tar',
	gz: 'application/gzip',
	iso: 'application/x-iso9660-image',
	jar: 'application/java-archive',
	pdf: 'application/pdf',
	doc: 'application/msword',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	xls: 'application/vnd.ms-excel',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	ppt: 'application/vnd.ms-powerpoint',
	pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
	txt: 'text/plain',
	csv: 'text/csv',
	json: 'application/json',
	html: 'text/html',
	epub: 'application/epub+zip',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	bmp: 'image/bmp',
	mp4: 'video/mp4',
	mkv: 'video/x-matroska',
	mov: 'video/quicktime',
	webm: 'video/webm',
	'3gp': 'video/3gpp',
	mp3: 'audio/mpeg',
	m4a: 'audio/mp4',
	ogg: 'audio/ogg',
	opus: 'audio/opus',
	wav: 'audio/wav',
	aac: 'audio/aac',
	flac: 'audio/flac',
};

const KIND_BY_EXT = {
	apk: 'document',
	xapk: 'document',
	apks: 'document',
	exe: 'document',
	msi: 'document',
	zip: 'document',
	rar: 'document',
	'7z': 'document',
	tar: 'document',
	gz: 'document',
	jar: 'document',
	pdf: 'document',
	doc: 'document',
	docx: 'document',
	xls: 'document',
	xlsx: 'document',
	ppt: 'document',
	pptx: 'document',
	epub: 'document',
	png: 'image',
	jpg: 'image',
	jpeg: 'image',
	gif: 'image',
	webp: 'image',
	bmp: 'image',
	mp4: 'video',
	mkv: 'video',
	mov: 'video',
	webm: 'video',
	'3gp': 'video',
	mp3: 'audio',
	m4a: 'audio',
	ogg: 'audio',
	opus: 'audio',
	wav: 'audio',
	aac: 'audio',
	flac: 'audio',
};

const VALID_KINDS = new Set(['image', 'video', 'audio', 'sticker', 'document']);

function extensionOf(name = '') {
	const clean = String(name || '').split(/[?#]/)[0];
	const base = clean.split('/').pop() || '';
	const dot = base.lastIndexOf('.');
	if (dot <= 0 || dot === base.length - 1) return '';
	return base.slice(dot + 1).toLowerCase();
}

export function sanitizeMediaFileName(name = '', fallbackExt = 'bin') {
	const base = String(name || '')
		.split(/[\\/]/)
		.pop()
		.replace(/[\p{Cc}<>:"|?*]/gu, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80);
	if (!base) return `file-${Date.now()}.${fallbackExt}`;
	return extensionOf(base) ? base : `${base}.${fallbackExt}`;
}

/** Decide how a file should be delivered: image, video, audio, sticker or document. */
export function detectMediaKind(fileName = '', mimetype = '', forced = '') {
	const want = String(forced || '').toLowerCase();
	if (VALID_KINDS.has(want)) return want;

	const mime = String(mimetype || '').toLowerCase().split(';')[0].trim();
	if (mime.startsWith('image/')) return mime === 'image/webp' ? 'sticker' : 'image';
	if (mime.startsWith('video/')) return 'video';
	if (mime.startsWith('audio/')) return 'audio';

	const ext = extensionOf(fileName);
	return KIND_BY_EXT[ext] || 'document';
}

export function guessMimetype(fileName = '', mimetype = '') {
	const given = String(mimetype || '').toLowerCase().split(';')[0].trim();
	if (given && given !== 'application/octet-stream' && given.includes('/')) return given;
	const ext = extensionOf(fileName);
	return MIME_BY_EXT[ext] || given || 'application/octet-stream';
}

function fileNameFromUrl(url = '') {
	try {
		const parsed = new URL(url);
		const name = parsed.pathname.split('/').filter(Boolean).pop() || '';
		return decodeURIComponent(name);
	} catch {
		return '';
	}
}

/**
 * Download a binary file the agent found on the web.
 * Returns { buffer, mimetype, fileName, kind, bytes, sourceUrl }.
 */
export async function fetchRemoteMedia(rawUrl, { fileName = '', mimetype = '', kind = '', maxBytes = MAX_MEDIA_BYTES, fetchFn = global.fetch } = {}) {
	const limit = Math.max(1024, Math.min(Number(maxBytes) || MAX_MEDIA_BYTES, MAX_MEDIA_BYTES));
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
	if (timer.unref) timer.unref();

	let res;
	let sourceUrl;
	try {
		// safeFetch re-checks every redirect hop and refuses private/loopback targets.
		const out = await safeFetch(rawUrl, {
			fetchFn,
			signal: controller.signal,
			headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
		});
		res = out.response;
		sourceUrl = out.url;
	} catch (err) {
		throw new Error(`تعذّر تنزيل الملف من الرابط (${err?.message || err}).`);
	} finally {
		clearTimeout(timer);
	}

	if (!res.ok) throw new Error(`الرابط رجّع HTTP ${res.status} — الملف غير متاح.`);

	const declared = Number(res.headers?.get?.('content-length') || 0);
	if (declared && declared > limit) {
		throw new Error(`حجم الملف ${Math.round(declared / 1024 / 1024)} ميجا أكبر من الحد المسموح (${Math.round(limit / 1024 / 1024)} ميجا).`);
	}

	// Stream the body so a hostile/huge response can never exhaust bot memory.
	let buffer;
	if (typeof res.body?.getReader === 'function') {
		const reader = res.body.getReader();
		const chunks = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = Buffer.from(value);
				total += chunk.length;
				if (total > limit) {
					await reader.cancel().catch(() => {});
					throw new Error(`حجم الملف أكبر من الحد المسموح (${Math.round(limit / 1024 / 1024)} ميجا).`);
				}
				chunks.push(chunk);
			}
		} finally {
			clearTimeout(timer);
		}
		buffer = Buffer.concat(chunks);
	} else {
		buffer = Buffer.from(await res.arrayBuffer());
	}
	if (!buffer.length) throw new Error('الرابط رجّع ملف فارغ.');
	if (buffer.length > limit) {
		throw new Error(`حجم الملف ${Math.round(buffer.length / 1024 / 1024)} ميجا أكبر من الحد المسموح (${Math.round(limit / 1024 / 1024)} ميجا).`);
	}

	const headerMime = String(res.headers?.get?.('content-type') || '').split(';')[0].trim();
	const finalName = sanitizeMediaFileName(fileName || fileNameFromUrl(sourceUrl) || `file-${Date.now()}`, extensionOf(fileNameFromUrl(sourceUrl)) || 'bin');
	const finalMime = guessMimetype(finalName, mimetype || headerMime);
	const finalKind = detectMediaKind(finalName, finalMime, kind);

	return {
		buffer,
		mimetype: finalMime,
		fileName: finalName,
		kind: finalKind,
		bytes: buffer.length,
		sourceUrl,
	};
}

/** Re-send the file that the user (or the message they replied to) already attached. */
export async function readAttachedMedia(m, { prefer = '' } = {}) {
	const nodes = [];
	if (prefer !== 'direct' && m?.quoted) nodes.push(m.quoted);
	nodes.push(m);
	if (prefer === 'direct' && m?.quoted) nodes.push(m.quoted);

	for (const node of nodes) {
		if (!node) continue;
		const kind = getAttachmentKind(node);
		if (!kind) continue;
		if (typeof node.download !== 'function') continue;
		let buffer = await node.download().catch(() => null);
		if (!buffer) continue;
		if (buffer instanceof Uint8Array && !Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
		if (!Buffer.isBuffer(buffer) || !buffer.length) continue;
		if (buffer.length > MAX_MEDIA_BYTES) {
			throw new Error(`الملف المرفق ${Math.round(buffer.length / 1024 / 1024)} ميجا أكبر من الحد المسموح.`);
		}
		const mediaMessage = node.msg || node.mediaMessage?.[node.mtype] || {};
		const fileName = sanitizeMediaFileName(mediaMessage.fileName || `${kind}-${Date.now()}`, 'bin');
		const mimetype = guessMimetype(fileName, mediaMessage.mimetype || '');
		return {
			buffer,
			mimetype,
			fileName,
			kind: detectMediaKind(fileName, mimetype, kind === 'sticker' ? 'sticker' : ''),
			bytes: buffer.length,
			sourceUrl: '',
		};
	}

	throw new Error('مفيش ملف مرفق في الرسالة دي (أو مرفق مش قابل للتنزيل) — ابعت الملف نفسه أو ابعت رابط مباشر.');
}

/** Build the WhatsApp content object for a resolved media item. */
export function buildWhatsAppMediaContent(media, caption = '') {
	if (!media?.buffer?.length) throw new Error('ملف فاضي، مفيش حاجة تتبعت.');
	const cap = String(caption || '').slice(0, 900);
	const mimetype = media.mimetype || 'application/octet-stream';

	switch (media.kind) {
		case 'image':
			return { image: media.buffer, mimetype, caption: cap };
		case 'sticker':
			return { sticker: media.buffer, mimetype: 'image/webp' };
		case 'video':
			return { video: media.buffer, mimetype, caption: cap };
		case 'audio':
			return { audio: media.buffer, mimetype, ptt: false };
		default:
			return {
				document: media.buffer,
				mimetype,
				fileName: media.fileName || `file-${Date.now()}`,
				caption: cap,
			};
	}
}

export function describeMedia(media) {
	const kb = Math.max(1, Math.round((media?.bytes || 0) / 1024));
	return `${media?.fileName || 'file'} (${media?.kind || 'document'}, ${kb} KB)`;
}
