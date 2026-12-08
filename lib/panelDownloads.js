/**
 * panelDownloads.js — media downloads for the web panel
 * =====================================================
 * One job at a time by default (configurable), yt-dlp writes straight to disk,
 * ffmpeg only remuxes/merges, and finished files are streamed to the browser
 * with Range support so a big video never sits in the bot's memory.
 *
 * Runtime state lives under data/ (gitignored): the yt-dlp binary in data/bin,
 * the files themselves in data/tmp/panel-dl.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { extractFreeMedia, mintFastMedia } from './freeExtractors.js';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFfmpegPath, getFfprobePath } from './ffmpeg.js';
import { safeFetch } from './webTools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DOWNLOAD_DIR = process.env.PANEL_DOWNLOAD_DIR
	? path.resolve(process.env.PANEL_DOWNLOAD_DIR)
	: path.join(ROOT, 'data', 'tmp', 'panel-dl');
const BIN_DIR = process.env.PANEL_BIN_DIR ? path.resolve(process.env.PANEL_BIN_DIR) : path.join(ROOT, 'data', 'bin');

const MAX_CONCURRENT = Math.min(4, Math.max(1, Number(process.env.PANEL_DOWNLOAD_CONCURRENCY) || 1));
const MAX_FILE_BYTES = Math.max(16, Number(process.env.PANEL_DOWNLOAD_MAX_MB) || 1024) * 1024 * 1024;
const JOB_TTL_MS = Math.max(5, Number(process.env.PANEL_DOWNLOAD_TTL_MIN) || 60) * 60 * 1000;
// Long videos are normal here (3+ hours), so the ceiling is generous and the
// real guard is the idle watchdog below: no bytes for a while = give up.
const JOB_TIMEOUT_MS = Math.max(60, Number(process.env.PANEL_DOWNLOAD_TIMEOUT_MIN) || 180) * 60 * 1000;
const IDLE_TIMEOUT_MS = Math.max(20, Number(process.env.PANEL_DOWNLOAD_IDLE_SEC) || 150) * 1000;
const PROBE_TIMEOUT_MS = 60_000;
const MAX_JOBS_KEPT = 24;

/**
 * YouTube blocks datacenter IPs by address, not by tool, so the only working fix
 * is a different exit: point yt-dlp at a proxy (residential/VPN/your own box).
 */
function proxyUrl() {
	return String(process.env.PANEL_YTDLP_PROXY || '').trim();
}

function proxyArgs() {
	const proxy = proxyUrl();
	return proxy ? ['--proxy', proxy] : [];
}

/* --------------------- remote resolver (blocked-IP fallback) --------------------- */

/**
 * Some hosts refuse this server's IP no matter which client yt-dlp uses
 * (YouTube on a datacenter IP says "Sign in to confirm you're not a bot").
 * A public resolver extracts on its own servers and hands back direct media
 * links this host can stream just fine — no key, no login, no proxy.
 */
function remoteBase() {
	return String(process.env.PANEL_REMOTE_BASE || 'https://api.nezuko-wa.web.id').trim().replace(/\/+$/, '');
}

const REMOTE_TIMEOUT_MS = Math.max(10_000, Number(process.env.PANEL_REMOTE_TIMEOUT_MS) || 60_000);

async function remoteJson(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
	if (timer.unref) timer.unref();
	try {
		const response = await fetch(url, {
			signal: controller.signal,
			headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; light-bot)' },
		});
		const text = await response.text();
		let data = null;
		try { data = JSON.parse(text); } catch {}
		return { status: response.status, data };
	} finally {
		clearTimeout(timer);
	}
}

function remoteHeight(value) {
	const match = /(\d{3,4})\s*p/i.exec(String(value || ''));
	return match ? Number(match[1]) : 0;
}

const AUDIO_EXTS = new Set(['mp3', 'm4a', 'opus', 'ogg', 'wav', 'flac', 'aac']);

/** One shape for every resolver payload: {videos, audios, title, …}. */
function normalizeRemote(data) {
	if (!data || data.success === false) return null;
	const videos = [];
	const audios = [];
	const push = (item, hint) => {
		const url = item?.download_url || item?.url || item?.stream_url || '';
		if (!/^https?:\/\//i.test(String(url))) return;
		const ext = String(item.ext || item.format || 'mp4').toLowerCase().replace(/^\./, '');
		const kind = hint === 'audio' || AUDIO_EXTS.has(ext) || /audio|music/i.test(String(item.kind || ''))
			? 'audio'
			: 'video';
		if (kind === 'audio') {
			if (!AUDIO_EXTS.has(ext)) return;
			audios.push({ ext, url });
			return;
		}
		const height = remoteHeight(item.quality) || remoteHeight(item.label);
		videos.push({ height, ext: ext === 'mp4' || ext === 'webm' ? ext : 'mp4', url });
	};

	for (const item of Array.isArray(data.formats) ? data.formats : []) {
		push({ ...item, url: item.download_url || item.stream_url }, /audio|music/i.test(String(item.kind || '')) ? 'audio' : 'video');
	}
	for (const item of Array.isArray(data.videos) ? data.videos : []) push(item, 'video');
	for (const key of ['audios', 'audio']) {
		for (const item of Array.isArray(data[key]) ? data[key] : []) push(item, 'audio');
	}

	const videoFallback = /^https?:\/\//i.test(String(data.download_url || '')) ? String(data.download_url) : '';
	const audioFallback = /^https?:\/\//i.test(String(data.audio_url || '')) ? String(data.audio_url) : '';
	if (!videos.length && videoFallback) videos.push({ height: 0, ext: 'mp4', url: videoFallback });
	if (!audios.length && audioFallback) audios.push({ ext: 'm4a', url: audioFallback });
	if (!videos.length && !audios.length) return null;

	return {
		title: String(data.title || '').slice(0, 200),
		uploader: String(data.author || ''),
		thumbnail: String(data.thumbnail || ''),
		duration: String(data.duration || ''),
		videos,
		audios,
	};
}

/** Ask the resolver for a link's media; null when it can't resolve it either. */
async function resolveRemoteMedia(rawUrl, options = {}) {
	const target = String(rawUrl || '').trim();
	if (!target) return null;
	// Free extractors first: they hand back files anyone can fetch, while the
	// catalogue resolver's links are IP-locked to its own servers.
	try {
		const free = await extractFreeMedia(target, options);
		const normalized = normalizeRemote(free);
		if (normalized) return normalized;
	} catch {}
	const base = remoteBase();
	const endpoints = [
		`${base}/api/download/all-download-media?url=${encodeURIComponent(target)}`,
		`${base}/api/download/youtube-dl?url=${encodeURIComponent(target)}`,
	];
	for (const endpoint of endpoints) {
		try {
			const { data } = await remoteJson(endpoint);
			const normalized = normalizeRemote(data);
			if (normalized) return normalized;
		} catch {}
	}
	return null;
}

function remoteProbeResult(remote, url) {
	const byHeight = new Map();
	for (const video of remote.videos) {
		const key = video.height || 0;
		const previous = byHeight.get(key);
		if (!previous || (video.ext === 'mp4' && previous.ext !== 'mp4')) byHeight.set(key, video);
	}
	const choices = [...byHeight.values()]
		.sort((a, b) => b.height - a.height)
		.slice(0, 8)
		.map((video) => ({
			id: `video-${video.height || 0}`,
			label: `فيديو • ${video.height ? pickHeightLabel(video.height) : 'أفضل جودة متاحة'}${video.ext && video.ext !== 'mp4' ? ` • ${video.ext}` : ''}`,
			height: video.height || 0,
		}));
	if (!choices.length) choices.push({ id: 'video-0', label: 'فيديو • أفضل جودة متاحة', height: 0 });

	const audioExts = new Set(remote.audios.map((item) => item.ext));
	const audioChoices = AUDIO_CHOICES
		.filter((choice) => audioExts.has(choice.format))
		.map((choice) => ({ ...choice, default: false }));
	if (!audioChoices.length && audioExts.size) {
		const ext = [...audioExts][0];
		audioChoices.push({ id: `audio-${ext}`, label: `صوت ${ext.toUpperCase()}`, format: ext, default: false });
	}

	return {
		ok: true,
		url,
		title: remote.title || 'وسائط',
		uploader: remote.uploader,
		thumbnail: remote.thumbnail,
		duration: humanDuration(remote.duration) || remote.duration,
		durationSeconds: 0,
		site: 'استخراج خارجي',
		isLive: false,
		choices: choices.map((choice, index) => ({ ...choice, default: index === 0 })),
		audioChoices,
		engine: 'remote',
		remote: true,
	};
}

function pickRemoteFormat(remote, job) {
	if (job.kind === 'audio') {
		const wanted = /mp3/i.test(String(job.label || '')) ? 'mp3' : 'm4a';
		const match = remote.audios.find((item) => item.ext === wanted) || remote.audios[0];
		return match ? { url: match.url, ext: match.ext } : null;
	}
	const height = Number(job.height) || 0;
	const videos = [...remote.videos].sort((a, b) => b.height - a.height);
	const match = (height && videos.find((video) => video.height === height))
		|| (height && videos.find((video) => video.height && video.height <= height))
		|| videos[0];
	return match ? { url: match.url, ext: match.ext || 'mp4' } : null;
}

function remoteFileName(title, ext) {
	const base = String(title || 'media')
		.replace(/[\\/:*?"<>|\r\n]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80) || 'media';
	const clean = String(ext || 'mp4').replace(/[^a-z0-9]/gi, '') || 'mp4';
	return `${base}.${clean}`;
}

/** Stream a resolver's direct link to disk with real progress and cancel support. */
function startRemoteDownload(job) {
	job.status = 'running';
	job.startedAt = Date.now();
	job.percent = 0;
	running += 1;

	const controller = new AbortController();
	job.abort = () => {
		job.cancelled = true;
		try { controller.abort(); } catch {}
	};
	const timer = setTimeout(() => {
		job.timedOut = true;
		try { controller.abort(); } catch {}
	}, JOB_TIMEOUT_MS);
	let lastProgressAt = Date.now();
	const watchdog = setInterval(() => {
		if (Date.now() - lastProgressAt > IDLE_TIMEOUT_MS) {
			job.stalled = true;
			try { controller.abort(); } catch {}
		}
	}, 10_000);
	if (watchdog.unref) watchdog.unref();

	const done = (patch) => {
		clearTimeout(timer);
		clearInterval(watchdog);
		job.abort = null;
		running -= 1;
		finishJob(job, patch);
		pumpQueue();
	};

	(async () => {
		let file = null;
		let out = null;
		try {
			const remote = await resolveRemoteMedia(job.url, { height: Number(job.height) || 0, audioOnly: job.kind === 'audio' });
			if (!remote) throw new Error('مزوّد الاستخراج الخارجي مش قادر يجيب روابط الفيديو ده دلوقتي.');
			if (job.cancelled) return done({ status: 'cancelled' });
			const pick = pickRemoteFormat(remote, job);
			if (!pick) throw new Error('الجودة المطلوبة مش متاحة للرابط ده.');

			if (!job.title) job.title = remote.title;
			if (!job.thumbnail) job.thumbnail = remote.thumbnail;

			const limit = job.maxBytes || MAX_FILE_BYTES;
			// cobalt's tunnel runs ~10x faster than the plain stream, so ask for a
			// fresh one and only fall back to the listed link when it declines.
			const fast = await mintFastMedia(job.url, { height: Number(job.height) || 0, audioOnly: job.kind === 'audio' });
			let streamUrl = fast?.url || pick.url;
			let response = await fetch(streamUrl, {
				signal: controller.signal,
				headers: { 'User-Agent': 'Mozilla/5.0 (compatible; light-bot)' },
			});
			if (fast && !response.ok) {
				streamUrl = pick.url;
				response = await fetch(streamUrl, {
					signal: controller.signal,
					headers: { 'User-Agent': 'Mozilla/5.0 (compatible; light-bot)' },
				});
			}
			const type = String(response.headers.get('content-type') || '');
			if (!response.ok || !response.body || (/^text\//i.test(type) && !/^text\/plain/i.test(type))) {
				const blocked = new Error(`مزوّد التحميل رفض الطلب (HTTP ${response.status})`);
				blocked.browserFallback = true;
				throw blocked;
			}
			const total = Number(response.headers.get('content-length')) || 0;
			if (total > limit) throw new Error(`الملف ${humanSize(total)} أكبر من الحد المسموح (${humanSize(limit)}).`);
			if (total) job.totalText = humanSize(total);

			file = path.join(job.dir, remoteFileName(job.title, pick.ext));
			out = fs.createWriteStream(file);
			let got = 0;
			const started = Date.now();
			for await (const chunk of response.body) {
				if (job.cancelled) throw new Error('cancelled');
				got += chunk.length;
				if (got > limit) throw new Error(`الملف أكبر من الحد المسموح (${humanSize(limit)}).`);
				if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
				lastProgressAt = Date.now();
				// Many providers stream without content-length: show the bytes we
				// have and the live speed instead of a frozen 0%.
				job.downloadedText = humanSize(got);
				job.indeterminate = !total;
				const seconds = (Date.now() - started) / 1000;
				const speed = seconds > 0 ? got / seconds : 0;
				if (seconds > 1) job.speed = `${humanSize(speed)}/s`;
				if (total) {
					job.percent = Math.min(99.9, Math.round((got / total) * 1000) / 10);
					if (total > got) job.eta = humanDuration(Math.round((total - got) / Math.max(1, speed))) || '';
				} else {
					job.percent = 0;
					job.eta = '';
				}
			}
			await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
			out = null;
			const size = fs.statSync(file).size;
			if (!size) throw new Error('مزوّد التحميل رجّع ملفاً فاضياً.');
			done({ status: 'done', file, size, percent: 100, speed: '', eta: '', error: null });
		} catch (err) {
			try { out?.destroy(); } catch {}
			try { if (file) fs.rmSync(file, { force: true }); } catch {}
			if (job.cancelled) return done({ status: 'cancelled' });
			if (job.stalled) {
				const got = job.downloadedText ? ` (اتنزّل ${job.downloadedText})` : '';
				return done({ status: 'error', error: `توقّف التحميل من غير أي تقدّم لمدة ${Math.round(IDLE_TIMEOUT_MS / 1000)} ثانية${got} — المزوّد بطيء أو الرابط قفل. جرّب جودة أقل.` });
			}
			const message = String(err?.message || err).slice(0, 240);
			// The provider serves its files behind a bot wall: hand the panel a link
			// its own browser can open instead of failing the job outright.
			if (err?.browserFallback) {
				try {
					const link = await createRemoteLink(job.url, job.label);
					// The id is what each surface turns into its own route: the admin
					// panel uses /api/downloads/remote-file, the public tools page
					// uses /api/tools/download/remote-file.
					job.browserLinkId = link.id;
				} catch {}
				done({ status: 'error', error: `${message} — اضغط «نزّل في المتصفح» في القائمة.` });
				return;
			}
			done({ status: 'error', error: message === 'cancelled' ? 'أُلغي التحميل.' : message });
		}
	})();
}

/* --- browser-side download for resolver links the server can't fetch --- */

const remoteLinks = new Map();
const REMOTE_LINK_TTL_MS = 10 * 60_000;

/**
 * Resolve a link and hand the panel a short-lived local URL that redirects the
 * USER'S browser to the direct media link. Some resolvers serve files behind a
 * Cloudflare challenge: a browser passes it, a server-side fetch never will.
 */
export async function createRemoteLink(rawUrl, choiceId) {
	const url = await assertPublicUrl(rawUrl);
	const remote = await resolveRemoteMedia(url, {
		height: Number((/^video(?:-audio)?-(\d+)$/.exec(String(choiceId || '')) || [])[1]) || 0,
		audioOnly: /^audio-/i.test(String(choiceId || '')),
	});
	if (!remote) throw new Error('مزوّد الاستخراج مش قادر يجيب روابط الفيديو ده دلوقتي.');
	const id = String(choiceId || '');
	const pick = pickRemoteFormat(remote, {
		kind: /^audio-/i.test(id) ? 'audio' : 'video',
		label: id,
		height: Number((/^video(?:-audio)?-(\d+)$/.exec(id) || [])[1]) || 0,
	});
	if (!pick) throw new Error('الجودة المطلوبة مش متاحة للرابط ده.');
	const now = Date.now();
	for (const [key, value] of remoteLinks) {
		if (now - value.at > REMOTE_LINK_TTL_MS) remoteLinks.delete(key);
	}
	const token = crypto.randomBytes(8).toString('hex');
	remoteLinks.set(token, { url: pick.url, at: now });
	return { id: token, ext: pick.ext };
}

/** Redirect target for a remote link, or null once it expires. */
export function getRemoteLink(id) {
	const entry = remoteLinks.get(String(id || ''));
	if (!entry || Date.now() - entry.at > REMOTE_LINK_TTL_MS) return null;
	return entry;
}

const AUDIO_CHOICES = [
	{ id: 'audio-m4a', label: 'صوت M4A — بدون تحويل (أسرع)', format: 'm4a' },
	{ id: 'audio-mp3-128', label: 'MP3 128k', format: 'mp3', quality: '128K' },
	{ id: 'audio-mp3-192', label: 'MP3 192k', format: 'mp3', quality: '192K' },
	{ id: 'audio-mp3-320', label: 'MP3 320k', format: 'mp3', quality: '320K' },
];

/* ============================== yt-dlp ============================== */

let ytDlpCache = { at: 0, runner: null };
let installing = null;

function isExecutable(candidate) {
	if (!candidate) return false;
	try {
		if (!fs.statSync(candidate).isFile()) return false;
		if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function runSync(cmd, args, timeout = 15_000) {
	try {
		const res = spawnSync(cmd, args, { timeout, encoding: 'utf8', windowsHide: true });
		if (res.status !== 0) return null;
		return String(res.stdout || '').trim();
	} catch {
		return null;
	}
}

function localBinaryName() {
	if (process.platform === 'win32') return 'yt-dlp.exe';
	return 'yt-dlp';
}

/**
 * Resolve a usable yt-dlp. Checks PANEL_YTDLP_PATH, the project-managed binary,
 * the PATH and finally `python3 -m yt_dlp`. Cached for a minute.
 */
export function resolveYtDlp({ refresh = false } = {}) {
	if (!refresh && ytDlpCache.runner && Date.now() - ytDlpCache.at < 60_000) return ytDlpCache.runner;

	const candidates = [];
	const envPath = String(process.env.PANEL_YTDLP_PATH || process.env.YTDLP_PATH || '').trim();
	if (envPath) candidates.push({ bin: envPath, prefix: [] });
	const managed = path.join(BIN_DIR, localBinaryName());
	if (isExecutable(managed)) candidates.push({ bin: managed, prefix: [] });
	candidates.push({ bin: 'yt-dlp', prefix: [] });
	if (process.platform !== 'win32') candidates.push({ bin: 'python3', prefix: ['-m', 'yt_dlp'] });

	let runner = null;
	for (const candidate of candidates) {
		const version = runSync(candidate.bin, [...candidate.prefix, '--version'], 20_000);
		if (version && /^\d{4}\.\d{2}\.\d{2}/.test(version)) {
			runner = { ...candidate, version };
			break;
		}
	}
	ytDlpCache = { at: Date.now(), runner };
	return runner;
}

function releaseAssetName() {
	const arch = process.arch;
	if (process.platform === 'win32') return 'yt-dlp.exe';
	if (process.platform === 'darwin') return 'yt-dlp_macos';
	if (process.platform === 'linux') {
		if (arch === 'arm64') return 'yt-dlp_linux_aarch64';
		if (arch === 'arm') return 'yt-dlp_linux_armv7l';
		return 'yt-dlp_linux';
	}
	return null;
}

async function downloadFile(url, target) {
	const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180_000) });
	if (!res.ok || !res.body) throw new Error(`فشل تنزيل yt-dlp (HTTP ${res.status})`);
	const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
	const ws = fs.createWriteStream(tmp);
	const reader = res.body.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!ws.write(Buffer.from(value))) await new Promise((resolve) => ws.once('drain', resolve));
		}
		await new Promise((resolve, reject) => {
			ws.end(resolve);
			ws.once('error', reject);
		});
	} catch (err) {
		ws.destroy();
		try { fs.rmSync(tmp, { force: true }); } catch {}
		throw err;
	}
	fs.renameSync(tmp, target);
}

/**
 * Compare the download with the SHA-256 file published next to the release.
 * A mismatch throws, so a tampered or truncated binary never gets executed.
 */
async function verifyChecksum(file, asset) {
	const sumsUrl = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS';
	let sums = '';
	try {
		const res = await fetch(sumsUrl, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		sums = await res.text();
	} catch (err) {
		try { fs.rmSync(file, { force: true }); } catch {}
		throw new Error(`تعذّر التحقق من سلامة الملف المنزّل: ${err.message}`);
	}
	const expected = (sums.split(/\r?\n/).find((line) => line.trim().endsWith(` ${asset}`)) || '').trim().split(/\s+/)[0];
	const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
	if (!expected || expected.toLowerCase() !== actual) {
		try { fs.rmSync(file, { force: true }); } catch {}
		throw new Error('ملف yt-dlp المنزّل لا يطابق البصمة الرسمية، تم حذفه.');
	}
}

/**
 * Fetch the standalone yt-dlp build into data/bin. The panel calls this from its
 * "install downloader" button, so hosts without yt-dlp are one click away.
 */
export async function installYtDlp() {
	const existing = resolveYtDlp({ refresh: true });
	if (existing && path.dirname(path.resolve(existing.bin)) === path.resolve(BIN_DIR)) {
		return { ok: true, already: true, version: existing.version, path: existing.bin };
	}
	if (installing) return installing;

	installing = (async () => {
		const asset = releaseAssetName();
		if (!asset) throw new Error(`لا يوجد إصدار yt-dlp جاهز لهذه المنصة (${process.platform}/${process.arch}).`);
		fs.mkdirSync(BIN_DIR, { recursive: true });
		const target = path.join(BIN_DIR, localBinaryName());
		await downloadFile(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`, target);
		await verifyChecksum(target, asset);
		if (process.platform !== 'win32') fs.chmodSync(target, 0o755);
		const version = runSync(target, ['--version'], 25_000);
		if (!version) {
			try { fs.rmSync(target, { force: true }); } catch {}
			throw new Error('الملف المنزّل لا يعمل على هذا الخادم، جرّب تثبيت yt-dlp عبر مدير الحزم.');
		}
		const runner = resolveYtDlp({ refresh: true });
		return { ok: true, already: false, version: runner?.version || version, path: target };
	})().finally(() => {
		installing = null;
	});
	return installing;
}

/* ============================== ffmpeg ============================== */

let ffmpegDirCache = null;

/**
 * yt-dlp looks for ffmpeg and ffprobe in one directory, while npm ships them in
 * different packages. Link both into data/bin once and hand yt-dlp that folder.
 */
function ffmpegLocation() {
	const ffmpeg = getFfmpegPath();
	if (!ffmpeg) return null;
	const ffprobe = getFfprobePath();
	if (ffmpegDirCache && fs.existsSync(ffmpegDirCache)) return ffmpegDirCache;

	try {
		fs.mkdirSync(BIN_DIR, { recursive: true });
		const link = (name, source) => {
			const target = path.join(BIN_DIR, process.platform === 'win32' ? `${name}.exe` : name);
			if (isExecutable(target)) return;
			if (!source) return;
			try {
				fs.symlinkSync(source, target);
			} catch {
				try { fs.copyFileSync(source, target); fs.chmodSync(target, 0o755); } catch {}
			}
		};
		link('ffmpeg', ffmpeg);
		link('ffprobe', ffprobe);
	} catch {}
	ffmpegDirCache = BIN_DIR;
	return BIN_DIR;
}

/* ============================== jobs ============================== */

const jobs = new Map();
const queue = [];
let running = 0;
let cleanupTimer = null;

function ensureDownloadDir() {
	fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
	return DOWNLOAD_DIR;
}

function humanSize(bytes) {
	const value = Number(bytes) || 0;
	if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
	if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MB`;
	if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
	return `${value} B`;
}

export function humanDuration(seconds) {
	const total = Math.round(Number(seconds) || 0);
	if (!total) return '';
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function publicJob(job) {
	if (!job) return null;
	return {
		id: job.id,
		url: job.url,
		kind: job.kind,
		label: job.label,
		title: job.title,
		thumbnail: job.thumbnail,
		status: job.status,
		percent: job.percent,
		speed: job.speed,
		eta: job.eta,
		size: job.size,
		sizeText: job.size ? humanSize(job.size) : job.totalText || '',
		error: job.error,
		downloadedText: job.downloadedText || (job.size ? humanSize(job.size) : ''),
		indeterminate: Boolean(job.indeterminate),
		browserLinkId: job.browserLinkId || '',
		fileReady: job.status === 'done' && !!job.file,
		createdAt: job.createdAt,
	};
}

export function listJobs(owner) {
	const scope = owner === undefined || owner === '*' ? null : String(owner);
	return [...jobs.values()]
		.filter((job) => !scope || job.owner === scope)
		.sort((a, b) => b.createdAt - a.createdAt)
		.map(publicJob);
}

export function getJob(id) {
	return jobs.get(String(id || ''));
}

function ownedJob(id, owner) {
	const job = jobs.get(String(id || ''));
	if (!job) return null;
	if (owner !== undefined && owner !== '*' && job.owner !== String(owner)) return null;
	return job;
}

/* ============================== probing ============================== */

/** True for loopback, link-local, private and CGNAT addresses. */
function isPrivateAddress(address) {
	const value = String(address || '').trim().toLowerCase();
	if (!value) return false;
	if (net.isIPv6(value)) {
		if (value === '::1' || value === '::') return true;
		if (/^f[cd][0-9a-f]{0,2}:/.test(value)) return true;
		if (/^fe[89ab][0-9a-f]:/.test(value)) return true;
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
		return mapped ? isPrivateAddress(mapped[1]) : false;
	}
	if (!net.isIPv4(value)) return false;
	const [a, b] = value.split('.').map(Number);
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 192 && b === 168) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

/** `2130706433`, `0x7f000001` and `017700000001` all mean 127.0.0.1. */
function numericIpv4(host) {
	const value = String(host || '').trim();
	if (!/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(value)) return null;
	const number = /^0x/i.test(value) ? parseInt(value, 16) : /^0/.test(value) && value.length > 1 ? parseInt(value, 8) : Number(value);
	if (!Number.isFinite(number) || number < 0 || number > 0xffffffff) return null;
	return [number >>> 24, (number >>> 16) & 255, (number >>> 8) & 255, number & 255].join('.');
}

/**
 * Reject anything that is not a public http(s) URL, including hosts that only
 * resolve to internal addresses. The panel is admin-only, but a pasted link
 * should never be able to reach the bot's own machine or network.
 */
async function assertPublicUrl(raw) {
	let parsed;
	try {
		parsed = new URL(String(raw || '').trim());
	} catch {
		throw new Error('الرابط غير صالح.');
	}
	if (!/^https?:$/.test(parsed.protocol)) throw new Error('الرابط لازم يبدأ بـhttp أو https.');
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (!host) throw new Error('الرابط غير صالح.');
	if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
		throw new Error('العناوين الداخلية للخادم غير مسموحة.');
	}

	const literal = numericIpv4(host);
	if (literal && isPrivateAddress(literal)) throw new Error('العناوين الداخلية للخادم غير مسموحة.');
	if (net.isIP(host) && isPrivateAddress(host)) throw new Error('العناوين الداخلية للخادم غير مسموحة.');

	if (!literal && !net.isIP(host)) {
		let addresses = [];
		try {
			addresses = await dns.lookup(host, { all: true });
		} catch {
			throw new Error('تعذّر الوصول لهذا النطاق.');
		}
		if (!addresses.length) throw new Error('تعذّر الوصول لهذا النطاق.');
		if (addresses.some((entry) => isPrivateAddress(entry.address))) {
			throw new Error('العناوين الداخلية للخادم غير مسموحة.');
		}
	}
	return parsed.href;
}

function pickHeightLabel(height) {
	return height ? `${height}p` : 'أفضل جودة';
}

function buildVideoChoices(formats) {
	const byHeight = new Map();
	for (const format of formats) {
		const height = Number(format.height) || 0;
		const vcodec = String(format.vcodec || 'none');
		if (vcodec === 'none') continue;
		if (format.protocol === 'mhtml') continue;
		const key = height || 0;
		const size = Number(format.filesize || format.filesize_approx) || 0;
		const previous = byHeight.get(key);
		const isMp4 = String(format.ext || '') === 'mp4';
		const score = (isMp4 ? 1e12 : 0) + size;
		if (!previous || score > previous.score) {
			byHeight.set(key, { height, size, score, ext: format.ext || 'mp4', fps: Number(format.fps) || 0 });
		}
	}
	const choices = [...byHeight.values()]
		.sort((a, b) => b.height - a.height)
		.slice(0, 8)
		.map((entry) => {
			const parts = [pickHeightLabel(entry.height)];
			if (entry.fps && entry.fps >= 50) parts.push(`${Math.round(entry.fps)}fps`);
			if (entry.size) parts.push(`~${humanSize(entry.size)}`);
			return {
				id: `video-${entry.height || 0}`,
				label: `فيديو • ${parts.join(' • ')}`,
				height: entry.height || 0,
			};
		});
	if (!choices.length) choices.push({ id: 'video-0', label: 'فيديو • أفضل جودة متاحة', height: 0 });
	choices.push({ id: 'video-audio-0', label: 'فيديو + صوت • أفضل جودة', height: 0, withAudio: true });
	return choices.map((choice, index) => ({ ...choice, default: index === 0 }));
}

/* ----------------------------------------------------------------------
 * Cookies, friendly errors and the "any link" fallback chain
 * -------------------------------------------------------------------- */

/** Every cookies file the downloader will consider, in priority order. */
function cookieCandidates() {
	return [
		process.env.PANEL_YTDLP_COOKIES ? path.resolve(process.env.PANEL_YTDLP_COOKIES) : null,
		path.join(ROOT, 'data', 'yt-cookies.txt'),
		path.join(ROOT, 'data', 'youtube-cookies.txt'),
	].filter(Boolean);
}

/** A Netscape cookies file unlocks sites that reject datacenter IPs. */
function cookiesFile() {
	for (const candidate of cookieCandidates()) {
		try {
			const stat = fs.statSync(candidate);
			if (stat.isFile() && stat.size > 0) return candidate;
		} catch {}
	}
	return null;
}

/** Where the panel writes cookies it receives: never over a user-managed env path. */
function cookieWritePath() {
	const envPath = process.env.PANEL_YTDLP_COOKIES ? path.resolve(process.env.PANEL_YTDLP_COOKIES) : null;
	return envPath || path.join(ROOT, 'data', 'yt-cookies.txt');
}

const YOUTUBE_AUTH_COOKIES = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID'];

function netscapeLines(text) {
	return String(text || '')
		.split(/\r?\n/)
		.filter((line) => /^#/i.test(line.trim()) ? /^#HttpOnly_/i.test(line.trim()) : line.includes('\t'))
		.filter((line) => line.split('\t').length >= 7);
}

/**
 * Accept either a Netscape cookies file or a browser "Cookie:" header string and
 * turn it into something yt-dlp understands. Returns null when nothing usable.
 */
export function normalizeCookiesText(text) {
	const raw = String(text || '').trim();
	if (!raw) return null;
	const netscape = netscapeLines(raw);
	if (netscape.length) {
		const domain = netscape.some((line) => /youtube\.google\.com|(^|\.)youtube\.com/i.test(line)) ? 'youtube' : 'site';
		return { text: `${netscape.join('\n')}\n`, count: netscape.length, domain };
	}
	// "Cookie: a=1; b=2" or a bare "a=1; b=2" copy from DevTools.
	const header = raw.replace(/^cookie\s*:\s*/i, '').replace(/\s+/g, ' ');
	const pairs = header.split(';').map((part) => part.trim()).filter((part) => /^[^=\s]+=[^=]/.test(part));
	if (!pairs.length) return null;
	const expires = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
	const lines = pairs.map((pair) => {
		const index = pair.indexOf('=');
		return ['.youtube.com', 'TRUE', '/', 'TRUE', String(expires), pair.slice(0, index).trim(), pair.slice(index + 1)].join('\t');
	});
	return { text: `# Netscape HTTP Cookie File\n${lines.join('\n')}\n`, count: lines.length, domain: 'youtube' };
}

/** Cookies whose expiry alone is enough to call a session dead. */
const YOUTUBE_SESSION_COOKIES = ['__Secure-1PSID', 'SID', 'SAPISID'];

// A cookies file is only "ready" once YouTube actually accepts it, so the test
// result is cached per file version and reused by the (fast) status endpoint.
const COOKIE_TEST_URL = process.env.PANEL_YTDLP_TEST_URL || 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const COOKIE_TEST_TIMEOUT_MS = 25_000;
const COOKIE_TEST_TTL_MS = 10 * 60 * 1000;
let cookieTest = null; // { key, at, health, healthText, detail }

function cookieFileKey(file) {
	try {
		const stat = fs.statSync(file);
		return `${path.resolve(file)}:${stat.size}:${Math.round(stat.mtimeMs)}`;
	} catch {
		return `${path.resolve(file)}:missing`;
	}
}

function validCookieTest(file) {
	if (!cookieTest) return null;
	if (cookieTest.key !== cookieFileKey(file)) return null;
	if (Date.now() - cookieTest.at > COOKIE_TEST_TTL_MS) return null;
	return cookieTest;
}

function readCookieRows(file) {
	let lines = [];
	try { lines = netscapeLines(fs.readFileSync(file, 'utf8')); } catch { return []; }
	const rows = [];
	for (const line of lines) {
		const parts = line.replace(/^#HttpOnly_/i, '').split('\t');
		if (parts.length < 7) continue;
		rows.push({ domain: parts[0], expiry: Number(parts[4]) || 0, name: parts[5], value: parts.slice(6).join('\t') });
	}
	return rows;
}

/** The Cookie header YouTube itself would receive, minus expired entries. */
function youtubeCookieHeader(file) {
	const now = Math.floor(Date.now() / 1000);
	const pairs = [];
	for (const row of readCookieRows(file)) {
		// Session cookies often sit on .google.com while the rest are on .youtube.com.
		if (!/youtube\.com$/i.test(row.domain) && !/google\.com$/i.test(row.domain)) continue;
		if (row.expiry > 0 && row.expiry < now) continue;
		if (!row.value) continue;
		pairs.push(`${row.name}=${row.value}`);
	}
	return pairs.join('; ');
}

/**
 * Ask YouTube's own homepage whether this cookie header is a signed-in account.
 * ytcfg carries LOGGED_IN, which only a live session gets — a good file and a
 * revoked one look identical on disk but not here.
 */
async function checkYoutubeLogin(file) {
	const cookie = youtubeCookieHeader(file);
	if (!cookie) return { loggedIn: false, detail: 'مفيش كوكيز يوتيوب صالحة جوه الملف' };
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 20_000);
	try {
		const { response } = await safeFetch('https://www.youtube.com/', {
			maxRedirects: 3,
			signal: controller.signal,
			headers: {
				cookie,
				'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
				'accept-language': 'en-US,en;q=0.9',
				accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
			},
		});
		if (!response || !response.ok) {
			return { unknown: true, detail: `يوتيوب ردّ ${response ? response.status : 'بدون رد'}` };
		}
		const html = (await response.text()).slice(0, 3_000_000);
		if (/"LOGGED_IN":\s*true/.test(html)) return { loggedIn: true };
		if (/"LOGGED_IN":\s*false/.test(html)) return { loggedIn: false, detail: 'يوتيوب شاف الطلب كزائر مش مسجّل' };
		return { unknown: true, detail: 'مقدرتش أقرا حالة الدخول من رد يوتيوب' };
	} catch (err) {
		return { unknown: true, detail: err?.message || 'فشل الوصول ليوتيوب' };
	} finally {
		clearTimeout(timer);
	}
}

/** Which cookies are loaded, and what we honestly know about them. */
export function cookiesSummary() {
	const file = cookiesFile();
	if (!file) {
		return {
			present: false, path: null, count: 0, youtube: false, loggedIn: false,
			expired: [], updatedAt: null, checkedAt: null,
			health: 'none', healthText: 'لا توجد كوكيز محفوظة',
		};
	}
	let stat = null;
	try { stat = fs.statSync(file); } catch {}
	const rows = readCookieRows(file);
	const names = new Set(rows.map((row) => row.name));
	const youtube = rows.some((row) => /youtube\.com|youtube\.google\.com|google\.com/i.test(row.domain));
	const loggedIn = YOUTUBE_AUTH_COOKIES.some((name) => names.has(name));
	const now = Math.floor(Date.now() / 1000);
	const expired = rows
		.filter((row) => YOUTUBE_SESSION_COOKIES.includes(row.name) && row.expiry > 0 && row.expiry < now)
		.map((row) => row.name);

	const cached = validCookieTest(file);
	let health = 'unverified';
	let healthText = 'موجودة بس لسه ما اتفحصتش — اضغط «اختبار الكوكيز»';
	let checkedAt = null;
	if (cached) {
		health = cached.health;
		healthText = cached.healthText;
		checkedAt = new Date(cached.at).toISOString();
	} else if (!loggedIn) {
		healthText = 'محمّلة بس مفيش كوكيز تسجيل دخول واضحة — يوتيوب غالباً هيرفضها';
	} else if (expired.length) {
		health = 'expired';
		healthText = `موجودة بس منتهية ⚠ (${expired.join('، ')}) — يوتيوب هيرفضها، الصق كوكيز جديدة`;
	}

	return {
		present: true,
		path: path.relative(ROOT, file) || file,
		count: rows.length,
		youtube,
		loggedIn,
		expired,
		updatedAt: stat ? stat.mtime.toISOString() : null,
		health,
		healthText,
		checkedAt,
	};
}

/** Confirm the file also works for a real download request (not just on paper). */
function runCookieProbe(runner, file) {
	const args = [
		...runner.prefix,
		...proxyArgs(),
		'--no-playlist',
		'--no-warnings',
		'--no-progress',
		'--simulate',
		'--no-call-home',
		'--cookies',
		file,
		'--print',
		'%(id)s',
		COOKIE_TEST_URL,
	];
	return new Promise((resolve, reject) => {
		const child = spawn(runner.bin, args, { windowsHide: true });
		let out = '';
		let err = '';
		const timer = setTimeout(() => {
			try { child.kill('SIGKILL'); } catch {}
			reject(new Error('انتهت مهلة اختبار الكوكيز. جرّب تاني.'));
		}, COOKIE_TEST_TIMEOUT_MS);
		child.stdout.on('data', (chunk) => { out += chunk; });
		child.stderr.on('data', (chunk) => { err = (err + chunk).slice(-4000); });
		child.on('error', (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			if (code === 0 && out.trim()) return resolve(out.trim());
			const line = err.split(/\r?\n/).filter(Boolean).pop() || `yt-dlp exited with code ${code}`;
			reject(new Error(line));
		});
	});
}

/**
 * Test the saved cookies against YouTube. A stale, revoked or expired file looks
 * identical to a fresh one from the outside, so "ready" must mean "accepted",
 * not "a file exists". Results are cached for COOKIE_TEST_TTL_MS per file version.
 */
export async function verifyCookies({ force = false } = {}) {
	const file = cookiesFile();
	if (!file) return cookiesSummary();
	if (!force && validCookieTest(file)) return cookiesSummary();

	const remember = (health, healthText, detail = '') => {
		cookieTest = { key: cookieFileKey(file), at: Date.now(), health, healthText, detail };
		return cookiesSummary();
	};

	// 1) Are the cookies still a signed-in session, as YouTube sees it?
	const login = await checkYoutubeLogin(file);
	if (login.unknown) {
		return remember('unverified', `موجودة، ومعرفتش أختبرها (${login.detail}) — جرّب «اختبار الكوكيز» تاني`, login.detail);
	}
	if (!login.loggedIn) {
		return remember('rejected', `موجودة بس يوتيوب مش شايفها تسجيل دخول ✗ (${login.detail}) — منتهية أو ملغية، الصق كوكيز جديدة من حساب مسجّل`, login.detail);
	}

	// 2) Signed in — does a real download request actually go through?
	const runner = resolveYtDlp({ refresh: true });
	if (!runner) {
		return remember('login_ok', 'الكوكيز صالحة ✓ الحساب مسجّل — بس محرّك التحميل غير مثبّت فمش قادر أختبر التحميل', 'YTDLP_MISSING');
	}
	try {
		await runCookieProbe(runner, file);
		return remember('verified', 'اتفحصت ✓ الحساب مسجّل ويوتيوب قبل الكوكيز');
	} catch (err) {
		const message = cleanYtDlpError(err?.message || 'فشل اختبار التحميل');
		if (/not a bot|sign in to confirm|confirm you/i.test(message)) {
			return remember('blocked', `الكوكيز صالحة ✓ بس يوتيوب لسه بيعتبر الخادم بوت ✗ (${message}) — المشكلة في عنوان الخادم نفسه، الحل بروكسي سكني أو التحميل من جهازك`, message);
		}
		return remember('login_ok', `الكوكيز صالحة ✓ (الحساب مسجّل) — التحميل نفسه مردّش عليه (${message})`, message);
	}
}

/** Save cookies pasted in the panel, so a blocked host can be fixed without SSH. */
export function saveCookiesText(text) {
	const normalized = normalizeCookiesText(text);
	if (!normalized) throw new Error('لم أجد كوكيز صالحة في النص — الصق محتوى ملف Netscape أو هيدر Cookie كامل.');
	const target = cookieWritePath();
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, normalized.text, { mode: 0o600 });
	try { fs.chmodSync(target, 0o600); } catch {}
	cookieTest = null;
	return { ok: true, saved: normalized.count, domain: normalized.domain, ...cookiesSummary(), path: path.relative(ROOT, target) || target };
}

/** Remove the file the panel wrote (leaves an env/PANEL_YTDLP_COOKIES file alone). */
export function clearCookies() {
	const target = cookieWritePath();
	let removed = false;
	try {
		fs.rmSync(target, { force: true });
		removed = true;
	} catch {}
	cookieTest = null;
	return { ok: true, removed, ...cookiesSummary() };
}

function isYouTubeUrl(url) {
	try {
		const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
		return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com');
	} catch {
		return false;
	}
}

function hintForYtError(message) {
	const text = String(message || '').toLowerCase();
	if (/not a bot|sign in to confirm|cookie/i.test(text)) {
		return 'يوتيوب اعتبر الخادم بوتاً (Sign in to confirm you’re not a bot) — ده حجب بعنوان الـIP. الحل: اللوحة ← التحميلات ← «كوكيز يوتيوب» والصق كوكيز حساب مسجّل، ولو لسه بيرفض اضبط PANEL_YTDLP_PROXY ببروكسي/خروج مختلف.';
	}
	if (/this content isn.t available|content isn.t available/i.test(text)) {
		return 'يوتيوب ردّ برسالة «المحتوى غير متاح» وهو في الغالب حجب الخادم (أو فيديو مقيّد بعمر/بلد). حدّث كوكيز يوتيوب من اللوحة ثم أعد المحاولة.';
	}
	if (/video unavailable|not available|removed|deleted|private video|members-only|does not exist/i.test(text)) {
		return 'الفيديو غير متاح من المصدر نفسه (محذوف أو خاص أو مقيّد في بلد الخادم) — جرّب رابطاً آخر.';
	}
	if (/drm|protected/i.test(text)) {
		return 'الفيديو محمي بـDRM ولا يمكن تنزيله بأي أداة.';
	}
	if (/unsupported url/i.test(text)) {
		return 'الرابط غير مدعوم مباشرة ولم نجد ملف وسائط داخل الصفحة — جرّب رابط الملف نفسه (mp4/m3u8/mp3).';
	}
	if (/logged|login|authentication|username and password|account/i.test(text)) {
		return 'الموقع يطلب تسجيل دخول؛ ضع كوكيز الموقع في data/yt-cookies.txt ثم أعد المحاولة.';
	}
	if (/timed out|timeout|temporar|unable to download webpage/i.test(text)) {
		return 'الموقع تأخر أو حجب الرد؛ جرّب مرة أخرى أو استخدم رابطاً مباشراً.';
	}
	return '';
}

/** Error message the panel shows: yt-dlp text first, then an actionable hint. */
function withHint(message) {
	// yt-dlp appends a documentation tail ("Use --cookies ... See https://... for tips").
	// Cut it at the first sign of it so the message stays readable.
	const cut = cleanYtDlpError(message).search(/\b(Use|See|Also)\s+(--|https?:)/i);
	const clean = (cut > 0 ? cleanYtDlpError(message).slice(0, cut) : cleanYtDlpError(message))
		.replace(/[\s,;:.-]+$/, '')
		.trim();
	const hint = hintForYtError(clean);
	return hint ? `${clean} — ${hint}` : clean;
}

function parseProbeJson(stdout) {
	const info = JSON.parse(stdout);
	if (info && info._type === 'playlist' && Array.isArray(info.entries) && info.entries.length) {
		return info.entries.find(Boolean) || info;
	}
	return info;
}

function probeResultFromInfo(info, runner, url) {
	const formats = Array.isArray(info.formats) ? info.formats : [];
	const videoChoices = buildVideoChoices(formats);
	const audioChoices = AUDIO_CHOICES.map((choice, index) => ({ ...choice, default: index === 0 }));
	return {
		ok: true,
		url,
		title: String(info.title || info.id || 'وسائط'),
		uploader: String(info.uploader || info.channel || info.creator || ''),
		thumbnail: String(info.thumbnail || ''),
		duration: humanDuration(info.duration),
		durationSeconds: Number(info.duration) || 0,
		site: String(info.extractor_key || info.extractor || ''),
		isLive: Boolean(info.is_live),
		choices: videoChoices,
		audioChoices,
		engine: runner.version,
	};
}

/** Run yt-dlp -J and resolve with its JSON on stdout. */
function runProbeJson(runner, url, extraArgs = [], timeoutMs = PROBE_TIMEOUT_MS, { useCookies = true } = {}) {
	const args = [
		...runner.prefix,
		...proxyArgs(),
		'--no-playlist',
		'--no-warnings',
		'--no-progress',
		'--skip-download',
		'--no-call-home',
		'-J',
		...extraArgs,
		url,
	];
	const location = ffmpegLocation();
	if (location) args.unshift('--ffmpeg-location', location);
	const cookies = useCookies ? cookiesFile() : null;
	if (cookies) args.push('--cookies', cookies);

	return new Promise((resolve, reject) => {
		const child = spawn(runner.bin, args, { windowsHide: true });
		let out = '';
		let err = '';
		const timer = setTimeout(() => {
			try { child.kill('SIGKILL'); } catch {}
			reject(new Error('انتهت مهلة قراءة بيانات الرابط.'));
		}, timeoutMs);
		child.stdout.on('data', (chunk) => {
			out += chunk;
			if (out.length > 48 * 1024 * 1024) {
				try { child.kill('SIGKILL'); } catch {}
				reject(new Error('بيانات الرابط أكبر من المتوقع.'));
			}
		});
		child.stderr.on('data', (chunk) => {
			err = (err + chunk).slice(-4000);
		});
		child.on('error', (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			if (code === 0 && out.trim()) return resolve(out);
			const line = err.split(/\r?\n/).filter(Boolean).pop() || `yt-dlp exited with code ${code}`;
			reject(new Error(cleanYtDlpError(line)));
		});
	});
}

/* -------------------- "any link" fallback: page media -------------------- */

const MEDIA_URL_RE = /\.(?:mp4|m4v|webm|m3u8|mp3|m4a|aac|ogg|opus|wav|flac|mov)(?:[?#]|$)/i;

function decodeHtmlEntities(text) {
	return String(text || '')
		.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>');
}

/** Collect every media URL a page advertises (og:video, <video>, JSON-LD, bare links). */
export function extractMediaCandidates(html, baseUrl) {
	const found = new Set();
	const push = (raw) => {
		if (!raw) return;
		try {
			const absolute = new URL(String(raw).replace(/&amp;/g, '&').replace(/\\\//g, '/'), baseUrl).href;
			if (!/^https?:/i.test(absolute)) return;
			found.add(absolute);
		} catch {}
	};

	for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
		if (!/(og:video|og:audio|twitter:player:stream|contentUrl)/i.test(tag)) continue;
		const match = tag.match(/content\s*=\s*["']([^"']+)["']/i);
		if (match) push(match[1]);
	}
	for (const tag of html.match(/<(?:video|source|audio)\b[^>]*>/gi) || []) {
		const match = tag.match(/src\s*=\s*["']([^"']+)["']/i);
		if (match) push(match[1]);
	}
	for (const item of html.match(/"contentUrl"\s*:\s*"([^"]+)"/gi) || []) {
		const match = item.match(/"contentUrl"\s*:\s*"([^"]+)"/i);
		if (match) push(match[1].replace(/\\u0026/g, '&'));
	}
	for (const item of html.match(/https?:\/\/[^\s"'<>\\]+?\.(?:mp4|m4v|webm|m3u8|mp3|m4a|aac|ogg|opus)(?:\?[^\s"'<>\\]*)?/gi) || []) {
		push(item);
	}

	return Array.from(found).filter((candidate) => MEDIA_URL_RE.test(candidate)).slice(0, 8);
}

async function fetchPageHtml(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15_000);
	try {
		const { response } = await safeFetch(url, {
			maxRedirects: 4,
			signal: controller.signal,
			headers: {
				'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
				accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
			},
		});
		if (!response || !response.ok) return null;
		const type = String(response.headers.get('content-type') || '');
		if (!/text\/html|application\/xhtml|text\/plain|application\/json/i.test(type)) return null;
		const declared = Number(response.headers.get('content-length') || 0);
		if (declared > 4 * 1024 * 1024) return null;
		const html = await response.text();
		return { html: html.slice(0, 1_500_000), url: response.url || url };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** Ask the candidate URL what it is; returns the content-type or '' when unusable. */
async function mediaContentType(url) {
	const probe = async (method) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 10_000);
		try {
			const { response } = await safeFetch(url, {
				maxRedirects: 4,
				method,
				signal: controller.signal,
				headers: { range: 'bytes=0-1', 'user-agent': 'Mozilla/5.0' },
			});
			if (!response || (!response.ok && response.status !== 206)) return '';
			const size = Number(response.headers.get('content-range')?.split('/').pop() || response.headers.get('content-length') || 0);
			if (size > MAX_FILE_BYTES) return '';
			return String(response.headers.get('content-type') || '').toLowerCase();
		} catch {
			return '';
		} finally {
			clearTimeout(timer);
		}
	};
	const head = await probe('HEAD');
	if (head && /^(video|audio)\/|mpegurl/i.test(head)) return head;
	const ranged = await probe('GET');
	return ranged && /^(video|audio)\/|mpegurl|octet-stream/i.test(ranged) ? ranged : '';
}

async function probeEmbeddedMedia(pageUrl, runner) {
	const page = await fetchPageHtml(pageUrl);
	if (!page) return null;

	const title = decodeHtmlEntities(
		(page.html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)/i) || [])[1]
		|| (page.html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1]
		|| 'وسائط',
	).trim();
	const thumbnail = (page.html.match(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)/i) || [])[1] || '';

	for (const candidate of extractMediaCandidates(page.html, page.url)) {
		const type = await mediaContentType(candidate);
		if (!type) continue;
		const choices = buildVideoChoices([]);
		return {
			ok: true,
			url: candidate,
			pageUrl,
			title: title.slice(0, 180) || 'وسائط',
			uploader: (() => { try { return new URL(pageUrl).hostname; } catch { return ''; } })(),
			thumbnail,
			duration: '',
			durationSeconds: 0,
			site: 'صفحة وسائط',
			isLive: false,
			choices: choices.map((choice, index) => ({ ...choice, default: index === 0 })),
			audioChoices: AUDIO_CHOICES.map((choice, index) => ({ ...choice, default: index === 0 })),
			engine: runner.version,
		};
	}
	return null;
}

/* -------------------- YouTube metadata for blocked probes -------------------- */

async function youtubeMeta(url) {
	if (!isYouTubeUrl(url)) return null;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 8_000);
	try {
		const { response } = await safeFetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, {
			maxRedirects: 2,
			signal: controller.signal,
		});
		if (!response || !response.ok) return null;
		const data = await response.json();
		return data && data.title ? { title: decodeHtmlEntities(data.title), author: String(data.author_name || '') } : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/* -------------------- probe -------------------- */

/**
 * Read metadata for a URL and return the quality menu the panel shows.
 * Accepts anything: yt-dlp's supported sites first, then a generic page scan
 * (og:video / <video> / m3u8 / bare media links) so unsupported pages still
 * download, and it explains exactly what to fix when a site refuses.
 */
export async function probeMedia(rawUrl) {
	// People paste "youtu.be/x" or "www.site.com/v/1" without a scheme.
	const cleaned = String(rawUrl || '').trim();
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;
	const url = await assertPublicUrl(withScheme);
	const runner = resolveYtDlp({ refresh: true });
	if (!runner) {
		const err = new Error('محرّك التحميل (yt-dlp) غير مثبّت على هذا الخادم.');
		err.code = 'YTDLP_MISSING';
		throw err;
	}
	let info = null;
	const failures = [];

	try {
		info = parseProbeJson(await runProbeJson(runner, url));
	} catch (err) {
		failures.push(err);
	}

	// The host's IP is what YouTube blocks, so before retrying player clients
	// (slow, and pointless on a flagged address) let a public resolver extract it.
	if (!info) {
		const remote = await resolveRemoteMedia(url);
		if (remote) return remoteProbeResult(remote, url);
	}

	if (!info && isYouTubeUrl(url)) {
		// Some blocked IPs still work with another player client, and a stale cookie
		// file can make the block worse — so try both, and keep the clearest reason.
		const clientArgs = ['--extractor-args', 'youtube:player_client=default,android,web_safari,tv'];
		const attempts = [{ useCookies: true, args: clientArgs }];
		if (cookiesFile()) attempts.push({ useCookies: false, args: clientArgs });
		for (const attempt of attempts) {
			try {
				info = parseProbeJson(await runProbeJson(runner, url, attempt.args, PROBE_TIMEOUT_MS, { useCookies: attempt.useCookies }));
				break;
			} catch (err) {
				failures.push(err);
			}
		}
	}

	if (info) return probeResultFromInfo(info, runner, url);

	// The clearest reason wins: a bot/cookie gate is far more actionable than the
	// "content isn't available" an embedded client returns when it is blocked.
	const failure = failures.find((err) => /not a bot|confirm you|login|authentication/i.test(err.message))
		|| failures.find((err) => !/this content isn.t available|video is unavailable/i.test(err.message))
		|| failures[0];

	const embedded = await probeEmbeddedMedia(url, runner);
	if (embedded) return embedded;

	const meta = await youtubeMeta(url);
	const message = withHint(failure?.message || 'تعذّر قراءة الرابط.');
	throw new Error(meta ? `${message} (يوتيوب: ${meta.title})` : message);
}

/* ============================== downloading ============================== */

function cleanYtDlpError(message) {
	return String(message || 'فشل التحميل')
		.replace(/^ERROR:\s*/i, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 240);
}

function progressArgs() {
	return [
		'--newline',
		'--progress',
		'--progress-template',
		'download:P|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes_estimate)s',
	];
}

function buildDownloadArgs(runner, job) {
	const args = [
		...runner.prefix,
		...proxyArgs(),
		'--no-playlist',
		'--no-warnings',
		'--newline',
		'--no-mtime',
		// Keep titles readable but never let a title contain a path separator.
		'--windows-filenames',
		'--concurrent-fragments',
		String(Math.min(4, Math.max(1, Number(process.env.PANEL_DOWNLOAD_FRAGMENTS) || 4))),
		'--retries',
		'3',
		'--fragment-retries',
		'5',
		...progressArgs(),
		'-o',
		path.join(job.dir, '%(title).100B.%(ext)s'),
	];

	const location = ffmpegLocation();
	if (location) args.push('--ffmpeg-location', location);
	const limit = job.maxBytes || MAX_FILE_BYTES;
	if (limit < MAX_FILE_BYTES) args.push('--max-filesize', `${Math.floor(limit / (1024 * 1024))}M`);
	const cookies = cookiesFile();
	if (cookies) args.push('--cookies', cookies);

	if (job.kind === 'audio') {
		const choice = AUDIO_CHOICES.find((item) => item.id === job.label) || AUDIO_CHOICES[0];
		args.push('-f', 'ba[ext=m4a]/ba/b', '-x', '--audio-format', choice.format || 'm4a');
		if (choice.quality) args.push('--audio-quality', choice.quality);
	} else {
		const height = Number(job.height) || 0;
		const cap = height ? `[height<=${height}]` : '';
		const selector = height
			? `bv*${cap}[vcodec^=avc1]+ba[ext=m4a]/bv*${cap}+ba/b${cap}/b`
			: 'bv*[vcodec^=avc1]+ba[ext=m4a]/bv*+ba/b';
		args.push('-f', selector, '--merge-output-format', 'mp4');
	}

	args.push(job.url);
	return args;
}

function startProcess(job) {
	if (job.remote) {
		startRemoteDownload(job);
		return;
	}
	const runner = resolveYtDlp();
	if (!runner) {
		finishJob(job, { status: 'error', error: 'محرّك التحميل (yt-dlp) غير مثبّت على هذا الخادم.' });
		return;
	}

	job.status = 'running';
	job.startedAt = Date.now();
	job.percent = 0;
	running += 1;

	let child;
	try {
		child = spawn(runner.bin, buildDownloadArgs(runner, job), { windowsHide: true });
	} catch (err) {
		running -= 1;
		finishJob(job, { status: 'error', error: withHint(err.message) });
		return;
	}
	job.proc = child;

	const timeout = setTimeout(() => {
		job.timedOut = true;
		try { child.kill('SIGKILL'); } catch {}
	}, JOB_TIMEOUT_MS);

	let stderrTail = '';
	const onLine = (line) => {
		if (line.startsWith('P|')) {
			const [, percentText, speedText, etaText, downloadedText, totalText] = line.split('|');
			const percent = parseFloat(String(percentText || '').replace('%', '').trim());
			if (Number.isFinite(percent)) job.percent = Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
			job.speed = String(speedText || '').trim() || job.speed;
			job.eta = String(etaText || '').trim() || job.eta;
			const total = Number(totalText) || 0;
			if (total > 0) job.totalText = humanSize(total);
			if (total > (job.maxBytes || MAX_FILE_BYTES)) {
				job.tooBig = true;
				try { child.kill('SIGKILL'); } catch {}
			}
			const downloaded = Number(downloadedText) || 0;
			if (downloaded > 0) job.downloadedText = humanSize(downloaded);
		}
	};

	let buffer = '';
	child.stdout.on('data', (chunk) => {
		buffer += chunk;
		if (buffer.length > 200_000) buffer = buffer.slice(-100_000);
		let index;
		while ((index = buffer.indexOf('\n')) >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (line) onLine(line);
		}
	});
	child.stderr.on('data', (chunk) => {
		stderrTail = (stderrTail + chunk).slice(-4000);
	});

	child.on('error', (err) => {
		clearTimeout(timeout);
		job.proc = null;
		running -= 1;
		finishJob(job, { status: 'error', error: withHint(err.message) });
		pumpQueue();
	});

	child.on('close', (code) => {
		clearTimeout(timeout);
		job.proc = null;
		running -= 1;
		if (job.cancelled) {
			finishJob(job, { status: 'cancelled' });
		} else if (job.tooBig) {
			finishJob(job, { status: 'error', error: `الملف أكبر من الحد المسموح (${humanSize(job.maxBytes || MAX_FILE_BYTES)}).` });
		} else if (job.timedOut) {
			finishJob(job, { status: 'error', error: 'انتهت مهلة التحميل.' });
		} else if (code !== 0) {
			const lastLine = stderrTail.split(/\r?\n/).filter(Boolean).pop() || `yt-dlp exited with code ${code}`;
			// A blocked IP is not a dead end: the resolver extracts from its own
			// servers, so retry the same choice through it before giving up.
			if (!job.remoteTried && /not a bot|confirm you|content isn.t available|video unavailable|sign in|login required/i.test(lastLine)) {
				job.remoteTried = true;
				job.remote = true;
				job.percent = 0;
				job.speed = '';
				job.eta = '';
				try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch {}
				fs.mkdirSync(job.dir, { recursive: true });
				startRemoteDownload(job);
				pumpQueue();
				return;
			}
			finishJob(job, { status: 'error', error: withHint(lastLine) });
		} else {
			const file = biggestFile(job.dir);
			if (!file) {
				const limit = job.maxBytes || MAX_FILE_BYTES;
				finishJob(job, {
					status: 'error',
					error: limit < MAX_FILE_BYTES
						? `لم يتم تنزيل الملف: على الأغلب أكبر من الحد المسموح (${humanSize(limit)}) أو الرابط لا يحتوي وسائط.`
						: 'انتهى التحميل بدون ملف — الرابط قد لا يحتوي على وسائط قابلة للتنزيل.',
				});
			} else if (file.size > (job.maxBytes || MAX_FILE_BYTES)) {
				finishJob(job, { status: 'error', error: `الملف أكبر من الحد المسموح (${humanSize(job.maxBytes || MAX_FILE_BYTES)}).` });
			} else {
				finishJob(job, { status: 'done', file: file.path, size: file.size, percent: 100 });
			}
		}
		pumpQueue();
	});
}

function biggestFile(dir) {
	let best = null;
	let entries = [];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (/\.(part|ytdl|tmp)$/i.test(entry.name)) continue;
		if (/\.(jpg|jpeg|png|webp|vtt|srt|description|info\.json)$/i.test(entry.name)) continue;
		const full = path.join(dir, entry.name);
		try {
			const stat = fs.statSync(full);
			if (!best || stat.size > best.size) best = { path: full, size: stat.size };
		} catch {}
	}
	return best;
}

function finishJob(job, patch) {
	Object.assign(job, patch, { finishedAt: Date.now() });
	if (job.status !== 'done') {
		try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch {}
	}
	scheduleCleanup();
}

function pumpQueue() {
	while (running < MAX_CONCURRENT && queue.length) {
		const job = queue.shift();
		if (!job || job.cancelled) continue;
		startProcess(job);
	}
}

function scheduleCleanup() {
	if (cleanupTimer) return;
	cleanupTimer = setTimeout(() => {
		cleanupTimer = null;
		sweep();
	}, 5 * 60_000);
	if (cleanupTimer.unref) cleanupTimer.unref();
}

function sweep() {
	const now = Date.now();
	for (const job of [...jobs.values()]) {
		if (job.status === 'running' || job.status === 'queued') continue;
		if (job.finishedAt && now - job.finishedAt < JOB_TTL_MS) continue;
		try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch {}
		jobs.delete(job.id);
	}
	const kept = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(MAX_JOBS_KEPT);
	for (const job of [...jobs.values()]) {
		if (!kept.includes(job)) jobs.delete(job.id);
	}
	if (jobs.size) scheduleCleanup();
}

export async function startDownloadJob({ url, choiceId, title, thumbnail, owner, maxBytes, remote } = {}) {
	const target = await assertPublicUrl(url);
	const isRemote = Boolean(remote);
	const runner = isRemote ? null : resolveYtDlp();
	if (!runner && !isRemote) throw new Error('محرّك التحميل (yt-dlp) غير مثبّت على هذا الخادم.');

	const scope = String(owner || '');
	if (scope) {
		const mine = [...jobs.values()].filter(
			(job) => job.owner === scope && (job.status === 'queued' || job.status === 'running')
		).length;
		if (mine >= 2) throw new Error('عندك تحميلان في الانتظار — استنى واحد منهم يخلص.');
	}

	const audioChoice = AUDIO_CHOICES.find((item) => item.id === choiceId);
	const remoteAudio = isRemote && /^audio-/i.test(String(choiceId || ''));
	const videoMatch = /^video(?:-audio)?-(\d+)$/.exec(String(choiceId || ''));
	if (!audioChoice && !remoteAudio && !videoMatch) throw new Error('اختر جودة صالحة.');

	if (jobs.size >= MAX_JOBS_KEPT) {
		const finished = [...jobs.values()]
			.filter((job) => job.status === 'done' || job.status === 'error' || job.status === 'cancelled')
			.sort((a, b) => a.createdAt - b.createdAt)[0];
		if (finished) {
			try { fs.rmSync(finished.dir, { recursive: true, force: true }); } catch {}
			jobs.delete(finished.id);
		}
	}

	const id = crypto.randomBytes(6).toString('hex');
	const dir = path.join(ensureDownloadDir(), id);
	fs.mkdirSync(dir, { recursive: true });

	const job = {
		id,
		url: target,
		owner: scope,
		maxBytes: Math.max(16 * 1024 * 1024, Math.min(Number(maxBytes) || MAX_FILE_BYTES, MAX_FILE_BYTES)),
		dir,
		kind: audioChoice || remoteAudio ? 'audio' : 'video',
		label: audioChoice ? audioChoice.id : String(choiceId),
		height: videoMatch ? Number(videoMatch[1]) : 0,
		remote: isRemote,
		title: String(title || '').slice(0, 160),
		thumbnail: String(thumbnail || ''),
		status: 'queued',
		percent: 0,
		speed: '',
		eta: '',
		size: 0,
		createdAt: Date.now(),
		file: null,
		error: null,
	};
	jobs.set(id, job);
	queue.push(job);
	pumpQueue();
	scheduleCleanup();
	return publicJob(job);
}

export function cancelJob(id, owner) {
	const job = ownedJob(id, owner);
	if (!job) return { ok: false, error: 'الوظيفة غير موجودة.' };
	if (job.status === 'queued') {
		job.cancelled = true;
		const index = queue.indexOf(job);
		if (index >= 0) queue.splice(index, 1);
		finishJob(job, { status: 'cancelled' });
		return { ok: true };
	}
	if (job.status === 'running') {
		job.cancelled = true;
		try { job.abort?.(); } catch {}
		try { job.proc?.kill('SIGKILL'); } catch {}
		return { ok: true };
	}
	return { ok: false, error: 'الوظيفة انتهت بالفعل.' };
}

export function removeJob(id, owner) {
	const job = ownedJob(id, owner);
	if (!job) return { ok: false };
	if (job.status === 'running' || job.status === 'queued') return { ok: false, error: 'أوقف التحميل أولاً.' };
	try { fs.rmSync(job.dir, { recursive: true, force: true }); } catch {}
	jobs.delete(job.id);
	return { ok: true };
}

/* ============================== file streaming ============================== */

function contentTypeFor(file) {
	const ext = path.extname(file).toLowerCase();
	if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
	if (ext === '.webm') return 'video/webm';
	if (ext === '.mkv') return 'video/x-matroska';
	if (ext === '.mp3') return 'audio/mpeg';
	if (ext === '.m4a') return 'audio/mp4';
	if (ext === '.opus') return 'audio/ogg';
	if (ext === '.ogg' || ext === '.oga') return 'audio/ogg';
	if (ext === '.wav') return 'audio/wav';
	if (ext === '.flac') return 'audio/flac';
	return 'application/octet-stream';
}

function downloadNameFor(job, file) {
	const base = String(job.title || path.basename(file, path.extname(file)))
		.replace(/[\\/:*?"<>|\r\n]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 90) || 'download';
	return `${base}${path.extname(file)}`;
}

/**
 * Stream a finished job's file to the browser. Range requests are honoured so
 * browsers can resume and the process never buffers the whole video.
 */
export function streamJobFile(req, res, id, owner) {
	const job = ownedJob(id, owner);
	if (!job || job.status !== 'done' || !job.file) {
		res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
		return res.end(JSON.stringify({ ok: false, error: 'الملف غير متاح أو انتهت صلاحيته.' }));
	}

	let stat;
	try {
		stat = fs.statSync(job.file);
	} catch {
		res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
		return res.end(JSON.stringify({ ok: false, error: 'حُذف الملف من الخادم.' }));
	}

	const type = contentTypeFor(job.file);
	const name = downloadNameFor(job, job.file);
	const headers = {
		'Content-Type': type,
		'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
		'Accept-Ranges': 'bytes',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
	};

	const range = req.headers.range;
	if (range) {
		const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
		if (!match) {
			res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
			return res.end();
		}
		let start = match[1] ? Number(match[1]) : 0;
		let end = match[2] ? Number(match[2]) : stat.size - 1;
		if (!match[1] && match[2]) {
			start = Math.max(0, stat.size - Number(match[2]));
			end = stat.size - 1;
		}
		if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
			res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
			return res.end();
		}
		end = Math.min(end, stat.size - 1);
		res.writeHead(206, {
			...headers,
			'Content-Range': `bytes ${start}-${end}/${stat.size}`,
			'Content-Length': String(end - start + 1),
		});
		if (req.method === 'HEAD') return res.end();
		const stream = fs.createReadStream(job.file, { start, end });
		stream.on('error', () => res.destroy());
		return stream.pipe(res);
	}

	res.writeHead(200, { ...headers, 'Content-Length': String(stat.size) });
	if (req.method === 'HEAD') return res.end();
	const stream = fs.createReadStream(job.file);
	stream.on('error', () => res.destroy());
	return stream.pipe(res);
}

/* ============================== status ============================== */

export function isInstallingYtDlp() {
	return Boolean(installing);
}

export function getDownloadsStatus(owner) {
	const runner = resolveYtDlp({ refresh: true });
	return {
		ok: true,
		cookies: cookiesSummary(),
		engine: runner ? { installed: true, version: runner.version, managed: path.dirname(path.resolve(runner.bin)) === path.resolve(BIN_DIR) } : { installed: false, installing: Boolean(installing) },
		proxy: Boolean(proxyUrl()),
		ffmpeg: Boolean(getFfmpegPath()),
		maxConcurrent: MAX_CONCURRENT,
		maxFileBytes: MAX_FILE_BYTES,
		maxFileText: humanSize(MAX_FILE_BYTES),
		active: running,
		queued: queue.length,
		jobs: listJobs(owner),
	};
}
