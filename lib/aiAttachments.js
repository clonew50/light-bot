import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { getFfmpegPath } from './ffmpeg.js';
import { extractDocumentText, MAX_DOCUMENT_BYTES } from './aiDocuments.js';

// Every provider below is called WITHOUT any API key, so media understanding keeps
// working out of the box (no GEMINI_API_KEY / OPENAI_API_KEY required).
const KEYLESS_VISION_PROVIDERS = [
	{
		name: 'kilo-nemotron-vl',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'nvidia/nemotron-3.5-super-vl:free',
	},
	{
		name: 'kilo-nemotron-vl-retry',
		url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
		model: 'nvidia/nemotron-3.5-super-vl:free',
	},
];

const KEYLESS_STT = {
	name: 'vocce-whisper',
	createUrl: 'https://api.vocce.io/api/v1/transcribe',
	taskUrl: 'https://api.vocce.io/api/v1/transcribe/tasks',
};

export const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;

const MEDIA_KIND_BY_TYPE = {
	imageMessage: 'image',
	stickerMessage: 'sticker',
	videoMessage: 'video',
	ptvMessage: 'video',
	audioMessage: 'audio',
	documentMessage: 'document',
	documentWithCaptionMessage: 'document',
};

const analysisCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

function cacheGet(key) {
	const hit = analysisCache.get(key);
	if (!hit) return null;
	if (Date.now() - hit.at > CACHE_TTL_MS) {
		analysisCache.delete(key);
		return null;
	}
	return hit.text;
}

function cacheSet(key, text) {
	if (!key) return;
	analysisCache.set(key, { at: Date.now(), text });
	if (analysisCache.size > 120) {
		const oldest = analysisCache.keys().next().value;
		analysisCache.delete(oldest);
	}
}

function messageMimetype(node) {
	const mt = node?.msg?.mimetype || node?.mediaMessage?.[node?.mtype]?.mimetype || '';
	return String(mt || '').toLowerCase();
}

function messageSeconds(node) {
	const seconds = node?.msg?.seconds ?? node?.mediaMessage?.[node?.mtype]?.seconds;
	return Number(seconds) || 0;
}

/**
 * Resolve the media kind of a smsg message (or quoted message).
 * Documents are inspected by mimetype so "send as document" images still work.
 */
export function getAttachmentKind(node) {
	if (!node) return null;
	const rawType = node.mtype || '';
	const kind = MEDIA_KIND_BY_TYPE[rawType];
	if (!kind) return null;
	if (kind !== 'document') return kind;

	const mimetype = messageMimetype(node);
	if (mimetype.startsWith('image/')) return 'image';
	if (mimetype.startsWith('audio/')) return 'audio';
	if (mimetype.startsWith('video/')) return 'video';
	return 'document';
}

function collectCandidates(m) {
	const candidates = [];
	const push = (node, source) => {
		if (!node) return;
		const kind = getAttachmentKind(node);
		if (!kind) return;
		const id = `${source}:${node.key?.id || node.id || ''}`;
		if (candidates.some((c) => c.id === id)) return;
		candidates.push({
			id,
			node,
			source,
			kind,
			mimetype: messageMimetype(node),
			seconds: messageSeconds(node),
			caption: String(node.text || node.msg?.caption || '').trim(),
			fileName: String(node.msg?.fileName || node.mediaMessage?.[node.mtype]?.fileName || ''),
		});
	};

	// A reply to a media message ("رد على صورة/ستيكر/صوت") is the most common case.
	try {
		push(m?.quoted, 'quoted');
	} catch {}
	push(m, 'direct');
	return candidates;
}

export function hasMediaAttachment(m) {
	return collectCandidates(m).length > 0;
}

async function downloadAttachment(node) {
	if (!node || typeof node.download !== 'function') return null;
	const buf = await node.download();
	if (Buffer.isBuffer(buf)) return buf;
	if (buf instanceof Uint8Array) return Buffer.from(buf);
	if (typeof buf === 'string' && buf && fs.existsSync(buf)) return fs.readFileSync(buf);
	return null;
}

async function imageToDataUrl(buffer) {
	const prepared = await sharp(buffer, { animated: false, failOn: 'none' })
		.rotate()
		.resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
		.flatten({ background: '#ffffff' })
		.jpeg({ quality: 82 })
		.toBuffer();
	return `data:image/jpeg;base64,${prepared.toString('base64')}`;
}

async function describeImageKeyless(dataUrl, prompt, fetchFn = global.fetch) {
	let lastError = '';
	for (const provider of KEYLESS_VISION_PROVIDERS) {
		try {
			const res = await fetchFn(provider.url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36',
				},
				body: JSON.stringify({
					model: provider.model,
					messages: [
						{
							role: 'user',
							content: [
								{ type: 'text', text: prompt },
								{ type: 'image_url', image_url: { url: dataUrl } },
							],
						},
					],
					max_tokens: 700,
				}),
				signal: AbortSignal.timeout(60000),
			});
			const raw = await res.text();
			if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 160)}`);
			const data = JSON.parse(raw);
			const content = String(data?.choices?.[0]?.message?.content || '').trim();
			if (content) return content;
			throw new Error('empty vision reply');
		} catch (err) {
			lastError = `${provider.name}: ${err?.message || err}`;
		}
	}
	throw new Error(lastError || 'keyless vision failed');
}

function audioExtension(mimetype) {
	if (mimetype.includes('ogg') || mimetype.includes('opus')) return 'ogg';
	if (mimetype.includes('mpeg') || mimetype.includes('mp3')) return 'mp3';
	if (mimetype.includes('mp4') || mimetype.includes('m4a')) return 'm4a';
	if (mimetype.includes('wav')) return 'wav';
	if (mimetype.includes('webm')) return 'webm';
	return 'ogg';
}

async function transcribeAudioKeyless(buffer, mimetype, fetchFn = global.fetch) {
	const form = new FormData();
	const ext = audioExtension(mimetype);
	form.append('file', new Blob([buffer], { type: mimetype || 'audio/ogg' }), `voice.${ext}`);

	const createRes = await fetchFn(KEYLESS_STT.createUrl, {
		method: 'POST',
		body: form,
		signal: AbortSignal.timeout(120000),
	});
	const createRaw = await createRes.text();
	if (!createRes.ok) throw new Error(`STT HTTP ${createRes.status}: ${createRaw.slice(0, 160)}`);

	let task = JSON.parse(createRaw);
	const taskId = task?.task_id;
	if (!taskId) throw new Error('STT did not return a task id');

	for (let attempt = 0; attempt < 25; attempt++) {
		if (task?.status === 'done') {
			const text = String(task?.result?.text || '').trim();
			if (!text) throw new Error('STT returned an empty transcript');
			return text;
		}
		if (task?.status === 'failed' || task?.error) {
			throw new Error(`STT failed: ${String(task.error || '').slice(0, 160)}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 2500));
		const pollRes = await fetchFn(`${KEYLESS_STT.taskUrl}/${encodeURIComponent(taskId)}`, {
			signal: AbortSignal.timeout(30000),
		});
		const pollRaw = await pollRes.text();
		if (!pollRes.ok) throw new Error(`STT poll HTTP ${pollRes.status}: ${pollRaw.slice(0, 160)}`);
		task = JSON.parse(pollRaw);
	}
	throw new Error('STT timed out');
}

function runFfmpeg(args, timeoutMs = 60000) {
	return new Promise((resolve, reject) => {
		const proc = spawn(getFfmpegPath() || 'ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			proc.kill('SIGKILL');
			reject(new Error(`ffmpeg timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		proc.stderr.on('data', (chunk) => {
			stderr += chunk.toString();
		});
		proc.on('error', (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		});
		proc.on('close', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(0, 200)}`));
		});
	});
}

async function withTempDir(fn) {
	const dir = path.join(os.tmpdir(), `ai-media-${randomUUID()}`);
	await fs.promises.mkdir(dir, { recursive: true });
	try {
		return await fn(dir);
	} finally {
		await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function extractVideoFrames(buffer) {
	return withTempDir(async (dir) => {
		const input = path.join(dir, 'video.bin');
		await fs.promises.writeFile(input, buffer);
		await runFfmpeg(['-i', input, '-vf', 'fps=1/3,scale=640:-1', '-frames:v', '3', path.join(dir, 'frame-%02d.jpg')]);
		const frames = [];
		for (const file of (await fs.promises.readdir(dir)).sort()) {
			if (!/^frame-\d+\.jpg$/.test(file)) continue;
			frames.push(await fs.promises.readFile(path.join(dir, file)));
		}
		return frames;
	});
}

async function extractVideoAudio(buffer) {
	return withTempDir(async (dir) => {
		const input = path.join(dir, 'video.bin');
		const output = path.join(dir, 'audio.mp3');
		await fs.promises.writeFile(input, buffer);
		await runFfmpeg(['-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', output], 90000);
		const stat = await fs.promises.stat(output);
		if (!stat.size) return null;
		return fs.promises.readFile(output);
	});
}

function buildVisionPrompt(userPrompt, kind) {
	const label = kind === 'sticker' ? 'WhatsApp sticker' : 'image';
	const request = String(userPrompt || '').trim().slice(0, 500);
	return [
		`You are analyzing a ${label} that a WhatsApp user attached to this request.`,
		request ? `The user's request: ${request}` : '',
		`Describe the ${label} precisely: what it shows, any visible text (transcribe it exactly, keep the original language), the mood/emotion if it is a meme or a joke, and anything relevant to the user's request.`,
		'Answer in the same language as the user request when it is Arabic, otherwise in English. 1-4 short lines, no markdown.',
	]
		.filter(Boolean)
		.join('\n');
}

function buildVideoPrompt(userPrompt, index, total) {
	const request = String(userPrompt || '').trim().slice(0, 500);
	return [
		`This is frame ${index + 1} of ${total} taken from a short WhatsApp video.`,
		request ? `The user's request: ${request}` : '',
		'Describe what happens in this frame: scene, people/objects, visible text, actions. 1-3 short lines, no markdown.',
		'Answer in the same language as the user request when it is Arabic, otherwise in English.',
	]
		.filter(Boolean)
		.join('\n');
}

async function analyzeDocument(candidate) {
	const name = candidate.fileName || 'ملف مرفق';
	const typeLabel = candidate.mimetype ? ` — ${candidate.mimetype}` : '';
	const buffer = await downloadAttachment(candidate.node);
	if (!buffer || !buffer.length) {
		return `📄 أرفق المستخدم ملفاً (${name}${typeLabel})، لكن تعذر تنزيل محتواه.`;
	}
	if (buffer.length > MAX_DOCUMENT_BYTES) {
		return `📄 أرفق المستخدم ملفاً (${name}${typeLabel}) أكبر من الحد المسموح (${Math.round(
			MAX_DOCUMENT_BYTES / (1024 * 1024)
		)}MB)، فتم تجاهل محتواه.`;
	}

	const extracted = extractDocumentText(buffer, { fileName: candidate.fileName, mimetype: candidate.mimetype });
	const header = `📄 ملف مرفق: ${name}${typeLabel}`;
	if (!extracted.supported) {
		return `${header}\n${extracted.note || 'تعذر استخراج نص من هذا الملف.'}`;
	}
	const sizeNote = extracted.truncated ? `\n(تم اقتطاع النص عند ${extracted.chars} حرف)` : '';
	return `${header} — النص المستخرج من الملف:\n\n${extracted.text}${sizeNote}`;
}

async function analyzeCandidate(candidate, userPrompt, fetchFn) {
	const { kind, node } = candidate;
	if (kind === 'document') {
		return analyzeDocument(candidate);
	}

	const buffer = await downloadAttachment(node);
	if (!buffer || !buffer.length) return null;

	if (kind === 'image' || kind === 'sticker') {
		if (buffer.length > MAX_IMAGE_BYTES) return null;
		const dataUrl = await imageToDataUrl(buffer);
		const description = await describeImageKeyless(dataUrl, buildVisionPrompt(userPrompt, kind), fetchFn);
		const label = kind === 'sticker' ? 'ستيكر' : 'صورة';
		return `🖼️ ${label}${candidate.caption ? ` (نص مرافق: ${candidate.caption.slice(0, 200)})` : ''}:\n${description}`;
	}

	if (kind === 'audio') {
		if (buffer.length > MAX_AUDIO_BYTES) return '🎙️ أرسل المستخدم تسجيلاً صوتياً أطول من الحد المسموح لتحويله لنص.';
		const text = await transcribeAudioKeyless(buffer, candidate.mimetype || 'audio/ogg', fetchFn);
		const duration = candidate.seconds ? ` (${Math.round(candidate.seconds)} ثانية)` : '';
		return `🎙️ تسجيل صوتي${duration} — النص المكتوب:\n${text}`;
	}

	if (kind === 'video') {
		if (buffer.length > MAX_VIDEO_BYTES) return '🎬 أرسل المستخدم فيديو أكبر من الحد المسموح لتحليله.';
		const parts = [];
		try {
			const frames = await extractVideoFrames(buffer);
			for (let i = 0; i < frames.length; i++) {
				try {
					const dataUrl = await imageToDataUrl(frames[i]);
					const description = await describeImageKeyless(dataUrl, buildVideoPrompt(userPrompt, i, frames.length), fetchFn);
					parts.push(`- لقطة ${i + 1}: ${description}`);
				} catch {}
			}
		} catch (err) {
			parts.push(`- تعذر استخراج لقطات من الفيديو (${err?.message || err}).`);
		}
		try {
			const audio = await extractVideoAudio(buffer);
			if (audio) {
				const text = await transcribeAudioKeyless(audio, 'audio/mpeg', fetchFn);
				parts.push(`- الكلام في الفيديو: ${text}`);
			}
		} catch (err) {
			if (/ENOENT|ffmpeg/i.test(String(err?.message || err))) {
				parts.push('- تعذر تفريغ صوت الفيديو.');
			}
		}
		if (!parts.length) return null;
		const duration = candidate.seconds ? ` (${Math.round(candidate.seconds)} ثانية)` : '';
		return `🎬 فيديو${duration}:\n${parts.join('\n')}`;
	}

	return null;
}

/**
 * Analyze every media item attached to a message (or quoted) and return a compact
 * text block the agent can reason about. Never throws: media failures degrade to ''.
 */
export async function analyzeIncomingMedia(m, { userPrompt = '', fetchFn = global.fetch, maxItems = 2 } = {}) {
	const candidates = collectCandidates(m).slice(0, Math.max(1, maxItems));
	if (!candidates.length) return '';

	const blocks = [];
	for (const candidate of candidates) {
		const cacheKey = `${m?.chat || ''}::${candidate.source}::${candidate.node?.key?.id || candidate.node?.id || ''}::${userPrompt.slice(0, 120)}`;
		const cached = cacheGet(cacheKey);
		if (cached) {
			if (cached.trim()) blocks.push(cached);
			continue;
		}
		try {
			const text = await analyzeCandidate(candidate, userPrompt, fetchFn);
			if (text) {
				cacheSet(cacheKey, text);
				blocks.push(text);
			}
		} catch (err) {
			console.warn('[AI-ATTACHMENT]', candidate.kind, err?.message || err);
			const fallback = `⚠️ تعذر تحليل المرفق (${candidate.kind}) الآن.`;
			cacheSet(cacheKey, fallback);
			blocks.push(fallback);
		}
	}

	return blocks.join('\n\n');
}

export function clearAttachmentCache() {
	analysisCache.clear();
}
