import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import sizeOf from 'image-size';

import '../lib/globals.js';
import '../config.js';
import { makeWASocket, prepareOutgoingContent, protoType, serialize, smsg } from '../lib/simple.js';
import initDatabase from '../lib/database.js';
import { handler } from '../handler.js';
import mainMenuPlugin from '../plugins/main-menu.js';
import readViewOncePlugin from '../plugins/media-readviewonce.js';
import msgInfoPlugin from '../plugins/tools-msginfo.js';
import { handleWebRequest, pushPanelEvent } from '../system/webPanel.js';

protoType();
serialize();

function createConnectedFakeSock() {
	const sent = [];
	const relayed = [];
	const sock = makeWASocket({
		auth: { creds: { me: { id: '201505362172:1@s.whatsapp.net', name: 'Yono' }, registered: true }, keys: { get: async () => ({}), set: async () => {} } },
		logger: { info() {}, warn() {}, error() {}, debug() {}, trace() {}, child() { return this; } },
	});
	sock.user = { id: '201505362172:1@s.whatsapp.net', jid: '201505362172@s.whatsapp.net', name: 'Yono' };
	// Keep simple.js sendMessage wrapper active by swapping relayMessage / Orig behavior via testing sendMessage wrapper
	sock.relayMessage = async (jid, message, opts = {}) => {
		const id = opts?.messageId || 'REL_' + (relayed.length + 1);
		sock._sentMsgIds.set(id, true);
		relayed.push({ jid, message, opts, id });
		return id;
	};
	sock.waUploadToServer = async () => ({
		directPath: '/v/mock',
		mediaKey: Buffer.alloc(32),
		fileSha256: Buffer.alloc(32),
		fileEncSha256: Buffer.alloc(32),
	});
	sock.readMessages = async () => {};
	sock.onWhatsApp = async () => [];
	// Mock sock.sendMessage while preserving sendButton & _sentMsgIds behavior
	const origSimpleSend = sock.sendMessage.bind(sock);
	sock.sendMessage = async (jid, content, opts = {}) => {
		// Intercept actual network query by simulating OrigMsg result while still testing sendButton -> sendMessage -> _sentMsgIds
		if (content?.document?.url === 'https://invalid.example.test/fail.jpg') {
			throw new Error('simulated upload error');
		}
		const id = 'BOTSEND_' + (sent.length + 1) + '_XYZ';
		sock._sentMsgIds.set(id, true);
		sent.push({ jid, content, opts, id });
		return { key: { remoteJid: jid, fromMe: true, id } };
	};
	sock._origSimpleSend = origSimpleSend;
	return { sock, sent, relayed };
}

test('isBaileys only flags actual bot-sent IDs and Baileys prefixes, never real user Android/W4B IDs', () => {
	const { sock } = createConnectedFakeSock();

	// 20-char, 22-char, 24-char, 28-char real user IDs (previously marked 'unknown' -> isBaileys=true!)
	const realIds = [
		'AC1234567890ABCDEF12', // 20 chars
		'3EB0A1B2C3D4E5F6071829', // 22 chars incoming from another WA client (fromMe: false)
		'A1B2C3D4E5F607182930ABCD', // 24 chars
		'3A1234567890123456', // 18 chars iOS
	];
	for (const id of realIds) {
		const m = smsg(sock, {
			key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id },
			message: { conversation: '.menu' },
		});
		assert.equal(m.isBaileys, false, `Expected isBaileys=false for real user id ${id}`);
	}

	// Bot-sent tracked ID MUST be flagged true
	sock._sentMsgIds.set('MY_BOT_REPLY_ID_999', true);
	const botEcho = smsg(sock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: true, id: 'MY_BOT_REPLY_ID_999' },
		message: { conversation: 'hi' },
	});
	assert.equal(botEcho.isBaileys, true);

	// BAE5 ID MUST be flagged true
	const legacyBot = smsg(sock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: true, id: 'BAE51234567890AB' },
		message: { conversation: 'hi' },
	});
	assert.equal(legacyBot.isBaileys, true);

	// Message sent from owner's real phone (fromMe: true, real phone ID) MUST NOT be flagged as Baileys
	const phoneFromMe = smsg(sock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: true, id: '3A1234567890ABCDEF12' },
		message: { conversation: '.menu' },
	});
	assert.equal(phoneFromMe.isBaileys, false);
	assert.equal(phoneFromMe.sender, '201505362172@s.whatsapp.net');
});

test('conn.resize resizes PNG buffer to JPEG thumbnail and getFile handles missing local media safely', async () => {
	const { sock } = createConnectedFakeSock();
	const png = await sharp({
		create: { width: 200, height: 200, channels: 3, background: { r: 34, g: 211, b: 238 } },
	})
		.png()
		.toBuffer();

	const resized = await sock.resize(png, 100, 100);
	assert.ok(Buffer.isBuffer(resized) && resized.length > 0);
	const dims = sizeOf(resized);
	assert.equal(dims.width, 100);
	assert.equal(dims.height, 100);

	const fallback = await sock.getFile('./media/nonexistent-thumbnail.jpg');
	assert.ok(Buffer.isBuffer(fallback.data) && fallback.data.length > 0);
});

test('conn.sendButton forwards nativeFlow and quoted message, falling back cleanly if media upload fails', async () => {
	const { sock, sent } = createConnectedFakeSock();
	const quoted = { key: { remoteJid: '0@s.whatsapp.net' }, message: { conversation: 'q' } };

	await sock.sendButton(
		'201099887766@s.whatsapp.net',
		{
			document: { url: 'https://files.catbox.moe/96cm7n.jpeg' },
			caption: 'hello menu',
			nativeFlow: [{}, { text: '🌐', url: 'https://example.com' }, { text: 'Menu', id: '.menu all' }],
		},
		quoted
	);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].opts.quoted, quoted);
	assert.equal(sent[0].content.nativeFlow.length, 2); // empty {} filtered

	// Now simulate media upload failure -> text+nativeFlow fallback must still send!
	await sock.sendButton(
		'201099887766@s.whatsapp.net',
		{
			document: { url: 'https://invalid.example.test/fail.jpg' },
			caption: 'fallback body',
			nativeFlow: [{ text: 'Ping', id: '.ping' }],
		},
		quoted
	);
	assert.equal(sent.length, 2);
	assert.equal(sent[1].content.text, 'fallback body');
	assert.equal(sent[1].content.document, undefined);
});

test('initDatabase defaults gconly=false, public=true and creates both @lid users and DM chats', () => {
	global.db = { data: { users: {}, chats: {}, stats: {}, msgs: {}, sticker: {}, settings: {} } };
	global.opts = { self: false, public: true, restrict: true, autoread: false, anticall: false, gconly: false };
	const { sock } = createConnectedFakeSock();

	initDatabase({ sender: '12345678901234@lid', chat: '12345678901234@lid', name: 'LidUser' }, sock);
	assert.ok(global.db.data.users['12345678901234@lid']);
	assert.ok(global.db.data.chats['12345678901234@lid']);
	assert.equal(global.db.data.settings['201505362172@s.whatsapp.net'].gconly, false);
	assert.equal(global.db.data.settings['201505362172@s.whatsapp.net'].public, true);
});

test('handler executes command for non-owner user in DM with extra aliases & respects @lid owner', async () => {
	const { sock } = createConnectedFakeSock();
	global.db = {
		data: {
			users: {},
			chats: {},
			stats: {},
			msgs: {},
			sticker: {},
			settings: { '201505362172@s.whatsapp.net': { public: true, gconly: false, autoread: false, anticall: false } },
		},
	};
	global.loadDatabase = async () => {};
	global.prefix = /^[.]/;

	const calls = [];
	global.plugins = {
		'test-ping.js': Object.assign(
			async (m, extra) => {
				calls.push({ sender: m.sender, extra });
				await extra.sock.sendMessage(m.chat, { text: 'pong' });
			},
			{ help: ['ping'], tags: ['info'], command: /^ping$/i }
		),
	};

	// Regular user in DM
	await handler.call(sock, {
		messages: [
			{
				key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_ANDROID_20CHARS_' },
				message: { conversation: '.ping' },
				pushName: 'RegularUser',
			},
		],
	});

	assert.equal(calls.length, 1);
	assert.equal(calls[0].sender, '201099887766@s.whatsapp.net');
	assert.equal(calls[0].extra.prefix, '.');
	assert.equal(calls[0].extra.isOwner, false);
	assert.equal(calls[0].extra.sock, sock);
	assert.equal(calls[0].extra.satanic, sock);
	assert.equal(calls[0].extra.config, global.config);

	// Sub-bot paused mode blocks non-owner cleanly
	sock._subBotPhone = '201112223334';
	sock._subBotSettings = { paused: true, mode: 'public', prefix: '.' };
	await handler.call(sock, {
		messages: [
			{
				key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_ANDROID_20CHARS2' },
				message: { conversation: '.ping' },
			},
		],
	});
	assert.equal(calls.length, 1);

	// Clonew50 @lid owner ID is recognized even when sub-bot is paused
	await handler.call(sock, {
		messages: [
			{
				key: { remoteJid: '79006443503783@lid', fromMe: false, id: 'USER_ANDROID_OWNER01' },
				message: { conversation: '.ping' },
				pushName: 'Clonew50',
			},
		],
	});
	assert.equal(calls.length, 2);
	assert.equal(calls[1].extra.isROwner, true);
	assert.equal(calls[1].extra.isOwner, true);

	// Unregistered prompt uses English .register command
	const unregReplies = [];
	await global.dfail('unreg', { chat: '201099887766@s.whatsapp.net' }, { reply: async (_chat, text) => unregReplies.push(text) });
	assert.equal(unregReplies.length, 1);
	assert.ok(unregReplies[0].includes('.register Name.age'));
	assert.ok(!unregReplies[0].includes('.daftar'));
});

test('plugins/media-readviewonce.js and smsg handle viewOnce replies (.فضح / .vv), messageContextInfo, and clean sendMessage', async () => {
	const { sock, sent } = createConnectedFakeSock();
	const fakeBuf = Buffer.from('fake-image-bytes');

	// Verify prepareOutgoingContent (used by sendMessage) no longer injects streamingSidecar or embeddedMusic annotations
	const { generateWAMessageContent } = await import('baileys');
	const outgoingPayload = prepareOutgoingContent(sock, { image: fakeBuf, caption: 'clean reveal @201099887766' });
	assert.equal(outgoingPayload.annotations, undefined);
	assert.equal(outgoingPayload.streamingSidecar, undefined);
	assert.deepEqual(outgoingPayload.mentions, ['201099887766@s.whatsapp.net']);
	const generated = await generateWAMessageContent(outgoingPayload, {
		upload: async () => ({
			directPath: '/v/t62.7118-24/mock',
			mediaUrl: 'https://mmg.whatsapp.net/v/t62.7118-24/mock',
			mediaKey: Buffer.alloc(32, 1),
			fileSha256: Buffer.alloc(32, 2),
			fileEncSha256: Buffer.alloc(32, 3),
			fileLength: fakeBuf.length,
		}),
	});
	assert.ok(generated.imageMessage);
	assert.equal(generated.imageMessage.annotations?.length || 0, 0, 'imageMessage must not have fake embeddedMusic annotations');
	assert.equal(generated.imageMessage.streamingSidecar?.length || 0, 0, 'imageMessage must not have fake streamingSidecar');

	// Malformed/empty quotedMessage must never crash smsg
	assert.doesNotThrow(() =>
		smsg(sock, {
			key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_MALFORMED_Q1' },
			message: {
				extendedTextMessage: {
					text: '.فضح',
					contextInfo: { stanzaId: 'BAD_Q', participant: '201099887766@s.whatsapp.net', quotedMessage: {} },
				},
			},
		}).quoted
	);

	// messageContextInfo before imageMessage inside viewOnceMessageV2 must still resolve m.quoted.mediaType === 'imageMessage'
	const mCtxQuoted = smsg(sock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_RVO_CTX_00001' },
		message: {
			extendedTextMessage: {
				text: '.فضح',
				contextInfo: {
					stanzaId: 'QUOTED_CTX',
					participant: '201099887766@s.whatsapp.net',
					quotedMessage: {
						viewOnceMessageV2: {
							message: {
								messageContextInfo: { deviceListMetadataVersion: 2 },
								imageMessage: { caption: 'ctx secret', mimetype: 'image/jpeg', viewOnce: true, url: 'https://mmg.whatsapp.net/ctx' },
							},
						},
					},
				},
			},
		},
	});
	assert.equal(mCtxQuoted.quoted.mtype, 'imageMessage');
	assert.equal(mCtxQuoted.quoted.mediaType, 'imageMessage');
	assert.equal(typeof mCtxQuoted.quoted.download, 'function');

	// Non-viewOnce reply should throw the Arabic prompt
	const mNonViewOnce = smsg(sock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_RVO_00000000001' },
		message: {
			extendedTextMessage: {
				text: '.فضح',
				contextInfo: {
					stanzaId: 'QUOTED_1',
					participant: '201099887766@s.whatsapp.net',
					quotedMessage: { imageMessage: { caption: 'normal', mimetype: 'image/jpeg' } },
				},
			},
		},
	});
	await assert.rejects(() => readViewOncePlugin.call(sock, mNonViewOnce, { conn: sock }), /رد على فيديو أو صورة/);

	// Ephemeral + viewOnceMessageV2 + .vv command + loadMessage fallback when quoted stub lacks url
	assert.ok(readViewOncePlugin.command.test('vv'));
	assert.ok(readViewOncePlugin.command.test('فضح'));
	sock.chats['201099887766@s.whatsapp.net'] = {
		id: '201099887766@s.whatsapp.net',
		messages: {
			QUOTED_2: {
				key: { remoteJid: '201099887766@s.whatsapp.net', id: 'QUOTED_2' },
				message: {
					viewOnceMessageV2: {
						message: {
							imageMessage: { caption: 'secret', mimetype: 'image/jpeg', viewOnce: true, url: 'https://mmg.whatsapp.net/x' },
						},
					},
				},
			},
		},
	};
	Object.defineProperty(sock, 'downloadM', { value: async () => fakeBuf, configurable: true });
	const mViewOnce = smsg(sock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_RVO_00000000002' },
		message: {
			extendedTextMessage: {
				text: '.vv',
				contextInfo: {
					stanzaId: 'QUOTED_2',
					participant: '201099887766@s.whatsapp.net',
					quotedMessage: {
						ephemeralMessage: {
							message: {
								viewOnceMessageV2: {
									message: {
										messageContextInfo: { deviceListMetadataVersion: 2 },
										imageMessage: { caption: 'secret', mimetype: 'image/jpeg', viewOnce: true },
									},
								},
							},
						},
					},
				},
			},
		},
	});
	await readViewOncePlugin.call(sock, mViewOnce, { conn: sock });
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].content.image, fakeBuf);
	assert.ok(sent[0].content.caption.includes('secret'));
	assert.ok(sent[0].content.caption.includes('لا يسمح لك بإخفاء شيء هنا'));

	// pushMessage stores even fromMe ViewOnce messages immediately so loadMessage finds them
	await sock.pushMessage([
		{
			key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: true, id: 'FROMME_VO_999' },
			message: {
				viewOnceMessageV2: {
					message: {
						imageMessage: {
							url: 'https://mmg.whatsapp.net/v/vo999',
							directPath: '/v/vo999',
							mimetype: 'image/jpeg',
							mediaKey: Buffer.alloc(32, 9),
							fileLength: 4321,
							viewOnce: true,
							caption: 'peek',
						},
					},
				},
			},
		},
	]);
	const loadedVo = sock.loadMessage('FROMME_VO_999');
	assert.ok(loadedVo);
	assert.equal(loadedVo.message?.viewOnceMessageV2?.message?.imageMessage?.url, 'https://mmg.whatsapp.net/v/vo999');

	// .معلومات / .msginfo inspects quoted message metadata, CDN URL, mediaKey, and JSON
	const mInspect = smsg(sock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_MSGINFO_1' },
		message: {
			extendedTextMessage: {
				text: '.معلومات',
				contextInfo: {
					stanzaId: 'FROMME_VO_999',
					participant: '201099887766@s.whatsapp.net',
					quotedMessage: {
						viewOnceMessageV2: {
							message: { imageMessage: { mimetype: 'image/jpeg', viewOnce: true } },
						},
					},
				},
			},
		},
	});
	await msgInfoPlugin.call(sock, mInspect, { conn: sock });
	const infoText = sent[sent.length - 1]?.content?.text || '';
	assert.ok(infoText.includes('FROMME_VO_999'));
	assert.ok(infoText.includes('https://mmg.whatsapp.net/v/vo999'));
	assert.ok(infoText.includes('/v/vo999'));
	assert.ok(infoText.includes('MediaKey'));
	assert.ok(infoText.includes('peek'));

	// Simulate bot restart with deviceSentMessage -> viewOnceMessageV2 (directPath only, persisted in global.db.data.msgs)
	global.db = { data: { users: {}, chats: {}, stats: {}, msgs: {}, sticker: {}, settings: {} } };
	await sock.pushMessage([
		{
			key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: true, id: 'DEVICE_SENT_VO_1' },
			message: {
				deviceSentMessage: {
					destinationJid: '201099887766@s.whatsapp.net',
					message: {
						viewOnceMessageV2: {
							message: {
								imageMessage: {
									directPath: '/v/t62/device_sent_only',
									mimetype: 'image/jpeg',
									mediaKey: Buffer.alloc(32, 5),
									viewOnce: true,
									caption: 'device sent secret',
								},
							},
						},
					},
				},
			},
		},
	]);
	const { sock: restartedSock, sent: restartedSent } = createConnectedFakeSock();
	Object.defineProperty(restartedSock, 'downloadM', {
		value: async (node) => {
			assert.equal(node.directPath, '/v/t62/device_sent_only');
			assert.equal(node.url, 'https://mmg.whatsapp.net/v/t62/device_sent_only');
			assert.ok(Buffer.isBuffer(node.mediaKey));
			return fakeBuf;
		},
		configurable: true,
	});
	const mAfterRestart = smsg(restartedSock, {
		key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_RVO_AFTER_RESTART' },
		message: {
			extendedTextMessage: {
				text: '.فضح',
				contextInfo: {
					stanzaId: 'DEVICE_SENT_VO_1',
					participant: '201099887766@s.whatsapp.net',
					quotedMessage: {
						viewOnceMessageV2: {
							message: { imageMessage: { mimetype: 'image/jpeg', viewOnce: true } },
						},
					},
				},
			},
		},
	});
	await readViewOncePlugin.call(restartedSock, mAfterRestart, { conn: restartedSock });
	assert.equal(restartedSent.length, 1);
	assert.deepEqual(restartedSent[0].content.image, fakeBuf);
	assert.ok(restartedSent[0].content.caption.includes('device sent secret'));

	// Quote stub stored in participant chat must NEVER shadow full message stored in global.db.data.msgs
	restartedSock.chats['999888777@s.whatsapp.net'] = {
		id: '999888777@s.whatsapp.net',
		messages: {
			SHADOW_VO_1: {
				_isQuoteStub: true,
				key: { remoteJid: '999888777@s.whatsapp.net', id: 'SHADOW_VO_1' },
				message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', viewOnce: true } } } },
			},
		},
	};
	global.db.data.msgs.SHADOW_VO_1 = {
		key: { remoteJid: '120363999@g.us', id: 'SHADOW_VO_1', participant: '999888777@s.whatsapp.net' },
		message: {
			viewOnceMessageV2: {
				message: {
					imageMessage: {
						directPath: '/v/t62/unshadowed_path',
						mimetype: 'image/jpeg',
						mediaKey: Buffer.alloc(32, 3).toString('base64'),
						viewOnce: true,
					},
				},
			},
		},
	};
	const loadedBest = restartedSock.loadMessage('SHADOW_VO_1');
	assert.equal(loadedBest?.message?.viewOnceMessageV2?.message?.imageMessage?.directPath, '/v/t62/unshadowed_path');
});

test('plugins/main-menu.js runs cleanly for list, category, and unknown menu without protobuf or TypeError', async () => {
	const { sock, sent, relayed } = createConnectedFakeSock();
	const { proto } = await import('baileys');
	const { default: axios } = await import('axios');
	global.db = {
		data: {
			users: { '201099887766@s.whatsapp.net': { name: 'Tester', registered: false, limit: 20, level: 1, exp: 0, money: 0 } },
			chats: {},
			stats: {},
			settings: {},
		},
	};
	global.plugins = {
		'main-menu.js': mainMenuPlugin,
	};

	const origAdapter = axios.defaults.adapter;
	axios.defaults.adapter = async () => {
		throw new Error('offline test stub');
	};
	try {
		const m1 = smsg(sock, {
			key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_MENU_MSG_000001' },
			message: { conversation: '.menu' },
			pushName: 'Tester',
		});
		await mainMenuPlugin.call(sock, m1, {
			conn: sock,
			usedPrefix: '.',
			args: [],
			isPrems: false,
			isOwner: false,
			command: 'menu',
		});
		assert.equal(relayed.length, 2);
		assert.doesNotThrow(() => proto.Message.encode(proto.Message.fromObject(relayed[0].message)).finish());
		assert.doesNotThrow(() => proto.Message.encode(proto.Message.fromObject(relayed[1].message)).finish());
		assert.ok(relayed[1].message.interactiveMessage.bloksWidget.data.includes('MAIN MENU'));
		assert.ok(!relayed[1].message.interactiveMessage.bloksWidget.data.includes('MENU UTAMA'));
		assert.ok(!relayed[1].message.interactiveMessage.bloksWidget.data.includes('Fitur Utama'));
		assert.ok(!relayed[1].message.interactiveMessage.bloksWidget.data.includes('Hubungi Developer'));

		// Unknown category replies via conn.reply
		const mBad = smsg(sock, {
			key: { remoteJid: '201099887766@s.whatsapp.net', fromMe: false, id: 'USER_MENU_MSG_000002' },
			message: { conversation: '.menu nonexistent' },
			pushName: 'Tester',
		});
		await mainMenuPlugin.call(sock, mBad, {
			conn: sock,
			usedPrefix: '.',
			args: ['nonexistent'],
			isPrems: false,
			isOwner: false,
			command: 'menu',
		});
		assert.ok(sent.some((s) => s.content?.text?.includes('Not found')));
	} finally {
		axios.defaults.adapter = origAdapter;
	}
});

test('webPanel routes: /admin login, /api/public/status, sub-bot pairing, and send ok:true', async () => {
	const tmpCfg = path.join(os.tmpdir(), `panel-test-${Date.now()}.json`);
	const tmpBugs = path.join(os.tmpdir(), `bugs-test-${Date.now()}.json`);
	process.env.PANEL_CONFIG_FILE = tmpCfg;
	process.env.BUG_REPORTS_FILE = tmpBugs;
	global.db = { data: { users: {}, chats: {}, stats: {}, settings: {}, subBots: {} } };
	global.__panelState = { connection: 'open', pairingCode: null, lastQR: null };
	global.plugins = { ping: { command: 'ping', tags: ['info'], help: ['ping'] } };
	pushPanelEvent('test panel boot');

	const { sock, sent } = createConnectedFakeSock();
	const server = http.createServer((req, res) => {
		handleWebRequest(req, res, sock, {
			requestSubBotPairing: async () => ({
				ok: true,
				pairingCode: 'TEST-1234',
				qr: null,
			}),
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	const base = `http://127.0.0.1:${port}`;

	try {
		// 1. /admin unauthenticated shows login form
		const adminLoginRes = await fetch(`${base}/admin`);
		assert.equal(adminLoginRes.status, 200);
		const adminLoginHtml = await adminLoginRes.text();
		assert.ok(adminLoginHtml.includes('action="/login"'));

		// 2. /api/public/status works without auth
		const pubStatusRes = await fetch(`${base}/api/public/status`);
		assert.equal(pubStatusRes.status, 200);
		const pubStatus = await pubStatusRes.json();
		assert.equal(pubStatus.ok, true);
		assert.equal(pubStatus.connected, true);
		assert.equal(pubStatus.commands, 1);

		// 3. /api/public/sub/pair issues controlCode + real pairingCode and sets sub_tok cookie
		const pairRes = await fetch(`${base}/api/public/sub/pair`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ phone: '201099887766', mode: 'code' }),
		});
		assert.equal(pairRes.status, 200);
		const pairJson = await pairRes.json();
		assert.equal(pairJson.ok, true);
		assert.ok(pairJson.controlCode.startsWith('LB-'));
		assert.equal(pairJson.pairingCode, 'TEST-1234');
		const subCookie = pairRes.headers.get('set-cookie')?.split(';')[0];
		assert.ok(subCookie?.startsWith('sub_tok='));

		// 4. /api/public/sub/me works with cookie
		const meRes = await fetch(`${base}/api/public/sub/me`, { headers: { Cookie: subCookie } });
		const meJson = await meRes.json();
		assert.equal(meJson.authenticated, true);
		assert.equal(meJson.bot.phone, '201099887766');

		// 5. Admin login + /api/action send returns ok: true
		const cfg = JSON.parse(fs.readFileSync(tmpCfg, 'utf8'));
		const loginRes = await fetch(`${base}/login`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ password: cfg.password }).toString(),
			redirect: 'manual',
		});
		assert.equal(loginRes.status, 302);
		const pwCookie = loginRes.headers.get('set-cookie')?.split(';')[0];
		assert.ok(pwCookie?.startsWith('pw='));

		const sendRes = await fetch(`${base}/api/action`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Cookie: pwCookie },
			body: JSON.stringify({ action: 'send', to: '201099887766', text: 'hello test' }),
		});
		assert.equal(sendRes.status, 200);
		const sendJson = await sendRes.json();
		assert.equal(sendJson.ok, true);
		assert.equal(sent[sent.length - 1].content.text, 'hello test');

		// 6. Public commands catalog route (returns full commands list by default without 48 cap)
		const pubCmdsRes = await fetch(`${base}/api/public/commands?q=ping`);
		assert.equal(pubCmdsRes.status, 200);
		const pubCmds = await pubCmdsRes.json();
		assert.equal(pubCmds.ok, true);
		assert.equal(pubCmds.total, 1);
		assert.equal(pubCmds.commands[0].primary, 'ping');

		const origPlugins = global.plugins;
		try {
			const manyPlugins = {};
			for (let i = 1; i <= 60; i++) {
				manyPlugins[`p${i}.js`] = { command: `cmd${i}`, tags: ['tools'], help: [`cmd${i}`] };
			}
			global.plugins = manyPlugins;
			const fullRes = await fetch(`${base}/api/public/commands`);
			const fullJson = await fullRes.json();
			assert.equal(fullJson.ok, true);
			assert.equal(fullJson.total, 60);
			assert.equal(fullJson.commands.length, 60);
		} finally {
			global.plugins = origPlugins;
		}

		// 7. Save main bot settings route updates db & global.opts
		const saveSetRes = await fetch(`${base}/api/action`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Cookie: pwCookie },
			body: JSON.stringify({ action: 'save-bot-settings', public: true, gconly: false, autoread: true, anticall: false }),
		});
		assert.equal(saveSetRes.status, 200);
		const saveSetJson = await saveSetRes.json();
		assert.equal(saveSetJson.ok, true);
		assert.equal(saveSetJson.botSettings.autoread, true);
		assert.equal(saveSetJson.botSettings.gconly, false);

		// 8. Rendered HTML pages (/) and (/admin) have valid inline JS syntax, HEAD 200, panel assets, & bug reporting
		const headRes = await fetch(`${base}/`, { method: 'HEAD' });
		assert.equal(headRes.status, 200);

		const heroAssetRes = await fetch(`${base}/panel-assets/hero-banner.jpg`);
		assert.equal(heroAssetRes.status, 200);
		assert.equal(heroAssetRes.headers.get('content-type'), 'image/jpeg');

		const supportAssetRes = await fetch(`${base}/panel-assets/support-card.jpg`);
		assert.equal(supportAssetRes.status, 200);
		assert.equal(supportAssetRes.headers.get('content-type'), 'image/jpeg');

		const publicHtml = await (await fetch(`${base}/`)).text();
		assert.ok(publicHtml.includes('قائمة أوامر البوت'));
		assert.ok(publicHtml.includes('id="report-error"'));
		assert.ok(!publicHtml.includes('id="cmd-composer"'));
		assert.ok(publicHtml.includes('/panel-assets/hero-banner.jpg'));
		assert.ok(publicHtml.includes('/panel-assets/support-card.jpg'));
		assert.ok(!publicHtml.includes('معاينة تفاعلية للأوامر'));
		assert.ok(!publicHtml.includes('id="simulator"'));
		assert.ok(!publicHtml.includes('id="simInput"'));

		const adminHtml = await (await fetch(`${base}/admin`, { headers: { Cookie: pwCookie } })).text();
		assert.ok(adminHtml.includes('id="bugReportsList"'));
		for (const [label, html] of [
			['public', publicHtml],
			['admin', adminHtml],
		]) {
			assert.ok(html.includes('execCopySync('), `Expected execCopySync fallback in ${label}`);
			assert.ok(html.includes('showManualCopyToast('), `Expected manual copy fallback in ${label}`);
			assert.ok(html.includes('showCopyFeedback('), `Expected inline copy feedback in ${label}`);
			const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
			assert.ok(scripts.length >= 1, `Expected inline script in ${label}`);
			for (const code of scripts) {
				assert.doesNotThrow(() => new Function(code), `Syntax error in ${label} inline script`);
			}
		}
		assert.ok(publicHtml.includes('copyCodeValue(prefix + cmd, el)'), 'Expected public cmd card to pass element');
		assert.ok(adminHtml.includes('copyCodeValue(this.dataset.cmd, this)'), 'Expected admin cmd card to pass element');
		assert.ok(publicHtml.includes('copyCodeValue(this.dataset.code, this)'), 'Expected code tiles to pass element');

		// 9. Bug report endpoint forwards directly to Owner via main bot & admin can resolve/delete
		const bugRes = await fetch(`${base}/api/public/report-error`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				category: 'bug',
				title: 'اختبار بلاغ',
				command: '.ارسم',
				contact: '201000000000',
				details: 'تفاصيل تجريبية للتحقق من إرسال البلاغ للمالك',
			}),
		});
		assert.equal(bugRes.status, 200);
		const bugJson = await bugRes.json();
		assert.equal(bugJson.ok, true);
		assert.equal(bugJson.deliveredToOwner, true);
		assert.ok(sent.some((m) => m.jid === '201212446299@s.whatsapp.net' && String(m.content?.text || '').includes(bugJson.id)));

		const resolveRes = await fetch(`${base}/api/action`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Cookie: pwCookie },
			body: JSON.stringify({ action: 'bug-resolve', id: bugJson.id }),
		});
		assert.equal(resolveRes.status, 200);
		const resolveJson = await resolveRes.json();
		assert.equal(resolveJson.ok, true);
		assert.equal(resolveJson.bugReports.find((b) => b.id === bugJson.id)?.status, 'resolved');
	} finally {
		server.close();
		server.closeAllConnections?.();
		try {
			fs.rmSync(tmpCfg, { force: true });
			fs.rmSync(tmpBugs, { force: true });
		} catch {}
		delete process.env.PANEL_CONFIG_FILE;
		delete process.env.BUG_REPORTS_FILE;
	}
});

test('handler isolates plugin.before errors, blocks banned users, parses multiline args, clamps limits, and binds this in events', async () => {
	const { sock, sent } = createConnectedFakeSock();
	global.db = {
		data: {
			users: {},
			chats: {},
			stats: {},
			msgs: {},
			sticker: {},
			settings: { '201505362172@s.whatsapp.net': { public: true, gconly: false, autoread: false, anticall: false } },
		},
	};
	global.loadDatabase = async () => {};
	global.prefix = /^[.]/;

	const calls = [];
	const origPlugins = global.plugins;
	try {
		global.plugins = {
			'broken-before.js': Object.assign(async () => {}, {
				before() {
					throw new Error('hook boom');
				},
			}),
			'echo-cmd.js': Object.assign(
				async (msg, extra) => {
					msg.limit = 5;
					calls.push({ command: extra.command, args: extra.args, text: extra.text });
				},
				{ help: ['echo'], tags: ['tools'], command: /^echo$/i, limit: 1 }
			),
		};

		// Seed user with limit = 2 -> limit=5 must clamp to 0 (never negative)
		const userJid = '201099887766@s.whatsapp.net';
		global.db.data.users[userJid] = { banned: false, limit: 2, exp: 0 };

		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: userJid, fromMe: false, id: 'USER_MULTILINE_CMD1' },
					message: { conversation: '.echo first line\nsecond line' },
					pushName: 'Alice',
				},
			],
		});

		assert.equal(calls.length, 1);
		assert.equal(calls[0].command, 'echo');
		assert.equal(calls[0].text, 'first line\nsecond line');
		assert.equal(global.db.data.users[userJid].limit, 0);

		// Banned user is ignored cleanly
		global.db.data.users[userJid].banned = true;
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: userJid, fromMe: false, id: 'USER_BANNED_CMD2' },
					message: { conversation: '.echo blocked' },
					pushName: 'Alice',
				},
			],
		});
		assert.equal(calls.length, 1);

		// participantsUpdate & deleteUpdate bind `this` instead of failing on undefined `conn`
		const { participantsUpdate, deleteUpdate } = await import('../handler.js');
		const grpJid = '120363000111222@g.us';
		global.db.data.chats[grpJid] = { detect: true, delete: true, welcome: false };
		await participantsUpdate.call(sock, {
			id: grpJid,
			participants: ['201099887766@s.whatsapp.net'],
			action: 'promote',
			simulate: true,
		});
		assert.ok(sent.some((s) => s.jid === grpJid && /Admin/i.test(s.content?.text || '')));

		sock.chats[grpJid] = {
			id: grpJid,
			messages: {
				DEL_MSG_1: {
					key: { remoteJid: grpJid, fromMe: false, id: 'DEL_MSG_1', participant: userJid },
					message: { conversation: 'deleted hello' },
				},
			},
		};
		await deleteUpdate.call(sock, { fromMe: false, id: 'DEL_MSG_1', participant: userJid });
		assert.ok(sent.some((s) => s.jid === grpJid && /deleted a message/i.test(s.content?.text || '')));
	} finally {
		global.plugins = origPlugins;
	}
});

test('fixed RPG, owner, fun, menu, welcome, and fakecall plugins execute without undefined globals or crashes', async () => {
	const { sock, sent } = createConnectedFakeSock();
	const userJid = '201099887766@s.whatsapp.net';
	const otherJid = '201011223344@s.whatsapp.net';
	const grpJid = '120363000333444@g.us';

	global.db = {
		data: {
			users: {
				[userJid]: {
					name: 'Tester',
					money: 500,
					atm: 0,
					limit: 10,
					potion: 2,
					trash: 5,
					diamond: 1,
					common: 2,
					uncommon: 0,
					mythic: 0,
					legendary: 0,
					string: 0,
					rock: 0,
					wood: 0,
					iron: 0,
					steak: 2,
					stamina: 90,
					level: 1,
					exp: 0,
					registered: false,
					lastrampok: 0,
					afk: -1,
					afkReason: '',
					spam: 0,
					lastspam: 0,
					premium: true,
					premiumTime: Date.now() - 1000,
				},
			},
			chats: { [grpJid]: { welcome: false, nsfw: false } },
			stats: {},
			msgs: {},
			sticker: {},
			settings: {},
		},
	};

	// 1. _premium.js expires expired premiumTime cleanly
	const { default: premiumHook } = await import('../plugins/_premium.js');
	const mBase = smsg(sock, {
		key: { remoteJid: grpJid, fromMe: false, id: 'USER_FIXES_0001', participant: userJid },
		message: { conversation: 'hi' },
		pushName: 'Tester',
	});
	await premiumHook.before.call(sock, mBase);
	assert.equal(global.db.data.users[userJid].premium, false);
	assert.equal(global.db.data.users[userJid].premiumTime, 0);

	// 2. rpg-eat.js consumes steak and clamps stamina <= 100
	const { default: rpgEat } = await import('../plugins/rpg-eat.js');
	await rpgEat.call(sock, mBase, { conn: sock, args: ['steak', '1'], usedPrefix: '.', command: 'eat' });
	assert.equal(global.db.data.users[userJid].steak, 1);
	assert.equal(global.db.data.users[userJid].stamina, 100);

	// 3. rpg-mentransfer.js initializes missing receiver & transfers trash cleanly
	const { default: rpgTransfer } = await import('../plugins/rpg-mentransfer.js');
	await rpgTransfer.call(sock, mBase, { conn: sock, args: ['trash', '3', '201011223344'], usedPrefix: '.' });
	assert.equal(global.db.data.users[userJid].trash, 2);
	assert.equal(global.db.data.users[otherJid].trash, 3);

	// 4. rpg-open.js opens common crate cleanly
	const { default: rpgOpen } = await import('../plugins/rpg-open.js');
	await rpgOpen.call(sock, mBase, { conn: sock, args: ['common', '1'], usedPrefix: '.', command: 'open' });
	assert.ok(global.db.data.users[userJid].money >= 101);
	assert.ok(global.db.data.users[userJid].exp >= 201);
	assert.ok(global.db.data.users[userJid].common === 1 || global.db.data.users[userJid].common === 2);

	// 5. xp-levelup.js & xp-register.js work without ReferenceError
	const { default: xpLevelUp } = await import('../plugins/xp-levelup.js');
	await xpLevelUp.call(sock, mBase, { conn: sock });
	assert.ok(sent.some((s) => /more EXP needed|Level Up/i.test(s.content?.text || '')));

	// 6. gp.js & owner-dfp.js reject path traversal
	const { default: gpPlugin } = await import('../plugins/gp.js');
	await assert.rejects(() => gpPlugin.call(sock, mBase, { conn: sock, text: '../config.js', usedPrefix: '.', command: 'gp' }), /Invalid/i);
	const { default: dfpPlugin } = await import('../plugins/owner-dfp.js');
	await assert.rejects(() => dfpPlugin.call(sock, mBase, { conn: sock, args: ['../config.js'], usedPrefix: '.', command: 'dfp' }), /Invalid/i);

	// 7. fakecall.js renders valid PNG locally via @napi-rs/canvas
	const { renderFakeCallImage } = await import('../plugins/fakecall.js');
	const callPng = await renderFakeCallImage({ name: 'Test User', duration: '01:23', avatarBuffer: null, ios: true });
	assert.ok(Buffer.isBuffer(callPng) && callPng.length > 1000);
	const callDims = sizeOf(callPng);
	assert.equal(callDims.type, 'png');
	assert.equal(callDims.width, 720);
	assert.equal(callDims.height, 1280);

	// 8. welcome.js & ترحيب.js do not shadow each other; ترحيب.js handles .welcome on and empty stubParameters
	const { default: welcomeTestPlugin } = await import('../plugins/welcome.js');
	const { default: arWelcomePlugin } = await import('../plugins/ترحيب.js');
	assert.equal(welcomeTestPlugin.command.test('welcome'), false);
	assert.equal(welcomeTestPlugin.command.test('one'), false);
	assert.equal(welcomeTestPlugin.command.test('testwelcome'), true);
	assert.equal(arWelcomePlugin.command.test('welcome'), true);
	assert.equal(arWelcomePlugin.command.test('one'), true);
	await arWelcomePlugin.call(sock, mBase, { conn: sock, usedPrefix: '.', command: 'welcome', args: ['on'] });
	assert.equal(global.db.data.chats[grpJid].welcome, true);
	await assert.doesNotReject(() => arWelcomePlugin.before.call(sock, { chat: grpJid, messageStubType: 27, messageStubParameters: undefined }, { conn: sock }));

	// 9. fun-dare & down-tiktok handle valid array JSON and non-JSON upstream errors cleanly
	const origFetch = global.fetch;
	try {
		global.fetch = async (url) => {
			if (String(url).includes('dare.json')) {
				return new Response(JSON.stringify(['Test dare prompt']), { status: 200, headers: { 'Content-Type': 'application/json' } });
			}
			return new Response('<html>502 Bad Gateway</html>', { status: 502 });
		};
		const { default: darePlugin } = await import('../plugins/fun-dare.js');
		await darePlugin.call(sock, mBase);
		assert.ok(sent.some((s) => s.content?.text === 'Test dare prompt'));

		const { default: ttPlugin } = await import('../plugins/down-tiktok.js');
		await ttPlugin.call(sock, mBase, { conn: sock, text: 'https://vt.tiktok.com/ZTest123/', usedPrefix: '.', command: 'tt' });
		assert.ok(sent.some((s) => /non-JSON response/i.test(s.content?.text || '')));
	} finally {
		global.fetch = origFetch;
	}

	// 10. جميع_الاوامر.js skips disabled plugins and uses arrayBuffer cleanly
	const origFetchAllCmds = global.fetch;
	const origPluginsRef = global.plugins;
	try {
		global.plugins = {
			'active.js': { help: ['activecmd'], tags: ['tools'], disabled: false },
			'disabled.js': { help: ['hiddencmd'], tags: ['tools'], disabled: true },
		};
		global.fetch = async () => new Response(Buffer.from('thumb'), { status: 200 });
		const { default: allCmdsAr } = await import('../plugins/جميع_الاوامر.js');
		await allCmdsAr.call(sock, mBase, { conn: sock, usedPrefix: '.' });
		const menuOut = sent[sent.length - 1]?.content?.text || '';
		assert.ok(menuOut.includes('.activecmd'));
		assert.ok(!menuOut.includes('.hiddencmd'));
	} finally {
		global.fetch = origFetchAllCmds;
		global.plugins = origPluginsRef;
	}
});

test('lib/ytdl.js parses Netscape cookies, injects visitorData, and recovers when clients hit bot-check', async () => {
	const { default: axios } = await import('axios');
	const { downloadYouTubeMedia, parseNetscapeCookies, extractYouTubeId } = await import('../lib/ytdl.js');

	assert.equal(extractYouTubeId('https://youtube.com/shorts/dQw4w9WgXcQ?feature=share'), 'dQw4w9WgXcQ');
	const parsed = parseNetscapeCookies(
		'# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSAPISID\tabc123\n.example.com\tTRUE\t/\tFALSE\t0\tIGNORE\t1\n.google.com\tTRUE\t/\tTRUE\t1999999999\tNID\txyz'
	);
	assert.ok(parsed.includes('SAPISID=abc123') && parsed.includes('NID=xyz'));
	assert.ok(!parsed.includes('IGNORE'));

	const origPost = axios.post;
	const origGet = axios.get;
	const seenClients = [];
	try {
		axios.post = async (url, body) => {
			if (String(url).includes('visitor_id')) {
				return { data: { responseContext: { visitorData: 'TEST_VISITOR_DATA_123' } } };
			}
			const cName = body?.context?.client?.clientName;
			seenClients.push({ cName, visitorData: body?.context?.client?.visitorData });
			// First client (ANDROID_VR 1.60.19) simulates transient bot-check, second (ANDROID_VR_ALT 1.57.29) succeeds
			if (body?.context?.client?.clientVersion === '1.60.19') {
				return {
					data: {
						playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" },
					},
				};
			}
			return {
				data: {
					playabilityStatus: { status: 'OK' },
					videoDetails: { title: 'Recovered Track', author: 'Artist', lengthSeconds: '180', viewCount: '5000' },
					streamingData: {
						adaptiveFormats: [
							{ url: 'https://cdn.example.test/audio.m4a', mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000 },
						],
						formats: [],
					},
				},
			};
		};
		axios.get = async (url) => {
			assert.equal(url, 'https://cdn.example.test/audio.m4a');
			return { data: Buffer.from('FAKE_M4A_AUDIO_BYTES') };
		};

		const dl = await downloadYouTubeMedia('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'audio');
		assert.equal(dl.status, true);
		assert.equal(dl.title, 'Recovered Track');
		assert.equal(dl.ext, 'm4a');
		assert.equal(dl.buffer.toString(), 'FAKE_M4A_AUDIO_BYTES');
		assert.ok(seenClients.length >= 2);
		assert.equal(seenClients[0].cName, 'ANDROID_VR');
		assert.equal(seenClients[0].visitorData, 'TEST_VISITOR_DATA_123');
	} finally {
		axios.post = origPost;
		axios.get = origGet;
	}
});

test('system/autoUpdate.mjs protects databases while permitting cookie files and bin executables', async () => {
	const { excluded } = await import('../system/autoUpdate.mjs');
	assert.equal(excluded('data/youtube-cookies.txt'), false, 'data/youtube-cookies.txt must be permitted for autoUpdate');
	assert.equal(excluded('data/pinterest-cookies.txt'), false, 'data/pinterest-cookies.txt must be permitted for autoUpdate');
	assert.equal(excluded('data/instagram-cookies.txt'), false, 'data/instagram-cookies.txt must be permitted for autoUpdate');
	assert.equal(excluded('cookies.txt'), false, 'cookies.txt in root must be permitted for autoUpdate');
	assert.equal(excluded('bin/yt-dlp'), false, 'bin/yt-dlp must be permitted for autoUpdate');

	assert.equal(excluded('data/database.db'), true, 'data/database.db must be protected from overwrite');
	assert.equal(excluded('data/crmdb.db'), true, 'data/crmdb.db must be protected from overwrite');
	assert.equal(excluded('session/creds.json'), true, 'session files must be excluded');
	assert.equal(excluded('../etc/passwd'), true, 'path traversal must be rejected');
});

test('plugins/tools-checkwa.js queries integrity signals via MEX and handles responses cleanly', async () => {
	const { sock, sent } = createConnectedFakeSock();
	const { default: checkwaPlugin } = await import('../plugins/tools-checkwa.js');

	assert.ok(checkwaPlugin.command.test('استعلام'));
	assert.ok(checkwaPlugin.command.test('فحص'));
	assert.ok(checkwaPlugin.command.test('checkwa'));

	const queries = [];
	sock.query = async (q) => {
		queries.push(q);
		const payload = {
			data: {
				xwa2_fetch_wa_users: [
					{
						integrity_signals_info: {
							is_suspicious_start_chat: false,
							join_date_ms: '1700000000000',
							is_new_account: false,
						},
					},
				],
			},
			errors: [],
		};
		return {
			content: [
				{
					tag: 'result',
					content: Buffer.from(JSON.stringify(payload)),
				},
			],
		};
	};

	const replies = [];
	const fakeM = {
		chat: '201099887766@s.whatsapp.net',
		sender: '201099887766@s.whatsapp.net',
		mentionedJid: [],
		reply: async (text) => replies.push(text),
		key: { id: 'M_CHK_1' },
	};

	await checkwaPlugin.call(sock, fakeM, { conn: sock, text: '201505362172' });

	assert.equal(queries.length, 1);
	assert.equal(replies.length, 1);
	assert.ok(replies[0].includes('جاري الاستعلام'));

	const finalMsg = sent[sent.length - 1];
	assert.ok(finalMsg);
	assert.ok(finalMsg.content.text.includes('نتيجة الاستعلام عن الحساب'));
	assert.ok(finalMsg.content.text.includes('*حساب مشبوه:* لا ✅'));
	assert.ok(finalMsg.content.text.includes('*حساب جديد:* لا ✅'));
	assert.deepEqual(finalMsg.content.mentions, ['201505362172@s.whatsapp.net']);
});

test('lib/ytdl.js falls back to hosted SaveTube/noTube APIs, fast-fails 403 streams, and uses Clipto/DavidCyril when Innertube hits bot-check', async () => {
	const { default: crypto } = await import('crypto');
	const { default: axios } = await import('axios');
	const { downloadYouTubeMedia } = await import('../lib/ytdl.js');

	const origPost = axios.post;
	const origGet = axios.get;
	const origFetch = global.fetch;

	const encryptSavetube = (obj) => {
		const iv = Buffer.alloc(16, 7);
		const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from('C5D58EF67A7584E4A29F6C35BBC4EB12', 'hex'), iv);
		const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
		return Buffer.concat([iv, enc]).toString('base64');
	};

	try {
		// Simulate all Innertube clients blocked by bot-check
		axios.post = async (url) => {
			if (String(url).includes('visitor_id')) {
				return { data: { responseContext: { visitorData: 'BLOCKED_VD' } } };
			}
			return {
				data: {
					playabilityStatus: { status: 'LOGIN_REQUIRED', reason: "Sign in to confirm you're not a bot" },
				},
			};
		};
		let axiosGetCalls = 0;
		axios.get = async (url) => {
			axiosGetCalls++;
			throw new Error('Unexpected axios.get: ' + url);
		};

		// 1. SaveTube hosted MP3 succeeds for audio when Innertube fails
		global.fetch = async (url) => {
			const s = String(url);
			if (s.includes('media.savetube.vip/api/random-cdn')) {
				return new Response(JSON.stringify({ cdn: 'cdn405.savetube.vip' }), { status: 200 });
			}
			if (s.includes('cdn405.savetube.vip/v2/info')) {
				return new Response(
					JSON.stringify({
						data: encryptSavetube({
							id: 'Mxv7O6BkJeE',
							key: 'savetube_secret_key',
							title: 'SaveTube Hosted Track',
							duration: 209,
							thumbnail: 'https://i.ytimg.com/vi/Mxv7O6BkJeE/maxresdefault.jpg',
						}),
					}),
					{ status: 200 }
				);
			}
			if (s.includes('cdn405.savetube.vip/download')) {
				return new Response(
					JSON.stringify({
						status: true,
						data: { downloadUrl: 'https://cdn405.savetube.vip/media/Mxv7O6BkJeE/track.mp3' },
					}),
					{ status: 200 }
				);
			}
			if (s.includes('cdn405.savetube.vip/media/')) {
				return new Response(Buffer.from('SAVETUBE_HOSTED_MP3'), { status: 200 });
			}
			return new Response('Not found', { status: 404 });
		};

		const saveRes = await downloadYouTubeMedia('https://www.youtube.com/watch?v=Mxv7O6BkJeE', 'audio');
		assert.equal(saveRes.status, true);
		assert.equal(saveRes.title, 'SaveTube Hosted Track');
		assert.equal(saveRes.ext, 'mp3');
		assert.equal(saveRes.buffer.toString(), 'SAVETUBE_HOSTED_MP3');

		// 2. noTube hosted MP4 succeeds for video when SaveTube is unavailable
		global.fetch = async (url) => {
			const s = String(url);
			if (s.includes('s64.notube.net/weight.php')) return new Response('1', { status: 200 });
			if (s.includes('s64.notube.net/recover_weight.php')) {
				return new Response(
					JSON.stringify({
						token: 'tok_123',
						name_mp4: 'House_of_Memories.mp4',
						titre_mp4: 'Panic%21+At+The+Disco+-+House+of+Memories',
					}),
					{ status: 200 }
				);
			}
			if (s.includes('s64.notube.net/recover_file.php')) {
				return new Response(JSON.stringify({ retour: 'OK', token: 'tok_123' }), { status: 200 });
			}
			if (s.includes('notube.net/en/download?token=tok_123')) {
				return new Response(
					'<html><a href="https://s64.notube.net/download.php?token=tok_123&key=abc">Download</a></html>',
					{ status: 200 }
				);
			}
			if (s.includes('s64.notube.net/download.php')) {
				return new Response(Buffer.from('NOTUBE_HOSTED_MP4'), { status: 200 });
			}
			return new Response('Bad Gateway', { status: 502 });
		};

		const notubeRes = await downloadYouTubeMedia('https://www.youtube.com/watch?v=Mxv7O6BkJeE', 'video');
		assert.equal(notubeRes.status, true);
		assert.equal(notubeRes.title, 'Panic! At The Disco - House of Memories');
		assert.equal(notubeRes.ext, 'mp4');
		assert.equal(notubeRes.buffer.toString(), 'NOTUBE_HOSTED_MP4');

		// 3. When SaveTube & noTube fail, Clipto 403 stream fast-fails (no duplicate axios.get) and falls through to DavidCyril
		global.fetch = async (url) => {
			const s = String(url);
			if (s.includes('clipto.com/api/youtube')) {
				return new Response(
					JSON.stringify({
						success: true,
						title: 'Clipto IP Locked',
						medias: [{ type: 'audio', extension: 'm4a', url: 'https://rr1.googlevideo.com/ip-locked' }],
					}),
					{ status: 200 }
				);
			}
			if (s.includes('rr1.googlevideo.com/ip-locked')) {
				return new Response('Forbidden', { status: 403 });
			}
			if (s.includes('davidcyril') && s.includes('/download/ytmp4')) {
				return new Response(
					JSON.stringify({
						status: 200,
						success: true,
						result: {
							type: 'video',
							format: 'mp4',
							title: 'DavidCyril Free Video',
							quality: '360p',
							download_url: 'https://cdn.example.test/david-video.mp4',
						},
					}),
					{ status: 200 }
				);
			}
			if (s.includes('david-video.mp4')) {
				return new Response(Buffer.from('DAVID_MP4_STREAM'), {
					status: 206,
					headers: { 'Content-Range': 'bytes 0-15/16' },
				});
			}
			return new Response('Not found', { status: 404 });
		};

		const davidRes = await downloadYouTubeMedia('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'video');
		assert.equal(davidRes.status, true);
		assert.equal(davidRes.title, 'DavidCyril Free Video');
		assert.equal(davidRes.ext, 'mp4');
		assert.equal(davidRes.buffer.toString(), 'DAVID_MP4_STREAM');
		assert.equal(axiosGetCalls, 0, '403 stream must fast-fail without falling back to axios.get');
	} finally {
		axios.post = origPost;
		axios.get = origGet;
		global.fetch = origFetch;
	}
});

test('lib/AIRich.js and lib/airich.js expose AIRich.newLayout, full MessageBuilderV4.7 API, and loadFrom', async () => {
	const { sock, relayed } = createConnectedFakeSock();
	const { AIRich } = await import('../lib/AIRich.js');
	const { AIRich: LowercaseAIRich } = await import('../lib/airich.js');

	assert.equal(AIRich, LowercaseAIRich);
	assert.equal(typeof AIRich.newLayout, 'function');

	const layout = AIRich.newLayout('HScroll', [{ title: 'Card', __typename: 'GenAIProductItemCardPrimitive' }]);
	assert.equal(layout.view_model.__typename, 'GenAIHScrollLayoutViewModel');
	assert.ok(Array.isArray(layout.view_model.primitives));

	const items = new AIRich(sock)
		.addProduct({ title: 'Item 1', brand: 'Bot', price: 'Free', url: 'https://example.com', image_url: 'https://example.com/1.jpg' })
		.addPost({ username: 'bot', caption: 'hi', thumbnail: 'https://example.com/2.jpg', url: 'https://example.com' })
		.items;
	assert.equal(items.length, 2);

	const rich = new AIRich(sock)
		.setTitle('Test Title')
		.setFooter('Test Footer')
		.addText('Hello world', { id: 'intro' })
		.addSuggest(['Option A'])
		.addCode('javascript', 'const x = 1;', { insertAt: 'intro', id: 'code1' })
		.addTable([['A', 'B'], ['1', '2']], { id: 'table1' })
		.addSection(AIRich.newLayout('HScroll', items), { id: 'mixed' })
		.addMetadata('temp', { id: 'tmp' })
		.delete('tmp');

	await rich.send('201099887766@s.whatsapp.net');
	await rich.addText('Edited', { replace: 'intro' }).sendEdit();

	assert.equal(relayed.length, 2);
	assert.equal(relayed[0].id, relayed[1].id);
	const decoded = JSON.parse(
		Buffer.from(relayed[1].message.botForwardedMessage.message.richResponseMessage.unifiedResponse.data, 'base64').toString('utf8')
	);
	assert.ok(decoded.sections.some((s) => s.view_model?.primitive?.text === 'Edited'));

	// loadFrom compatibility for plugins/tesbug.js
	const loaded = new AIRich(sock).loadFrom({
		messageContextInfo: { messageSecret: 'abcSecret==' },
		botForwardedMessage: {
			message: {
				richResponseMessage: {
					messageType: 1,
					unifiedResponse: {
						data: Buffer.from(JSON.stringify({ response_id: 'rid-1', sections: [layout] })).toString('base64'),
					},
					contextInfo: { forwardingScore: 1, isForwarded: true, forwardOrigin: 4 },
				},
			},
		},
	});
	await loaded.send('201099887766@s.whatsapp.net');
	assert.equal(relayed.length, 3);
	assert.equal(relayed[2].message.messageContextInfo.messageSecret, 'abcSecret==');
});

test('lib/aiAgent.js dynamically discovers live plugins, enforces permissions & read-only safeguards, and allows safe user temp code while gating dangerous code to owner', async () => {
	const {
		discoverBotPlugins,
		readBotSourceFile,
		searchBotSourceCode,
		executeBotPlugin,
		executeGeneratedCode,
	} = await import('../lib/aiAgent.js');
	const { default: groupManagePlugin } = await import('../plugins/group-manage.js');

	const { sock, sent } = createConnectedFakeSock();
	const grpActions = [];
	sock.groupSettingUpdate = async (jid, setting) => {
		grpActions.push({ jid, setting });
	};
	sock.groupUpdateDescription = async (jid, desc) => {
		grpActions.push({ jid, desc });
	};

	const grpJid = '120363999000111@g.us';
	const adminJid = '201099887766@s.whatsapp.net';
	const memberJid = '201055443322@s.whatsapp.net';
	global.db = { data: { users: { [adminJid]: { registered: true, limit: 10 }, [memberJid]: { registered: true, limit: 10 } }, chats: { [grpJid]: {} }, settings: {}, stats: {} } };

	const dynamicPlugin = Object.assign(
		async (m, { text }) => {
			await m.reply(`DYNAMIC_OK:${text || 'empty'}`);
		},
		{ help: ['brandnewcmd'], tags: ['custom'], command: /^(brandnewcmd|أمر_جديد)$/i }
	);

	const origPlugins = global.plugins;
	try {
		global.plugins = {
			'group-manage.js': groupManagePlugin,
			'brand-new-dynamic.js': dynamicPlugin,
			'owner-secret.js': Object.assign(async (m) => m.reply('SECRET_OWNER_OK'), {
				help: ['ownertest'],
				tags: ['owner'],
				command: /^ownertest$/i,
				owner: true,
			}),
		};

		// 1. Live plugin discovery finds newly added plugin with zero hardcoding
		const adminMsg = { chat: grpJid, sender: adminJid, isGroup: true };
		const discovered = discoverBotPlugins({
			plugins: global.plugins,
			m: adminMsg,
			ctx: { conn: sock, isAdmin: true, isBotAdmin: true, isOwner: false },
			query: 'brandnewcmd closegc',
		});
		assert.ok(discovered.commands.some((c) => c.file === 'brand-new-dynamic.js' && c.commands.includes('أمر_جديد')));
		assert.ok(discovered.commands.some((c) => c.file === 'group-manage.js' && c.canRunNow === true));

		// 2. Read-only source inspection works for allowed bot dirs & blocks sensitive files / traversal
		const readOk = readBotSourceFile('plugins/group-manage.js', { startLine: 50, endLine: 76 });
		assert.equal(readOk.ok, true);
		assert.ok(readOk.content.includes('closegc'));
		assert.equal(readBotSourceFile('../etc/passwd').ok, false);
		assert.equal(readBotSourceFile('.env').ok, false);
		assert.equal(readBotSourceFile('cookies.txt').ok, false);
		assert.equal(readBotSourceFile('session/creds.json').ok, false);

		const searchOk = searchBotSourceCode('groupSettingUpdate', { scope: 'plugins' });
		assert.equal(searchOk.ok, true);
		assert.ok(searchOk.matches.some((hit) => hit.file === 'plugins/group-manage.js'));

		// 3. Non-admin is blocked from admin plugin; non-owner is blocked from owner plugin & dangerous temp code
		const memberMsg = { chat: grpJid, sender: memberJid, isGroup: true };
		const deniedAdmin = await executeBotPlugin({
			pluginFile: 'group-manage.js',
			commandName: 'closegc',
			m: memberMsg,
			ctx: { conn: sock, isAdmin: false, isBotAdmin: true, isOwner: false },
		});
		assert.equal(deniedAdmin.ok, false);
		assert.equal(deniedAdmin.blocked, true);
		assert.equal(deniedAdmin.reason, 'admin');

		const deniedOwnerPlugin = await executeBotPlugin({
			pluginFile: 'owner-secret.js',
			commandName: 'ownertest',
			m: memberMsg,
			ctx: { conn: sock, isAdmin: true, isBotAdmin: true, isOwner: false },
		});
		assert.equal(deniedOwnerPlugin.ok, false);
		assert.equal(deniedOwnerPlugin.blocked, true);
		assert.equal(deniedOwnerPlugin.reason, 'owner');

		// Safe temporary math/text code IS allowed for regular users
		const safeUserCode = await executeGeneratedCode({
			purpose: 'Safe math & reply for normal user',
			code: 'const total = 15 * 4; await reply("SAFE_MATH:" + total); return total;',
			m: memberMsg,
			ctx: { conn: sock, isOwner: false, isROwner: false },
		});
		assert.equal(safeUserCode.ok, true);
		assert.equal(safeUserCode.mode, 'safe_user');
		assert.equal(safeUserCode.result, '60');
		assert.ok(safeUserCode.repliesSent.includes('SAFE_MATH:60'));

		// Safe network access (fetch) IS allowed for regular users — e.g. weather/public APIs
		const origFetch = global.fetch;
		try {
			global.fetch = async () => new Response(JSON.stringify({ temp: '22C clear' }), { status: 200 });
			const weatherCode = await executeGeneratedCode({
				purpose: 'Fetch weather for normal user',
				code: 'const r = await fetch("https://wttr.in/Hurghada?format=j1"); const j = await r.json(); await reply("WEATHER:" + j.temp); return j.temp;',
				m: memberMsg,
				ctx: { conn: sock, isOwner: false, isROwner: false },
			});
			assert.equal(weatherCode.ok, true);
			assert.equal(weatherCode.mode, 'safe_user');
			assert.ok(weatherCode.repliesSent.includes('WEATHER:22C clear'));
		} finally {
			global.fetch = origFetch;
		}

		// Dangerous temporary code (touching conn/db/importLib) is blocked for non-owner
		for (const badSnippet of [
			'await conn.groupSettingUpdate(m.chat, "announcement");',
			'db.data.users[m.sender].money = 999999;',
			'await importLib("ytdl");',
		]) {
			const deniedDangerous = await executeGeneratedCode({
				purpose: 'Attempt privileged operation as non-owner',
				code: badSnippet,
				m: memberMsg,
				ctx: { conn: sock, isOwner: false, isROwner: false },
			});
			assert.equal(deniedDangerous.ok, false);
			assert.equal(deniedDangerous.blocked, true);
			assert.equal(deniedDangerous.reason, 'owner');
		}

		// 4. Group admin can invoke closegc cleanly via executeBotPlugin
		const allowedClose = await executeBotPlugin({
			pluginFile: 'group-manage.js',
			commandName: 'closegc',
			m: adminMsg,
			ctx: { conn: sock, isAdmin: true, isBotAdmin: true, isOwner: false },
		});
		assert.equal(allowedClose.ok, true);
		assert.deepEqual(grpActions[0], { jid: grpJid, setting: 'announcement' });
		assert.ok(sent.some((s) => /Group successfully closed/i.test(s.content?.text || '')));

		// 5. Even for owner, temporary code cannot write/modify bot files or touch process/shell
		const blockedWrite = await executeGeneratedCode({
			purpose: 'Try editing plugin file',
			code: 'await writeFileSync("plugins/evil.js", "bad");',
			m: adminMsg,
			ctx: { conn: sock, isOwner: true },
		});
		assert.equal(blockedWrite.ok, false);
		assert.equal(blockedWrite.blocked, true);
		assert.equal(blockedWrite.reason, 'policy');

		const blockedEnv = await executeGeneratedCode({
			purpose: 'Try reading env',
			code: 'return process.env.GEMINI_API_KEY;',
			m: adminMsg,
			ctx: { conn: sock, isOwner: true },
		});
		assert.equal(blockedEnv.ok, false);
		assert.equal(blockedEnv.blocked, true);

		// 6. Owner CAN run privileged temporary in-memory code using conn & importLib
		const tempCodeOk = await executeGeneratedCode({
			purpose: 'Update group description & inspect lib',
			code: `
				const ytdl = await importLib('ytdl');
				await conn.groupUpdateDescription(m.chat, 'Updated via temp code');
				await reply('TEMP_CODE_DONE');
				return { hasExtractor: typeof ytdl.extractYouTubeId === 'function' };
			`,
			m: adminMsg,
			ctx: { conn: sock, isOwner: true },
		});
		assert.equal(tempCodeOk.ok, true);
		assert.equal(tempCodeOk.mode, 'owner');
		assert.deepEqual(grpActions[1], { jid: grpJid, desc: 'Updated via temp code' });
		assert.ok(tempCodeOk.repliesSent.includes('TEMP_CODE_DONE'));
	} finally {
		global.plugins = origPlugins;
	}
});

test('lib/aiAgent.js works with ZERO API key via keyless provider fallback & plugins/ai-agent.js supports per-chat toggle mode', async () => {
	const { runAiAgent, clearAiAgentMemory } = await import('../lib/aiAgent.js');
	const { default: aiAgentPlugin } = await import('../plugins/ai-agent.js');
	const { default: groupManagePlugin } = await import('../plugins/group-manage.js');

	assert.ok(aiAgentPlugin.command.test('ai'));
	assert.ok(aiAgentPlugin.command.test('ذكي'));
	assert.ok(aiAgentPlugin.command.test('وكيل'));

	const { sock, sent } = createConnectedFakeSock();
	const grpActions = [];
	sock.groupSettingUpdate = async (jid, setting) => grpActions.push({ type: 'setting', jid, setting });
	sock.groupUpdateDescription = async (jid, desc) => grpActions.push({ type: 'desc', jid, desc });

	const grpJid = '120363888000222@g.us';
	const ownerJid = '201212446299@s.whatsapp.net';
	const regularMemberJid = '201055443322@s.whatsapp.net';
	global.db = {
		data: {
			users: { [ownerJid]: { registered: true, limit: 10 }, [regularMemberJid]: { registered: true, limit: 10 } },
			chats: { [grpJid]: {} },
			settings: { '201505362172@s.whatsapp.net': { public: true, gconly: false } },
			stats: {},
		},
	};
	global.loadDatabase = async () => {};
	global.prefix = /^[.]/;

	const origPlugins = global.plugins;
	const origApiKey = process.env.GEMINI_API_KEY;
	const origFetch = global.fetch;
	clearAiAgentMemory();

	try {
		global.plugins = {
			'group-manage.js': groupManagePlugin,
			'ai-agent.js': aiAgentPlugin,
			'ping-cmd.js': Object.assign(async (m) => m.reply('PONG_NORMAL'), {
				help: ['ping'],
				tags: ['info'],
				command: /^ping$/i,
			}),
		};

		// Scenario 1: Keyless mode (NO GEMINI_API_KEY) — Pollinations returns 402, falls back to ch-at ReAct JSON loop cleanly
		delete process.env.GEMINI_API_KEY;
		let keylessStep = 0;
		const mockKeylessFetch = async (url) => {
			const s = String(url);
			if (s.includes('text.pollinations.ai')) {
				return new Response(JSON.stringify({ error: { code: 'FREE_LIMIT' } }), { status: 402 });
			}
			if (s.includes('api.llm7.io')) {
				return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
			}
			if (s.includes('ch.at/v1/chat/completions')) {
				keylessStep++;
				if (keylessStep === 1) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										role: 'assistant',
										content: JSON.stringify({
											tool_calls: [{ name: 'list_bot_commands', args: { query: 'group' } }],
										}),
									},
								},
							],
						}),
						{ status: 200 }
					);
				}
				if (keylessStep === 2) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										role: 'assistant',
										content: JSON.stringify({
											tool_calls: [{ name: 'run_bot_plugin', args: { pluginFile: 'group-manage.js', commandName: 'closegc', text: '' } }],
										}),
									},
								},
							],
						}),
						{ status: 200 }
					);
				}
				return new Response(
					JSON.stringify({
						choices: [{ message: { role: 'assistant', content: JSON.stringify({ final_answer: '✅ تم قفل الجروب بدون مفتاح API.' }) } }],
					}),
					{ status: 200 }
				);
			}
			return new Response('Not found', { status: 404 });
		};

		const keylessRes = await runAiAgent(
			'اقفل الجروب',
			{ chat: grpJid, sender: ownerJid, isGroup: true },
			{ conn: sock, isAdmin: true, isBotAdmin: true, isOwner: true, isROwner: true },
			{ fetchFn: mockKeylessFetch }
		);
		assert.equal(keylessRes.text, '✅ تم قفل الجروب بدون مفتاح API.');
		assert.equal(grpActions[0].setting, 'announcement');

		// Scenario 2: Per-chat toggle mode (.ai once turns ON, any plain message triggers AI, .ping still runs, .ai again turns OFF)
		let chatTurn = 0;
		global.fetch = async (url) => {
			if (String(url).includes('ch.at/v1/chat/completions')) {
				chatTurn++;
				return new Response(
					JSON.stringify({
						choices: [{ message: { role: 'assistant', content: JSON.stringify({ final_answer: `AUTO_AI_REPLY_${chatTurn}` }) } }],
					}),
					{ status: 200 }
				);
			}
			return new Response('limit', { status: 429 });
		};

		// Non-admin member cannot toggle group AI mode
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: grpJid, fromMe: false, id: 'TOGGLE_DENY_MEMBER_1', participant: regularMemberJid },
					message: { conversation: '.ai' },
				},
			],
		});
		assert.ok(!global.db.data.chats[grpJid].aiAgent);

		// Owner toggles AI mode ON with .ai
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: grpJid, fromMe: false, id: 'TOGGLE_ON_OWNER_1', participant: ownerJid },
					message: { conversation: '.ai' },
				},
			],
		});
		assert.equal(global.db.data.chats[grpJid].aiAgent, true);
		assert.ok(sent.some((s) => /تم تفعيل وضع الوكيل الذكي/.test(s.content?.text || '')));

		// While ON, regular member sends a plain message WITHOUT .ai -> handled automatically
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: grpJid, fromMe: false, id: 'AUTO_PLAIN_MSG_1', participant: regularMemberJid },
					message: { conversation: 'احسبلي 5 في 5' },
				},
			],
		});
		assert.ok(sent.some((s) => s.content?.text === 'AUTO_AI_REPLY_1'));

		// While ON, normal dot commands like .ping STILL run normally without AI intercepting
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: grpJid, fromMe: false, id: 'NORMAL_PING_MSG_1', participant: regularMemberJid },
					message: { conversation: '.ping' },
				},
			],
		});
		assert.ok(sent.some((s) => s.content?.text === 'PONG_NORMAL'));

		// Owner sends .ai again -> toggles OFF cleanly
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: grpJid, fromMe: false, id: 'TOGGLE_OFF_OWNER_1', participant: ownerJid },
					message: { conversation: '.ai' },
				},
			],
		});
		assert.equal(global.db.data.chats[grpJid].aiAgent, false);
		assert.ok(sent.some((s) => /تم إيقاف وضع الوكيل الذكي/.test(s.content?.text || '')));

		// Once OFF, plain messages no longer trigger AI
		const prevTurn = chatTurn;
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: grpJid, fromMe: false, id: 'PLAIN_AFTER_OFF_1', participant: regularMemberJid },
					message: { conversation: 'رسالة عادية بعد الايقاف' },
				},
			],
		});
		assert.equal(chatTurn, prevTurn);
	} finally {
		global.plugins = origPlugins;
		global.fetch = origFetch;
		clearAiAgentMemory();
		if (origApiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origApiKey;
	}
});

test('lib/aiAgent.js isBotGeneratedMessage detects bot/forwarded/reply-to-bot messages but not normal users', async () => {
	const { isBotGeneratedMessage } = await import('../lib/aiAgent.js');
	const conn = { user: { jid: '111000111@s.whatsapp.net' } };

	// Normal user text message is NOT a bot (real users use e.g. ACF2... ids).
	assert.equal(
		isBotGeneratedMessage({ isBaileys: false, key: { id: 'ACF2C2360AD74AAF7434CB0773CA6F22' }, sender: '201055443322@s.whatsapp.net', message: { conversation: 'hello' } }, conn),
		false
	);
	// Another bot's message (3EB0... id, not from us) IS a bot.
	assert.equal(
		isBotGeneratedMessage({ isBaileys: false, key: { id: '3EB0D8A33938282D991CA6' }, sender: '201055443322@s.whatsapp.net', message: { conversation: 'hi' } }, conn),
		true
	);
	// Forwarded AI/bot marker.
	assert.equal(
		isBotGeneratedMessage(
			{ isBaileys: false, sender: '201055443322@s.whatsapp.net', message: { extendedTextMessage: { text: 'x', contextInfo: { forwardedAiBotMessageInfo: { botJid: '867051314767696@bot' } } } } },
			conn
		),
		true
	);
	// messageContextInfo alone is NOT enough (some clients attach it) — must not block users.
	assert.equal(
		isBotGeneratedMessage({ isBaileys: false, sender: '201055443322@s.whatsapp.net', message: { messageContextInfo: { messageSecret: 'x' } } }, conn),
		false
	);
	// A real user replying (quoting) one of our messages must NOT be treated as a bot.
	assert.equal(
		isBotGeneratedMessage({ isBaileys: false, sender: '201055443322@s.whatsapp.net', quoted: { fromMe: true, isBaileys: true }, message: { conversation: 'hello' } }, conn),
		false
	);
	// Our own Baileys message.
	assert.equal(isBotGeneratedMessage({ isBaileys: true, sender: '111000111@s.whatsapp.net' }, conn), true);

	// Known-bot registry.
	global.knownBotJids = ['999000999@s.whatsapp.net'];
	try {
		assert.equal(isBotGeneratedMessage({ isBaileys: false, sender: '999000999@s.whatsapp.net', message: { conversation: 'hi' } }, conn), true);
	} finally {
		delete global.knownBotJids;
	}
});

test('lib/aiAgent.js corrective pass forces a tool call when the first reply refuses', async () => {
	const { runAiAgent, clearAiAgentMemory } = await import('../lib/aiAgent.js');
	const { sock, sent } = createConnectedFakeSock();

	const grpJid = '120363777000444@g.us';
	const memberJid = '201055443322@s.whatsapp.net';
	global.db = { data: { users: { [memberJid]: { registered: true, limit: 10 } }, chats: { [grpJid]: {} }, settings: {}, stats: {} } };

	const origPlugins = global.plugins;
	const origFetch = global.fetch;
	const origApiKey = process.env.GEMINI_API_KEY;
	clearAiAgentMemory();

	try {
		delete process.env.GEMINI_API_KEY;
		global.plugins = {};

		let step = 0;
		let sawForceTool = false;
		global.fetch = async (url, opts) => {
			const s = String(url);
			if (s.includes('ch.at/v1/chat/completions')) {
				try {
					const body = JSON.parse(opts?.body || '{}');
					const sys = Array.isArray(body.messages) ? body.messages.find((x) => x.role === 'system')?.content : '';
					if (String(sys).includes('FORCE-TOOL MODE')) sawForceTool = true;
				} catch {}
				step++;
				if (step === 1) {
					// First pass: model refuses without using any tool.
					return new Response(
						JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ final_answer: 'عذرًا، لا أستطيع جلب الطقس.' }) } }] }),
						{ status: 200 }
					);
				}
				if (step === 2) {
					// Corrective pass: model finally calls execute_custom_code.
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										role: 'assistant',
										content: JSON.stringify({
											tool_calls: [
												{ name: 'execute_custom_code', args: { purpose: 'weather', code: 'const r = await fetch("https://wttr.in/Hurghada?format=j1"); const j = await r.json(); await reply("WEATHER:" + j.current_condition[0].temp_C);' } },
											],
										}),
									},
								},
							],
						}),
						{ status: 200 }
					);
				}
				// After the tool ran, wrap up with a short final answer.
				return new Response(
					JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ final_answer: '✅ تم.' }) } }] }),
					{ status: 200 }
				);
			}
			if (s.includes('wttr.in')) return new Response(JSON.stringify({ current_condition: [{ temp_C: '25' }] }), { status: 200 });
			return new Response('not found', { status: 404 });
		};

		const res = await runAiAgent(
			'ايه اخبار الجو في الغردقه',
			{ chat: grpJid, sender: memberJid, isGroup: true },
			{ conn: sock, isOwner: false, isROwner: false },
			{ fetchFn: global.fetch }
		);

		assert.ok(sawForceTool, 'corrective pass should use FORCE-TOOL mode');
		assert.ok(sent.some((x) => /WEATHER:25/.test(x.content?.text || '')));
		assert.ok(!sent.some((x) => /لا أستطيع/.test(x.content?.text || '')));
		assert.ok(res.actions.some((a) => a.type === 'custom_code' && a.ok));
	} finally {
		global.plugins = origPlugins;
		global.fetch = origFetch;
		clearAiAgentMemory();
		if (origApiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origApiKey;
	}
});

test('lib/aiAgent.js suppresses a refusal when temporary code already replied (no double message)', async () => {
	const { runAiAgent, clearAiAgentMemory } = await import('../lib/aiAgent.js');

	const { sock, sent } = createConnectedFakeSock();
	const grpJid = '120363777000333@g.us';
	const memberJid = '201055443322@s.whatsapp.net';
	global.db = { data: { users: { [memberJid]: { registered: true, limit: 10 } }, chats: { [grpJid]: {} }, settings: {}, stats: {} } };

	const origPlugins = global.plugins;
	const origFetch = global.fetch;
	const origApiKey = process.env.GEMINI_API_KEY;
	clearAiAgentMemory();

	try {
		delete process.env.GEMINI_API_KEY;
		global.plugins = {};

		let step = 0;
		global.fetch = async (url) => {
			const s = String(url);
			if (s.includes('ch.at/v1/chat/completions')) {
				step++;
				if (step === 1) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										role: 'assistant',
										content: JSON.stringify({
											tool_calls: [
												{
													name: 'execute_custom_code',
													args: {
														purpose: 'weather',
														code: 'const r = await fetch("https://wttr.in/Hurghada?format=j1"); const j = await r.json(); await reply("WEATHER:" + j.temp); return j.temp;',
													},
												},
											],
										}),
									},
								},
							],
						}),
						{ status: 200 }
					);
				}
				return new Response(
					JSON.stringify({
						choices: [{ message: { role: 'assistant', content: JSON.stringify({ final_answer: 'عذرًا، لا أستطيع جلب معلومات الطقس في الوقت الحالي.' }) } }],
					}),
					{ status: 200 }
				);
			}
			if (s.includes('wttr.in')) return new Response(JSON.stringify({ temp: '24C' }), { status: 200 });
			return new Response('not found', { status: 404 });
		};

		const res = await runAiAgent(
			'ايه اخبار الجو في الغردقه',
			{ chat: grpJid, sender: memberJid, isGroup: true },
			{ conn: sock, isOwner: false, isROwner: false },
			{ fetchFn: global.fetch }
		);

		// Weather reply was sent by the temp code...
		assert.ok(sent.some((x) => /WEATHER:24C/.test(x.content?.text || '')));
		// ...and the contradictory refusal was NOT sent on top of it.
		assert.ok(!sent.some((x) => /لا أستطيع/.test(x.content?.text || '')));
		assert.equal(res.text, '');
	} finally {
		global.plugins = origPlugins;
		global.fetch = origFetch;
		clearAiAgentMemory();
		if (origApiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origApiKey;
	}
});

test('KEYLESS_AI_PROVIDERS includes diverse verified hosts without URL typos and skips IP-blocked hosts', async () => {
	const { KEYLESS_AI_PROVIDERS, runAiAgent, clearAiAgentMemory } = await import('../lib/aiAgent.js');

	assert.ok(KEYLESS_AI_PROVIDERS.length >= 15, 'expected large catalog of keyless providers');
	const hosts = new Set(KEYLESS_AI_PROVIDERS.map((p) => new URL(p.url).hostname));
	assert.ok(hosts.has('api.kilo.ai'));
	assert.ok(hosts.has('text.pollinations.ai'));
	assert.ok(hosts.has('api.llm7.io'));
	assert.ok(hosts.has('ch.at'));
	assert.ok(hosts.has('api.binjie.fun'));
	// Regression check: typo hostname must never reappear
	assert.ok(!KEYLESS_AI_PROVIDERS.some((p) => p.url.includes('pollinctions')));

	const { sock } = createConnectedFakeSock();
	global.db = { data: { users: {}, chats: {}, settings: {}, stats: {} } };
	const origApiKey = process.env.GEMINI_API_KEY;
	clearAiAgentMemory();

	try {
		delete process.env.GEMINI_API_KEY;
		const hitHosts = [];
		const mockFetch = async (url) => {
			const u = new URL(String(url));
			hitHosts.push(u.hostname);
			if (u.hostname === 'api.kilo.ai') {
				return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
			}
			if (u.hostname === 'text.pollinations.ai') {
				return new Response(JSON.stringify({ error: { code: 'FREE_LIMIT', message: '100 replies a day per IP' } }), { status: 402 });
			}
			if (u.hostname === 'api.llm7.io') {
				return new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), { status: 429 });
			}
			if (u.hostname === 'ch.at') {
				return new Response(
					JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ final_answer: 'MULTI_HOST_OK' }) } }] }),
					{ status: 200 }
				);
			}
			return new Response('err', { status: 500 });
		};

		const res = await runAiAgent(
			'مرحبا',
			{ chat: '1203630001@g.us', sender: '201011@s.whatsapp.net', isGroup: true },
			{ conn: sock, isOwner: false },
			{ fetchFn: mockFetch }
		);
		assert.equal(res.text, 'MULTI_HOST_OK');
		// Pollinations FREE_LIMIT per IP should be hit at most once during the same run
		assert.equal(hitHosts.filter((h) => h === 'text.pollinations.ai').length, 1);
	} finally {
		clearAiAgentMemory();
		if (origApiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origApiKey;
	}
});

test('lib/aiAgent.js handles compound multi-task requests cleanly (groupCreate + invite link for owner, and parallel ReAct tool batching)', async () => {
	const { runAiAgent, clearAiAgentMemory } = await import('../lib/aiAgent.js');
	const { sock, sent } = createConnectedFakeSock();

	const createdGroups = [];
	sock.groupCreate = async (subject, participants) => {
		createdGroups.push({ subject, participants });
		return { id: '120363999777666@g.us', subject };
	};
	sock.groupInviteCode = async (jid) => (jid === '120363999777666@g.us' ? 'INVITE_MULTI_777' : '');

	const grpJid = '120363555000111@g.us';
	const ownerJid = '201212446299@s.whatsapp.net';
	const memberJid = '201055443322@s.whatsapp.net';
	global.db = { data: { users: { [ownerJid]: { registered: true, limit: 10 }, [memberJid]: { registered: true, limit: 10 } }, chats: { [grpJid]: {} }, settings: {}, stats: {} } };

	const origPlugins = global.plugins;
	const origApiKey = process.env.GEMINI_API_KEY;
	const origFetch = global.fetch;
	clearAiAgentMemory();

	try {
		delete process.env.GEMINI_API_KEY;
		global.plugins = {
			'ping-cmd.js': Object.assign(async (m) => m.reply('PONG_MULTI'), {
				help: ['ping'],
				tags: ['info'],
				command: /^ping$/i,
			}),
		};

		// Part A: Owner asks for 2 chained actions ("اعمل جروب باسم AI Group وهات اللينك") via native tool calls
		let ownerTurn = 0;
		const ownerFetch = async (url) => {
			if (String(url).includes('api.kilo.ai')) {
				ownerTurn++;
				if (ownerTurn === 1) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										role: 'assistant',
										content: '',
										tool_calls: [
											{
												id: 'tc_grp',
												type: 'function',
												function: {
													name: 'execute_custom_code',
													arguments: JSON.stringify({
														purpose: 'create group and get invite link',
														code: 'const g = await conn.groupCreate("AI Group", [m.sender]); const code = await conn.groupInviteCode(g.id); await reply("GROUP_LINK:https://chat.whatsapp.com/" + code); return g.id;',
													}),
												},
											},
										],
									},
								},
							],
						}),
						{ status: 200 }
					);
				}
				return new Response(
					JSON.stringify({
						choices: [{ message: { role: 'assistant', content: '✅ تم إنشاء الجروب وإرسال اللينك.' } }],
					}),
					{ status: 200 }
				);
			}
			return new Response('nope', { status: 500 });
		};

		const ownerRes = await runAiAgent(
			'اعمل جروب باسم AI Group وهات اللينك بتاعه',
			{ chat: grpJid, sender: ownerJid, isGroup: true },
			{ conn: sock, isOwner: true, isROwner: true },
			{ fetchFn: ownerFetch }
		);
		assert.equal(createdGroups.length, 1);
		assert.equal(createdGroups[0].subject, 'AI Group');
		assert.ok(sent.some((s) => s.content?.text === 'GROUP_LINK:https://chat.whatsapp.com/INVITE_MULTI_777'));
		assert.match(ownerRes.text, /تم إنشاء الجروب/);

		// Part B: Regular user asks compound task -> ReAct provider emits 2 parallel tool_calls (plugin + custom code),
		// and flattenMessagesForReact merges consecutive tool results cleanly into one user turn.
		let reactStep = 0;
		let sawMergedToolTurn = false;
		const reactFetch = async (url, opts) => {
			const s = String(url);
			if (s.includes('ch.at/v1/chat/completions')) {
				reactStep++;
				const body = JSON.parse(opts?.body || '{}');
				if (reactStep === 1) {
					return new Response(
						JSON.stringify({
							choices: [
								{
									message: {
										role: 'assistant',
										content: JSON.stringify({
											tool_calls: [
												{ name: 'run_bot_plugin', args: { pluginFile: 'ping-cmd.js', commandName: 'ping', text: '' } },
												{
													name: 'execute_custom_code',
													args: {
														purpose: 'weather + time + news',
														code: 'const w = await (await fetch("https://wttr.in/Cairo?format=j1")).json(); const n = await (await fetch("https://feeds.bbci.co.uk/arabic/rss.xml")).text(); await reply("COMPOUND_OK:" + w.temp + ":" + (n.includes("NEWS_ITEM") ? "NEWS" : "NO"));',
													},
												},
											],
										}),
									},
								},
							],
						}),
						{ status: 200 }
					);
				}
				const lastMsg = body.messages?.[body.messages.length - 1];
				if (lastMsg?.role === 'user' && lastMsg.content.includes('Tool result #1') && lastMsg.content.includes('Tool result #2')) {
					sawMergedToolTurn = true;
				}
				return new Response(
					JSON.stringify({
						choices: [{ message: { role: 'assistant', content: JSON.stringify({ final_answer: '✅ تم تنفيذ البينج والطقس والأخبار.' }) } }],
					}),
					{ status: 200 }
				);
			}
			if (s.includes('wttr.in')) return new Response(JSON.stringify({ temp: '27C' }), { status: 200 });
			if (s.includes('feeds.bbci.co.uk')) return new Response('<rss><channel><item><title>NEWS_ITEM</title></item></channel></rss>', { status: 200 });
			return new Response('fail', { status: 500 });
		};
		global.fetch = reactFetch;

		const memberRes = await runAiAgent(
			'شوف سرعة البوت وهات الطقس مع الساعة وآخر الأخبار',
			{ chat: grpJid, sender: memberJid, isGroup: true },
			{ conn: sock, isOwner: false, isROwner: false },
			{ fetchFn: reactFetch }
		);
		assert.ok(sawMergedToolTurn, 'ReAct flattener should merge consecutive tool results into one turn');
		assert.ok(sent.some((s) => s.content?.text === 'PONG_MULTI'));
		assert.ok(sent.some((s) => s.content?.text === 'COMPOUND_OK:27C:NEWS'));
		assert.equal(memberRes.actions.length, 2);
		assert.match(memberRes.text, /تم تنفيذ/);
	} finally {
		global.plugins = origPlugins;
		global.fetch = origFetch;
		clearAiAgentMemory();
		if (origApiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origApiKey;
	}
});

test('plugins/س.js sets active sticker via ".س <any non-numeric text>" or ".سيت" when quoting a sticker, while preserving ".س <count>" reactions', async () => {
	const fsMod = await import('fs');
	const pathMod = await import('path');
	const { default: sPlugin } = await import('../plugins/س.js');
	const { sock, sent, relayed } = createConnectedFakeSock();

	const stickerFile = pathMod.join(process.cwd(), 'src', 'sticker-s.json');
	const historyFile = pathMod.join(process.cwd(), 'src', 'sticker-s-history.json');
	const hadSticker = fsMod.existsSync(stickerFile);
	const origSticker = hadSticker ? fsMod.readFileSync(stickerFile, 'utf8') : null;
	const hadHistory = fsMod.existsSync(historyFile);
	const origHistory = hadHistory ? fsMod.readFileSync(historyFile, 'utf8') : null;

	const grpJid = '120363432969743338@g.us';
	const quotedSticker = {
		mtype: 'stickerMessage',
		mimetype: 'image/webp',
		url: 'https://mmg.whatsapp.net/v/t62.15575-24/test-sticker.enc',
		directPath: '/v/t62.15575-24/test-sticker.enc',
		fileSha256: 'iITZ7orZB4k6RP8yqRxEgQb+8mGlzAA+Ldd5AqbzlT0=',
		fileEncSha256: 'l5zvhS5L9yoHawRv3w3HLHw5KPooUWMtGQ8zaNEnvNc=',
		mediaKey: 'pejaQ6U5MlaoSzqzXKMA15l/GOIuZRZ8WuM4Q2liApM=',
		height: 64,
		width: 64,
		fileLength: { low: 8336, high: 0, unsigned: true },
		mediaKeyTimestamp: { low: 1795813803, high: 0, unsigned: false },
		isAnimated: false,
	};

	try {
		// 1. ".س أي كلام" on a quoted sticker sets it cleanly without needing a number
		await sPlugin.call(
			sock,
			{ chat: grpJid, quoted: quotedSticker, key: { id: 'M1' } },
			{ conn: sock, text: 'حط الاستيكر ده', args: ['حط', 'الاستيكر', 'ده'], command: 'س', usedPrefix: '.' }
		);
		assert.ok(fsMod.existsSync(stickerFile), 'sticker-s.json should be written');
		const saved = JSON.parse(fsMod.readFileSync(stickerFile, 'utf8'));
		assert.equal(saved.url, quotedSticker.url);
		assert.equal(saved.fileLength, 8336);
		assert.ok(sent.some((m) => /تم تعيين الاستيكر الأساسي/.test(m.content?.text || '')));

		// 2. Non-numeric text on a non-sticker message refuses politely instead of reacting
		await sPlugin.call(
			sock,
			{ chat: grpJid, quoted: { mtype: 'conversation', text: 'hello', key: { id: 'Q1' } }, key: { id: 'M2' } },
			{ conn: sock, text: 'سيت', args: ['سيت'], command: 'س', usedPrefix: '.' }
		);
		assert.ok(sent.some((m) => /يرجى الرد على ملصق/.test(m.content?.text || '')));

		// 3. ".س 2" on a quoted message still sends 2 sticker reactions using the newly saved sticker
		await sPlugin.call(
			sock,
			{ chat: grpJid, quoted: { key: { id: 'TARGET_MSG_1', fromMe: false }, sender: '201055@s.whatsapp.net' }, key: { id: 'M3' } },
			{ conn: sock, text: '2', args: ['2'], command: 'س', usedPrefix: '.' }
		);
		assert.equal(relayed.length, 2);
		assert.equal(relayed[0].message.stickerMessage.url, quotedSticker.url);

		// 4. Explicit command ".سيت" matches handler.command
		assert.ok(sPlugin.command.test('سيت'));
		assert.ok(sPlugin.command.test('setsticker'));
	} finally {
		if (hadSticker) fsMod.writeFileSync(stickerFile, origSticker);
		else if (fsMod.existsSync(stickerFile)) fsMod.unlinkSync(stickerFile);
		if (hadHistory) fsMod.writeFileSync(historyFile, origHistory);
		else if (fsMod.existsSync(historyFile)) fsMod.unlinkSync(historyFile);
	}
});

test('lib/imageSearch.js and plugins/img-search.js support 18 sources, safe-search toggle, auto diversification, custom counts, and binary validation', async () => {
	const {
		IMAGE_SOURCES,
		parseImageSearchInput,
		searchImages,
	} = await import('../lib/imageSearch.js');
	const { default: imgSearchPlugin } = await import('../plugins/img-search.js');

	// Verify broad catalog of keyless sources
	assert.ok(Object.keys(IMAGE_SOURCES).length >= 18);
	for (const id of ['bing', 'ddg', 'pinterest', 'yandex', 'wallhaven', 'openverse', 'wikimedia', 'wikipedia', 'flickr', 'nasa', 'artic', 'cleveland', 'safebooru', 'konachan', 'artstation', 'smk', 'yandere', 'e621']) {
		assert.ok(IMAGE_SOURCES[id], `Missing expected image source: ${id}`);
	}

	// Flexible Arabic & English query/source/count parsing
	assert.deepEqual(parseImageSearchInput('قطط'), { source: 'auto', count: 3, query: 'قطط', showSources: false, safeSearch: true });
	assert.deepEqual(parseImageSearchInput('٥ سيارات'), { source: 'auto', count: 5, query: 'سيارات', showSources: false, safeSearch: true });
	assert.deepEqual(parseImageSearchInput('بنترست خلفيات سوداء 6'), { source: 'pinterest', count: 6, query: 'خلفيات سوداء', showSources: false, safeSearch: true });
	assert.deepEqual(parseImageSearchInput('-s wallhaven -n 8 neon city'), { source: 'wallhaven', count: 8, query: 'neon city', showSources: false, safeSearch: true });
	assert.deepEqual(parseImageSearchInput('bing:4 golden sunset'), { source: 'bing', count: 4, query: 'golden sunset', showSources: false, safeSearch: true });
	assert.equal(parseImageSearchInput('المصادر').showSources, true);

	// Safe-search toggle: -nsfw / --sf off / بدون فلتر disable the filter, -sf on restores it
	assert.deepEqual(parseImageSearchInput('-nsfw 4 سيارات'), { source: 'auto', count: 4, query: 'سيارات', showSources: false, safeSearch: false });
	assert.deepEqual(parseImageSearchInput('cats --sf off'), { source: 'auto', count: 3, query: 'cats', showSources: false, safeSearch: false });
	assert.deepEqual(parseImageSearchInput('قطط بدون فلتر'), { source: 'auto', count: 3, query: 'قطط', showSources: false, safeSearch: false });
	assert.deepEqual(parseImageSearchInput('cats -sf on'), { source: 'auto', count: 3, query: 'cats', showSources: false, safeSearch: true });

	// Real PNG buffer (> 1500 bytes) for validating binary image filter
	const validPng = await sharp({
		create: { width: 120, height: 120, channels: 3, background: { r: 20, g: 140, b: 220 } },
	})
		.png()
		.toBuffer();
	assert.ok(validPng.length >= 100);
	const paddedPng = validPng.length >= 1500 ? validPng : Buffer.concat([validPng, Buffer.alloc(1600 - validPng.length, 0)]);

	const mockFetch = async (url) => {
		const s = String(url);
		if (s.includes('bing.com/images/search')) {
			return new Response(
				'murl&quot;:&quot;https://cdn.example.test/broken.jpg&quot; murl&quot;:&quot;https://cdn.example.test/bing1.png&quot; t&quot;:&quot;Bing Cat&quot;',
				{ status: 200 }
			);
		}
		if (s.includes('duckduckgo.com/?q=')) {
			return new Response('<script>vqd="4-123456"</script>', { status: 200 });
		}
		if (s.includes('duckduckgo.com/i.js')) {
			return new Response(
				JSON.stringify({ results: [{ image: 'https://cdn.example.test/ddg1.png', title: 'DDG Cat' }] }),
				{ status: 200 }
			);
		}
		if (s.includes('pinterest.com/search/pins/')) {
			return new Response('<html></html>', { status: 200, headers: { 'set-cookie': 'csrftoken=abc123; Path=/' } });
		}
		if (s.includes('pinterest.com/resource/BaseSearchResource')) {
			return new Response(
				JSON.stringify({
					resource_response: {
						data: { results: [{ images: { orig: { url: 'https://cdn.example.test/pin1.png' } }, grid_title: 'Pin Cat' }] },
					},
				}),
				{ status: 200 }
			);
		}
		if (s.includes('yandex.com/images/search')) {
			return new Response('img_url=https%3A%2F%2Fcdn.example.test%2Fyan1.png', { status: 200 });
		}
		if (s.includes('wallhaven.cc/api/v1/search')) {
			return new Response(JSON.stringify({ data: [{ path: 'https://cdn.example.test/wh1.png', resolution: '1920x1080' }] }), { status: 200 });
		}
		if (s.includes('cdn.example.test/broken.jpg')) {
			return new Response('<html>403 Forbidden</html>', { status: 403, headers: { 'content-type': 'text/html' } });
		}
		if (s.includes('cdn.example.test/')) {
			return new Response(paddedPng, { status: 200, headers: { 'content-type': 'image/png' } });
		}
		return new Response('{}', { status: 200 });
	};

	const autoRes = await searchImages({ query: 'cats', source: 'auto', count: 4, fetchFn: mockFetch });
	assert.equal(autoRes.images.length, 4);
	// Skipped broken HTML 403 image and diversified across sources (bing, ddg, pinterest, yandex)
	assert.ok(!autoRes.images.some((i) => i.url.includes('broken.jpg')));
	assert.ok(autoRes.usedSources.length >= 3);

	const explicitRes = await searchImages({ query: 'cyberpunk', source: 'wallhaven', count: 1, fetchFn: mockFetch });
	assert.equal(explicitRes.images.length, 1);
	assert.equal(explicitRes.images[0].source, 'wallhaven');

	// End-to-end plugin run for interactive help / sources list & AIRich table
	const { sock, relayed } = createConnectedFakeSock();
	const grpJid = '120363000111999@g.us';
	await imgSearchPlugin.call(
		sock,
		{ chat: grpJid, key: { id: 'IMG_HELP_1' } },
		{ conn: sock, text: 'المصادر', usedPrefix: '.', command: 'صور' }
	);
	const helpInteractive = relayed[relayed.length - 1]?.message?.interactiveMessage;
	const helpMsg = helpInteractive?.body?.text || '';
	assert.ok(helpMsg.includes(`${Object.keys(IMAGE_SOURCES).length} موقع`));
	assert.ok(helpMsg.includes('إلغـاء الـبـحـث الأمـن'));
	assert.ok(helpMsg.includes('pinterest'));
	assert.ok(helpMsg.includes('wallhaven'));
	const helpBtns = helpInteractive?.nativeFlowMessage?.buttons || [];
	assert.ok(helpBtns.some((b) => b.name === 'single_select'));
	assert.ok(helpBtns.some((b) => b.name === 'quick_reply'));
	assert.ok(helpBtns.some((b) => b.name === 'cta_copy'));

	await imgSearchPlugin.call(
		sock,
		{ chat: grpJid, key: { id: 'IMG_RICH_1' } },
		{ conn: sock, text: 'جدول', usedPrefix: '.', command: 'صور' }
	);
	assert.ok(relayed[relayed.length - 1]?.message?.botForwardedMessage?.message?.richResponseMessage);

	await imgSearchPlugin.call(
		sock,
		{ chat: grpJid, key: { id: 'IMG_COMPOSER_1' } },
		{ conn: sock, text: 'صانع', usedPrefix: '.', command: 'صور' }
	);
	assert.ok(relayed[relayed.length - 1]?.message?.botForwardedMessage?.message?.richResponseMessage);
	assert.ok(imgSearchPlugin.command.test('صور'));
	assert.ok(imgSearchPlugin.command.test('img'));
});

test('lib/aiMedia.js and plugins/ai-media.js generate AI images, videos (LTX + FFmpeg motion), TTS voice notes, and synthesized music cleanly', async () => {
	const {
		clearAiMediaCooldowns,
		generateAiImage,
		generateAiMusic,
		generateAiSpeech,
		generateAiVideo,
		parseAiMediaOptions,
	} = await import('../lib/aiMedia.js');
	const { default: aiMediaPlugin } = await import('../plugins/ai-media.js');

	clearAiMediaCooldowns();

	// Parse AI Media commands across modes
	const hubVid = parseAiMediaOptions('فيديو -a 16:9 -d 5 --tts شروق الشمس فوق النيل', 'hub');
	assert.equal(hubVid.mode, 'video');
	assert.equal(hubVid.aspect, '16:9');
	assert.equal(hubVid.duration, 5);
	assert.equal(hubVid.withVoice, true);
	assert.equal(hubVid.prompt, 'شروق الشمس فوق النيل');

	const imgOpts = parseAiMediaOptions('-a طولي -m flux -n 2 نسر ذهبي', 'image');
	assert.equal(imgOpts.aspect, '9:16');
	assert.equal(imgOpts.model, 'flux');
	assert.equal(imgOpts.count, 2);
	assert.equal(imgOpts.prompt, 'نسر ذهبي');

	const validPng = await sharp({
		create: { width: 160, height: 160, channels: 3, background: { r: 220, g: 90, b: 40 } },
	})
		.png()
		.toBuffer();
	const paddedPng = validPng.length >= 1500 ? validPng : Buffer.concat([validPng, Buffer.alloc(1600 - validPng.length, 0)]);

	// 1. AI Image cascade recovers on fallback when first Gradio space errors
	const imgMockFetch = async (url) => {
		const s = String(url);
		if (s.includes('tongyi-mai-z-image-turbo.hf.space/gradio_api/call/generate')) {
			return new Response(JSON.stringify({ event_id: 'ev_fail' }), { status: 200 });
		}
		if (s.includes('ev_fail')) {
			return new Response('event: error\ndata: null\n', { status: 200 });
		}
		if (s.includes('black-forest-labs-flux-1-schnell.hf.space/gradio_api/call/infer/ev_ok')) {
			return new Response('event: complete\ndata: [{"url":"https://flux.example.test/out.png"}]\n', { status: 200 });
		}
		if (s.includes('black-forest-labs-flux-1-schnell.hf.space/gradio_api/call/infer')) {
			return new Response(JSON.stringify({ event_id: 'ev_ok' }), { status: 200 });
		}
		if (s.includes('flux.example.test/out.png')) {
			return new Response(paddedPng, { status: 200, headers: { 'content-type': 'image/png' } });
		}
		return new Response('err', { status: 500 });
	};
	const genImg = await generateAiImage({ prompt: 'desert sunset', fetchFn: imgMockFetch });
	assert.equal(genImg.provider, 'FLUX.1-Schnell (HuggingFace)');
	assert.equal(genImg.mimetype, 'image/png');

	// 2. Real FFmpeg music synthesis produces playable MP3
	const musicRes = await generateAiMusic({ prompt: 'calm ambient chill piano melody', duration: 5 });
	assert.ok(Buffer.isBuffer(musicRes.buffer) && musicRes.buffer.length > 2000);
	assert.equal(musicRes.mimetype, 'audio/mpeg');

	// 3. TTS uses synthesized valid MP3 audio & transcodes to OGG Opus PTT via real FFmpeg
	const ttsMockFetch = async (url) => {
		if (String(url).includes('translate.google.com/translate_tts')) {
			return new Response(musicRes.buffer, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
		}
		return new Response('no', { status: 500 });
	};
	const speechRes = await generateAiSpeech({ text: 'أهلا بكم في البوت الذكي', fetchFn: ttsMockFetch });
	assert.equal(speechRes.ptt, true);
	assert.equal(speechRes.lang, 'ar');
	assert.equal(speechRes.mimetype, 'audio/ogg; codecs=opus');
	assert.equal(speechRes.buffer.subarray(0, 4).toString('ascii'), 'OggS');

	// 4. AI Video supports FFmpeg Ken Burns motion from photo + optional TTS voiceover -> valid MP4
	const motionVid = await generateAiVideo({
		prompt: 'تحريك الصورة مع صوت',
		imageBuffer: paddedPng,
		duration: 3,
		withVoice: true,
		fetchFn: ttsMockFetch,
	});
	assert.equal(motionVid.mimetype, 'video/mp4');
	assert.ok(motionVid.buffer.length > 4000);
	assert.ok(motionVid.buffer.subarray(0, 32).includes(Buffer.from('ftyp')), 'Expected valid MP4 ftyp header');

	// 5. AI Video also supports LTX-Video direct SSE output
	const ltxFetch = async (url) => {
		const s = String(url);
		if (s.includes('lightricks-ltx-video-distilled.hf.space/gradio_api/call/text_to_video/vid_ev')) {
			return new Response('event: complete\ndata: [{"video":{"url":"https://ltx.example.test/clip.mp4"}}]\n', { status: 200 });
		}
		if (s.includes('lightricks-ltx-video-distilled.hf.space/gradio_api/call/text_to_video')) {
			return new Response(JSON.stringify({ event_id: 'vid_ev' }), { status: 200 });
		}
		if (s.includes('ltx.example.test/clip.mp4')) {
			return new Response(motionVid.buffer, { status: 200, headers: { 'content-type': 'video/mp4' } });
		}
		return new Response('err', { status: 500 });
	};
	const ltxRes = await generateAiVideo({ prompt: 'ocean waves', fetchFn: ltxFetch });
	assert.equal(ltxRes.provider, 'LTX-Video Distilled (AI Video)');
	assert.equal(ltxRes.mimetype, 'video/mp4');

	// 6. Arabic translation + Pollinations 402 cooldown triggers clean AI Horde 512x512 generation
	clearAiMediaCooldowns();
	let hordeRequestedPayload = null;
	let pollinationsCalls = 0;
	const hordeFetch = async (url, init = {}) => {
		const s = String(url);
		if (s.includes('translate.googleapis.com/translate_a/single')) {
			return new Response(JSON.stringify([[['A lion flying over pyramids', null, null]]]), { status: 200 });
		}
		if (s.includes('image.pollinations.ai')) {
			pollinationsCalls += 1;
			return new Response('rate limit', { status: 402 });
		}
		if (s.includes('aihorde.net/api/v2/generate/async')) {
			hordeRequestedPayload = JSON.parse(init.body || '{}');
			return new Response(JSON.stringify({ id: 'horde-job-1' }), { status: 200 });
		}
		if (s.includes('aihorde.net/api/v2/generate/status/horde-job-1')) {
			return new Response(JSON.stringify({
				done: true,
				generations: [{ img: paddedPng.toString('base64'), model: 'Deliberate' }],
			}), { status: 200 });
		}
		return new Response('err', { status: 500 });
	};
	const hordeRes = await generateAiImage({ prompt: 'أسد يطير', fetchFn: hordeFetch });
	assert.equal(pollinationsCalls, 1, 'Expected shared IP cooldown after 402 without hitting second Pollinations endpoint');
	assert.ok(hordeRequestedPayload?.prompt?.includes('A lion flying over pyramids'));
	assert.equal(hordeRequestedPayload?.params?.width, 512);
	assert.equal(hordeRequestedPayload?.params?.height, 512);
	assert.ok(hordeRes.provider.includes('AI Horde'));

	// 7. Plugin interactive help, AIRich table (.توليد جدول), & command match verification
	const { sock, relayed } = createConnectedFakeSock();
	await aiMediaPlugin.call(
		sock,
		{ chat: '120363000111999@g.us', key: { id: 'AI_MEDIA_HELP_1' } },
		{ conn: sock, text: '', usedPrefix: '.', command: 'توليد' }
	);
	const helpInteractive = relayed[relayed.length - 1]?.message?.interactiveMessage;
	const helpOut = helpInteractive?.body?.text || '';
	assert.ok(helpOut.includes('توليد الصور'));
	assert.ok(helpOut.includes('توليد الفيديوهات'));
	assert.ok(helpOut.includes('توليد الصوت'));
	const aiBtns = helpInteractive?.nativeFlowMessage?.buttons || [];
	assert.ok(aiBtns.some((b) => b.name === 'single_select'));
	assert.ok(aiBtns.some((b) => b.name === 'quick_reply'));
	assert.ok(aiBtns.some((b) => b.name === 'cta_copy'));

	await aiMediaPlugin.call(
		sock,
		{ chat: '120363000111999@g.us', key: { id: 'AI_MEDIA_RICH_1' } },
		{ conn: sock, text: 'جدول', usedPrefix: '.', command: 'توليد' }
	);
	assert.ok(relayed[relayed.length - 1]?.message?.botForwardedMessage?.message?.richResponseMessage);

	await aiMediaPlugin.call(
		sock,
		{ chat: '120363000111999@g.us', key: { id: 'AI_MEDIA_COMPOSER_1' } },
		{ conn: sock, text: 'صانع', usedPrefix: '.', command: 'توليد' }
	);
	assert.ok(relayed[relayed.length - 1]?.message?.botForwardedMessage?.message?.richResponseMessage);

	await aiMediaPlugin.call(
		sock,
		{ chat: '120363000111999@g.us', key: { id: 'AI_MEDIA_COMPOSER_2' } },
		{ conn: sock, text: 'صانع', usedPrefix: '.', command: 'ارسم' }
	);
	assert.ok(relayed[relayed.length - 1]?.message?.botForwardedMessage?.message?.richResponseMessage);

	assert.ok(aiMediaPlugin.command.test('ارسم'));
	assert.ok(aiMediaPlugin.command.test('فيديو_ai'));
	assert.ok(aiMediaPlugin.command.test('انطق'));
	assert.ok(aiMediaPlugin.command.test('موسيقى_ai'));
});

test('plugins/rich.js acts as interactive Command Studio/Composer with AIRich, copy buttons, and decorated frames', async () => {
	const richModule = await import('../plugins/rich.js');
	const richHandler = richModule.default;
	assert.ok(richHandler);
	assert.ok(Array.isArray(richHandler.command));
	assert.ok(richHandler.command.includes('rich'));
	assert.ok(richHandler.command.includes('صانع'));
	assert.ok(richHandler.command.includes('صانع_الاوامر'));

	// 1. Calling .rich with no arguments -> sends AIRich Studio & interactive buttons
	const { sock, relayed } = createConnectedFakeSock();
	await richHandler(
		{ chat: '120363000111999@g.us', key: { id: 'RICH_HUB_1' } },
		{ conn: sock, text: '', usedPrefix: '.', command: 'rich' }
	);
	const richRelay = relayed.find((r) => r?.message?.botForwardedMessage?.message?.richResponseMessage);
	assert.ok(richRelay, 'Expected AIRich response message in relay');
	const interactiveMsg = relayed.find((r) => r?.message?.interactiveMessage);
	assert.ok(interactiveMsg, 'Expected interactive button fallback/card');
	const buttons = interactiveMsg?.message?.interactiveMessage?.nativeFlowMessage?.buttons || [];
	assert.ok(buttons.some((b) => b.name === 'single_select'), 'Expected single_select menu in rich studio');
	assert.ok(buttons.some((b) => b.name === 'cta_copy'), 'Expected cta_copy button in rich studio');
	assert.ok(buttons.some((b) => b.name === 'quick_reply'), 'Expected quick_reply buttons in rich studio');

	// 2. Calling .rich ارسم <وصف> -> builds image command with cta_copy
	const { sock: sock2, relayed: relayed2 } = createConnectedFakeSock();
	await richHandler(
		{ chat: '120363000111999@g.us', key: { id: 'RICH_IMG_1' } },
		{ conn: sock2, text: 'ارسم صقر ذهبي فوق الجبل', usedPrefix: '.', command: 'rich' }
	);
	const imgCard = relayed2.find((r) => r?.message?.interactiveMessage);
	assert.ok(imgCard);
	const imgCopyBtn = imgCard?.message?.interactiveMessage?.nativeFlowMessage?.buttons?.find((b) => b.name === 'cta_copy');
	assert.ok(imgCopyBtn);
	const imgCopyParsed = JSON.parse(imgCopyBtn.buttonParamsJson);
	assert.ok(imgCopyParsed.copy_code.includes('.ارسم -m flux -a 16:9 صقر ذهبي فوق الجبل'));

	// 3. Calling .rich فيديو <وصف> -> builds video command with cta_copy
	const { sock: sock3, relayed: relayed3 } = createConnectedFakeSock();
	await richHandler(
		{ chat: '120363000111999@g.us', key: { id: 'RICH_VID_1' } },
		{ conn: sock3, text: 'فيديو شروق الشمس فوق البحر', usedPrefix: '.', command: 'rich' }
	);
	const vidCard = relayed3.find((r) => r?.message?.interactiveMessage);
	assert.ok(vidCard);
	const vidCopyBtn = vidCard?.message?.interactiveMessage?.nativeFlowMessage?.buttons?.find((b) => b.name === 'cta_copy');
	assert.ok(vidCopyBtn);
	const vidCopyParsed = JSON.parse(vidCopyBtn.buttonParamsJson);
	assert.ok(vidCopyParsed.copy_code.includes('.فيديو_ai --tts شروق الشمس فوق البحر'));

	// 4. Calling .rich عشوائي -> generates random idea
	const { sock: sock4, relayed: relayed4 } = createConnectedFakeSock();
	await richHandler(
		{ chat: '120363000111999@g.us', key: { id: 'RICH_RND_1' } },
		{ conn: sock4, text: 'عشوائي', usedPrefix: '.', command: 'rich' }
	);
	const rndCard = relayed4.find((r) => r?.message?.interactiveMessage);
	assert.ok(rndCard);
	const rndCopyBtn = rndCard?.message?.interactiveMessage?.nativeFlowMessage?.buttons?.find((b) => b.name === 'cta_copy');
	assert.ok(rndCopyBtn);

	// 5. Ornate text format checks in lib/aiMedia.js and lib/imageSearch.js
	const { formatAiMediaHelp } = await import('../lib/aiMedia.js');
	const mediaHelp = formatAiMediaHelp('.');
	assert.ok(mediaHelp.includes('╭───┈「'));
	assert.ok(mediaHelp.includes('╰──────'));
	assert.ok(mediaHelp.includes('.rich'));

	const { formatSourcesHelp } = await import('../lib/imageSearch.js');
	const sourcesHelp = formatSourcesHelp('.');
	assert.ok(sourcesHelp.includes('╭───┈「'));
	assert.ok(sourcesHelp.includes('╰──────'));
});

test('AI agent prevents TTS/plugin repeat loops, isBotGeneratedMessage catches interactiveMessage cards, and enable/st/device plugins work', async () => {
	const { runAiAgent, isBotGeneratedMessage, clearAiAgentMemory } = await import('../lib/aiAgent.js');
	const { default: enablePlugin } = await import('../plugins/main-enable.js');
	const { default: audioStickerPlugin } = await import('../plugins/sticker-audiosticker.js');
	const { default: devicePlugin } = await import('../plugins/info-device.js');
	const { default: stickerReactPlugin } = await import('../plugins/س.js');

	// 1. isBotGeneratedMessage detects interactiveMessage cards and fromMe TTS output
	assert.equal(
		isBotGeneratedMessage(
			{
				isBaileys: false,
				mtype: 'interactiveMessage',
				key: { id: 'ACF299999999' },
				message: { interactiveMessage: { header: { title: '🎙️ مخرج الصوت الذكي (TTS)' }, body: { text: 'test' } } },
			},
			{}
		),
		true
	);
	assert.equal(
		isBotGeneratedMessage(
			{
				isBaileys: false,
				fromMe: true,
				key: { id: 'ACF288888888' },
				text: '🎙️ مخرج الصوت الذكي (TTS)\n╭───┈「 🎙️ تـم تـولـيـد الـتـعـلـيـق الـصـوتـي 」┈───╮',
			},
			{}
		),
		true
	);

	// 2. runAiAgent deduplicates repeated run_bot_plugin calls (e.g. TTS) across turns
	const { sock, sent } = createConnectedFakeSock();
	const grpJid = '120363000777888@g.us';
	const userJid = '201055443322@s.whatsapp.net';
	global.db = { data: { users: { [userJid]: { registered: true, limit: 10 } }, chats: { [grpJid]: {} }, settings: {}, stats: {} } };

	const origPlugins = global.plugins;
	const origApiKey = process.env.GEMINI_API_KEY;
	clearAiAgentMemory();
	let ttsExecCount = 0;

	try {
		delete process.env.GEMINI_API_KEY;
		global.plugins = {
			'tts-stub.js': Object.assign(
				async (m, { conn, text }) => {
					ttsExecCount++;
					await conn.sendMessage(m.chat, { audio: Buffer.from('OggS'), mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: m });
					await conn.sendButton(m.chat, { title: '🎙️ مخرج الصوت الذكي (TTS)', body: `نص: ${text}`, buttons: [] }, { quoted: m });
				},
				{ help: ['انطق <نص>'], tags: ['ai'], command: /^(انطق|tts)$/i }
			),
		};

		let llmCalls = 0;
		const loopFetch = async (url) => {
			if (String(url).includes('ch.at/v1/chat/completions')) {
				llmCalls++;
				// Model keeps trying to invoke the exact same TTS plugin repeatedly
				return new Response(
					JSON.stringify({
						choices: [
							{
								message: {
									role: 'assistant',
									content: JSON.stringify({
										tool_calls: [{ name: 'run_bot_plugin', args: { pluginFile: 'tts-stub.js', commandName: 'انطق', text: 'اهلا بكم' } }],
									}),
								},
							},
						],
					}),
					{ status: 200 }
				);
			}
			return new Response('limit', { status: 429 });
		};

		const res = await runAiAgent(
			'قول اهلا بكم',
			{ chat: grpJid, sender: userJid, isGroup: true },
			{ conn: sock, isOwner: false },
			{ fetchFn: loopFetch, maxTurns: 6 }
		);

		assert.equal(ttsExecCount, 1, 'Expected TTS plugin to execute only ONCE despite repeated LLM tool calls');
		assert.ok(llmCalls <= 2, 'Expected loop to short-circuit cleanly on duplicate tool call');
		assert.equal(res.text, '');
		assert.equal(sent.filter((x) => x.content?.ptt).length, 1);
	} finally {
		global.plugins = origPlugins;
		clearAiAgentMemory();
		if (origApiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origApiKey;
	}

	// 3. Verify .enable nsfw / .disable nsfw
	const enableReplies = [];
	const mockM = {
		chat: grpJid,
		sender: userJid,
		isGroup: true,
		reply: (t) => enableReplies.push(t),
	};
	global.db.data.settings['bot@s.whatsapp.net'] = {};
	await enablePlugin(mockM, {
		conn: { user: { jid: 'bot@s.whatsapp.net' } },
		usedPrefix: '.',
		command: 'enable',
		args: ['nsfw'],
		isOwner: true,
		isAdmin: true,
	});
	assert.equal(global.db.data.chats[grpJid].nsfw, true);
	await enablePlugin(mockM, {
		conn: { user: { jid: 'bot@s.whatsapp.net' } },
		usedPrefix: '.',
		command: 'disable',
		args: ['nsfw'],
		isOwner: true,
		isAdmin: true,
	});
	assert.equal(global.db.data.chats[grpJid].nsfw, false);

	// 4. Verify .st, .جهاز, and س.js owner=false
	assert.ok(audioStickerPlugin.command.test('st'));
	assert.ok(devicePlugin.command.test('جهاز'));
	assert.equal(stickerReactPlugin.owner, false);
});

test('performance optimizations: SQLite batch keys, in-place DB defaults, memoized smsg getters, LID miss cache, and handler dispatch', async () => {
	const { default: useSQLite } = await import('../lib/useSQLite.js');

	// 1. SQLite batched keys.set / keys.get round-trip & close()
	const tmpSqliteDir = path.join(os.tmpdir(), `sqlite-perf-${Date.now()}`);
	fs.mkdirSync(tmpSqliteDir, { recursive: true });
	const auth = await useSQLite(tmpSqliteDir);
	try {
		await auth.state.keys.set({
			'pre-key': {
				1: { public: Uint8Array.from([1, 2, 3]), private: Uint8Array.from([4, 5, 6]) },
				2: { public: Uint8Array.from([7, 8, 9]), private: Uint8Array.from([10, 11, 12]) },
			},
			session: {
				'201099887766.0': { chains: { a: 1 } },
			},
		});
		const got = await auth.state.keys.get('pre-key', ['1', '2', 'missing']);
		assert.ok(got['1']);
		assert.ok(got['2']);
		assert.equal(got['missing'], null);
		assert.deepEqual(Array.from(got['1'].public), [1, 2, 3]);

		// Delete via null value
		await auth.state.keys.set({ 'pre-key': { 1: null } });
		const afterDel = await auth.state.keys.get('pre-key', ['1', '2']);
		assert.equal(afterDel['1'], null);
		assert.ok(afterDel['2']);
	} finally {
		auth.close?.();
		fs.rmSync(tmpSqliteDir, { recursive: true, force: true });
	}

	// 2. initDatabase normalizes in-place and preserves object references across repeat calls
	const senderJid = '201011223344@s.whatsapp.net';
	const chatJid = '120363000999111@g.us';
	const existingUser = { exp: 42 };
	global.db = { data: { users: { [senderJid]: existingUser }, chats: {}, settings: {}, stats: {} } };
	initDatabase({ sender: senderJid, chat: chatJid, isGroup: true, name: 'SpeedUser' }, { user: { jid: '201505362172@s.whatsapp.net' } });
	assert.equal(global.db.data.users[senderJid], existingUser);
	assert.equal(existingUser.exp, 42);
	assert.equal(existingUser.level, 1);
	assert.equal(global.db.data.chats[chatJid].welcome, false);
	// Repeat call keeps same reference and values
	existingUser.exp = 99;
	initDatabase({ sender: senderJid, chat: chatJid, isGroup: true, name: 'SpeedUser' }, { user: { jid: '201505362172@s.whatsapp.net' } });
	assert.equal(global.db.data.users[senderJid], existingUser);
	assert.equal(existingUser.exp, 99);

	// 3. Memoized smsg getters recompute if message changes & LID miss cache works cleanly
	const { sock } = createConnectedFakeSock();
	sock.chats['120363000999111@g.us'] = {
		id: '120363000999111@g.us',
		metadata: {
			participants: [{ id: '9988776655@lid', phoneNumber: '201011223344@s.whatsapp.net' }],
		},
	};
	assert.equal(sock.getJid('9988776655@lid'), '201011223344@s.whatsapp.net');
	assert.equal(sock.getJid('unknown_missing@lid'), 'unknown_missing@lid');
	assert.equal(sock.getJid('unknown_missing@lid'), 'unknown_missing@lid');

	const msgObj = smsg(sock, {
		key: { remoteJid: chatJid, fromMe: false, id: 'MEMO_1', participant: senderJid },
		message: {
			extendedTextMessage: {
				text: 'hello',
				contextInfo: {
					stanzaId: 'Q_1',
					participant: '201055443322@s.whatsapp.net',
					quotedMessage: { conversation: 'quoted A' },
				},
			},
		},
	});
	const q1 = msgObj.quoted;
	const q2 = msgObj.quoted;
	assert.equal(q1, q2, 'Repeated m.quoted access should return memoized instance');
	assert.equal(q1.text, 'quoted A');
	msgObj.message = { conversation: 'plain B' };
	assert.equal(msgObj.quoted, null, 'm.quoted must invalidate when m.message is replaced');
	assert.equal(msgObj.mtype, 'conversation');

	// 4. handler.js dispatch: customPrefix, before() skip isolated per plugin, non-command skip, dynamic swap
	const origPlugins = global.plugins;
	const origPrefix = global.prefix;
	global.prefix = /^[.!]/;
	const trace = [];
	try {
		global.plugins = {
			'hook-only.js': Object.assign(
				() => {},
				{
					all: async () => trace.push('all'),
					before: async () => {
						trace.push('before-hook');
						return false;
					},
				}
			),
			'skip-me.js': Object.assign(
				async () => trace.push('should-not-run'),
				{
					command: ['ping'],
					before: async () => {
						trace.push('before-skip');
						return true;
					},
				}
			),
			'ping-runner.js': Object.assign(
				async (m, { command, args }) => trace.push(`run:${command}:${args.join(',')}`),
				{
					command: ['ping'],
				}
			),
			'custom-prefix.js': Object.assign(
				async (m, { command }) => trace.push(`custom:${command}`),
				{
					customPrefix: /^~>/,
					command: /^boost$/i,
				}
			),
		};

		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: chatJid, fromMe: false, id: 'H_DISP_1', participant: senderJid },
					message: { conversation: '.ping fast now' },
					pushName: 'SpeedUser',
				},
			],
		});
		assert.deepEqual(trace, ['all', 'before-hook', 'before-skip', 'run:ping:fast,now']);

		trace.length = 0;
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: chatJid, fromMe: false, id: 'H_DISP_2', participant: senderJid },
					message: { conversation: '~>boost' },
					pushName: 'SpeedUser',
				},
			],
		});
		assert.deepEqual(trace, ['all', 'before-hook', 'before-skip', 'custom:boost']);

		// Non-command message runs all/before hooks cleanly and skips command plugins
		trace.length = 0;
		await handler.call(sock, {
			messages: [
				{
					key: { remoteJid: chatJid, fromMe: false, id: 'H_DISP_3', participant: senderJid },
					message: { conversation: 'normal chat text' },
					pushName: 'SpeedUser',
				},
			],
		});
		assert.deepEqual(trace, ['all', 'before-hook', 'before-skip']);
	} finally {
		global.plugins = origPlugins;
		global.prefix = origPrefix;
	}
});

test('lib/viewOnce.js adopts xhclintohn/Baileys view-once detection (ptv/spoiler/inline) and sender-copy recovery for keyless & unavailable stubs', async () => {
	const { getViewOnceMedia, isViewOnceMessage } = await import('../lib/viewOnce.js');
	const { default: toolsRvoPlugin } = await import('../plugins/tools-readviewonce.js');

	// 1. Wrapper & inline view-once detection including ptvMessage and spoilerMessage
	assert.equal(isViewOnceMessage({ imageMessage: { url: 'https://mmg.whatsapp.net/plain' } }), false);
	assert.equal(isViewOnceMessage({ imageMessage: { url: 'https://mmg.whatsapp.net/inline', viewOnce: true } }), true);
	assert.equal(
		getViewOnceMedia({
			spoilerMessage: {
				message: {
					viewOnceMessageV2Extension: {
						message: {
							ptvMessage: { url: 'https://mmg.whatsapp.net/ptv', mediaKey: Buffer.alloc(32, 4) },
						},
					},
				},
			},
		})?.type,
		'ptv'
	);

	const { sock, sent } = createConnectedFakeSock();
	const chatJid = '120363777111222@g.us';
	const senderLid = '5544332211@lid';
	const senderPhone = '201099887766@s.whatsapp.net';
	sock.chats[chatJid] = {
		id: chatJid,
		metadata: {
			participants: [{ id: senderLid, phoneNumber: senderPhone }],
		},
	};
	sock.isLid.set(senderLid, senderPhone);

	const recoveredImgBuf = Buffer.from('RECOVERED_SENDER_COPY_IMAGE');
	const recoveredVidBuf = Buffer.from('RECOVERED_SENDER_COPY_VIDEO');
	const botReplyBuf = Buffer.from('BOT_OWN_REPLY_DO_NOT_USE');

	Object.defineProperty(sock, 'downloadM', {
		value: async (node) => {
			if (node?.url === 'https://mmg.whatsapp.net/sender-copy-img') return recoveredImgBuf;
			if (node?.url === 'https://mmg.whatsapp.net/sender-copy-vid') return recoveredVidBuf;
			if (node?.url === 'https://mmg.whatsapp.net/bot-own') return botReplyBuf;
			return Buffer.alloc(0);
		},
		configurable: true,
	});

	// Bot's own outgoing image in _sentMsgIds must NOT be recorded as a user's sender copy
	sock._sentMsgIds.set('BOT_OUT_1', true);
	await sock.pushMessage([
		{
			key: { remoteJid: chatJid, fromMe: true, id: 'BOT_OUT_1', participant: senderPhone },
			message: {
				imageMessage: { url: 'https://mmg.whatsapp.net/bot-own', mediaKey: Buffer.alloc(32, 1), mimetype: 'image/jpeg' },
			},
		},
	]);
	assert.equal(sock.getSenderCopy(senderPhone, 'image'), null);

	// 2. Keyless view-once arrives first, then sender's plain keyed image copy arrives alongside it
	await sock.pushMessage([
		{
			key: { remoteJid: chatJid, fromMe: false, id: 'KEYLESS_VO_1', participant: senderPhone },
			message: {
				viewOnceMessageV2: {
					message: {
						imageMessage: { mimetype: 'image/jpeg', caption: 'phone viewonce' },
					},
				},
			},
		},
		{
			key: { remoteJid: chatJid, fromMe: false, id: 'SENDER_COPY_1', participant: senderPhone },
			message: {
				imageMessage: {
					url: 'https://mmg.whatsapp.net/sender-copy-img',
					mediaKey: Buffer.alloc(32, 7),
					mimetype: 'image/jpeg',
					caption: 'copy caption',
				},
			},
		},
	]);

	const mReplyKeyless = smsg(sock, {
		key: { remoteJid: chatJid, fromMe: false, id: 'USER_VV_KEYLESS_1', participant: '201055443322@s.whatsapp.net' },
		message: {
			extendedTextMessage: {
				text: '.فضح',
				contextInfo: {
					stanzaId: 'KEYLESS_VO_1',
					participant: senderPhone,
					quotedMessage: {
						viewOnceMessageV2: {
							message: { imageMessage: { mimetype: 'image/jpeg', caption: 'phone viewonce' } },
						},
					},
				},
			},
		},
	});
	await readViewOncePlugin.call(sock, mReplyKeyless, { conn: sock });
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].content.image, recoveredImgBuf);
	assert.ok(sent[0].content.caption.includes('phone viewonce'));

	// Also works via tools-readviewonce.js (.rvo) using cached recovered buffer
	await toolsRvoPlugin.call(sock, mReplyKeyless, { conn: sock });
	assert.equal(sent.length, 2);
	assert.deepEqual(sent[1].content.image, recoveredImgBuf);

	// 3. CIPHERTEXT view_once stub with @lid sender + sender copy arriving with phone JID
	await sock.pushMessage([
		{
			key: { remoteJid: chatJid, fromMe: false, id: 'STUB_VO_LID_1', participant: senderLid },
			message: null,
			messageStubType: 2,
			messageStubParameters: ['No message found', 'view_once'],
		},
		{
			key: { remoteJid: chatJid, fromMe: false, id: 'SENDER_COPY_VID_1', participant: senderPhone },
			message: {
				videoMessage: {
					url: 'https://mmg.whatsapp.net/sender-copy-vid',
					mediaKey: Buffer.alloc(32, 8),
					mimetype: 'video/mp4',
					caption: 'secret vid',
				},
			},
		},
	]);

	const mReplyStub = smsg(sock, {
		key: { remoteJid: chatJid, fromMe: false, id: 'USER_VV_STUB_1', participant: '201055443322@s.whatsapp.net' },
		message: {
			extendedTextMessage: {
				text: '.vv',
				contextInfo: {
					stanzaId: 'STUB_VO_LID_1',
					participant: senderLid,
					quotedMessage: { conversation: '' },
				},
			},
		},
	});
	await readViewOncePlugin.call(sock, mReplyStub, { conn: sock });
	assert.equal(sent.length, 3);
	assert.deepEqual(sent[2].content.video, recoveredVidBuf);

	// 4. Regression: prior normal image from sender MUST NEVER hijack a subsequent keyless view-once reply
	const normalImgBuf = Buffer.from('OLD_NORMAL_IMAGE_DO_NOT_RETURN');
	const realResentVoBuf = Buffer.from('REAL_RESENT_VIEW_ONCE_IMAGE');
	Object.defineProperty(sock, 'downloadM', {
		value: async (node) => {
			if (node?.url === 'https://mmg.whatsapp.net/normal-first') return normalImgBuf;
			if (node?.url === 'https://mmg.whatsapp.net/real-resent-vo') return realResentVoBuf;
			return Buffer.alloc(0);
		},
		configurable: true,
	});

	await sock.pushMessage([
		{
			key: { remoteJid: chatJid, fromMe: false, id: 'NORMAL_FIRST_1', participant: senderPhone },
			message: {
				imageMessage: {
					url: 'https://mmg.whatsapp.net/normal-first',
					mediaKey: Buffer.alloc(32, 5),
					mimetype: 'image/jpeg',
					caption: 'just a normal pic',
				},
			},
		},
		{
			key: { remoteJid: chatJid, fromMe: false, id: 'KEYLESS_NO_COPY_VO', participant: senderPhone },
			message: {
				viewOnceMessageV2: {
					message: {
						imageMessage: { mimetype: 'image/jpeg', caption: 'locked vo' },
					},
				},
			},
		},
	]);

	const mReplyLocked = smsg(sock, {
		key: { remoteJid: chatJid, fromMe: false, id: 'USER_VV_LOCKED_1', participant: '201055443322@s.whatsapp.net' },
		message: {
			extendedTextMessage: {
				text: '.فضح',
				contextInfo: {
					stanzaId: 'KEYLESS_NO_COPY_VO',
					participant: senderPhone,
					quotedMessage: {
						viewOnceMessageV2: {
							message: { imageMessage: { mimetype: 'image/jpeg', caption: 'locked vo' } },
						},
					},
				},
			},
		},
	});
	await assert.rejects(() => readViewOncePlugin.call(sock, mReplyLocked, { conn: sock }), /تعذر تحميل الوسائط/);
	assert.equal(sent.length, 3, 'must NOT reply with the earlier normal image');

	// 5. messages.update delivering the full view-once payload recovers it cleanly
	sock.ev.emit('messages.update', [
		{
			key: { remoteJid: chatJid, fromMe: false, id: 'KEYLESS_NO_COPY_VO', participant: senderPhone },
			update: {
				message: {
					viewOnceMessageV2: {
						message: {
							imageMessage: {
								url: 'https://mmg.whatsapp.net/real-resent-vo',
								mediaKey: Buffer.alloc(32, 6),
								mimetype: 'image/jpeg',
								caption: 'unlocked vo',
							},
						},
					},
				},
			},
		},
	]);
	await readViewOncePlugin.call(sock, mReplyLocked, { conn: sock });
	assert.equal(sent.length, 4);
	assert.deepEqual(sent[3].content.image, realResentVoBuf);
	assert.ok(sent[3].content.caption.includes('unlocked vo'));

	// 6. Browsers.android helper exists and produces Android companion tuple
	const { Browsers } = await import('baileys');
	assert.equal(typeof Browsers.android, 'function');
	assert.deepEqual(Browsers.android('Chrome'), ['Chrome', 'Android', '']);
});

test('lib/pairingManager.js prevents boot auto-pair spam, coalesces clicks, and enforces rate-overlimit cooldown', async () => {
	const {
		createMainPairingCoordinator,
		isRateOverlimitError,
		normalizePairingPhone,
		shouldAutoPairOnBoot,
	} = await import('../lib/pairingManager.js');

	assert.equal(normalizePairingPhone('002001505362172'), '201505362172');
	assert.equal(shouldAutoPairOnBoot({ registered: false, loginMode: 'code', envAutoPair: undefined }), false);
	assert.equal(shouldAutoPairOnBoot({ registered: false, loginMode: 'code', envAutoPair: '0' }), false);
	assert.equal(shouldAutoPairOnBoot({ registered: false, loginMode: 'qr', envAutoPair: '1' }), false);
	assert.equal(shouldAutoPairOnBoot({ registered: true, loginMode: 'code', envAutoPair: '1' }), false);
	assert.equal(shouldAutoPairOnBoot({ registered: false, loginMode: 'code', envAutoPair: '1' }), true);

	assert.equal(isRateOverlimitError(new Error('rate-overlimit')), true);
	assert.equal(isRateOverlimitError({ output: { statusCode: 429 } }), true);
	assert.equal(isRateOverlimitError(new Error('Connection Closed')), false);

	const cooldownFile = path.join(os.tmpdir(), `pair-cooldown-test-${Date.now()}.json`);
	let fakeNow = 1_000_000;
	try {
		const coord = createMainPairingCoordinator({
			cooldownFile,
			rateLimitCooldownMs: 60_000,
			nowFn: () => fakeNow,
		});

		// 1. Concurrent clicks coalesce into a single WhatsApp pairing request
		let issueCalls = 0;
		const [c1, c2] = await Promise.all([
			coord.requestCode({
				phone: '201505362172',
				issueCode: async () => {
					issueCalls += 1;
					await new Promise((r) => setTimeout(r, 15));
					return 'ABCD1234';
				},
			}),
			coord.requestCode({
				phone: '201505362172',
				issueCode: async () => {
					issueCalls += 1;
					return 'ZZZZ9999';
				},
			}),
		]);
		assert.equal(issueCalls, 1);
		assert.equal(c1, 'ABCD-1234');
		assert.equal(c2, 'ABCD-1234');

		// 2. rate-overlimit sets cooldown for same phone, blocks repeat call, persists to disk, allows different phone
		let errorCalls = 0;
		await assert.rejects(
			() =>
				coord.requestCode({
					phone: '201505362172',
					issueCode: async () => {
						errorCalls += 1;
						throw new Error('rate-overlimit');
					},
				}),
			/rate-overlimit/i
		);
		assert.equal(errorCalls, 1);
		assert.ok(coord.getCooldownRemainingSec('201505362172') >= 59);

		// Reload from disk (simulates server restart) -> still enforces cooldown without calling WhatsApp
		const coordAfterRestart = createMainPairingCoordinator({
			cooldownFile,
			rateLimitCooldownMs: 60_000,
			nowFn: () => fakeNow + 10_000,
		});
		await assert.rejects(
			() =>
				coordAfterRestart.requestCode({
					phone: '201505362172',
					issueCode: async () => {
						errorCalls += 1;
						return 'SHOULDNT';
					},
				}),
			/rate-overlimit/i
		);
		assert.equal(errorCalls, 1, 'must NOT call WhatsApp during active rate-overlimit cooldown');

		// Different phone is not blocked
		const otherCode = await coordAfterRestart.requestCode({
			phone: '201099887766',
			issueCode: async () => 'EFGH5678',
		});
		assert.equal(otherCode, 'EFGH-5678');

		// After cooldown expires, original phone works again
		fakeNow += 65_000;
		const recoveredCode = await coordAfterRestart.requestCode({
			phone: '201505362172',
			issueCode: async () => 'WXYZ4321',
		});
		assert.equal(recoveredCode, 'WXYZ-4321');
	} finally {
		try {
			fs.rmSync(cooldownFile, { force: true });
		} catch {}
	}
});

test('Browsers.macOS Chrome uses canonical CHROME companion_platform_id and webPanel pair-main updates panel state cleanly', async () => {
	const { Browsers, getCompanionPlatformId } = await import('baileys');
	assert.equal(getCompanionPlatformId(Browsers.macOS('Chrome')), '1');
	assert.equal(getCompanionPlatformId(Browsers.android('Chrome')), '9');

	const tmpCfg = path.join(os.tmpdir(), `panel-pair-test-${Date.now()}.json`);
	const tmpBugs = path.join(os.tmpdir(), `bugs-pair-test-${Date.now()}.json`);
	process.env.PANEL_CONFIG_FILE = tmpCfg;
	process.env.BUG_REPORTS_FILE = tmpBugs;
	global.db = { data: { users: {}, chats: {}, stats: {}, settings: {}, subBots: {} } };
	global.__panelState = { connection: 'connecting', pairingCode: null, pairingError: 'stale', lastQR: null };

	const { sock } = createConnectedFakeSock();
	sock.authState = { creds: { registered: false }, keys: sock.authState?.keys };
	sock.requestPairingCode = async (p) => {
		assert.equal(p, '201505362172');
		return 'MNOP5678';
	};
	sock.cancelPairingCode = () => false;

	const server = http.createServer((req, res) => handleWebRequest(req, res, sock));
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address();
	const base = `http://127.0.0.1:${port}`;
	try {
		await fetch(`${base}/admin`);
		const cfg = JSON.parse(fs.readFileSync(tmpCfg, 'utf8'));
		const loginRes = await fetch(`${base}/login`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ password: cfg.password }).toString(),
			redirect: 'manual',
		});
		const pwCookie = loginRes.headers.get('set-cookie')?.split(';')[0];

		const pairRes = await fetch(`${base}/api/action`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Cookie: pwCookie },
			body: JSON.stringify({ action: 'pair-main', phone: '201505362172', loginMode: 'code' }),
		});
		assert.equal(pairRes.status, 200);
		const pairJson = await pairRes.json();
		assert.equal(pairJson.ok, true);
		assert.equal(pairJson.pairingCode, 'MNOP-5678');
		assert.equal(pairJson.phone, '201505362172');
		assert.equal(pairJson.loginMode, 'code');

		const statusRes = await fetch(`${base}/api/status`, { headers: { Cookie: pwCookie } });
		const statusJson = await statusRes.json();
		assert.equal(statusJson.pairingCode, 'MNOP-5678');
		assert.equal(statusJson.pairingError, null);
		assert.equal(statusJson.loginMode, 'code');
	} finally {
		server.close();
		server.closeAllConnections?.();
		try {
			fs.rmSync(tmpCfg, { force: true });
			fs.rmSync(tmpBugs, { force: true });
		} catch {}
		delete process.env.PANEL_CONFIG_FILE;
		delete process.env.BUG_REPORTS_FILE;
	}
});

test('connectionManager preserves QR/account sessions, classifies all disconnects with backoff, and gates auto-update', async () => {
	const {
		classifyDisconnect,
		isUnregisteredPairingStub,
		scrubUnregisteredPairingStub,
		shouldEnableAutoUpdate,
	} = await import('../lib/connectionManager.js');

	// Dirty pre-pairing stub MUST be scrubbed
	const dirty = { registered: false, me: { id: '201505362172@s.whatsapp.net', name: '~' }, pairingCode: 'ABCD1234' };
	assert.equal(isUnregisteredPairingStub(dirty), true);
	assert.equal(scrubUnregisteredPairingStub(dirty), true);
	assert.equal(dirty.me, undefined);
	assert.equal(dirty.pairingCode, undefined);

	// QR-paired session (account present even when registered=false) MUST NOT be scrubbed!
	const qrPaired = { registered: false, account: { details: Buffer.from([1, 2, 3]) }, me: { id: '201505362172:1@s.whatsapp.net' } };
	assert.equal(isUnregisteredPairingStub(qrPaired), false);
	assert.equal(scrubUnregisteredPairingStub(qrPaired), false);
	assert.equal(qrPaired.me?.id, '201505362172:1@s.whatsapp.net');

	// Disconnect classification including non-Boom errors and conflict backoff
	assert.equal(classifyDisconnect({}, { stopped: true }).action, 'stop');
	assert.equal(classifyDisconnect({ error: { output: { statusCode: 401, payload: { message: 'logged out' } } } }).action, 'logout');
	assert.equal(classifyDisconnect({ error: { output: { statusCode: 403, payload: { message: 'banned' } } } }).action, 'ban');

	const d515 = classifyDisconnect({ error: { output: { statusCode: 515, payload: { message: 'restart' } } } });
	assert.equal(d515.action, 'reconnect');
	assert.equal(d515.delayMs, 400);

	const d440 = classifyDisconnect({ error: { output: { statusCode: 440, payload: { message: 'conflict' } } } }, { attempt: 1 });
	assert.equal(d440.action, 'reconnect');
	assert.equal(d440.delayMs, 10_000);

	const dNonBoom = classifyDisconnect({ error: new Error('ECONNRESET') }, { attempt: 0 });
	assert.equal(dNonBoom.action, 'reconnect');
	assert.equal(dNonBoom.statusCode, null);
	assert.equal(dNonBoom.delayMs, 1500);

	// Auto-update timer is disabled unless explicitly AUTO_UPDATE=1
	assert.equal(shouldEnableAutoUpdate(undefined), false);
	assert.equal(shouldEnableAutoUpdate('0'), false);
	assert.equal(shouldEnableAutoUpdate('1'), true);
});

test('useSQLite persists identity-key, lid-mapping, device-list, sender-key-memory, and tctoken across reopen', async () => {
	const { default: useSQLite } = await import('../lib/useSQLite.js');
	const tmpDir = path.join(os.tmpdir(), `sqlite-auth-test-${Date.now()}`);
	try {
		const store1 = await useSQLite(tmpDir);
		await store1.state.keys.set({
			'identity-key': { '201011223344@s.whatsapp.net': Buffer.from([1, 2, 3, 4]) },
			'lid-mapping': { '201011223344': '9988776655@lid' },
			'device-list': { '201011223344': ['0', '1'] },
			'sender-key-memory': { '120363000000@g.us': { '9988776655@lid': true } },
			tctoken: { '9988776655@lid': { token: Buffer.from([9, 8, 7]), timestamp: 1700000000 } },
		});
		store1.close();

		const store2 = await useSQLite(tmpDir);
		const idKeys = await store2.state.keys.get('identity-key', ['201011223344@s.whatsapp.net']);
		const lids = await store2.state.keys.get('lid-mapping', ['201011223344']);
		const devs = await store2.state.keys.get('device-list', ['201011223344']);
		const skm = await store2.state.keys.get('sender-key-memory', ['120363000000@g.us']);
		const tc = await store2.state.keys.get('tctoken', ['9988776655@lid']);

		assert.equal(Buffer.from(idKeys['201011223344@s.whatsapp.net']).toString('hex'), '01020304');
		assert.equal(lids['201011223344'], '9988776655@lid');
		assert.deepEqual(devs['201011223344'], ['0', '1']);
		assert.deepEqual(skm['120363000000@g.us'], { '9988776655@lid': true });
		assert.equal(Buffer.from(tc['9988776655@lid'].token).toString('hex'), '090807');
		store2.close();
	} finally {
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {}
	}
});

test('lib/aiAgent.js sends real media, keeps permanent memory, writes bot files for the owner and gates private API calls', async () => {
	const { runAiAgent, clearAiAgentMemory, AI_AGENT_TOOL_DECLARATIONS } = await import('../lib/aiAgent.js');
	const { writeBotFile, requestWithSecret } = await import('../lib/aiOwnerTools.js');
	const { flushAgentMemory, listForeverFacts, forgetForeverFact } = await import('../lib/aiPersist.js');
	const { buildWhatsAppMediaContent, detectMediaKind, sanitizeMediaFileName } = await import('../lib/aiMediaSend.js');

	const toolNames = AI_AGENT_TOOL_DECLARATIONS.map((t) => t.name);
	for (const tool of ['send_media', 'api_request', 'write_bot_file']) {
		assert.ok(toolNames.includes(tool), `tool ${tool} must be declared`);
	}

	// Media helpers: binary files are classified and packed as real WhatsApp payloads.
	assert.equal(detectMediaKind('game.apk', 'application/vnd.android.package-archive'), 'document');
	assert.equal(detectMediaKind('photo.webp', 'image/webp'), 'sticker');
	assert.equal(detectMediaKind('clip.mp4', 'video/mp4'), 'video');
	assert.equal(sanitizeMediaFileName('../../etc/passwd', 'bin'), 'passwd.bin');
	const apk = Buffer.from('PK\u0003\u0004fake-apk-bytes');
	const docPayload = buildWhatsAppMediaContent({ buffer: apk, kind: 'document', fileName: 'game.apk', mimetype: 'application/vnd.android.package-archive' }, 'نسخة اللعبة');
	assert.equal(docPayload.document, apk);
	assert.equal(docPayload.fileName, 'game.apk');
	assert.equal(docPayload.caption, 'نسخة اللعبة');
	assert.ok(buildWhatsAppMediaContent({ buffer: apk, kind: 'image', mimetype: 'image/png' }).image);
	assert.ok(buildWhatsAppMediaContent({ buffer: apk, kind: 'audio', mimetype: 'audio/mpeg' }).audio);

	const { sock } = createConnectedFakeSock();
	const origFetch = global.fetch;
	const origApiKey = process.env.GEMINI_API_KEY;
	const userJid = '201998877665@s.whatsapp.net';
	const ownerCtx = { conn: sock, isOwner: true, isROwner: true };
	const providers = [{ name: 'mock', url: 'https://mock.example.test/v1/chat/completions', model: 'mock-model' }];
	const tempPluginRel = 'plugins/ai-owner-test-temp.js';
	const tempPluginAbs = path.join(process.cwd(), tempPluginRel);
	const blockedPluginAbs = path.join(process.cwd(), 'plugins', 'ai-owner-test-blocked.js');

	let queue = [];
	const touched = [];
	const mockFetch = async (url, _init = {}) => {
		const href = String(url);
		touched.push(href);
		if (href.includes('mock.example.test/v1/chat/completions')) {
			const next = queue.shift() || { final_answer: 'تم.' };
			return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(next) } }] }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			});
		}
		if (href.includes('files.example.test/game.apk')) {
			return new Response(new Uint8Array(apk), {
				status: 200,
				headers: { 'content-type': 'application/vnd.android.package-archive', 'content-length': String(apk.length) },
			});
		}
		if (href.includes('mock.example.test/private')) {
			throw new Error('private API must not be called by the mock fetch during the gated test');
		}
		return new Response('not found', { status: 404 });
	};

	try {
		delete process.env.GEMINI_API_KEY;
		global.fetch = mockFetch;

		// 1. send_media downloads a REAL binary and hands it to the chat layer.
		queue = [
			{ tool_calls: [{ name: 'send_media', args: { url: 'https://files.example.test/game.apk', caption: 'نسخة اللعبة' } }] },
			{ final_answer: 'تم تجهيز الملف.' },
		];
		const mediaRes = await runAiAgent(
			'هات لي ملف اللعبة',
			{ chat: userJid, sender: userJid, isGroup: false },
			ownerCtx,
			{ fetchFn: mockFetch, providers, maxTurns: 3 }
		);
		assert.equal(mediaRes.media.length, 1);
		assert.equal(mediaRes.media[0].fileName, 'game.apk');
		assert.equal(mediaRes.media[0].kind, 'document');
		assert.equal(mediaRes.media[0].caption, 'نسخة اللعبة');
		assert.ok(mediaRes.media[0].buffer.equals(apk));

		// 2. scope "forever" memory is written to disk and readable later.
		queue = [
			{ tool_calls: [{ name: 'agent_memory', args: { action: 'save', scope: 'forever', key: 'اسمي', value: 'إليناء' } }] },
			{ final_answer: 'حفظت.' },
		];
		await runAiAgent('افتكر إن اسمي إليناء', { chat: userJid, sender: userJid }, ownerCtx, { fetchFn: mockFetch, providers, maxTurns: 3 });
		flushAgentMemory();
		const facts = listForeverFacts(userJid.split('@')[0]);
		assert.ok(facts.some((f) => f.key === 'اسمي' && f.value === 'إليناء'));
		assert.ok(fs.existsSync(path.join(process.cwd(), 'data', 'ai-agent-memory.json')));

		// 3. Owner can create a real plugin file; non-owner is blocked.
		queue = [
			{
				tool_calls: [
					{
						name: 'write_bot_file',
						args: {
							filePath: tempPluginRel,
							content: "const handler = async (m) => m.reply('temp');\nhandler.command = /^aitemptest$/i;\nhandler.tags = ['tools'];\nhandler.help = ['aitemptest'];\nexport default handler;\n",
						},
					},
				],
			},
			{ final_answer: 'تم.' },
		];
		const writeRes = await runAiAgent('ضيف أمر aitemptest', { chat: userJid, sender: userJid }, ownerCtx, { fetchFn: mockFetch, providers, maxTurns: 3 });
		assert.ok(writeRes.actions.some((a) => a.type === 'bot_file' && a.ok));
		assert.ok(fs.existsSync(tempPluginAbs));

		// Unsafe paths never reach disk.
		const unsafe = await writeBotFile({ filePath: '../../etc/passwd', content: 'x' });
		assert.equal(unsafe.ok, false);
		const cookiePath = await writeBotFile({ filePath: 'plugins/cookies.js', content: 'export default 1;' });
		assert.equal(cookiePath.ok, false);

		queue = [
			{ tool_calls: [{ name: 'write_bot_file', args: { filePath: 'plugins/ai-owner-test-blocked.js', content: 'export default 1;' } }] },
			{ final_answer: 'مش مسموح.' },
		];
		const blockedRun = await runAiAgent('ضيف أمر', { chat: '201110000000@s.whatsapp.net', sender: '201110000000@s.whatsapp.net' }, { conn: sock, isOwner: false }, { fetchFn: mockFetch, providers, maxTurns: 3 });
		assert.ok(blockedRun.actions.some((a) => a.type === 'bot_file' && a.ok === false));
		assert.ok(!fs.existsSync(blockedPluginAbs));

		// 4. A non-owner cannot call private APIs through the agent.
		queue = [
			{ tool_calls: [{ name: 'api_request', args: { url: 'https://mock.example.test/private', secretEnvVar: 'AI_TEST_TOKEN' } }] },
			{ final_answer: 'مش مسموح.' },
		];
		await runAiAgent('نادي الـ API', { chat: '201110000000@s.whatsapp.net', sender: '201110000000@s.whatsapp.net' }, { conn: sock, isOwner: false }, { fetchFn: mockFetch, providers, maxTurns: 3 });
		assert.ok(!touched.some((u) => u.includes('/private')));

		// 5. Owner API calls inject the secret server-side and never echo it.
		process.env.AI_TEST_TOKEN = 'super-secret-token';
		let sentAuth = '';
		const apiRes = await requestWithSecret({
			url: 'https://mock.example.test/private',
			secretEnvVar: 'AI_TEST_TOKEN',
			fetchFn: async (_url, init) => {
				sentAuth = init.headers.Authorization;
				return new Response(JSON.stringify({ ok: true, data: 'value' }), { status: 200, headers: { 'content-type': 'application/json' } });
			},
		});
		assert.equal(sentAuth, 'Bearer super-secret-token');
		assert.equal(apiRes.ok, true);
		assert.ok(!JSON.stringify(apiRes).includes('super-secret-token'));
		const missing = await requestWithSecret({ url: 'https://mock.example.test/private', secretEnvVar: 'AI_TEST_TOKEN_MISSING', fetchFn: mockFetch });
		assert.equal(missing.ok, false);
		assert.equal(missing.missingSecret, 'AI_TEST_TOKEN_MISSING');

		// 6. Local/private URLs are refused even for the owner (SSRF guard).
		const { fetchRemoteMedia } = await import('../lib/aiMediaSend.js');
		await assert.rejects(() => fetchRemoteMedia('http://127.0.0.1:8080/secret.bin', { fetchFn: mockFetch }));
		await assert.rejects(() => fetchRemoteMedia('http://169.254.169.254/latest/meta-data/', { fetchFn: mockFetch }));
	} finally {
		global.fetch = origFetch;
		delete process.env.AI_TEST_TOKEN;
		if (origApiKey === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = origApiKey;
		forgetForeverFact(userJid.split('@')[0]);
		flushAgentMemory();
		try {
			fs.rmSync(tempPluginAbs, { force: true });
		} catch {}
		try {
			delete global.plugins?.['ai-owner-test-temp.js'];
		} catch {}
		clearAiAgentMemory();
	}
});



test('AI agent: SSRF guards, safe code sandbox and persistent schedules', async () => {
	const { isBlockedHost, safeFetch } = await import('../lib/webTools.js');
	const { executeGeneratedCode } = await import('../lib/aiAgent.js');
	const {
		addSchedule,
		listSchedules,
		dueSchedules,
		completeSchedule,
		cancelSchedule,
		parseWhen,
		SCHEDULE_FILE,
		resetSchedulerCache,
	} = await import('../lib/aiScheduler.js');

	// 1. Private / loopback / metadata / IPv4-mapped hosts are all refused.
	assert.equal(isBlockedHost('example.com'), false);
	assert.equal(isBlockedHost('api.github.com'), false);
	for (const host of [
		'127.0.0.1',
		'10.1.2.3',
		'172.20.0.1',
		'192.168.1.1',
		'169.254.169.254',
		'100.64.0.1',
		'0.0.0.0',
		'224.0.0.1',
		'::1',
		'[::1]',
		'::ffff:127.0.0.1',
		'fd00::1',
		'localhost',
		'bot.local',
		'router.internal',
	]) {
		assert.equal(isBlockedHost(host), true, `expected ${host} to be blocked`);
	}

	// 2. safeFetch never follows a redirect into the private network.
	const redirectToLan = async () =>
		new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } });
	await assert.rejects(() => safeFetch('https://example.com/start', { fetchFn: redirectToLan, checkDns: false }));
	await assert.rejects(() => safeFetch('file:///etc/passwd', { fetchFn: redirectToLan, checkDns: false }));

	const plainFetch = async () => new Response('hello', { status: 200 });
	const fetched = await safeFetch('https://example.com/x', { fetchFn: plainFetch, checkDns: false });
	assert.equal(await fetched.response.text(), 'hello');

	// 3. Temporary code cannot escape the sandbox through constructors or process.
	const fakeM = { chat: '1@s.whatsapp.net', sender: '1@s.whatsapp.net', reply: async () => {} };
	const escapeAttempt = await executeGeneratedCode({
		code: 'const F = this && this.constructor && this.constructor.constructor; return F ? F("return 1")() : "no";',
		m: fakeM,
		ctx: { isOwner: false },
	});
	assert.equal(escapeAttempt.ok, false);
	const processAttempt = await executeGeneratedCode({ code: 'return process.env;', m: fakeM, ctx: { isOwner: false } });
	assert.equal(processAttempt.ok, false);
	const simple = await executeGeneratedCode({ code: 'return 2 + 2;', m: fakeM, ctx: { isOwner: false } });
	assert.equal(simple.ok, true);
	assert.equal(simple.result, '4');

	// 4. Reminders persist on disk and are delivered once due.
	fs.rmSync(SCHEDULE_FILE, { force: true });
	resetSchedulerCache();
	try {
		assert.equal(parseWhen('2h') > Date.now(), true);
		assert.equal(parseWhen('عبارة غير مفهومة'), null);

		const first = addSchedule({ chat: 'c@s.whatsapp.net', sender: 'u@s.whatsapp.net', message: 'اشرب مية', when: '10m' });
		assert.equal(first.ok, true);
		assert.equal(listSchedules({ chat: 'c@s.whatsapp.net' }).length, 1);
		assert.equal(dueSchedules().length, 0);

		const soon = addSchedule({ chat: 'c@s.whatsapp.net', sender: 'u@s.whatsapp.net', message: 'دقة', when: '30s' });
		assert.equal(soon.ok, true);
		const due = dueSchedules(Date.now() + 120000);
		assert.ok(due.some((task) => task.id === soon.task.id));
		assert.equal(completeSchedule(soon.task.id, { ok: true }).ok, true);
		assert.equal(listSchedules({ chat: 'c@s.whatsapp.net' }).length, 1);

		assert.equal(addSchedule({ chat: 'c@s.whatsapp.net', sender: 'u@s.whatsapp.net', message: 'سريع', when: '5s' }).ok, false);
		assert.equal(cancelSchedule(first.task.id, { chat: 'c@s.whatsapp.net', sender: 'u@s.whatsapp.net' }).ok, true);
		assert.equal(listSchedules({ chat: 'c@s.whatsapp.net' }).length, 0);
	} finally {
		fs.rmSync(SCHEDULE_FILE, { force: true });
		resetSchedulerCache();
	}
});
