/**
 * apiFallback.js — طبقة أمان للبوت: نفس أدوات الـAPI بس كخطة بديلة
 * ================================================================
 * أوامر التحميل بتعتمد على محرّكات خارجية ممكن تتحجب من IP السيرفر. بدل ما
 * الأمر يفشل، بنجرّب نفس الرابط على أدوات المزوّد (`all-download-media`) ولو
 * حتى ده فشل بنجرّب مزوّد Nour Dev (`nour-instagram`) لروابط إنستجرام.
 *
 * الاستخدام من أي plugin:
 *   return sendApisMedia(conn, m, { url: text, kind: 'video' });
 * وبيرجع true لو اتبعت ميديا، أو بيرمي Error لو كل الطرق فشلت.
 */
import { callApi } from './nezukoApi.js';
import { extractFreeMedia } from './freeExtractors.js';
import { safeFetch } from './webTools.js';

const FETCH_TIMEOUT_MS = Number(process.env.PANEL_API_TIMEOUT_MS) || 90_000;
const MAX_BUFFER_BYTES = (Number(process.env.PANEL_API_MAX_MB) || 24) * 1024 * 1024;

function str(value) {
	return typeof value === 'string' ? value.trim() : '';
}

function number(value) {
	const n = Number(value);
	return Number.isFinite(n) ? n : 0;
}

/** تطبيع رد المزوّد لشكل واحد مهما كانت السمة. */
export function normalizeApisMedia(data) {
	const formats = Array.isArray(data?.formats) ? data.formats : [];
	if (!formats.length) throw new Error('المزوّد مالوش نتيجة للرابط ده.');
	const groups = { video: [], audio: [], image: [] };
	for (const format of formats) {
		const kind = str(format.kind).toLowerCase();
		const url = str(format.download_url) || str(format.url) || str(format.stream_url);
		if (!url) continue;
		const entry = {
			id: str(format.id),
			label: str(format.label),
			kind: kind || 'video',
			quality: str(format.quality),
			ext: str(format.ext) || 'mp4',
			url,
			size: number(format.size) || number(format.filesize),
		};
		(groups[entry.kind] || groups.video).push(entry);
	}
	const byQuality = (a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0);
	groups.video.sort(byQuality);
	return {
		title: str(data?.title) || 'وسائط',
		author: str(data?.author),
		platform: str(data?.platform),
		duration: str(data?.duration),
		thumbnail: str(data?.thumbnail),
		video: groups.video,
		audio: groups.audio,
		image: groups.image,
	};
}

/**
 * حلّ الرابط عبر المزوّد، مع `nour-instagram` كخطة ب لتضخ روابط إنستجرام.
 */
/** الشكل الموحّد من مزوّد مجاني (gendownload/cobalt). */
function normalizeFreeMedia(free) {
	const groups = { video: [], audio: [], image: [] };
	for (const item of free?.formats || []) {
		const url = str(item.download_url || item.url);
		if (!url) continue;
		const kind = str(item.kind).toLowerCase() === 'audio' ? 'audio' : 'video';
		groups[kind].push({
			id: '',
			label: str(item.quality) || kind,
			kind,
			quality: str(item.quality),
			ext: str(item.ext) || 'mp4',
			url,
			size: 0,
		});
	}
	if (!groups.video.length && !groups.audio.length) return null;
	const byQuality = (a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0);
	groups.video.sort(byQuality);
	return {
		title: str(free.title) || 'وسائط',
		author: str(free.author),
		platform: str(free.source),
		duration: str(free.duration),
		thumbnail: str(free.thumbnail),
		video: groups.video,
		audio: groups.audio,
		image: groups.image,
		api: str(free.source) || 'free-extractor',
	};
}

export async function resolveMediaWithApis(url, { kind = 'video' } = {}) {
	const link = str(url);
	if (!/^https?:\/\//i.test(link)) throw new Error('محتاج رابط يبدأ بـhttp.');

	// روابط المزوّدين المجانيين قابلة للسحب من أي IP، فبنجربها الأول.
	try {
		const free = normalizeFreeMedia(await extractFreeMedia(link, { audioOnly: kind === 'audio' }));
		if (free) return free;
	} catch {}

	const attempts = [];
	attempts.push({ api: 'all-download-media', params: { url: link } });
	if (/instagram\.com/i.test(link)) attempts.push({ api: 'nour-instagram', params: { url: link } });

	let lastError = null;
	for (const attempt of attempts) {
		try {
			const result = await callApi(attempt.api, attempt.params);
			const media = normalizeApisMedia(result.data);
			if (kind === 'audio' && !media.audio.length && !media.video.length) continue;
			return { ...media, api: attempt.api };
		} catch (err) {
			lastError = err;
		}
	}
	throw new Error(`فشل الحل عبر المزوّد: ${lastError?.message || 'مفيش نتيجة'}`);
}

/** اختيار أفضل جودة متاحة حسب نوع الطلب. */
export function pickApisFormat(media, kind = 'video') {
	const wanted = str(kind).toLowerCase();
	if (wanted === 'audio') return media.audio[0] || media.video[0] || null;
	if (wanted === 'image') return media.image[0] || media.video[0] || null;
	return media.video[0] || media.audio[0] || media.image[0] || null;
}

function mediaKindOf(entry) {
	if (entry.kind === 'audio') return 'audio';
	if (entry.kind === 'image') return 'image';
	return 'video';
}

const MIME = {
	mp4: 'video/mp4',
	webm: 'video/webm',
	mkv: 'video/x-matroska',
	mp3: 'audio/mpeg',
	m4a: 'audio/mp4',
	ogg: 'audio/ogg',
	wav: 'audio/wav',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	webp: 'image/webp',
};

/** تنزيل الملف على السيرفر (ممكن يفشل لو المزوّد بيحمي روابطه). */
export async function fetchApisBuffer(entry, { maxBytes = MAX_BUFFER_BYTES } = {}) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		const { response } = await safeFetch(entry.url, { signal: controller.signal });
		if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
		const type = str(response.headers.get('content-type')).toLowerCase();
		if (type.startsWith('text/')) throw new Error('المزوّد رجّع صفحة حماية بدل الملف');
		const length = Number(response.headers.get('content-length')) || 0;
		if (length > maxBytes) throw new Error('الملف أكبر من الحد المسموح');
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.length > maxBytes) throw new Error('الملف أكبر من الحد المسموح');
		return { buffer, contentType: type.split(';')[0] || MIME[entry.ext] || 'application/octet-stream' };
	} finally {
		clearTimeout(timer);
	}
}

function buildPayload(kind, entry, media) {
	const mimetype = MIME[String(entry.ext).toLowerCase()] || (kind === 'video' ? 'video/mp4' : undefined);
	const fileName = `${(media.title || 'media').replace(/[\\/:*?"<>|]/g, '').slice(0, 60) || 'media'}.${entry.ext}`;
	return { mimetype, fileName };
}

/**
 * يحلّ الرابط عبر الـAPI ويبعت الملف في نفس الشات.
 * بيبعت buffer لو السيرفر قدر ينزّله، وإلا بيبعت الرابط نفسه لواتساب.
 */
export async function sendApisMedia(conn, m, { url, kind = 'video', caption = '' } = {}) {
	const media = await resolveMediaWithApis(url, { kind });
	const entry = pickApisFormat(media, kind);
	if (!entry) throw new Error('مفيش صيغة مناسبة في نتيجة المزوّد.');
	const mediaKind = mediaKindOf(entry);
	const { mimetype, fileName } = buildPayload(mediaKind, entry, media);
	const title = `> *العنوان:* ${media.title}${media.duration ? `\n> *المدة:* ${media.duration}` : ''}${media.author ? `\n> *الناشر:* ${media.author}` : ''}\n> *الجودة:* ${entry.quality || entry.label}`;

	let buffer = null;
	try {
		const fetched = await fetchApisBuffer(entry);
		buffer = fetched.buffer;
	} catch {
		buffer = null;
	}

	const payload = buffer
		? mediaKind === 'video'
			? { video: buffer, mimetype: mimetype || 'video/mp4', fileName, caption: `${title}${caption ? `\n${caption}` : ''}` }
			: mediaKind === 'audio'
				? { audio: buffer, mimetype: mimetype || 'audio/mpeg', fileName, ptt: false }
				: { image: buffer, caption: `${title}${caption ? `\n${caption}` : ''}` }
		: mediaKind === 'video'
			? { video: { url: entry.url }, mimetype: 'video/mp4', fileName, caption: `${title}\n> *رابط مباشر:* ${entry.url}${caption ? `\n${caption}` : ''}` }
			: mediaKind === 'audio'
				? { audio: { url: entry.url }, mimetype: mimetype || 'audio/mpeg', fileName, ptt: false }
				: { image: { url: entry.url }, caption: `${title}\n> *رابط مباشر:* ${entry.url}` };

	if (media.thumbnail && mediaKind !== 'image') {
		try {
			await conn.sendMessage(m.chat, { image: { url: media.thumbnail }, caption: `${title}${caption ? `\n${caption}` : ''}` }, { quoted: m });
		} catch {}
	}
	await conn.sendMessage(m.chat, payload, { quoted: m });
	return { api: media.api, entry, downloaded: Boolean(buffer) };
}
