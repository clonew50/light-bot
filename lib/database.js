const DEFAULT_USER_TEMPLATE = Object.freeze({
	exp: 0,
	money: 0,
	health: 100,
	level: 1,
	limit: 20,
	age: -1,
	regTime: -1,
	afk: -1,
	afkReason: '',
	warn: 0,
	role: 'Newbie',
	premium: false,
	premiumTime: 0,
	registered: false,
	banned: false,
	autolevelup: false,
	// Bibit
	bibitapel: 0,
	bibitjeruk: 0,
	bibitdurian: 0,
	bibitmangga: 0,
	bibitpisang: 0,
	// Buah
	apel: 0,
	jeruk: 0,
	durian: 0,
	mangga: 0,
	pisang: 0,
	// Hewan
	banteng: 0,
	harimau: 0,
	gajah: 0,
	kambing: 0,
	panda: 0,
	buaya: 0,
	kerbau: 0,
	sapi: 0,
	monyet: 0,
	babihutan: 0,
	babi: 0,
	ayam: 0,

	ikan: 0,
	lele: 0,
	nila: 0,
	bawal: 0,
	udang: 0,
	paus: 0,
	kepiting: 0,
	// Tools
	sword: 0,
	pickaxe: 0,
	axe: 0,
	fishingrod: 0,
	armor: 0,
	atm: 0,
	// Durability
	sworddurability: 0,
	pickaxedurability: 0,
	axedurability: 0,
	fishingroddurability: 0,
	armordurability: 0,
	fullatm: 0,

	// Items
	potion: 0,
	string: 0,
	wood: 0,
	rock: 0,
	coal: 0,
	iron: 0,
	diamond: 0,
	emerald: 0,
	trash: 0,
	common: 0,
	uncommon: 0,
	mythic: 0,
	legendary: 0,
	// Food
	ayambakar: 0,
	ayamgoreng: 0,
	oporayam: 0,
	gulaiayam: 0,
	steak: 0,
	rendang: 0,
	babipanggang: 0,
	ikanbakar: 0,
	lelebakar: 0,
	nilabakar: 0,
	bawalbakar: 0,
	udangbakar: 0,
	pausbakar: 0,
	kepitingbakar: 0,
	// LAST ACTION
	lastadventure: 0,
	lastbansos: 0,
	lastberburu: 0,
	lastdagang: 0,
	lastduel: 0,
	lastrampok: 0,
	lastmining: 0,
	lastnebang: 0,
	lastnguli: 0,
	lastclaim: 0,
	lastweekly: 0,
	lastmonthly: 0,
});

const DEFAULT_CHAT_TEMPLATE = Object.freeze({
	sWelcome: '',
	sBye: '',
	sPromote: '',
	sDemote: '',
	isBanned: false,
	welcome: false,
	detect: false,
	delete: false,
});

const DEFAULT_USER_KEYS = Object.keys(DEFAULT_USER_TEMPLATE);
const DEFAULT_CHAT_KEYS = Object.keys(DEFAULT_CHAT_TEMPLATE);
const SCHEMA_NORMALIZED = Symbol('dbSchemaNormalized');

function ensureDefaults(target, template, keys) {
	if (!target || typeof target !== 'object') return target;
	if (target[SCHEMA_NORMALIZED]) return target;
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i];
		if (!(k in target)) target[k] = template[k];
	}
	Object.defineProperty(target, SCHEMA_NORMALIZED, { value: true, configurable: true });
	return target;
}

export default function (m, conn) {
	try {
		const users = global.db.data.users;
		const chats = global.db.data.chats;
		const settings = global.db.data.settings;

		// === USER ===
		const sender = m.sender;
		if (sender && !sender.endsWith('@g.us') && !sender.endsWith('@broadcast') && !sender.endsWith('@newsletter')) {
			let user = users[sender];
			if (!user) {
				user = { name: m.name, ...DEFAULT_USER_TEMPLATE };
				Object.defineProperty(user, SCHEMA_NORMALIZED, { value: true, configurable: true });
				users[sender] = user;
			} else {
				if (!('name' in user)) user.name = m.name;
				ensureDefaults(user, DEFAULT_USER_TEMPLATE, DEFAULT_USER_KEYS);
			}
		}

		// === CHAT ===
		const chatId = m.chat;
		if (chatId && chatId !== 'status@broadcast' && !chatId.endsWith('@newsletter')) {
			let chat = chats[chatId];
			if (!chat) {
				chat = { ...DEFAULT_CHAT_TEMPLATE };
				Object.defineProperty(chat, SCHEMA_NORMALIZED, { value: true, configurable: true });
				chats[chatId] = chat;
			} else {
				ensureDefaults(chat, DEFAULT_CHAT_TEMPLATE, DEFAULT_CHAT_KEYS);
			}
		}

		// === SETTINGS ===
		const botJid = conn?.user?.jid || (conn?.user?.id && typeof conn.decodeJid === 'function' ? conn.decodeJid(conn.user.id) : conn?.user?.id) || 'main';
		if (conn?.user && !conn.user.jid && botJid !== 'main') conn.user.jid = botJid;
		let botSettings = settings[botJid];
		if (!botSettings) {
			botSettings = {
				public: global.opts?.public ?? true,
				autoread: global.opts?.autoread ?? false,
				anticall: global.opts?.anticall ?? false,
				gconly: global.opts?.gconly ?? false,
			};
			Object.defineProperty(botSettings, SCHEMA_NORMALIZED, { value: true, configurable: true });
			settings[botJid] = botSettings;
		} else if (!botSettings[SCHEMA_NORMALIZED]) {
			if (!('public' in botSettings)) botSettings.public = global.opts?.public ?? true;
			if (!('autoread' in botSettings)) botSettings.autoread = global.opts?.autoread ?? false;
			if (!('anticall' in botSettings)) botSettings.anticall = global.opts?.anticall ?? false;
			if (!('gconly' in botSettings)) botSettings.gconly = global.opts?.gconly ?? false;
			Object.defineProperty(botSettings, SCHEMA_NORMALIZED, { value: true, configurable: true });
		}
		if (global.opts) {
			global.opts.self = !botSettings.public;
			global.opts.gconly = !!botSettings.gconly;
		}
	} catch (e) {
		console.error(e);
	}
}

// Hi
