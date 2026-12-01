import path from 'path';
import fs from 'fs';
import util from 'util';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import chalk from 'chalk';
import PhoneNumber from 'awesome-phonenumber';
import { fileTypeFromBuffer } from 'file-type';
import sizeOf from 'image-size';
import { LRUCache } from 'lru-cache';
import sharp from 'sharp';

import store from './store.js';
import { toAudio } from './converter.js';
import {
	recordIncomingMessagesBatch,
	recordMessageUpdateForViewOnce,
	getViewOnceMedia,
	getSenderCopy as getViewOnceSenderCopy,
	downloadSenderCopy as downloadViewOnceSenderCopy,
} from './viewOnce.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FALLBACK_PNG_BUF = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64'
);

const {
	default: MakeWASocket,
	proto,
	delay,
	downloadContentFromMessage,
	jidDecode,
	areJidsSameUser,
	generateForwardMessageContent,
	generateWAMessageFromContent,
	generateWAMessage,
	getBinaryNodeChild,
	WAMessageStubType,
	extractMessageContent,
	prepareWAMessageMedia,
} = global.baileys;

export function prepareOutgoingContent(conn, content) {
	if (!content || typeof content !== 'object' || Buffer.isBuffer(content)) return content;
	const payload = { ...content };
	if ((payload.text !== undefined || payload.caption !== undefined) && !payload.mentions && typeof conn?.parseMention === 'function') {
		payload.mentions = conn.parseMention(payload.text || payload.caption || '');
	}
	return payload;
}

export function makeWASocket(connectionOptions, options = {}) {
	let conn = MakeWASocket(connectionOptions);

	const mediaCache = new LRUCache({
		maxSize: 150 * 1024 * 1024,
		ttl: 1000 * 60 * 10,
		ttlAutopurge: true,
		updateAgeOnGet: true,
		updateAgeOnHas: false,
		allowStale: false,
		sizeCalculation: (value) => (value == null ? 0 : Buffer.isBuffer(value) ? value.length : Buffer.byteLength(typeof value === 'object' ? JSON.stringify(value) || '' : String(value))),
	});

	conn.isLid = new LRUCache({
		max: 5000,
		ttl: 1000 * 60 * 60,
		ttlAutopurge: true,
	});

	conn._lidMissCache = new LRUCache({
		max: 1000,
		ttl: 1000 * 15,
		ttlAutopurge: false,
	});

	conn._sentMsgIds = new LRUCache({
		max: 2000,
		ttl: 1000 * 60 * 10,
		ttlAutopurge: true,
	});

	const _inflightGroupMeta = new Map();
	let _inflightInsertAllGroup = null;
	const OrigGroupMetadata = typeof conn.groupMetadata === 'function' ? conn.groupMetadata.bind(conn) : null;
	const OrigMsg = conn.sendMessage.bind(conn);
	const OrigRelay = typeof conn.relayMessage === 'function' ? conn.relayMessage.bind(conn) : null;
	let sock = Object.defineProperties(conn, {
		chats: {
			value: { ...(options.chats || {}) },
			writable: true,
		},
		...(OrigGroupMetadata
			? {
					groupMetadata: {
						async value(jid) {
							if (!jid) return OrigGroupMetadata(jid);
							const existing = _inflightGroupMeta.get(jid);
							if (existing) return existing;
							const promise = OrigGroupMetadata(jid)
								.then((meta) => {
									if (meta && jid.endsWith('@g.us')) {
										const chat = (conn.chats[jid] = conn.chats[jid] || { id: jid, isChats: true });
										chat.metadata = meta;
										if (meta.subject) chat.subject = meta.subject;
										if (Array.isArray(meta.participants)) {
											for (let i = 0; i < meta.participants.length; i++) {
												const p = meta.participants[i];
												const lid = p?.lid || (p?.id?.endsWith?.('@lid') ? p.id : null);
												const real = p?.phoneNumber || p?.jid || (p?.id && !p.id.endsWith('@lid') ? p.id : null);
												if (lid && real) conn.isLid.set(lid, real);
											}
										}
										conn._lidMissCache.clear();
									}
									return meta;
								})
								.finally(() => {
									_inflightGroupMeta.delete(jid);
								});
							_inflightGroupMeta.set(jid, promise);
							return promise;
						},
						configurable: true,
						writable: true,
					},
				}
			: {}),
		relayMessage: {
			async value(jid, message, opts = {}) {
				if (!OrigRelay) return null;
				if (opts?.messageId) conn._sentMsgIds.set(opts.messageId, true);
				const msgId = await OrigRelay(jid, message, opts);
				if (typeof msgId === 'string') conn._sentMsgIds.set(msgId, true);
				else if (msgId?.key?.id) conn._sentMsgIds.set(msgId.key.id, true);
				return msgId;
			},
			configurable: true,
		},
		sendMessage: {
			async value(jid, content, opts = {}) {
				if (content && typeof content === 'object' && !Buffer.isBuffer(content)) {
					const payload = prepareOutgoingContent(conn, content);
					const res = await OrigMsg(jid, payload, {
						...opts,
						useCachedGroupMetadata: opts.useCachedGroupMetadata ?? true,
					});
					if (res?.key?.id) conn._sentMsgIds.set(res.key.id, true);
					return res;
				}
				const res = await OrigMsg(jid, content, opts);
				if (res?.key?.id) conn._sentMsgIds.set(res.key.id, true);
				return res;
			},
			configurable: true,
		},
		decodeJid: {
			value(jid) {
				if (!jid || typeof jid !== 'string') return (!nullish(jid) && jid) || null;
				if (typeof jid.decodeJid === 'function') return jid.decodeJid();
				if (/:\d+@/gi.test(jid)) {
					const decode = jidDecode(jid) || {};
					return ((decode.user && decode.server && decode.user + '@' + decode.server) || jid).trim();
				}
				return jid.trim();
			},
		},
		profilePictureUrl: {
			async value(jid, type = 'image', query = 'url') {
				try {
					const result = await conn.query(
						{
							tag: 'iq',
							attrs: {
								target: jid,
								to: 's.whatsapp.net',
								type: 'get',
								xmlns: 'w:profile:picture',
							},
							content: [{ tag: 'picture', attrs: { type, query } }],
						},
						15000
					);
					const child = getBinaryNodeChild(result, 'picture');
					return child?.content || child?.attrs?.url;
				} catch {
					if (query == 'buffer') {
						const fallbackPath = path.resolve(__dirname, '../media/avatar_contact.png');
						try {
							return await fs.promises.readFile(fallbackPath);
						} catch {
							return FALLBACK_PNG_BUF;
						}
					}
					return 'https://telegra.ph/file/24fa902ead26340f3df2c.png';
				}
			},
		},
		getJid: {
			value(sender) {
				sender = conn.decodeJid(sender);
				if (!sender?.endsWith('@lid')) return sender;

				const cached = conn.isLid.get(sender);
				if (cached) return cached;
				if (conn._lidMissCache.has(sender)) return sender;

				let found = null;
				for (const chatId in conn.chats) {
					const participants = conn.chats[chatId]?.metadata?.participants;
					if (!Array.isArray(participants)) continue;
					for (let i = 0; i < participants.length; i++) {
						const p = participants[i];
						if (p?.lid === sender || p?.id === sender) {
							const jid = p.phoneNumber || p.jid || p.id;
							conn.isLid.set(sender, jid);
							found = jid;
						} else if (p?.lid && (p.phoneNumber || p.jid)) {
							conn.isLid.set(p.lid, p.phoneNumber || p.jid);
						}
					}
					if (found) return found;
				}

				conn._lidMissCache.set(sender, true);
				return sender;
			},
		},
		logger: {
			get() {
				let dates = new Date().toLocaleString('en-US', { timeZone: 'Asia/Jakarta' });
				return {
					info(...args) {
						console.log(chalk.bold.bgRgb(51, 204, 51)('INFO '), `[${chalk.rgb(255, 255, 255)(dates)}]:`, chalk.cyan(util.format(...args)));
					},
					error(...args) {
						console.log(chalk.bold.bgRgb(247, 38, 33)('ERROR '), `[${chalk.rgb(255, 255, 255)(new Date().toUTCString())}]:`, chalk.rgb(255, 38, 0)(util.format(...args)));
					},
					warn(...args) {
						console.log(chalk.bold.bgRgb(255, 153, 0)('WARNING '), `[${chalk.rgb(255, 255, 255)(new Date().toUTCString())}]:`, chalk.redBright(util.format(...args)));
					},
					trace(...args) {
						console.log(chalk.grey('TRACE '), `[${chalk.rgb(255, 255, 255)(new Date().toUTCString())}]:`, chalk.white(util.format(...args)));
					},
					debug(...args) {
						console.log(chalk.bold.bgRgb(66, 167, 245)('DEBUG '), `[${chalk.rgb(255, 255, 255)(new Date().toUTCString())}]:`, chalk.white(util.format(...args)));
					},
				};
			},
			enumerable: true,
		},
		getFile: {
			async value(PATH, saveToFile = false) {
				const mediaKey = getKey(typeof PATH === 'string' ? PATH : Buffer.isBuffer(PATH) ? PATH : String(PATH));
				const cached = mediaCache.get(mediaKey);
				if (cached) return cached;
				let res, filename;

				let data;
				if (Buffer.isBuffer(PATH)) {
					data = PATH;
				} else if (PATH instanceof ArrayBuffer) {
					data = Buffer.from(new Uint8Array(PATH));
				} else if (/^data:.*?\/.*?;base64,/i.test(PATH)) {
					data = Buffer.from(PATH.split`,`[1], 'base64');
				} else if (/^https?:\/\//.test(PATH)) {
					res = Buffer.from(await (await fetch(PATH)).arrayBuffer());
					data = res;
				} else if (typeof PATH === 'string') {
					let exists = false;
					try {
						await fs.promises.access(PATH);
						exists = true;
					} catch {}
					if (exists) {
						filename = PATH;
						data = await fs.promises.readFile(PATH);
					} else if (/media[\\/]/i.test(PATH)) {
						data = FALLBACK_PNG_BUF;
					} else {
						data = PATH;
					}
				} else {
					data = Buffer.alloc(0);
				}
				if (!Buffer.isBuffer(data)) throw new TypeError('Result is not a buffer');
				const type = (await fileTypeFromBuffer(data)) || { mime: 'application/octet-stream', ext: '.bin' };
				if (data && saveToFile && !filename) {
					const tmpDir = path.join(__dirname, '../tmp');
					await fs.promises.mkdir(tmpDir, { recursive: true });
					filename = path.join(tmpDir, Date.now() + '.' + type.ext);
					await fs.promises.writeFile(filename, data);
				}
				const result = {
					res,
					filename,
					...type,
					data,
					deleteFile() {
						return filename && fs.promises.unlink(filename);
					},
				};
				mediaCache.set(mediaKey, result);
				return result;
			},
			enumerable: true,
		},
		sendFile: {
			async value(jid, path, filename = '', caption = '', quoted, ptt = false, options = {}) {
				const mediaKey = getKey(path);
				const cached = mediaCache.get(mediaKey);
				if (cached) return conn.sendMessage(jid, { forward: cached }, { quoted });

				let type = await conn.getFile(path, true);
				let { res, data: file, filename: pathFile } = type;
				if ((res && res.status !== 200) || file.length <= 65536) {
					try {
						throw {
							json: JSON.parse(file.toString()),
						};
					} catch (e) {
						if (e.json) throw e.json;
					}
				}
				const fileSize = (await fs.promises.stat(pathFile)).size / 1024 / 1024;
				if (fileSize >= 100) throw new Error('File size is too big!');
				let opt = {};
				if (quoted) opt.quoted = quoted;
				if (!type) options.asDocument = true;
				let mtype = '',
					mimetype = options.mimetype || type.mime,
					convert;
				if (/webp/.test(type.mime) || (/image/.test(type.mime) && options.asSticker)) mtype = 'sticker';
				else if (/image/.test(type.mime) || (/webp/.test(type.mime) && options.asImage)) mtype = 'image';
				else if (/video/.test(type.mime)) mtype = 'video';
				else if (/audio/.test(type.mime))
					((convert = await toAudio(file, type.ext)), (file = convert.data), (pathFile = convert.filename), (mtype = 'audio'), (mimetype = options.mimetype || 'audio/mpeg'));
				else mtype = 'document';
				if (options.asDocument) mtype = 'document';

				delete options.asSticker;
				delete options.asLocation;
				delete options.asVideo;
				delete options.asDocument;
				delete options.asImage;

				let message = {
					...options,
					caption,
					ptt,
					[mtype]: { url: pathFile },
					mimetype,
					fileName: filename || pathFile.split('/').pop(),
				};
				let m;
				try {
					m = await conn.sendMessage(jid, message, { ...opt, ...options });
				} catch (e) {
					console.error(e);
					m = null;
				} finally {
					if (!m) m = await conn.sendMessage(jid, { ...message, [mtype]: file }, { ...opt, ...options });
					file = null;
				}
				mediaCache.set(mediaKey, m);
				return m;
			},
			enumerable: true,
		},
		sendSticker: {
			async value(jid, path, quoted, options = {}) {
				const packName = options.packname || options.packName || global.stickpack || '';
				const packPublish = options.packpublish || options.packPublish || global.stickauth || '';
				const mediaKey = getKey(path) + ':' + packName + ':' + packPublish;
				const cached = mediaCache.get(mediaKey);
				if (cached) return conn.sendMessage(jid, { forward: cached }, { quoted });
				const { data, mime } = await conn.getFile(path);
				if (data.length === 0) throw new TypeError('File not found');
				const exif = { packName, packPublish };
				const sticker = await (await import('./exif.js')).writeExif({ mimetype: mime, data }, exif);
				const m = await conn.sendMessage(jid, { sticker }, { quoted });
				mediaCache.set(mediaKey, m);
				return m;
			},
		},
		sendMedia: {
			async value(jid, path, quoted, options = {}) {
				let { mime, data } = await conn.getFile(path);
				let messageType = mime.split('/')[0];
				let pase = messageType.replace('application', 'document') || messageType;
				return conn.sendMessage(jid, { [`${pase}`]: data, mimetype: mime, ...options }, { quoted });
			},
		},
		sendAlbum: {
			async value(jid, medias = [], options = {}) {
				if (medias.length < 2) throw new Error('Album must contain at least 2 media.');

				const media = [];

				for (const item of medias) {
					const url = typeof item === 'string' ? item : item.url;
					const caption = typeof item === 'object' ? item.caption : '';

					let file;
					try {
						file = await conn.getFile(url);
					} catch {
						continue;
					}

					const mime = file.mime;
					const data = file.data;
					if (!mime || !data) continue;

					const type = mime.split('/')[0];

					if (type === 'image') {
						media.push({
							image: data,
							caption,
						});
					} else if (type === 'video') {
						media.push({
							video: data,
							caption,
						});
					} else {
						continue;
					}
				}

				return conn.sendAlbumMessage(jid, media, options);
			},
		},
		sendAlbumMessage: {
			async value(jid, medias, options = {}) {
				const userJid = conn.user?.id;
				if (!Array.isArray(medias) || medias.length < 2) throw new Error('Album must contain at least 2 media.');

				const delayTime = options.delay || 5000;
				delete options.delay;

				const album = generateWAMessageFromContent(
					jid,
					{
						albumMessage: {
							expectedImageCount: medias.filter((m) => m.image).length,
							expectedVideoCount: medias.filter((m) => m.video).length,
							...options,
						},
					},
					{
						userJid,
						...options,
					}
				);

				await conn.relayMessage(jid, album.message, { messageId: album.key.id });

				for (const media of medias) {
					const content = media.image ? { image: media.image, ...media } : media.video ? { video: media.video, ...media } : null;

					if (!content) continue;

					const msg = await generateWAMessage(jid, content, {
						userJid,
						upload: (readStream, opts) => conn.waUploadToServer(readStream, opts),
						...options,
					});

					if (msg) {
						msg.message.messageContextInfo = {
							messageAssociation: {
								associationType: 1,
								parentMessageKey: album.key,
							},
						};
					}

					await conn.relayMessage(jid, msg.message, { messageId: msg.key.id });
					await delay(delayTime);
				}

				return album;
			},
		},
		resize: {
			async value(input, width = 150, height = 150) {
				try {
					let buf = input;
					if (typeof input === 'string') {
						if (/^https?:\/\//i.test(input)) {
							const res = await fetch(input);
							if (!res.ok) return Buffer.alloc(0);
							buf = Buffer.from(await res.arrayBuffer());
						} else {
							try {
								buf = await fs.promises.readFile(input);
							} catch {
								return Buffer.alloc(0);
							}
						}
					}
					if (!Buffer.isBuffer(buf) || buf.length === 0) return Buffer.alloc(0);
					return await sharp(buf).resize(width, height, { fit: 'cover' }).jpeg({ quality: 80 }).toBuffer();
				} catch {
					return Buffer.alloc(0);
				}
			},
			enumerable: true,
		},
		downloadMediaMessage: {
			async value(msg) {
				if (!msg) return Buffer.alloc(0);
				if (typeof msg.download === 'function') return msg.download();
				const mtype = msg.mediaType || (msg.message ? Object.keys(msg.message)[0] : null);
				const inner = (mtype && (msg.mediaMessage?.[mtype] || msg.message?.[mtype])) || msg.msg || msg;
				if (!inner) return Buffer.alloc(0);
				return conn.downloadM(inner, String(mtype || 'document').replace(/Message$/i, ''), false);
			},
			enumerable: true,
		},
		sendButton: {
			async value(jid, content = {}, options = {}) {
				const sendOpts =
					options && options.key && options.message && !options.quoted
						? { quoted: options, userJid: conn.user?.jid || conn.user?.id }
						: { userJid: conn.user?.jid || conn.user?.id, ...options };

				// elaina-baileys handles nativeFlow directly in sendMessage via prepareNativeFlowButtons
				if (content.nativeFlow) {
					const flowItems = Array.isArray(content.nativeFlow)
						? content.nativeFlow.filter((b) => b && typeof b === 'object' && Object.keys(b).length > 0)
						: content.nativeFlow;
					const msgContent = {
						...content,
						nativeFlow: flowItems,
					};
					if (msgContent.body && !msgContent.caption && !msgContent.text) {
						if (msgContent.document || msgContent.image || msgContent.video) {
							msgContent.caption = msgContent.body;
						} else {
							msgContent.text = msgContent.body;
						}
					}
					try {
						return await conn.sendMessage(jid, msgContent, sendOpts);
					} catch (e) {
						// Fallback without external media header if upload fails so menu still sends
						if (msgContent.document || msgContent.image || msgContent.video) {
							const fallback = { ...msgContent };
							delete fallback.document;
							delete fallback.image;
							delete fallback.video;
							delete fallback.jpegThumbnail;
							delete fallback.mimetype;
							delete fallback.fileName;
							delete fallback.fileLength;
							if (fallback.caption && !fallback.text) {
								fallback.text = fallback.caption;
								delete fallback.caption;
							}
							return await conn.sendMessage(jid, fallback, sendOpts);
						}
						throw e;
					}
				}

				let header = { title: content.title || '', subtitle: content.subtitle || '' };
				let mime = null;
				if (content.image) mime = 'image';
				else if (content.video) mime = 'video';
				else if (content.document) mime = 'document';

				if (mime) {
					try {
						const mediaInput = { [mime]: content[mime] };
						if (mime === 'document') {
							if (content.mimetype) mediaInput.mimetype = content.mimetype;
							if (content.fileName) mediaInput.fileName = content.fileName;
							if (content.fileLength) mediaInput.fileLength = content.fileLength;
							if (Buffer.isBuffer(content.jpegThumbnail) && content.jpegThumbnail.length > 0) {
								mediaInput.jpegThumbnail = content.jpegThumbnail;
							}
						}
						const media = await prepareWAMessageMedia(mediaInput, { upload: conn.waUploadToServer });
						header = {
							...header,
							hasMediaAttachment: true,
							[`${mime}Message`]: media[`${mime}Message`],
						};
					} catch {}
				}

				const mentions = content.mentions || conn.parseMention(content.body || content.text || content.caption || '');
				const msg = generateWAMessageFromContent(
					jid,
					{
						interactiveMessage: {
							header,
							body: { text: content.body || content.text || content.caption || '' },
							footer: { text: content.footer || '' },
							nativeFlowMessage: {
								buttons: content.buttons || [],
							},
							...(mentions.length ? { contextInfo: { mentionedJid: mentions } } : {}),
						},
					},
					sendOpts
				);

				await conn.relayMessage(jid, msg.message, {
					messageId: msg.key.id,
					additionalNodes: [
						{
							tag: 'biz',
							attrs: {},
							content: [
								{
									tag: 'interactive',
									attrs: { type: 'native_flow', v: '1' },
									content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }],
								},
							],
						},
					],
				});

				return msg;
			},
			enumerable: true,
		},
		sendContact: {
			async value(jid, data, quoted, options) {
				if (!Array.isArray(data[0]) && typeof data[0] === 'string') data = [data];
				let contacts = [];
				for (let [number, name] of data) {
					number = number.replace(/[^0-9]/g, '');
					let njid = number + '@s.whatsapp.net';
					let biz = (await conn.getBusinessProfile(njid).catch((_) => null)) || {};
					let vcard = `
BEGIN:VCARD
VERSION:3.0
N:;${name.replace(/\n/g, '\\n')};;;
FN:${name.replace(/\n/g, '\\n')}
TEL;type=CELL;type=VOICE;waid=${number}:${PhoneNumber('+' + number).getNumber('international')}${
						biz.description
							? `
X-WA-BIZ-NAME:${(conn.chats[njid]?.vname || conn.getName(njid) || name).replace(/\n/, '\\n')}
X-WA-BIZ-DESCRIPTION:${biz.description.replace(/\n/g, '\\n')}
`.trim()
							: ''
					}
END:VCARD
        `.trim();
					contacts.push({ vcard, displayName: name });
				}
				return conn.sendMessage(
					jid,
					{
						...options,
						contacts: {
							...options,
							displayName: (contacts.length >= 2 ? `${contacts.length} contacts` : contacts[0].displayName) || null,
							contacts,
						},
					},
					{
						quoted,
						...options,
					}
				);
			},
			enumerable: true,
		},
		reply: {
			value(jid, text = '', quoted, options) {
				return Buffer.isBuffer(text)
					? conn.sendFile(jid, text, 'file', '', quoted, false, options)
					: conn.sendMessage(
							jid,
							{
								text,
								...options,
							},
							{
								quoted,
								...options,
							}
						);
			},
		},
		adReply: {
			async value(jid, text, path, quoted, options = {}) {
				const mediaKey = getKey(path);
				const url = options.source || global.source || '';
				let cached = mediaCache.get(mediaKey);

				if (!cached) {
					const { data } = await conn.getFile(path);

					const { imageMessage: img } = await prepareWAMessageMedia(
						{ image: data },
						{
							upload: conn.waUploadToServer,
							mediaTypeOverride: 'thumbnail-link',
						}
					);

					let width = 192;
					let height = 192;
					try {
						const dims = sizeOf(data);
						if (dims?.width) width = dims.width;
						if (dims?.height) height = dims.height;
					} catch {}

					cached = {
						img,
						width,
						height,
						data,
					};

					mediaCache.set(mediaKey, cached);
				}

				const { img, width, height, data: cachedData } = cached;
				const thumbBuf = await conn.resize(cachedData || FALLBACK_PNG_BUF, 150, 150).catch(() => FALLBACK_PNG_BUF);

				const msg = generateWAMessageFromContent(
					jid,
					{
						extendedTextMessage: {
							text: url + '\n' + text,
							matchedText: url,
							jpegThumbnail: thumbBuf.length ? thumbBuf : FALLBACK_PNG_BUF,
							title: options.title || global.namebot,
							description: options.description || '',
							previewType: 0,
							thumbnailDirectPath: img.directPath,
							mediaKey: img.mediaKey,
							mediaKeyTimestamp: img.mediaKeyTimestamp,
							thumbnailWidth: width,
							thumbnailHeight: height,
							thumbnailSha256: img.fileSha256,
							thumbnailEncSha256: img.fileEncSha256,
						},
					},
					{ quoted }
				);

				await conn.relayMessage(jid, msg.message, {
					messageId: msg.key.id,
				});
				return msg;
			},
		},
		cMod: {
			value(jid, message, text = '', sender = conn.user.jid, options = {}) {
				if (options.mentions && !Array.isArray(options.mentions)) options.mentions = [options.mentions];
				let copy = message.toJSON();
				delete copy.message.messageContextInfo;
				delete copy.message.senderKeyDistributionMessage;
				let mtype = Object.keys(copy.message)[0];
				let msg = copy.message;
				let content = msg[mtype];
				if (typeof content === 'string') msg[mtype] = text || content;
				else if (content.caption) content.caption = text || content.caption;
				else if (content.text) content.text = text || content.text;
				if (typeof content !== 'string') {
					msg[mtype] = { ...content, ...options };
					msg[mtype].contextInfo = { ...(content.contextInfo || {}), mentionedJid: options.mentions || content.contextInfo?.mentionedJid || [] };
				}
				if (copy.participant) sender = copy.participant = sender || copy.participant;
				else if (copy.key.participant) sender = copy.key.participant = sender || copy.key.participant;
				if (copy.key.remoteJid.includes('@s.whatsapp.net')) sender = sender || copy.key.remoteJid;
				else if (copy.key.remoteJid.includes('@broadcast')) sender = sender || copy.key.remoteJid;
				copy.key.remoteJid = jid;
				copy.key.fromMe = areJidsSameUser(sender, conn.user.id) || false;
				return proto.WebMessageInfo.create(copy);
			},
			enumerable: true,
		},
		copyNForward: {
			async value(jid, message, forwardingScore = true, options = {}) {
				let vtype;
				if (options.readViewOnce && message.message.viewOnceMessage?.message) {
					vtype = Object.keys(message.message.viewOnceMessage.message)[0];
					delete message.message.viewOnceMessage.message[vtype].viewOnce;
					message.message = proto.Message.create(JSON.parse(JSON.stringify(message.message.viewOnceMessage.message)));
					message.message[vtype].contextInfo = message.message.viewOnceMessage.contextInfo;
				}
				let mtype = Object.keys(message.message)[0];
				let m = generateForwardMessageContent(message, !!forwardingScore);
				let ctype = Object.keys(m)[0];
				if (forwardingScore && typeof forwardingScore === 'number' && forwardingScore > 1) m[ctype].contextInfo.forwardingScore += forwardingScore;
				m[ctype].contextInfo = { ...(message.message[mtype].contextInfo || {}), ...(m[ctype].contextInfo || {}) };
				m = generateWAMessageFromContent(jid, m, { ...options, userJid: conn.user.jid });
				await conn.relayMessage(jid, m.message, {
					messageId: m.key.id,
					additionalAttributes: { ...options },
				});
				return m;
			},
			enumerable: true,
		},
		downloadM: {
			async value(m, type, saveToFile) {
				let filename;
				if (!m || !(m.url || m.directPath)) return Buffer.alloc(0);
				const normalizedNode = { ...m };
				if (normalizedNode.mediaKey && !Buffer.isBuffer(normalizedNode.mediaKey) && !(normalizedNode.mediaKey instanceof Uint8Array)) {
					if (typeof normalizedNode.mediaKey === 'string') {
						normalizedNode.mediaKey = Buffer.from(normalizedNode.mediaKey, 'base64');
					} else if (Array.isArray(normalizedNode.mediaKey?.data)) {
						normalizedNode.mediaKey = Buffer.from(normalizedNode.mediaKey.data);
					} else if (typeof normalizedNode.mediaKey === 'object') {
						const vals = Object.keys(normalizedNode.mediaKey)
							.filter((k) => /^\d+$/.test(k))
							.sort((a, b) => Number(a) - Number(b))
							.map((k) => normalizedNode.mediaKey[k]);
						if (vals.length) normalizedNode.mediaKey = Buffer.from(vals);
					}
				}
				const cacheId = normalizedNode.url || normalizedNode.directPath || normalizedNode.fileSha256;
				const mediaKey = getKey(cacheId);
				const cached = cacheId ? mediaCache.get(mediaKey) : null;
				if (cached && (!Buffer.isBuffer(cached) || cached.length > 0)) return cached;
				const stream = await downloadContentFromMessage(normalizedNode, type);
				let buffer = Buffer.from([]);
				for await (const chunk of stream) {
					buffer = Buffer.concat([buffer, chunk]);
				}
				if (saveToFile && buffer.length > 0) ({ filename } = await conn.getFile(buffer, true));
				const res = saveToFile && filename && fs.existsSync(filename) ? filename : buffer;
				if (cacheId && (!Buffer.isBuffer(res) || res.length > 0)) {
					mediaCache.set(mediaKey, res);
				}
				return res;
			},
			enumerable: true,
			configurable: true,
		},
		parseMention: {
			value(text) {
				if (!text) return [];

				const match = [...text.matchAll(/@([0-9]{5,16}|0)/g)].map((m) => m[1]);
				const out = [];

				for (const id of match) {
					if (id.length < 10) continue;
					const lid = `${id}@lid`;
					const jid = conn.getJid(lid);

					if (conn.isLid.has(lid)) out.push(lid);
					else if (jid && jid !== lid && jid.includes(id)) out.push(jid);
					else out.push(`${id}@s.whatsapp.net`);
				}

				return [...new Set(out)];
			},
			enumerable: true,
		},
		getName: {
			value(jid = '', withoutContact = false) {
				jid = conn.getJid(jid);
				withoutContact = conn.withoutContact || withoutContact;
				let v;

				if (jid.endsWith('@g.us')) {
					v = conn.chats[jid] || {};

					if (!(v.name || v.subject)) {
						v = (conn.chats[jid] || {}).metadata || {};
					}

					return v.name || v.subject || PhoneNumber('+' + jid.replace('@s.whatsapp.net', '')).getNumber('international');
				}

				v = jid === '0@s.whatsapp.net' ? { jid, vname: 'WhatsApp' } : areJidsSameUser(jid, conn.user.jid) ? conn.user : conn.chats[jid] || {};

				return (!withoutContact && v.name) || v.subject || v.vname || v.notify || v.verifiedName || PhoneNumber('+' + jid.replace('@s.whatsapp.net', '')).getNumber('international');
			},
			enumerable: true,
		},

		loadMessage: {
			value(messageID) {
				if (!messageID) return undefined;
				const scoreMsg = (msg) => {
					if (!msg || typeof msg !== 'object') return 0;
					const flags = { directPath: false, url: false, mediaKey: false };
					const walk = (node, depth) => {
						if (!node || typeof node !== 'object' || depth > 5) return;
						if (flags.directPath && flags.url && flags.mediaKey) return;
						if (typeof node.directPath === 'string' && node.directPath) flags.directPath = true;
						if (typeof node.url === 'string' && node.url) flags.url = true;
						if (node.mediaKey != null) flags.mediaKey = true;
						for (const k in node) {
							if (k === 'jpegThumbnail' || k === 'scansSidecar' || k === 'waveform' || k === 'key') continue;
							const v = node[k];
							if (v && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Uint8Array)) {
								walk(v, depth + 1);
							}
						}
					};
					walk(msg.message || msg, 0);
					let score = 1;
					if (flags.directPath) score += 2;
					if (flags.url) score += 2;
					if (flags.mediaKey) score += 1;
					if (!msg._isQuoteStub) score += 1;
					return score;
				};
				let best = null;
				let bestScore = 0;
				const consider = (cand) => {
					if (!cand) return;
					const s = scoreMsg(cand);
					if (s > bestScore) {
						best = cand;
						bestScore = s;
					}
				};
				for (const chatId in conn.chats) {
					const messages = conn.chats[chatId]?.messages;
					if (!messages || typeof messages !== 'object') continue;
					if (messages[messageID]) consider(messages[messageID]);
					else {
						for (const k in messages) {
							const v = messages[k];
							if (v?.key?.id === messageID) {
								consider(v);
								break;
							}
						}
					}
				}
				const dbMsg = global.db?.data?.msgs?.[messageID];
				if (dbMsg) consider(dbMsg);
				return best || undefined;
			},
			enumerable: true,
		},
		sendGroupV4Invite: {
			async value(groupJid, participant, inviteCode, inviteExpiration, groupName, caption, jpegThumbnail, options = {}) {
				const msg = generateWAMessageFromContent(
					participant,
					{
						groupInviteMessage: {
							inviteCode,
							inviteExpiration: parseInt(inviteExpiration) || Date.now() + 3 * 86400000,
							groupJid,
							groupName,
							jpegThumbnail,
							caption,
						},
					},
					{
						userJid: conn.user.id,
						...options,
					}
				);

				await conn.relayMessage(participant, msg.message, {
					messageId: msg.key.id,
				});
				return msg;
			},
			enumerable: true,
		},
		insertAllGroup: {
			async value() {
				if (_inflightInsertAllGroup) return _inflightInsertAllGroup;
				_inflightInsertAllGroup = (async () => {
					const groups = (await conn.groupFetchAllParticipating().catch((_) => null)) || {};
					for (const group in groups) {
						const g = groups[group];
						conn.chats[group] = {
							...(conn.chats[group] || {}),
							id: group,
							subject: g.subject,
							isChats: true,
							metadata: g,
						};
						if (Array.isArray(g?.participants)) {
							for (let i = 0; i < g.participants.length; i++) {
								const p = g.participants[i];
								const lid = p?.lid || (p?.id?.endsWith?.('@lid') ? p.id : null);
								const real = p?.phoneNumber || p?.jid || (p?.id && !p.id.endsWith('@lid') ? p.id : null);
								if (lid && real) conn.isLid.set(lid, real);
							}
						}
					}
					conn._lidMissCache.clear();
					return conn.chats;
				})().finally(() => {
					_inflightInsertAllGroup = null;
				});
				return _inflightInsertAllGroup;
			},
		},
		pushMessage: {
			async value(m) {
				if (!m) return;
				if (!Array.isArray(m)) m = [m];
				recordIncomingMessagesBatch(conn, m);
				for (const message of m) {
					try {
						if (!message) continue;
						const _mtype = Object.keys(message.message || {});
						const mtype =
							(!['senderKeyDistributionMessage', 'messageContextInfo'].includes(_mtype[0]) && _mtype[0]) ||
							(_mtype.length >= 3 && _mtype[1] !== 'messageContextInfo' && _mtype[1]) ||
							_mtype[_mtype.length - 1];
						const chat = conn.getJid(message.key.remoteJid || message.message?.senderKeyDistributionMessage?.groupId || '');
						if (message.message?.[mtype]?.contextInfo?.quotedMessage) {
							let context = message.message[mtype].contextInfo;
							let participant = conn.getJid(context.participant);
							const remoteJid = conn.getJid(context.remoteJid || participant);
							let quoted = message.message[mtype].contextInfo.quotedMessage;
							if (remoteJid && remoteJid !== 'status@broadcast' && quoted) {
								const isGroup = remoteJid.endsWith('g.us');
								if (isGroup && !participant) participant = remoteJid;
								const qM = {
									_isQuoteStub: true,
									key: {
										remoteJid,
										fromMe: areJidsSameUser(conn.user.jid, remoteJid),
										id: context.stanzaId,
										participant,
									},
									message: cloneSafeObject(quoted),
									...(isGroup ? { participant } : {}),
								};
								let qChats = conn.chats[participant];
								if (!qChats)
									qChats = conn.chats[participant] = {
										id: participant,
										isChats: !isGroup,
									};
								if (!qChats.messages) qChats.messages = {};
								if (!qChats.messages[context.stanzaId] && !qM.key.fromMe && !global.db?.data?.msgs?.[context.stanzaId]) qChats.messages[context.stanzaId] = qM;
								trimObjectMap(qChats.messages, 40, 30);
							}
						}
						if (!chat || chat === 'status@broadcast') continue;
						const isGroup = chat.endsWith('@g.us');
						let chats = conn.chats[chat];
						if (!chats) {
							chats = conn.chats[chat] = {
								id: chat,
								isChats: true,
								...(conn.chats[chat] || {}),
							};
						}
						if (!['senderKeyDistributionMessage', 'messageContextInfo'].includes(mtype)) {
							chats.isChats = true;
							if (!chats.messages) chats.messages = {};
							if (!['protocolMessage'].includes(mtype) && message.messageStubType != WAMessageStubType.CIPHERTEXT && message.message && message.key?.id) {
								const cleanMsg = proto.WebMessageInfo.toObject
									? proto.WebMessageInfo.toObject(proto.WebMessageInfo.create(message))
									: cloneSafeObject(message);
								if (cleanMsg.message) {
									delete cleanMsg.message.messageContextInfo;
									delete cleanMsg.message.senderKeyDistributionMessage;
								}
								chats.messages[message.key.id] = cleanMsg;
								trimObjectMap(chats.messages, 40, 30);

								if (global.db?.data) {
									if (!global.db.data.msgs || typeof global.db.data.msgs !== 'object') global.db.data.msgs = {};
									global.db.data.msgs[message.key.id] = cloneCompactMessage(cleanMsg);
									trimObjectMap(global.db.data.msgs, 100, 80);
								}
							}
						}
						let metadata, sender;
						if (isGroup) {
							if (!chats.metadata) {
								let hasAnyGroupMeta = false;
								for (const k in conn.chats) {
									if (k.endsWith('@g.us') && conn.chats[k]?.metadata) {
										hasAnyGroupMeta = true;
										break;
									}
								}
								if (!hasAnyGroupMeta) {
									await conn.insertAllGroup().catch(console.error);
								}
							}
							if (!chats.subject || !chats.metadata) {
								metadata = (await conn.groupMetadata(chat).catch((_) => null)) || null;
								if (metadata) {
									if (!chats.subject && metadata.subject) chats.subject = metadata.subject;
									if (!chats.metadata && Array.isArray(metadata.participants)) chats.metadata = metadata;
								}
							}
							sender = conn.getJid((message.key?.fromMe && conn.user.id) || message.participant || message.key?.participant || chat);
							if (sender !== chat) {
								let sChats = conn.chats[sender];
								if (!sChats)
									sChats = conn.chats[sender] = {
										id: sender,
									};
								if (!sChats.name) sChats.name = message.pushName || sChats.name || '';
							}
						} else if (!chats.name) chats.name = message.pushName || chats.name || '';
					} catch (e) {
						console.error(e);
					}
				}
			},
		},
		serializeM: {
			value(m) {
				return smsg(conn, m);
			},
		},
		getViewOnceMedia: {
			value(content) {
				return getViewOnceMedia(content);
			},
			enumerable: true,
		},
		getSenderCopy: {
			value(senderJid, type) {
				return getViewOnceSenderCopy(conn, senderJid, type);
			},
			enumerable: true,
		},
		downloadSenderCopy: {
			value(senderJid, type, msgId) {
				return downloadViewOnceSenderCopy(conn, senderJid, type, msgId);
			},
			enumerable: true,
		},
		...(typeof conn.setStatus !== 'function'
			? {
					setStatus: {
						value(status) {
							return conn.query({
								tag: 'iq',
								attrs: {
									to: 's.whatsapp.net',
									type: 'set',
									xmlns: 'status',
								},
								content: [
									{
										tag: 'status',
										attrs: {},
										content: Buffer.from(status, 'utf-8'),
									},
								],
							});
						},
						enumerable: true,
					},
				}
			: {}),
	});
	if (sock.user?.id) sock.user.jid = sock.decodeJid(sock.user.id);
	sock.ev?.on?.('messages.update', (updates) => recordMessageUpdateForViewOnce(sock, updates));
	store.bind(sock);
	return sock;
}
export function smsg(conn, m) {
	if (!m) return m;
	let M = proto.WebMessageInfo;
	m = M.create(m);
	m.message = parseMessage(m.message);
	Object.defineProperty(m, 'conn', {
		enumerable: false,
		writable: true,
		value: conn,
	});
	let protocolMessageKey;
	if (m.message) {
		if (m.mtype == 'protocolMessage' && m.msg.key) {
			protocolMessageKey = m.msg.key;
			if (protocolMessageKey == 'status@broadcast') protocolMessageKey.remoteJid = m.chat;
			if (!protocolMessageKey.participant || protocolMessageKey.participant == 'status_me') protocolMessageKey.participant = m.sender;
			protocolMessageKey.fromMe = conn.decodeJid(protocolMessageKey.participant) === conn.decodeJid(conn.user.id);
			if (!protocolMessageKey.fromMe && protocolMessageKey.remoteJid === conn.decodeJid(conn.user.id)) protocolMessageKey.remoteJid = m.sender;
		}
		if (m.quoted) if (!m.quoted.mediaMessage) delete m.quoted.download;
	}
	if (!m.mediaMessage) delete m.download;

	try {
		if (protocolMessageKey && m.mtype == 'protocolMessage') conn.ev.emit('message.delete', protocolMessageKey);
	} catch (e) {
		console.error(e);
	}
	return m;
}

export function serialize() {
	const MediaType = ['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage', 'stickerMessage', 'documentMessage'];
	const isBotMsgId = (conn, id, fromMe) => {
		if (!id || typeof id !== 'string') return false;
		if (conn?._sentMsgIds?.has(id)) return true;
		if (/^BAE5[0-9A-F]{12}$/i.test(id)) return true;
		if (fromMe && /^3EB0[0-9A-F]{16,}$/i.test(id)) return true;
		return false;
	};

	const getMemo = (inst) => {
		let cache = inst._memoCache;
		if (!cache) {
			cache = {};
			Object.defineProperty(inst, '_memoCache', { value: cache, enumerable: false, writable: true, configurable: true });
		}
		if (cache.msgSrc !== inst.message) {
			cache.msgSrc = inst.message;
			cache.mtype = undefined;
			cache.msg = undefined;
			cache.mediaMessage = undefined;
			cache.quoted = undefined;
			cache.quotedComputed = false;
			cache.mediaComputed = false;
		}
		return cache;
	};

	return Object.defineProperties(proto.WebMessageInfo.prototype, {
		conn: {
			value: undefined,
			enumerable: false,
			writable: true,
		},
		id: {
			get() {
				return this.key?.id;
			},
		},
		isBaileys: {
			get() {
				return isBotMsgId(this.conn, this.id, Boolean(this.key?.fromMe));
			},
		},
		chat: {
			get() {
				const raw = this.key?.remoteJidAlt?.endsWith('@s.whatsapp.net') ? this.key.remoteJidAlt : this.key?.remoteJid;
				const c = getMemo(this);
				if (c.chatRaw === raw && c.chatConn === this.conn && c.chatVal !== undefined) return c.chatVal;
				c.chatRaw = raw;
				c.chatConn = this.conn;
				c.chatVal = this.conn?.getJid ? this.conn.getJid(raw) : raw;
				return c.chatVal;
			},
		},
		isGroup: {
			get() {
				return this.chat?.endsWith('@g.us');
			},
			enumerable: true,
		},
		sender: {
			get() {
				const fromMe = this.key?.fromMe;
				const pAlt = this.key?.participantAlt;
				const p1 = this.participant;
				const p2 = this.key?.participant;
				const raw = fromMe && !pAlt && !p1 && !p2 ? '__FROM_ME__' : pAlt || p1 || p2 || this.chat;
				const c = getMemo(this);
				if (c.senderRaw === raw && c.senderConn === this.conn && c.senderVal !== undefined) return c.senderVal;
				c.senderRaw = raw;
				c.senderConn = this.conn;
				c.senderVal =
					raw === '__FROM_ME__'
						? this.conn?.user?.jid || this.conn?.decodeJid?.(this.conn?.user?.id) || this.chat
						: this.conn?.getJid
							? this.conn.getJid(raw)
							: raw;
				return c.senderVal;
			},
			enumerable: true,
		},
		fromMe: {
			get() {
				return areJidsSameUser(this.conn?.user?.jid || this.conn?.user?.id, this.sender) || this.key?.fromMe || false;
			},
		},
		mtype: {
			get() {
				if (!this.message) return '';
				const c = getMemo(this);
				if (c.mtype !== undefined) return c.mtype;
				c.mtype = pickContentType(this.message) || '';
				return c.mtype;
			},
			enumerable: true,
		},
		msg: {
			get() {
				if (!this.message) return null;
				const c = getMemo(this);
				if (c.msg !== undefined) return c.msg;
				c.msg = parseMessage(this.message[this.mtype]);
				return c.msg;
			},
		},
		mediaMessage: {
			get() {
				if (!this.message) return null;
				const c = getMemo(this);
				if (c.mediaComputed) return c.mediaMessage;
				c.mediaComputed = true;
				const Message =
					(this.msg?.url || this.msg?.directPath
						? {
								...this.message,
							}
						: extractMessageContent(this.message)) || null;
				if (!Message) {
					c.mediaMessage = null;
					return null;
				}
				const mtype = pickContentType(Message);
				c.mediaMessage = MediaType.includes(mtype) ? Message : null;
				return c.mediaMessage;
			},
			enumerable: true,
		},
		mediaType: {
			get() {
				let message;
				if (!(message = this.mediaMessage)) return null;
				return pickContentType(message) || null;
			},
			enumerable: true,
		},
		quoted: {
			get() {
				const self = this;
				const c = getMemo(self);
				if (c.quotedComputed) return c.quoted;
				c.quotedComputed = true;
				const msg = self.msg;
				const contextInfo = msg?.contextInfo;
				const quoted = parseMessage(contextInfo?.quotedMessage);
				if (!msg || !contextInfo || !quoted) {
					c.quoted = null;
					return null;
				}
				const type = pickContentType(quoted);
				if (!type) {
					c.quoted = null;
					return null;
				}
				let q = quoted[type];
				if (q == null) {
					c.quoted = null;
					return null;
				}
				const text = typeof q === 'string' ? q : q?.text;
				const cloned = typeof q === 'string' ? { text: q } : cloneSafeObject(q);
				c.quoted = Object.defineProperties(cloned, {
					mtype: {
						get() {
							return type;
						},
						enumerable: true,
					},
					mediaMessage: {
						get() {
							const Message = (q?.url || q?.directPath ? { ...quoted } : extractMessageContent(quoted)) || null;
							if (!Message) return null;
							const mtype = pickContentType(Message);
							return MediaType.includes(mtype) ? Message : null;
						},
						enumerable: true,
					},
					mediaType: {
						get() {
							let message;
							if (!(message = this.mediaMessage)) return null;
							return pickContentType(message) || null;
						},
						enumerable: true,
					},
					id: {
						get() {
							return contextInfo.stanzaId;
						},
						enumerable: true,
					},
					chat: {
						get() {
							return self.conn?.getJid(contextInfo.remoteJid || self.chat);
						},
						enumerable: true,
					},
					isBaileys: {
						get() {
							return isBotMsgId(self.conn, this.id, Boolean(this.fromMe));
						},
						enumerable: true,
					},
					sender: {
						get() {
							return self.conn?.getJid(contextInfo.participant || this.chat);
						},
						enumerable: true,
					},
					fromMe: {
						get() {
							return areJidsSameUser(this.sender, self.conn?.user.jid);
						},
						enumerable: true,
					},
					text: {
						get() {
							return text || this.caption || this.contentText || this.selectedDisplayText || '';
						},
						enumerable: true,
					},
					mentionedJid: {
						get() {
							let raw = q?.contextInfo?.mentionedJid || self.getQuotedObj()?.mentionedJid || [];
							return raw.map((jid) => self.conn?.getJid(jid));
						},
						enumerable: true,
					},
					name: {
						get() {
							const sender = this.sender;
							return sender ? self.conn?.getName(sender) : null;
						},
						enumerable: true,
					},
					vM: {
						get() {
							return proto.WebMessageInfo.create({
								key: {
									fromMe: this.fromMe,
									remoteJid: this.chat,
									id: this.id,
								},
								message: quoted,
								...(self.isGroup
									? {
											participant: this.sender,
										}
									: {}),
							});
						},
					},
					fakeObj: {
						get() {
							return this.vM;
						},
					},
					download: {
						value(saveToFile = false) {
							const mtype = this.mediaType;
							return self.conn?.downloadM(this.mediaMessage[mtype], mtype.replace(/message/i, ''), saveToFile);
						},
						enumerable: true,
						configurable: true,
					},
					reply: {
						value(text, chatId, options) {
							return self.conn?.reply(chatId ? chatId : this.chat, text, this.vM, options);
						},
						enumerable: true,
					},
					copy: {
						value() {
							const M = proto.WebMessageInfo;
							return smsg(self.conn, M.create(M.toObject(this.vM)));
						},
						enumerable: true,
					},
					forward: {
						value(jid, force = false, options) {
							return self.conn?.sendMessage(
								jid,
								{
									forward: this.vM,
									force,
									...options,
								},
								{
									...options,
								}
							);
						},
						enumerable: true,
					},
					copyNForward: {
						value(jid, forceForward = false, options) {
							return self.conn?.copyNForward(jid, this.vM, forceForward, options);
						},
						enumerable: true,
					},
					cMod: {
						value(jid, text = '', sender = this.sender, options = {}) {
							return self.conn?.cMod(jid, this.vM, text, sender, options);
						},
						enumerable: true,
					},
					delete: {
						value() {
							return self.conn?.sendMessage(this.chat, {
								delete: this.vM.key,
							});
						},
						enumerable: true,
					},
				});
				return c.quoted;
			},
			enumerable: true,
		},
		_text: {
			value: null,
			writable: true,
		},

		text: {
			get() {
				const msg = this.msg;
				const text = (typeof msg === 'string' ? msg : msg?.text) || msg?.caption || msg?.contentText || msg?.selectedDisplayText || msg?.hydratedTemplate?.hydratedContentText || '';
				if (typeof this._text === 'string') return this._text;
				return text;
			},

			set(str) {
				this._text = str;
			},

			enumerable: true,
		},

		mentionedJid: {
			get() {
				let raw = (this.msg?.contextInfo?.mentionedJid?.length && this.msg.contextInfo.mentionedJid) || [];
				return raw.map((jid) => this.conn?.getJid(jid));
			},
			enumerable: true,
		},
		name: {
			get() {
				return (!nullish(this.pushName) && this.pushName) || this.conn?.getName(this.sender);
			},
			enumerable: true,
		},
		download: {
			value(saveToFile = false) {
				const mtype = this.mediaType;
				return this.conn?.downloadM(this.mediaMessage[mtype], mtype.replace(/message/i, ''), saveToFile);
			},
			enumerable: true,
			configurable: true,
		},
		reply: {
			value(text, chatId, options) {
				return this.conn?.reply(chatId ? chatId : this.chat, text, this, options);
			},
		},
		edit: {
			value(text, key) {
				return this.conn.sendMessage(this.chat, { text, edit: key });
			},
		},
		react: {
			value(emoji) {
				return this.conn.sendMessage(this.chat, {
					react: { text: emoji, key: this.key },
				});
			},
		},
		copy: {
			value() {
				const M = proto.WebMessageInfo;
				return smsg(this.conn, M.create(M.toObject(this)));
			},
			enumerable: true,
		},
		forward: {
			value(jid, force = false, options = {}) {
				return this.conn?.sendMessage(
					jid,
					{
						forward: this,
						force,
						...options,
					},
					{
						...options,
					}
				);
			},
			enumerable: true,
		},
		copyNForward: {
			value(jid, forceForward = false, options = {}) {
				return this.conn?.copyNForward(jid, this, forceForward, options);
			},
			enumerable: true,
		},
		cMod: {
			value(jid, text = '', sender = this.sender, options = {}) {
				return this.conn?.cMod(jid, this, text, sender, options);
			},
			enumerable: true,
		},
		getQuotedObj: {
			value() {
				if (!this.quoted.id) return null;
				const q = proto.WebMessageInfo.create(this.conn?.loadMessage(this.quoted.id) || this.quoted.vM);
				return smsg(this.conn, q);
			},
			enumerable: true,
		},
		getQuotedMessage: {
			get() {
				return this.getQuotedObj;
			},
		},
		delete: {
			value() {
				return this.conn?.sendMessage(this.chat, {
					delete: this.key,
				});
			},
			enumerable: true,
		},
	});
}

export function logic(check, inp, out) {
	if (inp.length !== out.length) throw new Error('Input and Output must have same length');
	for (let i in inp) if (util.isDeepStrictEqual(check, inp[i])) return out[i];
	return null;
}

function parseMessage(content) {
	if (content?.deviceSentMessage?.message) {
		content = content.deviceSentMessage.message;
	}
	content = extractMessageContent(content);
	if (content && content.viewOnceMessageV2Extension) {
		content = content.viewOnceMessageV2Extension.message;
	}
	if (content && content.protocolMessage && content.protocolMessage.type == 14) {
		let type = getContentType(content.protocolMessage);
		content = content.protocolMessage[type];
	}
	if (content && content.message) {
		let type = getContentType(content.message);
		content = content.message[type];
	}

	return content;
}

const pickContentType = (content) => {
	if (!content || typeof content !== 'object') return undefined;
	const keys = Object.keys(content);
	if (!keys.length) return undefined;
	return keys.find((k) => !['senderKeyDistributionMessage', 'messageContextInfo'].includes(k)) || keys[keys.length - 1];
};

const getContentType = (content) => {
	if (content) {
		const keys = Object.keys(content);
		const key = keys.find((k) => (k === 'conversation' || k.endsWith('Message') || k.includes('V2') || k.includes('V3')) && k !== 'senderKeyDistributionMessage');
		return key;
	}
};

export function protoType() {
	Buffer.prototype.toArrayBuffer = function toArrayBufferV2() {
		const ab = new ArrayBuffer(this.length);
		const view = new Uint8Array(ab);
		for (let i = 0; i < this.length; ++i) {
			view[i] = this[i];
		}
		return ab;
	};
	Buffer.prototype.toArrayBufferV2 = function toArrayBuffer() {
		return this.buffer.slice(this.byteOffset, this.byteOffset + this.byteLength);
	};
	ArrayBuffer.prototype.toBuffer = function toBuffer() {
		return Buffer.from(new Uint8Array(this));
	};
	Uint8Array.prototype.getFileType =
		ArrayBuffer.prototype.getFileType =
		Buffer.prototype.getFileType =
			async function getFileType() {
				return await fileTypeFromBuffer(this);
			};
	String.prototype.isNumber = Number.prototype.isNumber = isNumber;
	String.prototype.capitalize = function capitalize() {
		return this.charAt(0).toUpperCase() + this.slice(1, this.length);
	};
	String.prototype.capitalizeV2 = function capitalizeV2() {
		const str = this.split(' ');
		return str.map((v) => v.capitalize()).join(' ');
	};
	String.prototype.decodeJid = function decodeJid() {
		if (/:\d+@/gi.test(this)) {
			const decode = jidDecode(this) || {};
			return ((decode.user && decode.server && decode.user + '@' + decode.server) || this).trim();
		} else return this.trim();
	};
	Number.prototype.toTimeString = function toTimeString() {
		const seconds = Math.floor((this / 1000) % 60);
		const minutes = Math.floor((this / (60 * 1000)) % 60);
		const hours = Math.floor((this / (60 * 60 * 1000)) % 24);
		const days = Math.floor(this / (24 * 60 * 60 * 1000));
		return ((days ? `${days} days ` : '') + (hours ? `${hours} hours ` : '') + (minutes ? `${minutes} minutes ` : '') + (seconds ? `${seconds} seconds` : '')).trim();
	};
	Number.prototype.getRandom = String.prototype.getRandom = Array.prototype.getRandom = getRandom;
}

function isNumber() {
	const int = parseInt(this);
	return typeof int === 'number' && !isNaN(int);
}

function getRandom() {
	if (Array.isArray(this) || this instanceof String) return this[Math.floor(Math.random() * this.length)];
	return Math.floor(Math.random() * this);
}

function getKey(input) {
	if (input == null) return 'null';

	const hash = createHash('sha256');

	if (Buffer.isBuffer(input)) {
		hash.update(input);
	} else {
		hash.update(String(input));
	}

	return hash.digest('hex');
}

function trimObjectMap(mapObj, maxLimit, keepCount) {
	if (!mapObj || typeof mapObj !== 'object') return;
	const keys = Object.keys(mapObj);
	const excess = keys.length - keepCount;
	if (keys.length > maxLimit && excess > 0) {
		for (let i = 0; i < excess; i++) {
			delete mapObj[keys[i]];
		}
	}
}

function cloneSafeObject(val, depth = 0) {
	if (val == null || typeof val !== 'object') return val;
	if (Buffer.isBuffer(val) || val instanceof Uint8Array) return Buffer.from(val);
	if (depth > 8) return val;
	if (Array.isArray(val)) {
		const out = new Array(val.length);
		for (let i = 0; i < val.length; i++) out[i] = cloneSafeObject(val[i], depth + 1);
		return out;
	}
	const out = {};
	for (const k in val) {
		if (!Object.prototype.hasOwnProperty.call(val, k)) continue;
		const v = val[k];
		if (v !== undefined && typeof v !== 'function') out[k] = cloneSafeObject(v, depth + 1);
	}
	return out;
}

function cloneCompactMessage(val, depth = 0) {
	if (val == null || typeof val !== 'object') return val;
	if (Buffer.isBuffer(val) || val instanceof Uint8Array) return Buffer.from(val).toString('base64');
	if (depth > 8) return val;
	if (Array.isArray(val)) {
		const out = new Array(val.length);
		for (let i = 0; i < val.length; i++) out[i] = cloneCompactMessage(val[i], depth + 1);
		return out;
	}
	const out = {};
	for (const k in val) {
		if (!Object.prototype.hasOwnProperty.call(val, k)) continue;
		if (k === 'jpegThumbnail' || k === 'scansSidecar' || k === 'waveform') continue;
		const v = val[k];
		if (v !== undefined && typeof v !== 'function') out[k] = cloneCompactMessage(v, depth + 1);
	}
	return out;
}

function nullish(args) {
	return !(args !== null && args !== undefined);
}

// Hi
