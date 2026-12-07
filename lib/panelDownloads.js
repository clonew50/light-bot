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
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFfmpegPath, getFfprobePath } from './ffmpeg.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DOWNLOAD_DIR = process.env.PANEL_DOWNLOAD_DIR
	? path.resolve(process.env.PANEL_DOWNLOAD_DIR)
	: path.join(ROOT, 'data', 'tmp', 'panel-dl');
const BIN_DIR = process.env.PANEL_BIN_DIR ? path.resolve(process.env.PANEL_BIN_DIR) : path.join(ROOT, 'data', 'bin');

const MAX_CONCURRENT = Math.min(4, Math.max(1, Number(process.env.PANEL_DOWNLOAD_CONCURRENCY) || 1));
const MAX_FILE_BYTES = Math.max(16, Number(process.env.PANEL_DOWNLOAD_MAX_MB) || 1024) * 1024 * 1024;
const JOB_TTL_MS = Math.max(5, Number(process.env.PANEL_DOWNLOAD_TTL_MIN) || 60) * 60 * 1000;
const JOB_TIMEOUT_MS = Math.max(60, Number(process.env.PANEL_DOWNLOAD_TIMEOUT_MIN) || 30) * 60 * 1000;
const PROBE_TIMEOUT_MS = 60_000;
const MAX_JOBS_KEPT = 24;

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

/**
 * Read metadata for a URL and return the quality menu the panel shows.
 * Works for anything yt-dlp understands (YouTube, TikTok, Facebook, Instagram,
 * Twitter/X, SoundCloud, direct media links, ...).
 */
export async function probeMedia(rawUrl) {
	const url = await assertPublicUrl(rawUrl);
	const runner = resolveYtDlp({ refresh: true });
	if (!runner) {
		const err = new Error('محرّك التحميل (yt-dlp) غير مثبّت على هذا الخادم.');
		err.code = 'YTDLP_MISSING';
		throw err;
	}

	const args = [
		...runner.prefix,
		'--no-playlist',
		'--no-warnings',
		'--no-progress',
		'--skip-download',
		'--no-call-home',
		'-J',
		url,
	];
	const location = ffmpegLocation();
	if (location) args.unshift('--ffmpeg-location', location);

	let stdout = '';
	try {
		stdout = await new Promise((resolve, reject) => {
			const child = spawn(runner.bin, args, { windowsHide: true });
			let out = '';
			let err = '';
			const timer = setTimeout(() => {
				try { child.kill('SIGKILL'); } catch {}
				reject(new Error('انتهت مهلة قراءة بيانات الرابط.'));
			}, PROBE_TIMEOUT_MS);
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
	} catch (err) {
		throw new Error(cleanYtDlpError(err.message));
	}

	let info;
	try {
		info = JSON.parse(stdout);
	} catch {
		throw new Error('تعذّر قراءة بيانات الرابط من المصدر.');
	}
	if (info._type === 'playlist' && Array.isArray(info.entries) && info.entries.length) {
		info = info.entries.find(Boolean) || info;
	}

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
	if (process.env.PANEL_YTDLP_COOKIES && fs.existsSync(process.env.PANEL_YTDLP_COOKIES)) {
		args.push('--cookies', process.env.PANEL_YTDLP_COOKIES);
	}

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
		finishJob(job, { status: 'error', error: cleanYtDlpError(err.message) });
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
			if (downloaded > 0) job.downloadedBytes = downloaded;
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
		finishJob(job, { status: 'error', error: cleanYtDlpError(err.message) });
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
			finishJob(job, { status: 'error', error: cleanYtDlpError(lastLine) });
		} else {
			const file = biggestFile(job.dir);
			if (!file) {
				finishJob(job, { status: 'error', error: 'انتهى التحميل بدون ملف.' });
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

export async function startDownloadJob({ url, choiceId, title, thumbnail, owner, maxBytes } = {}) {
	const target = await assertPublicUrl(url);
	const runner = resolveYtDlp();
	if (!runner) throw new Error('محرّك التحميل (yt-dlp) غير مثبّت على هذا الخادم.');

	const scope = String(owner || '');
	if (scope) {
		const mine = [...jobs.values()].filter(
			(job) => job.owner === scope && (job.status === 'queued' || job.status === 'running')
		).length;
		if (mine >= 2) throw new Error('عندك تحميلان في الانتظار — استنى واحد منهم يخلص.');
	}

	const audioChoice = AUDIO_CHOICES.find((item) => item.id === choiceId);
	const videoMatch = /^video(?:-audio)?-(\d+)$/.exec(String(choiceId || ''));
	if (!audioChoice && !videoMatch) throw new Error('اختر جودة صالحة.');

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
		kind: audioChoice ? 'audio' : 'video',
		label: audioChoice ? audioChoice.id : String(choiceId),
		height: videoMatch ? Number(videoMatch[1]) : 0,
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
		engine: runner ? { installed: true, version: runner.version, managed: path.dirname(path.resolve(runner.bin)) === path.resolve(BIN_DIR) } : { installed: false, installing: Boolean(installing) },
		ffmpeg: Boolean(getFfmpegPath()),
		maxConcurrent: MAX_CONCURRENT,
		maxFileBytes: MAX_FILE_BYTES,
		maxFileText: humanSize(MAX_FILE_BYTES),
		active: running,
		queued: queue.length,
		jobs: listJobs(owner),
	};
}
