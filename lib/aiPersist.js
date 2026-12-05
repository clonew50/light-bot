/**
 * aiPersist.js — permanent memory for the AI agent
 * ------------------------------------------------
 * `agent_memory` used to live in RAM and forget everything after ~2 hours.
 * This module keeps explicit "forever" facts (names, preferences, project
 * details, standing instructions) in data/ai-agent-memory.json so they survive
 * restarts and are recalled in ANY chat for the same user.
 *
 * Data stays on the bot server, is never sent anywhere, is excluded from the
 * .script archive (data/ is skipped) and is git-ignored.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DATA_DIR = path.resolve(__dirname, '..', 'data');
export const MEMORY_FILE = path.join(DATA_DIR, 'ai-agent-memory.json');

export const FOREVER_MAX_PER_USER = 60;
export const FOREVER_VALUE_MAX = 600;
export const FOREVER_MAX_USERS = 400;

let store = null;
let flushTimer = null;

function emptyStore() {
	return { version: 1, users: {} };
}

function normalizeStore(raw) {
	const base = emptyStore();
	if (!raw || typeof raw !== 'object' || typeof raw.users !== 'object' || !raw.users) return base;
	for (const [userKey, facts] of Object.entries(raw.users)) {
		if (!facts || typeof facts !== 'object') continue;
		const clean = {};
		for (const [key, entry] of Object.entries(facts)) {
			const value = typeof entry === 'string' ? entry : entry?.value;
			if (!value) continue;
			clean[String(key).slice(0, 60)] = {
				value: String(value).slice(0, FOREVER_VALUE_MAX),
				at: Number(entry?.at) || Date.now(),
			};
		}
		if (Object.keys(clean).length) base.users[String(userKey)] = clean;
	}
	return base;
}

function loadStore() {
	if (store) return store;
	try {
		store = normalizeStore(JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8')));
	} catch {
		store = emptyStore();
	}
	return store;
}

function persistNow() {
	flushTimer = null;
	try {
		const current = loadStore();
		const users = Object.entries(current.users);
		if (users.length > FOREVER_MAX_USERS) {
			users.sort((a, b) => {
				const latest = (facts) => Math.max(0, ...Object.values(facts).map((f) => Number(f.at) || 0));
				return latest(b[1]) - latest(a[1]);
			});
			current.users = Object.fromEntries(users.slice(0, FOREVER_MAX_USERS));
		}
		fs.mkdirSync(DATA_DIR, { recursive: true });
		const tmp = `${MEMORY_FILE}.${process.pid}.tmp`;
		// Owner-only file: personal notes must never be world-readable on the host.
		fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, MEMORY_FILE);
	} catch (err) {
		console.warn('[AI-MEMORY] تعذّر حفظ الذاكرة الدائمة:', err?.message || err);
	}
}

function schedulePersist() {
	if (flushTimer) return;
	flushTimer = setTimeout(persistNow, 250);
	if (flushTimer.unref) flushTimer.unref();
}

export function userKeyOf({ sender = '', chat = '' } = {}) {
	const user = String(sender || '').split('@')[0].split(':')[0];
	return user || String(chat || 'anon');
}

export function listForeverFacts(userKey) {
	const facts = loadStore().users[String(userKey || '')] || {};
	return Object.entries(facts)
		.map(([key, entry]) => ({ key, value: entry.value, at: entry.at }))
		.sort((a, b) => a.key.localeCompare(b.key));
}

export function saveForeverFact(userKey, key, value) {
	const cleanKey = String(key || '').trim().slice(0, 60);
	const cleanValue = String(value || '').trim().slice(0, FOREVER_VALUE_MAX);
	if (!cleanKey || !cleanValue) throw new Error('لازم مفتاح وقيمة للحفظ الدائم.');

	const current = loadStore();
	const bucket = current.users[String(userKey || '')] || (current.users[String(userKey || '')] = {});
	bucket[cleanKey] = { value: cleanValue, at: Date.now() };

	const keys = Object.keys(bucket);
	if (keys.length > FOREVER_MAX_PER_USER) {
		keys.sort((a, b) => (bucket[a].at || 0) - (bucket[b].at || 0));
		for (const stale of keys.slice(0, keys.length - FOREVER_MAX_PER_USER)) delete bucket[stale];
	}
	schedulePersist();
	return listForeverFacts(userKey);
}

export function forgetForeverFact(userKey, key = '') {
	const current = loadStore();
	const bucket = current.users[String(userKey || '')];
	if (!bucket) return [];
	if (key) delete bucket[String(key).slice(0, 60)];
	else delete current.users[String(userKey || '')];
	schedulePersist();
	return listForeverFacts(userKey);
}

export function foreverFactsText(userKey) {
	const facts = listForeverFacts(userKey);
	if (!facts.length) return '';
	return facts.map((f) => `• ${f.key}: ${f.value}`).join('\n');
}

/** Force a synchronous write (used by tests and on shutdown). */
export function flushAgentMemory() {
	if (flushTimer) clearTimeout(flushTimer);
	persistNow();
}
