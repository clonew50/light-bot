import { smsg } from './lib/simple.js';
import initDatabase from './lib/database.js';
import printMessage from './lib/print.js';
import { format } from 'util';
import { fileURLToPath } from 'url';
import path from 'path';
import { unwatchFile, watchFile } from 'fs';
import chalk from 'chalk';

const PLUGINS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), './plugins');
const CMD_PARSE_RE = /^(\S+)(?:\s+([\s\S]*))?$/;
const pluginFilenameCache = new Map();
const commandMatcherCache = new WeakMap();
const devJidCache = new WeakMap();
const DEV_JID_TTL_MS = 30 * 60 * 1000;

let cachedOwnerSource = null;
let cachedOwnerLength = -1;
let cachedBotDigits = '';
let cachedOwnerDigits = [];

function escapePrefixRegExp(str) {
	return String(str).replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
}

function extractDigits(jid) {
	return String(jid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function getPluginFilename(name) {
	let full = pluginFilenameCache.get(name);
	if (!full) {
		full = path.join(PLUGINS_DIR, name);
		pluginFilenameCache.set(name, full);
	}
	return full;
}

function getOwnerDigits(botDigits) {
	const ownerArr = Array.isArray(global.owner) ? global.owner : null;
	const ownerLen = ownerArr ? ownerArr.length : -1;
	if (ownerArr === cachedOwnerSource && ownerLen === cachedOwnerLength && botDigits === cachedBotDigits) {
		return cachedOwnerDigits;
	}
	const list = [];
	if (botDigits) list.push(botDigits);
	if (ownerArr) {
		for (let i = 0; i < ownerArr.length; i++) {
			const entry = ownerArr[i];
			const number = Array.isArray(entry) ? entry[0] : entry;
			const digits = String(number || '').replace(/[^0-9]/g, '');
			if (digits) list.push(digits);
		}
	}
	cachedOwnerSource = ownerArr;
	cachedOwnerLength = ownerLen;
	cachedBotDigits = botDigits;
	cachedOwnerDigits = list;
	return list;
}

function matchesPluginCommand(cmd, command) {
	if (!cmd) return false;
	if (typeof cmd === 'string') return cmd === command;
	if (cmd instanceof RegExp) return cmd.test(command);
	if (Array.isArray(cmd)) {
		let cached = commandMatcherCache.get(cmd);
		if (!cached || cached.len !== cmd.length) {
			const exact = new Set();
			const regexes = [];
			for (let i = 0; i < cmd.length; i++) {
				const item = cmd[i];
				if (item instanceof RegExp) regexes.push(item);
				else if (typeof item === 'string') exact.add(item);
			}
			cached = { len: cmd.length, exact, regexes };
			commandMatcherCache.set(cmd, cached);
		}
		if (cached.exact.has(command)) return true;
		for (let i = 0; i < cached.regexes.length; i++) {
			if (cached.regexes[i].test(command)) return true;
		}
		return false;
	}
	return false;
}

async function notifyDevelopers(botConn, m, messageText) {
	const owners = Array.isArray(global.owner) ? global.owner : [];
	if (!owners.length || typeof botConn.onWhatsApp !== 'function') return;
	let connCache = devJidCache.get(botConn);
	if (!connCache) {
		connCache = new Map();
		devJidCache.set(botConn, connCache);
	}
	const now = Date.now();
	for (let i = 0; i < owners.length; i++) {
		const entry = owners[i];
		if (!Array.isArray(entry)) continue;
		const [jid, , isDeveloper] = entry;
		if (!isDeveloper || !jid) continue;
		try {
			let data = connCache.get(jid);
			if (!data || now - data.ts > DEV_JID_TTL_MS) {
				const res = (await botConn.onWhatsApp(jid))[0] || {};
				data = { exists: Boolean(res.exists), jid: res.jid || jid, ts: now };
				connCache.set(jid, data);
			}
			if (data.exists) {
				await m.reply(messageText, data.jid);
			}
		} catch {}
	}
}

function resolveMatchedPrefix(_prefix, text) {
	if (_prefix instanceof RegExp) {
		return [_prefix.exec(text), _prefix];
	}
	if (Array.isArray(_prefix)) {
		let fallback = null;
		for (let i = 0; i < _prefix.length; i++) {
			const p = _prefix[i];
			const re = p instanceof RegExp ? p : new RegExp('^' + escapePrefixRegExp(p));
			const res = re.exec(text);
			if (res && res[0]) return [res, re];
			if (!fallback) fallback = [res, re];
		}
		return fallback || [[], new RegExp()];
	}
	if (typeof _prefix === 'string') {
		const re = new RegExp('^' + escapePrefixRegExp(_prefix));
		return [re.exec(text), re];
	}
	return [[], new RegExp()];
}

async function processSingleMessage(botConn, rawMsg, chatUpdate) {
	let m = rawMsg;
	if (!m) return;
	try {
		m = smsg(botConn, m) || m;
		if (!m) return;
		m.exp = 0;
		m.limit = false;

		if (botConn.user?.id && !botConn.user.jid) {
			botConn.user.jid = botConn.decodeJid(botConn.user.id);
		}
		const botJid = botConn.user?.jid || (botConn.user?.id ? botConn.decodeJid(botConn.user.id) : 'main');

		if (
			!m.sender ||
			!m.chat ||
			m.chat === 'status@broadcast' ||
			m.sender.endsWith('@broadcast') ||
			m.sender.endsWith('@newsletter') ||
			m.chat.endsWith('@newsletter')
		) {
			return;
		}

		initDatabase(m, botConn);

		if (typeof m.text !== 'string') m.text = '';

		const senderResolved = botConn.getJid ? botConn.getJid(m.sender) : m.sender;
		const senderDigits = extractDigits(senderResolved);
		const rawSenderDigits = extractDigits(m.sender);
		const botDigits = extractDigits(botConn.user?.jid || botConn.user?.id || '');
		const ownerDigits = getOwnerDigits(botDigits);

		const isROwner = Boolean((senderDigits && ownerDigits.includes(senderDigits)) || (rawSenderDigits && ownerDigits.includes(rawSenderDigits)));
		const isOwner = isROwner || m.fromMe;
		const isPrems = isROwner || (global.db.data.users[m.sender]?.premiumTime || 0) > 0;

		const botSettings = global.db.data.settings[botJid] || {};
		if (botSettings.gconly && !m.isGroup && !isOwner && !isPrems) return;
		if (botSettings.public === false && !isOwner && !m.fromMe) return;

		if (botConn._subBotPhone) {
			const subRec = global.db.data.subBots?.[botConn._subBotPhone];
			const subCfg = subRec?.settings || botConn._subBotSettings;
			if (subCfg?.paused && !isOwner) return;
			if (subCfg?.mode === 'self' && !isOwner && !m.fromMe) return;
		}

		if (m.isBaileys) return;
		m.exp += Math.ceil(Math.random() * 10);

		let usedPrefix;
		const _user = global.db.data?.users?.[m.sender] || {};

		const groupMetadata =
			(m.isGroup ? (botConn.chats?.[m.chat] || {}).metadata || (await botConn.groupMetadata(m.chat).catch(() => null)) : {}) || {};
		const participants = (m.isGroup ? groupMetadata.participants : []) || [];
		const user =
			(m.isGroup
				? participants.find((u) => {
						const uJid = botConn.getJid ? botConn.getJid(u.id) : u.id;
						return uJid === m.sender || uJid === senderResolved;
					})
				: {}) || {};
		const bot = (m.isGroup ? participants.find((u) => (botConn.getJid ? botConn.getJid(u.id) : u.id) === botJid) : {}) || {};
		const isRAdmin = user?.admin == 'superadmin' || false;
		const isAdmin = isRAdmin || user?.admin == 'admin' || false;
		const isBotAdmin = Boolean(bot?.admin);

		const subPrefix = botConn._subBotPhone ? global.db.data.subBots?.[botConn._subBotPhone]?.settings?.prefix || botConn._subBotSettings?.prefix : null;
		const defaultPrefixObj = botConn.prefix ? botConn.prefix : subPrefix || global.prefix;
		const defaultMatch = resolveMatchedPrefix(defaultPrefixObj, m.text);
		const defaultUsedPrefix = (defaultMatch[0] || '')[0] || '';
		let defaultNoPrefix = '';
		let defaultCommand = '';
		let defaultText = '';
		let defaultArgs = [];
		if (defaultUsedPrefix) {
			defaultNoPrefix = m.text.replace(defaultUsedPrefix, '');
			const cmdMatch = CMD_PARSE_RE.exec(defaultNoPrefix.trim());
			defaultCommand = (cmdMatch?.[1] || '').toLowerCase();
			defaultText = (cmdMatch?.[2] || '').trim();
			defaultArgs = defaultText ? defaultText.split(/\s+/).filter(Boolean) : [];
		}

		const plugins = global.plugins || {};
		for (const name in plugins) {
			const plugin = plugins[name];
			if (!plugin || plugin.disabled) continue;

			const hasAll = typeof plugin.all === 'function';
			const hasBefore = typeof plugin.before === 'function';
			const hasCustomPrefix = Boolean(plugin.customPrefix);
			const isFn = typeof plugin === 'function';

			// Fast skip for regular command plugins when message doesn't match prefix or this plugin's command
			if (!hasAll && !hasBefore && !hasCustomPrefix) {
				if (!isFn || !defaultUsedPrefix) continue;
				if (!matchesPluginCommand(plugin.command, defaultCommand)) continue;
			}

			const __filename = getPluginFilename(name);

			if (hasAll) {
				try {
					await plugin.all.call(botConn, m, {
						chatUpdate,
						__dirname: PLUGINS_DIR,
						__filename,
					});
				} catch (e) {
					console.error(e);
					await notifyDevelopers(
						botConn,
						m,
						`*Plugin:* ${name}\n*Sender:* ${m.sender}\n*Chat:* ${m.chat}\n*Command:* ${m.text}\n\n\`\`\`${format(e)}\`\`\``.trim()
					);
				}
			}

			const match = hasCustomPrefix ? resolveMatchedPrefix(plugin.customPrefix, m.text) : defaultMatch;

			if (hasBefore) {
				try {
					if (
						await plugin.before.call(botConn, m, {
							match,
							conn: botConn,
							sock: botConn,
							satanic: botConn,
							participants,
							groupMetadata,
							user,
							bot,
							isROwner,
							isOwner,
							isCreator: isROwner || isOwner,
							isRAdmin,
							isAdmin,
							isBotAdmin,
							isPrems,
							config: global.config,
							chatUpdate,
							__dirname: PLUGINS_DIR,
							__filename,
						})
					) {
						continue;
					}
				} catch (e) {
					console.error(`[Plugin before error: ${name}]`, e);
				}
			}

			if (!isFn) continue;
			if ((usedPrefix = (match[0] || '')[0])) {
				let noPrefix = defaultNoPrefix;
				let command = defaultCommand;
				let text = defaultText;
				let args = defaultArgs;
				if (hasCustomPrefix) {
					noPrefix = m.text.replace(usedPrefix, '');
					const cmdMatch = CMD_PARSE_RE.exec(noPrefix.trim());
					command = (cmdMatch?.[1] || '').toLowerCase();
					text = (cmdMatch?.[2] || '').trim();
					args = text ? text.split(/\s+/).filter(Boolean) : [];
				}
				const _args = args;
				const fail = plugin.fail || global.dfail;
				const isAccept = matchesPluginCommand(plugin.command, command);

				if (!isAccept) continue;
				m.plugin = name;

				if (!isOwner && (m.chat in global.db.data.chats || m.sender in global.db.data.users)) {
					const chat = global.db.data.chats[m.chat];
					if (name != 'tools-delete.js' && (chat?.isBanned || _user?.banned)) return;
				}
				if (plugin.rowner && plugin.owner && !(isROwner || isOwner)) {
					fail('owner', m, botConn);
					continue;
				}
				if (plugin.rowner && !isROwner) {
					fail('rowner', m, botConn);
					continue;
				}
				if (plugin.owner && !isOwner) {
					fail('owner', m, botConn);
					continue;
				}
				if (plugin.premium && !isPrems) {
					fail('premium', m, botConn);
					continue;
				}
				if (plugin.group && !m.isGroup) {
					fail('group', m, botConn);
					continue;
				} else if (plugin.botAdmin && !isBotAdmin) {
					fail('botAdmin', m, botConn);
					continue;
				} else if (plugin.admin && !isAdmin) {
					fail('admin', m, botConn);
					continue;
				}
				if (plugin.private && m.isGroup) {
					fail('private', m, botConn);
					continue;
				}
				if (plugin.register == true && !_user?.registered) {
					fail('unreg', m, botConn);
					continue;
				}
				m.isCommand = true;
				const xp = 'exp' in plugin ? parseInt(plugin.exp) : 17;
				if (xp > 200) m.reply('Cheating -_-');
				else m.exp += xp;
				if (!isPrems && plugin.limit && (_user?.limit ?? 0) < plugin.limit * 1) {
					botConn.reply(m.chat, `[❗] Your limit is exhausted, please buy via *${usedPrefix}buy limit*`, m);
					continue;
				}
				if (plugin.level && plugin.level > (_user?.level ?? 1)) {
					botConn.reply(m.chat, `[💬] Level ${plugin.level} is required to use this command\n*Your level:* ${_user?.level ?? 1} 📊`, m);
					continue;
				}
				const extra = {
					match,
					usedPrefix,
					prefix: usedPrefix,
					noPrefix,
					_args,
					args,
					command,
					text,
					conn: botConn,
					sock: botConn,
					satanic: botConn,
					config: global.config,
					participants,
					groupMetadata,
					user,
					bot,
					isROwner,
					isOwner,
					isCreator: isROwner || isOwner,
					isRAdmin,
					isAdmin,
					isBotAdmin,
					isPrems,
					chatUpdate,
					__dirname: PLUGINS_DIR,
					__filename,
				};
				try {
					await plugin.call(botConn, m, extra);
					if (!isPrems) m.limit = m.limit || plugin.limit || false;
				} catch (e) {
					m.error = e;
					console.error(e);
					if (e) {
						const errText = format(e);
						if (e.name) {
							await notifyDevelopers(
								botConn,
								m,
								`*🗂️ Plugin:* ${m.plugin}\n*👤 Sender:* ${m.sender}\n*💬 Chat:* ${m.chat}\n*💻 Command:* ${usedPrefix}${command} ${args.join(' ')}\n📄 *Error Logs:*\n\n\`\`\`${errText}\`\`\``.trim()
							);
						}
						m.reply(errText);
					}
				} finally {
					if (typeof plugin.after === 'function') {
						try {
							await plugin.after.call(botConn, m, extra);
						} catch (e) {
							console.error(e);
						}
					}
					if (m.limit) m.reply(+m.limit + ' Limit used ✔️');
				}
				break;
			}
		}
	} catch (e) {
		console.error(e);
	} finally {
		const stats = global.db.data.stats;
		if (m) {
			const u = m.sender ? global.db.data.users[m.sender] : null;
			if (u) {
				u.exp += Number(m.exp || 0);
				u.limit = Math.max(0, Number(u.limit || 0) - Number(m.limit || 0));
			}

			if (m.plugin) {
				const now = Date.now();
				stats[m.plugin] = {
					total: 0,
					success: 0,
					last: 0,
					lastSuccess: 0,
					...stats[m.plugin],
				};
				stats[m.plugin].total++;
				stats[m.plugin].last = now;
				if (!m.error) {
					stats[m.plugin].success++;
					stats[m.plugin].lastSuccess = now;
				}
			}
		}

		try {
			await printMessage(m, botConn);
		} catch (e) {
			console.log(m, m?.quoted, e);
		}
		const botJid = botConn.user?.jid || (botConn.user?.id ? botConn.decodeJid(botConn.user.id) : 'main');
		if (global.db.data.settings[botJid]?.autoread && m?.key) {
			await botConn.readMessages([m.key]).catch(() => {});
		}
	}
}

/**
 * Handle messages upsert
 * @param {import('baileys').BaileysEventMap<unknown>['messages.upsert']} chatUpdate
 */
export async function handler(chatUpdate) {
	if (!chatUpdate || !Array.isArray(chatUpdate.messages) || chatUpdate.messages.length === 0) return;
	this.pushMessage(chatUpdate.messages).catch(console.error);
	if (global.db.data == null) await global.loadDatabase();
	for (const rawMsg of chatUpdate.messages) {
		if (!rawMsg) continue;
		await processSingleMessage(this, rawMsg, chatUpdate);
	}
}

/**
 * Handle groups participants update
 * @param {import('baileys').BaileysEventMap<unknown>['group-participants.update']} groupsUpdate
 */
export async function participantsUpdate({ id, participants, action, simulate = false }) {
	if (this.isInit && !simulate) return;
	if (global.db.data == null) await global.loadDatabase();
	let chat = global.db.data.chats[id] || {};
	let text = '';
	const groupMetadata = (this.chats?.[id] || {}).metadata || (await this.groupMetadata(id).catch(() => ({}))) || {};
	switch (action) {
		case 'add':
		case 'remove':
			if (chat.welcome) {
				for (let user of participants || []) {
					user = this.getJid(user?.phoneNumber || user?.id || user);
					if (!user) continue;
					const tamnel = await this.profilePictureUrl(user, 'image', 'buffer').catch(() => 'https://telegra.ph/file/24fa902ead26340f3df2c.png');
					text = (action === 'add' ? chat.sWelcome || this.welcome || 'Welcome, @user!' : chat.sBye || this.bye || 'Bye, @user!')
						.replace('@user', `@${user.split('@')[0]}`)
						.replace('@subject', this.getName(id))
						.replace('@desc', groupMetadata.desc || '');
					await this.adReply(id, text, tamnel, null, { title: action == 'add' ? '💌 WELCOME' : '🐾 BYE', description: action == 'add' ? 'OH NO GROUP BURDEN INCREASED BY 1 :(' : 'BYE BURDEN! :)' });
				}
			}
			break;
		case 'promote':
		case 'demote':
			for (let users of participants || []) {
				let user = this.getJid(users?.phoneNumber || users?.id || users);
				if (!user) continue;
				text = (
					action === 'promote'
						? chat.sPromote || this.spromote || '@user ```is now Admin```'
						: chat.sDemote || this.sdemote || '@user ```is no longer Admin```'
				)
					.replace('@user', '@' + user.split('@')[0])
					.replace('@subject', this.getName(id))
					.replace('@desc', groupMetadata.desc || '');
				if (chat.detect) await this.sendMessage(id, { text, mentions: this.parseMention(text) });
			}
			break;
	}
}
/**
 * Handle groups update
 * @param {import('baileys').BaileysEventMap<unknown>['groups.update']} groupsUpdate
 */
export async function groupsUpdate(groupsUpdate) {
	for (const groupUpdate of groupsUpdate || []) {
		const id = groupUpdate?.id;
		if (!id) continue;
		let chats = global.db.data.chats[id],
			text = '';
		if (!chats?.detect) continue;
		if (groupUpdate.desc) text = (chats.sDesc || this.sDesc || '```Description has been changed to```\n@desc').replace('@desc', groupUpdate.desc);
		if (groupUpdate.subject) text = (chats.sSubject || this.sSubject || '```Subject has been changed to```\n@subject').replace('@subject', groupUpdate.subject);
		if (groupUpdate.icon) text = (chats.sIcon || this.sIcon || '```Icon has been changed to```').replace('@icon', groupUpdate.icon);
		if (groupUpdate.revoke) text = (chats.sRevoke || this.sRevoke || '```Group link has been changed to```\n@revoke').replace('@revoke', groupUpdate.revoke);
		if (!text) continue;
		await this.sendMessage(id, { text, mentions: this.parseMention(text) });
	}
}

export async function deleteUpdate(message) {
	try {
		const { fromMe, id, participant } = message || {};
		if (fromMe || !id) return;
		const loaded = this.loadMessage(id);
		if (!loaded) return;
		let msg = this.serializeM(loaded);
		if (!msg) return;
		let chat = global.db.data.chats[msg.chat];
		if (!chat?.delete) return;
		const senderNum = participant ? participant.split('@')[0] : 'unknown';
		await this.reply(
			msg.chat,
			`
Detected @${senderNum} has deleted a message
To disable this feature, type
*.enable delete*
`.trim(),
			msg,
			{
				mentions: participant ? [participant] : [],
			}
		);
		this.copyNForward(msg.chat, msg).catch((e) => console.log(e, msg));
	} catch (e) {
		console.error(e);
	}
}

global.dfail = (type, m, conn) => {
	let msg = {
		rowner: 'Only Developer - This command is only for bot developer',
		owner: 'Only Owner - This command is only for bot owner',
		premium: 'Only Premium - This command is only for premium users',
		group: 'Group Chat - This command can only be used in groups',
		private: 'Private Chat - This command can only be used in private chat',
		admin: 'Only Admin - This command is only for group admins',
		botAdmin: 'Only Bot Admin - This command can only be used when bot is admin',
		unreg: 'Hello! 👋 You must register to the bot database first before using this feature\nHow to register: type .register Name.age',
		restrict: 'Restrict - Restrict feature not activated in this chat',
	}[type];
	if (msg) return conn.reply(m.chat, msg, m);
};

let file = global.__filename(import.meta.url, true);
watchFile(file, { persistent: false }, async () => {
	unwatchFile(file);
	console.log(chalk.redBright("Update 'handler.js'"));
	if (global.reloadHandler) console.log(await global.reloadHandler());
});

// Hi
