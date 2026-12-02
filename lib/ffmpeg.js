import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

// Bundled/static binaries mean the bot works on hosts where the system has no
// ffmpeg installed (no root, shared hosting, Termux without packages, etc.).
// Resolution order:
//   1. FFMPEG_PATH / FFPROBE_PATH env override
//   2. ./bin/ffmpeg, ./bin/ffprobe (project-managed binaries)
//   3. npm packages: ffmpeg-static, @ffmpeg-installer/ffmpeg, ffprobe-static
//   4. system PATH
const require = createRequire(import.meta.url);
export const MEDIA_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isExecutableFile(candidate) {
	if (!candidate) return false;
	try {
		if (!fs.statSync(candidate).isFile()) return false;
		if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function fromEnv(name) {
	const value = String(process.env[name] || '').trim();
	return value && isExecutableFile(value) ? value : null;
}

function fromProjectBin(name) {
	for (const suffix of process.platform === 'win32' ? ['.exe', ''] : ['']) {
		const candidate = path.join(MEDIA_ROOT, 'bin', `${name}${suffix}`);
		if (isExecutableFile(candidate)) return candidate;
	}
	return null;
}

function fromPackage(packageName, pick) {
	try {
		const mod = require(packageName);
		const candidate = pick(mod);
		return isExecutableFile(candidate) ? candidate : null;
	} catch {
		return null;
	}
}

function fromPath(name) {
	const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
	for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
		if (!dir) continue;
		for (const suffix of suffixes) {
			const candidate = path.join(dir, `${name}${suffix}`);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return null;
}

let ffmpegCache;
let ffprobeCache;

/** Absolute path of a usable ffmpeg binary, or null when none is available. */
export function getFfmpegPath({ refresh = false } = {}) {
	if (!refresh && ffmpegCache !== undefined) return ffmpegCache;
	ffmpegCache =
		fromEnv('FFMPEG_PATH') ||
		fromProjectBin('ffmpeg') ||
		fromPackage('ffmpeg-static', (mod) => (typeof mod === 'string' ? mod : mod && mod.default)) ||
		fromPackage('@ffmpeg-installer/ffmpeg', (mod) => (mod && typeof mod.path === 'string' ? mod.path : null)) ||
		fromPath('ffmpeg') ||
		null;
	return ffmpegCache;
}

/** Absolute path of a usable ffprobe binary, or null when none is available. */
export function getFfprobePath({ refresh = false } = {}) {
	if (!refresh && ffprobeCache !== undefined) return ffprobeCache;
	ffprobeCache =
		fromEnv('FFPROBE_PATH') ||
		fromProjectBin('ffprobe') ||
		fromPackage('ffprobe-static', (mod) => (mod && typeof mod.path === 'string' ? mod.path : typeof mod === 'string' ? mod : null)) ||
		fromPackage('@ffmpeg-installer/ffprobe', (mod) => (mod && typeof mod.path === 'string' ? mod.path : null)) ||
		fromPath('ffprobe') ||
		null;
	return ffprobeCache;
}

export function hasFfmpeg() {
	return Boolean(getFfmpegPath());
}

export function hasFfprobe() {
	return Boolean(getFfprobePath());
}

/** Spawn helper that always uses the resolved binary and falls back to the PATH name. */
export function spawnFfmpeg(args, options = {}) {
	return spawnBinary(getFfmpegPath() || 'ffmpeg', args, options);
}

export function spawnFfprobe(args, options = {}) {
	return spawnBinary(getFfprobePath() || 'ffprobe', args, options);
}

function spawnBinary(binary, args, options) {
	// Imported lazily so this module stays a pure resolver when no process is needed.
	const { spawn } = require('child_process');
	return spawn(binary, args, options);
}

/** Compact description used by the bot environment inspector. */
export function describeMediaBinaries() {
	return {
		ffmpeg: getFfmpegPath(),
		ffprobe: getFfprobePath(),
		source: fromPackage('ffmpeg-static', () => true) ? 'npm:ffmpeg-static' : hasFfmpeg() ? 'system/env' : 'missing',
	};
}
