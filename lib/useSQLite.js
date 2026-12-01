import Database from 'better-sqlite3';
import { Mutex } from 'async-mutex';
import path from 'path';
import fs from 'fs';

const { BufferJSON, initAuthCreds, proto } = global.baileys;

export default async (folder = './sessions') => {
	const mutex = new Mutex();
	const ALLOWED_KEYS = new Set([
		'pre-key',
		'session',
		'sender-key',
		'app-state-sync-key',
		'app-state-sync-version',
		'identity-key',
		'lid-mapping',
		'device-list',
		'sender-key-memory',
		'tctoken',
	]);

	const dir = path.resolve(`${folder}/auth.db`);
	fs.mkdirSync(path.dirname(dir), { recursive: true });
	const db = new Database(dir);

	db.pragma('journal_mode = WAL');
	db.pragma('synchronous = NORMAL');
	db.pragma('temp_store = MEMORY');
	db.pragma('foreign_keys = ON');
	db.pragma('busy_timeout = 5000');
	db.pragma('cache_size = -16000');

	db.exec(`
		CREATE TABLE IF NOT EXISTS creds (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			data TEXT NOT NULL,
			updated_at INTEGER
		);

		CREATE TABLE IF NOT EXISTS keys (
			category TEXT NOT NULL,
			id TEXT NOT NULL,
			data TEXT,
			updated_at INTEGER,
			PRIMARY KEY (category, id)
		);
	`);

	const stmtGetCreds = db.prepare(`SELECT data FROM creds WHERE id=1`);
	const stmtSetCreds = db.prepare(
		`INSERT OR REPLACE INTO creds
		 (id, data, updated_at)
		 VALUES (1, ?, ?)`
	);

	const stmtGetKey = db.prepare(
		`SELECT data FROM keys
		 WHERE category=? AND id=?`
	);
	const stmtSetKey = db.prepare(
		`INSERT OR REPLACE INTO keys
		 (category, id, data, updated_at)
		 VALUES (?, ?, ?, ?)`
	);
	const stmtDelKey = db.prepare(
		`DELETE FROM keys
		 WHERE category=? AND id=?`
	);

	const parseKeyRow = (category, rawData) => {
		let value = JSON.parse(rawData, BufferJSON.reviver);
		if (category === 'app-state-sync-key') {
			value = proto.Message.AppStateSyncKeyData.fromObject(value);
		}
		return value;
	};

	const readCreds = async () =>
		mutex.runExclusive(() => {
			const row = stmtGetCreds.get();
			return row ? JSON.parse(row.data, BufferJSON.reviver) : null;
		});

	const writeCreds = async (creds) =>
		mutex.runExclusive(() => {
			stmtSetCreds.run(JSON.stringify(creds, BufferJSON.replacer), Date.now());
		});

	const readKeysBatch = async (category, ids) =>
		mutex.runExclusive(() => {
			const result = {};
			if (!ids?.length) return result;
			if (ids.length === 1) {
				const id = ids[0];
				const row = stmtGetKey.get(category, id);
				result[id] = row ? parseKeyRow(category, row.data) : null;
				return result;
			}
			for (const id of ids) result[id] = null;
			const CHUNK_SIZE = 200;
			for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
				const chunk = ids.slice(i, i + CHUNK_SIZE);
				const placeholders = chunk.map(() => '?').join(',');
				const rows = db.prepare(`SELECT id, data FROM keys WHERE category=? AND id IN (${placeholders})`).all(category, ...chunk);
				for (const row of rows) {
					result[row.id] = parseKeyRow(category, row.data);
				}
			}
			return result;
		});

	const writeKeysBatch = db.transaction((entries) => {
		const now = Date.now();
		for (let i = 0; i < entries.length; i++) {
			const [category, id, value] = entries[i];
			if (value) {
				stmtSetKey.run(category, id, JSON.stringify(value, BufferJSON.replacer), now);
			} else {
				stmtDelKey.run(category, id);
			}
		}
	});

	const creds = (await readCreds()) || initAuthCreds();

	return {
		state: {
			creds,
			keys: {
				get: async (type, ids) => readKeysBatch(type, ids),

				set: async (data) => {
					const entries = [];
					for (const category in data) {
						if (!ALLOWED_KEYS.has(category)) continue;
						const catMap = data[category];
						for (const id in catMap) {
							entries.push([category, id, catMap[id]]);
						}
					}
					if (!entries.length) return;
					await mutex.runExclusive(() => {
						writeKeysBatch(entries);
					});
				},
			},
		},

		saveCreds: async () => {
			await writeCreds(creds);
		},

		close: () => {
			try {
				db.close();
			} catch {}
		},
	};
};

// Hi
