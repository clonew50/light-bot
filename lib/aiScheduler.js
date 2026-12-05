/**
 * aiScheduler.js — persistent reminders/scheduled tasks for the AI agent
 * ----------------------------------------------------------------------
 * The agent can promise "هفكّرك بعد ساعة" and actually keep the promise: tasks
 * are written to data/ai-schedules.json (0600, git-ignored), survive restarts,
 * and are delivered into their original chat by a single background ticker.
 *
 * Nothing here talks to WhatsApp directly: the caller supplies a `deliver`
 * function so tests can run the scheduler without a live connection.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DATA_DIR = path.resolve(__dirname, '..', 'data');
export const SCHEDULE_FILE = path.join(DATA_DIR, 'ai-schedules.json');

export const MAX_TASKS = 1000;
export const MAX_TASKS_PER_USER = 25;
export const MAX_TASK_CHARS = 800;
export const MIN_DELAY_MS = 30 * 1000;
export const MAX_DELAY_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 4;
const STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

let store = null;
let ticker = null;
let delivering = false;

function emptyStore() {
	return { version: 1, tasks: [] };
}

function normalizeTask(raw) {
	if (!raw || typeof raw !== 'object') return null;
	const chat = String(raw.chat || '').trim();
	const sender = String(raw.sender || '').trim();
	const message = String(raw.message || '').trim().slice(0, MAX_TASK_CHARS);
	const dueAt = Number(raw.dueAt);
	if (!chat || !sender || !message || !Number.isFinite(dueAt)) return null;
	return {
		id: String(raw.id || '').trim() || `task-${Math.random().toString(36).slice(2, 10)}`,
		chat,
		sender,
		message,
		dueAt,
		createdAt: Number(raw.createdAt) || Date.now(),
		repeatMs: Math.max(0, Number(raw.repeatMs) || 0),
		attempts: Math.max(0, Number(raw.attempts) || 0),
	};
}

function loadStore() {
	if (store) return store;
	store = emptyStore();
	try {
		const parsed = JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'));
		const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
		store.tasks = tasks.map(normalizeTask).filter(Boolean).slice(0, MAX_TASKS);
	} catch {
		store = emptyStore();
	}
	return store;
}

function persistNow() {
	try {
		const current = loadStore();
		fs.mkdirSync(DATA_DIR, { recursive: true });
		const tmp = `${SCHEDULE_FILE}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, SCHEDULE_FILE);
	} catch (err) {
		console.warn('[AI-SCHEDULER] تعذّر حفظ المهام:', err?.message || err);
	}
}

/** Parse "10m", "2 hours", "غدًا"? (no), ISO dates, or epoch seconds/milliseconds. */
export function parseWhen(value, now = Date.now()) {
	if (value == null || value === '') return null;
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value > 1e12 ? value : value * 1000;
	}
	const text = String(value).trim();
	if (!text) return null;

	const relative = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|ثانية|ثواني|دقيقة|دقائق|ساعة|ساعات|يوم|أيام|اسبوع|أسابيع)$/i.exec(text);
	if (relative) {
		const amount = Number(relative[1]);
		const unit = relative[2].toLowerCase();
		const unitMs = /^(s|sec|secs|second|seconds|ثانية|ثواني)$/.test(unit)
			? 1000
			: /^(m|min|mins|minute|minutes|دقيقة|دقائق)$/.test(unit)
				? 60 * 1000
				: /^(h|hr|hrs|hour|hours|ساعة|ساعات)$/.test(unit)
					? 60 * 60 * 1000
					: /^(d|day|days|يوم|أيام)$/.test(unit)
						? 24 * 60 * 60 * 1000
						: 7 * 24 * 60 * 60 * 1000;
		if (!Number.isFinite(amount) || amount <= 0) return null;
		return now + Math.round(amount * unitMs);
	}

	if (/^\d{10,13}$/.test(text)) {
		const num = Number(text);
		return num > 1e12 ? num : num * 1000;
	}

	const parsed = Date.parse(text);
	return Number.isNaN(parsed) ? null : parsed;
}

export function addSchedule({ chat = '', sender = '', message = '', when = '', repeatMs = 0, now = Date.now() } = {}) {
	const cleanChat = String(chat || '').trim();
	const cleanSender = String(sender || '').trim();
	const cleanMessage = String(message || '').trim().slice(0, MAX_TASK_CHARS);
	if (!cleanChat || !cleanSender) return { ok: false, error: 'محتاج شات ومرسل لحفظ المهمة.' };
	if (!cleanMessage) return { ok: false, error: 'اكتب نص التذكير/المهمة.' };

	const dueAt = parseWhen(when, now);
	if (!dueAt) return { ok: false, error: 'صيغة الوقت غير مفهومة. استخدم مثلاً "10m" أو "2h" أو "1d" أو تاريخ ISO.' };
	if (dueAt - now < MIN_DELAY_MS) return { ok: false, error: 'أقل مدة للتذكير 30 ثانية.' };
	if (dueAt - now > MAX_DELAY_MS) return { ok: false, error: 'أقصى مدة سنة واحدة.' };

	const current = loadStore();
	const mine = current.tasks.filter((task) => task.chat === cleanChat && task.sender === cleanSender);
	if (mine.length >= MAX_TASKS_PER_USER) {
		return { ok: false, error: `وصلت للحد الأقصى (${MAX_TASKS_PER_USER}) من المهام المجدولة.` };
	}
	if (current.tasks.length >= MAX_TASKS) {
		return { ok: false, error: 'قائمة المهام المجدولة ممتلئة على السيرفر.' };
	}

	const task = {
		id: `task-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
		chat: cleanChat,
		sender: cleanSender,
		message: cleanMessage,
		dueAt,
		createdAt: Date.now(),
		repeatMs: Math.max(0, Number(repeatMs) || 0),
		attempts: 0,
	};
	current.tasks.push(task);
	persistNow();
	return { ok: true, task };
}

export function listSchedules({ chat = '', sender = '' } = {}) {
	const current = loadStore();
	return current.tasks
		.filter((task) => (chat ? task.chat === String(chat) : true) && (sender ? task.sender === String(sender) : true))
		.sort((a, b) => a.dueAt - b.dueAt)
		.map((task) => ({
			id: task.id,
			message: task.message,
			dueAt: new Date(task.dueAt).toISOString(),
			repeatMs: task.repeatMs || 0,
			inMs: Math.max(0, task.dueAt - Date.now()),
		}));
}

export function cancelSchedule(id, { chat = '', sender = '' } = {}) {
	const current = loadStore();
	const index = current.tasks.findIndex(
		(task) => task.id === String(id || '').trim() && (chat ? task.chat === String(chat) : true) && (sender ? task.sender === String(sender) : true)
	);
	if (index === -1) return { ok: false, error: 'مفيش مهمة بالمعرّف ده.' };
	const [removed] = current.tasks.splice(index, 1);
	persistNow();
	return { ok: true, removed: removed.id };
}

/**
 * Return the tasks that are due right now without removing them (the caller
 * reports success/failure through `completeSchedule`).
 */
export function dueSchedules(now = Date.now()) {
	const current = loadStore();
	return current.tasks.filter((task) => task.dueAt <= now).map((task) => ({ ...task }));
}

export function completeSchedule(id, { ok = true, now = Date.now() } = {}) {
	const current = loadStore();
	const index = current.tasks.findIndex((task) => task.id === String(id || ''));
	if (index === -1) return { ok: false, error: 'not_found' };
	const task = current.tasks[index];
	if (ok) {
		if (task.repeatMs > 0) {
			task.dueAt = now + task.repeatMs;
			task.attempts = 0;
		} else {
			current.tasks.splice(index, 1);
		}
	} else {
		task.attempts += 1;
		if (task.attempts >= MAX_ATTEMPTS) current.tasks.splice(index, 1);
		else task.dueAt = now + 60 * 1000;
	}
	persistNow();
	return { ok: true };
}

/** Drop tasks that stayed undelivered for far too long (bot was offline for days). */
export function pruneSchedules(now = Date.now()) {
	const current = loadStore();
	const before = current.tasks.length;
	current.tasks = current.tasks.filter((task) => task.dueAt + STALE_AFTER_MS > now || task.repeatMs > 0);
	if (current.tasks.length !== before) persistNow();
	return { removed: before - current.tasks.length };
}

/**
 * Start the single background ticker. `deliver(task)` must return a promise.
 * Calling it twice is a no-op; returns the stop function.
 */
export function startScheduler({ deliver, intervalMs = 20000 } = {}) {
	if (ticker) return () => stopScheduler();
	if (typeof deliver !== 'function') throw new Error('startScheduler needs a deliver function.');

	const runTick = async () => {
		if (delivering) return;
		delivering = true;
		try {
			pruneSchedules();
			for (const task of dueSchedules()) {
				try {
					await deliver(task);
					completeSchedule(task.id, { ok: true });
				} catch (err) {
					console.warn('[AI-SCHEDULER] فشل إرسال مهمة:', task.id, err?.message || err);
					completeSchedule(task.id, { ok: false });
				}
			}
		} catch (err) {
			console.warn('[AI-SCHEDULER] خطأ في دورة التنفيذ:', err?.message || err);
		} finally {
			delivering = false;
		}
	};

	ticker = setInterval(runTick, Math.max(5000, Number(intervalMs) || 20000));
	if (ticker.unref) ticker.unref();
	setTimeout(runTick, 3000).unref?.();
	return () => stopScheduler();
}

export function stopScheduler() {
	if (ticker) clearInterval(ticker);
	ticker = null;
}

/** Test helper: forget the in-memory cache (after pointing SCHEDULE_FILE elsewhere). */
export function resetSchedulerCache() {
	store = null;
}
