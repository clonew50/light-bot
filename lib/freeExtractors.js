/**
 * freeExtractors.js — مزوّدو استخراج مجانيين بيرجّعوا ملفات قابلة للسحب
 * =====================================================================
 * مشكلة مزوّد omdown إن روابطه مربوطة بـIP اللي طلبها + محمية بـCloudflare،
 * فمينفعش لا السيرفر ولا متصفح الزائر ينزّل منها. المزوّدين هنا بيرجّعوا
 * روابط على نطاقهم هم (`dl.gendownload.com`) أو نفق (`/tunnel`) بيمرّر
 * البايتات من عندهم — يعني أي IP يقدر يسحب.
 *
 * الترتيب: gendownload (كل الجودات + صوت) ثم cobalt (نفق جاهز فوراً).
 * بيتحولوا كلهم لشكل `normalizeRemote` في panelDownloads.
 */
const TIMEOUT_MS = Math.max(10_000, Number(process.env.PANEL_REMOTE_TIMEOUT_MS) || 45_000);

const COBALT_INSTANCES = String(process.env.PANEL_COBALT_INSTANCES || 'https://api.cobalt.liubquanti.click,https://api.cnvmp3.com')
	.split(',')
	.map((item) => item.trim().replace(/\/+$/, ''))
	.filter(Boolean);

async function postJson(url, body) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
	if (timer.unref) timer.unref();
	try {
		const response = await fetch(url, {
			method: 'POST',
			signal: controller.signal,
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json',
				'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
			},
			body: JSON.stringify(body),
		});
		const text = await response.text();
		let data = null;
		try { data = JSON.parse(text); } catch {}
		return { ok: response.ok, status: response.status, data };
	} finally {
		clearTimeout(timer);
	}
}

function secondsToClock(value) {
	const total = Math.round(Number(value) || 0);
	if (!total) return '';
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h
		? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
		: `${m}:${String(s).padStart(2, '0')}`;
}

/** gendownload: بيرجّع كل الجودات + صوت كروابط على نطاقه. */
async function extractWithGendownload(target) {
	const { ok, data } = await postJson(`${process.env.PANEL_FREE_BASE || 'https://gendownload.com'}/api/extract`, { url: target });
	if (!ok || !data || !Array.isArray(data.formats) || !data.formats.length) return null;
	const formats = [];
	for (const item of data.formats) {
		const url = String(item.url || '');
		if (!/^https?:\/\//i.test(url)) continue;
		const ext = String(item.ext || (item.type === 'audio' ? 'mp3' : 'mp4')).toLowerCase();
		if (item.type === 'audio') {
			formats.push({ kind: 'audio', ext, quality: item.label || ext.toUpperCase(), download_url: url });
			continue;
		}
		formats.push({ kind: 'video', ext: ext === 'webm' ? 'webm' : 'mp4', quality: item.label || '', download_url: url });
	}
	if (!formats.length) return null;
	return {
		success: true,
		title: data.title,
		author: data.author,
		thumbnail: data.thumbnail,
		duration: secondsToClock(data.duration),
		formats,
		source: 'gendownload',
	};
}

/** cobalt (نفق عابر): بيولّد رابط تحميل لحظي بيمرّر البايتات من عنده. */
async function extractWithCobalt(target, { height = 0, audioOnly = false } = {}) {
	const body = audioOnly
		? { url: target, downloadMode: 'audio', audioFormat: 'mp3', alwaysProxy: true, filenameStyle: 'basic' }
		: { url: target, downloadMode: 'auto', videoQuality: String(height || 360), alwaysProxy: true, filenameStyle: 'basic' };
	for (const base of COBALT_INSTANCES) {
		try {
			const { ok, data } = await postJson(`${base}/`, body);
			if (!ok || !data || data.status === 'error' || !/^https?:\/\//i.test(String(data.url || ''))) continue;
			const nameMatch = /\.(mp4|webm|mkv)\s*$/i.exec(String(data.filename || ''));
			const ext = audioOnly ? 'mp3' : (nameMatch ? nameMatch[1].toLowerCase() : 'mp4');
			return {
				success: true,
				title: String(data.filename || '').replace(/\.[a-z0-9]+$/i, ''),
				duration: '',
				formats: [{
					kind: audioOnly ? 'audio' : 'video',
					ext,
					quality: audioOnly ? 'MP3' : `${height || 360}p`,
					download_url: String(data.url),
				}],
				source: `cobalt:${base}`,
			};
		} catch {}
	}
	return null;
}

/**
 * يحاول المزوّدين المجانيين بالترتيب ويرجّع أول نتيجة.
 * الشكل متوافق مع normalizeRemote في panelDownloads.
 * gendownload الأول لأنه بيدي قائمة الجودات كاملة (للفحص)، والتحميل الفعلي
 * بيروح لـmintFastMedia عشان السرعة.
 */
export async function extractFreeMedia(target, options = {}) {
	const url = String(target || '').trim();
	if (!/^https?:\/\//i.test(url)) return null;
	try {
		const gendownload = await extractWithGendownload(url);
		if (gendownload) return gendownload;
	} catch {}
	try {
		return await extractWithCobalt(url, options);
	} catch {}
	return null;
}

/**
 * رابط سريع للتحميل الفوري: نفق cobalt (بيجرّ ~10MB/s) عند طلبه مباشرة،
 * ولو المزوّد رفض بنرجّع null فيكمل النداء برابط gendownload العادي.
 */
export async function mintFastMedia(target, options = {}) {
	const url = String(target || '').trim();
	if (!/^https?:\/\//i.test(url)) return null;
	try {
		const cobalt = await extractWithCobalt(url, options);
		const first = cobalt?.formats?.[0];
		return first ? { url: first.download_url, ext: first.ext } : null;
	} catch {
		return null;
	}
}
