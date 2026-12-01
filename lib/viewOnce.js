import { downloadMediaMessage, downloadContentFromMessage, proto } from 'baileys';

export const WRAPPER_KEYS = [
	'deviceSentMessage',
	'ephemeralMessage',
	'viewOnceMessage',
	'viewOnceMessageV2',
	'viewOnceMessageV2Extension',
	'documentWithCaptionMessage',
	'editedMessage',
	'associatedChildMessage',
	'botInvokeMessage',
	'groupStatusMessage',
	'groupStatusMessageV2',
	'spoilerMessage',
	'groupMentionedMessage',
	'limitSharingMessage',
	'botForwardedMessage',
	'botTaskMessage',
	'statusAddYours',
	'statusMentionMessage',
];

const VIEW_ONCE_WRAPPER_SET = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']);

const MEDIA_FIELDS = [
	{ field: 'imageMessage', type: 'image' },
	{ field: 'videoMessage', type: 'video' },
	{ field: 'ptvMessage', type: 'ptv' },
	{ field: 'audioMessage', type: 'audio' },
];

const MAX_COPIES_PER_SENDER = 10;
const MAX_VO_RECORDS = 200;
const SENDER_COPY_WAIT_MS = 5_000;
const SENDER_COPY_CACHE_MS = 86_400_000;

const trackerByConn = new WeakMap();

export function unwrapViewOnceContainer(obj) {
	let cur = obj;
	let hasViewOnceWrapper = false;
	for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
		if (cur.editedMessage?.message?.protocolMessage?.editedMessage) {
			cur = cur.editedMessage.message.protocolMessage.editedMessage;
			continue;
		}
		if (cur.protocolMessage?.editedMessage && typeof cur.protocolMessage.editedMessage === 'object') {
			cur = cur.protocolMessage.editedMessage;
			continue;
		}
		let stepped = false;
		for (let j = 0; j < WRAPPER_KEYS.length; j++) {
			const key = WRAPPER_KEYS[j];
			if (cur[key]?.message && typeof cur[key].message === 'object') {
				if (VIEW_ONCE_WRAPPER_SET.has(key)) hasViewOnceWrapper = true;
				cur = cur[key].message;
				stepped = true;
				break;
			}
		}
		if (!stepped) break;
	}
	return { inner: cur, hasViewOnceWrapper };
}

export function pickViewOnceMedia(container) {
	if (!container || typeof container !== 'object') return null;
	for (let i = 0; i < MEDIA_FIELDS.length; i++) {
		const { field, type } = MEDIA_FIELDS[i];
		const node = container[field];
		if (node && typeof node === 'object') {
			return { type, mediaKey: field, node };
		}
	}
	return null;
}

export function hasMediaKeys(media) {
	return Boolean(media && (media.url || media.directPath || media.mediaKey));
}

export function getViewOnceMedia(content) {
	if (!content || typeof content !== 'object') return null;
	const { inner, hasViewOnceWrapper } = unwrapViewOnceContainer(content);
	const picked = pickViewOnceMedia(inner);
	if (!picked) return null;
	const flagged = picked.node?.viewOnce === true;
	if (!hasViewOnceWrapper && !flagged) return null;
	return {
		type: picked.type,
		mediaKey: picked.mediaKey,
		media: picked.node,
		hasViewOnceWrapper,
	};
}

export function isViewOnceMessage(content) {
	return Boolean(getViewOnceMedia(content));
}

export function normalizeBinaryKey(val) {
	if (!val) return val;
	if (typeof val === 'string') return Buffer.from(val, 'base64');
	if (Buffer.isBuffer(val) || val instanceof Uint8Array) return Buffer.from(val);
	if (Array.isArray(val?.data)) return Buffer.from(val.data);
	if (typeof val === 'object') {
		const keys = Object.keys(val)
			.filter((k) => /^\d+$/.test(k))
			.sort((a, b) => Number(a) - Number(b));
		if (keys.length) return Buffer.from(keys.map((k) => val[k]));
	}
	return val;
}

export async function streamToBuffer(stream) {
	const chunks = [];
	for await (const chunk of stream) {
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

function stripDeviceJid(jid) {
	if (!jid || typeof jid !== 'string') return '';
	const at = jid.indexOf('@');
	if (at === -1) return jid.split(':')[0] || '';
	const userPart = jid.slice(0, at).split(':')[0];
	const serverPart = jid.slice(at);
	return userPart ? `${userPart}${serverPart}` : '';
}

function numericCore(jid) {
	return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '') || '';
}

function resolveSenderJid(conn, message) {
	const raw =
		message?.key?.participantAlt ||
		message?.key?.participant ||
		message?.participant ||
		message?.key?.remoteJidAlt ||
		message?.key?.remoteJid ||
		'';
	const resolved = conn?.getJid ? conn.getJid(raw) : raw;
	return stripDeviceJid(resolved || raw);
}

function getTracker(conn) {
	const key = conn && typeof conn === 'object' ? conn : globalThis;
	let tracker = trackerByConn.get(key);
	if (!tracker) {
		tracker = {
			copies: new Map(),
			pending: [],
			voMessages: new Map(),
			unavailableStubs: new Map(),
			recoveredCopies: new Map(),
			seq: 0,
		};
		trackerByConn.set(key, tracker);
	}
	return tracker;
}

function pruneCopies(tracker, sender) {
	const list = tracker.copies.get(sender);
	if (!list) return;
	const now = Date.now();
	const kept = list.filter((c) => now - c.ts < SENDER_COPY_CACHE_MS);
	if (kept.length) tracker.copies.set(sender, kept);
	else tracker.copies.delete(sender);
}

function prunePending(tracker) {
	const now = Date.now();
	for (let i = tracker.pending.length - 1; i >= 0; i--) {
		if (tracker.pending[i].expires <= now) tracker.pending.splice(i, 1);
	}
}

function sameSender(a, b) {
	if (!a || !b) return false;
	if (stripDeviceJid(a) === stripDeviceJid(b)) return true;
	const coreA = numericCore(a);
	const coreB = numericCore(b);
	return Boolean(coreA && coreB && coreA === coreB);
}

function byNewest(a, b) {
	return b.ts - a.ts || b.seq - a.seq;
}

const SENDER_PRE_WINDOW_MS = 15_000;

function findRecentWindowCopy(tracker, sender, type, windowMs = SENDER_PRE_WINDOW_MS) {
	const now = Date.now();
	const candidates = [];
	const sKey = stripDeviceJid(sender);
	const core = numericCore(sender);
	for (const k of tracker.copies.keys()) {
		if (k === sKey || (core && numericCore(k) === core)) {
			pruneCopies(tracker, k);
			const list = tracker.copies.get(k) || [];
			for (const c of list) {
				if (!c.consumed && now - c.ts <= windowMs) candidates.push(c);
			}
		}
	}
	if (!candidates.length) return null;
	candidates.sort(byNewest);
	return (type ? candidates.find((c) => c.type === type) : null) || candidates[0] || null;
}

export function getSenderCopy(conn, senderJid, type) {
	const tracker = getTracker(conn);
	const resolved = conn?.getJid ? conn.getJid(senderJid) : senderJid;
	const sKey = stripDeviceJid(resolved || senderJid);
	const core = numericCore(resolved || senderJid);
	const candidates = [];

	if (sKey && tracker.copies.has(sKey)) {
		pruneCopies(tracker, sKey);
		candidates.push(...(tracker.copies.get(sKey) || []));
	}
	if (!candidates.length && core) {
		for (const k of tracker.copies.keys()) {
			if (numericCore(k) === core) {
				pruneCopies(tracker, k);
				candidates.push(...(tracker.copies.get(k) || []));
			}
		}
	}
	if (!candidates.length) return null;
	candidates.sort(byNewest);
	return (type ? candidates.find((c) => c.type === type) : null) || candidates[0] || null;
}

function trimMapSize(map, maxSize) {
	while (map.size > maxSize) {
		const oldestKey = map.keys().next().value;
		if (oldestKey === undefined) break;
		map.delete(oldestKey);
	}
}

export function recordIncomingMessageForViewOnce(conn, message) {
	if (!message || typeof message !== 'object') return;
	const msgId = message.key?.id;
	if (msgId && conn?._sentMsgIds?.has(msgId)) return;

	const tracker = getTracker(conn);
	prunePending(tracker);
	const sender = resolveSenderJid(conn, message);
	if (!sender) return;

	const stubParams = Array.isArray(message.messageStubParameters) ? message.messageStubParameters : [];
	const isUnavailableStub =
		!message.message &&
		(stubParams.some((p) => /view_once|unavailable|no message found/i.test(String(p))) || Number(message.messageStubType) === 2);

	if (isUnavailableStub && msgId) {
		tracker.unavailableStubs.set(msgId, { message, sender, ts: Date.now() });
		trimMapSize(tracker.unavailableStubs, MAX_VO_RECORDS);
		const copy = findRecentWindowCopy(tracker, sender, undefined);
		if (copy) {
			copy.consumed = true;
			tracker.recoveredCopies.set(msgId, copy);
			trimMapSize(tracker.recoveredCopies, MAX_VO_RECORDS);
		} else {
			tracker.pending.push({ msgId, message, info: null, sender, expires: Date.now() + SENDER_COPY_WAIT_MS });
		}
		return;
	}

	if (!message.message) return;

	const voInfo = getViewOnceMedia(message.message);
	if (voInfo) {
		if (msgId) {
			tracker.voMessages.set(msgId, { message, info: voInfo, sender, ts: Date.now() });
			trimMapSize(tracker.voMessages, MAX_VO_RECORDS);
			if (!hasMediaKeys(voInfo.media)) {
				const copy = findRecentWindowCopy(tracker, sender, voInfo.type);
				if (copy) {
					copy.consumed = true;
					tracker.recoveredCopies.set(msgId, copy);
					trimMapSize(tracker.recoveredCopies, MAX_VO_RECORDS);
				} else {
					tracker.pending.push({ msgId, message, info: voInfo, sender, expires: Date.now() + SENDER_COPY_WAIT_MS });
				}
			}
		}
		return;
	}

	// Plain keyed media message -> store in sender copies cache (xhclintohn/Baileys sender-copy pattern)
	const { inner } = unwrapViewOnceContainer(message.message);
	const plain = pickViewOnceMedia(inner);
	if (plain && hasMediaKeys(plain.node)) {
		const list = tracker.copies.get(sender) || [];
		const copy = {
			ts: Date.now(),
			seq: ++tracker.seq,
			type: plain.type,
			mediaKey: plain.mediaKey,
			node: plain.node,
			message,
			buffer: null,
			consumed: false,
		};
		list.push(copy);
		while (list.length > MAX_COPIES_PER_SENDER) list.shift();
		tracker.copies.set(sender, list);

		for (let i = tracker.pending.length - 1; i >= 0; i--) {
			const item = tracker.pending[i];
			if (sameSender(item.sender, sender) && (!item.info || item.info.type === copy.type)) {
				if (item.msgId) {
					copy.consumed = true;
					tracker.recoveredCopies.set(item.msgId, copy);
					trimMapSize(tracker.recoveredCopies, MAX_VO_RECORDS);
				}
				tracker.pending.splice(i, 1);
			}
		}
	}
}

async function downloadMediaNodeBuffer(conn, messageObj, node, mediaType) {
	if (!node && !messageObj) return null;
	const cleanNode = node ? { ...node } : {};
	if (!cleanNode.url && cleanNode.directPath) cleanNode.url = `https://mmg.whatsapp.net${cleanNode.directPath}`;
	if (cleanNode.mediaKey) cleanNode.mediaKey = normalizeBinaryKey(cleanNode.mediaKey);

	if (typeof conn?.downloadM === 'function' && (cleanNode.url || cleanNode.directPath)) {
		try {
			const buf = await conn.downloadM(cleanNode, mediaType, false);
			if (Buffer.isBuffer(buf) && buf.length > 0) return buf;
		} catch {}
	}

	if (cleanNode.url || cleanNode.directPath) {
		try {
			const stream = await downloadContentFromMessage(cleanNode, mediaType);
			const buf = await streamToBuffer(stream);
			if (Buffer.isBuffer(buf) && buf.length > 0) return buf;
		} catch {}
	}

	if (messageObj && typeof conn?.updateMediaMessage === 'function') {
		try {
			const buf = await downloadMediaMessage(
				messageObj,
				'buffer',
				{},
				{
					logger: conn.logger,
					reuploadRequest: (msg) => conn.updateMediaMessage(msg),
				}
			);
			if (Buffer.isBuffer(buf) && buf.length > 0) return buf;
		} catch {}
	}

	return null;
}

export async function downloadSenderCopy(conn, senderJidOrList, type, msgId) {
	const tracker = getTracker(conn);
	let copy = msgId ? tracker.recoveredCopies.get(msgId) || null : null;

	if (!copy) {
		const candidates = Array.isArray(senderJidOrList) ? senderJidOrList : [senderJidOrList];
		for (let i = 0; i < candidates.length; i++) {
			const s = candidates[i];
			if (!s) continue;
			copy = getSenderCopy(conn, s, type);
			if (copy) break;
		}
	}
	if (!copy) return null;

	if (Buffer.isBuffer(copy.buffer) && copy.buffer.length > 0) {
		return {
			buffer: copy.buffer,
			type: copy.type,
			mimetype: copy.node?.mimetype || undefined,
			caption: copy.node?.caption || '',
			ptt: Boolean(copy.node?.ptt),
			message: copy.message,
		};
	}

	const buf = await downloadMediaNodeBuffer(conn, copy.message, copy.node, copy.type);
	if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
	copy.buffer = buf;
	return {
		buffer: buf,
		type: copy.type,
		mimetype: copy.node?.mimetype || undefined,
		caption: copy.node?.caption || '',
		ptt: Boolean(copy.node?.ptt),
		message: copy.message,
	};
}

export async function recoverViewOnceFromReply(conn, m) {
	const tracker = getTracker(conn);
	const quotedId = m.quoted?.id || m.msg?.contextInfo?.stanzaId || '';
	const rawQuoted = m.msg?.contextInfo?.quotedMessage || {};
	const storedMsg = quotedId && typeof conn?.loadMessage === 'function' ? conn.loadMessage(quotedId) : null;
	const voRecord = quotedId ? tracker.voMessages.get(quotedId) : null;
	const stubRecord = quotedId ? tracker.unavailableStubs.get(quotedId) : null;

	const rawStored = storedMsg?.message || voRecord?.message?.message || {};
	const unwrappedQuoted = unwrapViewOnceContainer(rawQuoted);
	const unwrappedStored = unwrapViewOnceContainer(rawStored);

	const quotedEntry = pickViewOnceMedia(unwrappedQuoted.inner) || pickViewOnceMedia(m.quoted?.mediaMessage);
	const storedEntry = pickViewOnceMedia(unwrappedStored.inner);
	const mediaEntry = storedEntry?.node?.url || storedEntry?.node?.directPath ? storedEntry : quotedEntry || storedEntry;

	const recoveredPrecheck = quotedId ? tracker.recoveredCopies.get(quotedId) : null;
	const isViewOnce = Boolean(
		m.quoted?.viewOnce ||
			m.quoted?.msg?.viewOnce ||
			m.quoted?.mediaMessage?.[m.quoted?.mediaType]?.viewOnce ||
			quotedEntry?.node?.viewOnce ||
			storedEntry?.node?.viewOnce ||
			unwrappedQuoted.hasViewOnceWrapper ||
			unwrappedStored.hasViewOnceWrapper ||
			voRecord ||
			stubRecord ||
			recoveredPrecheck
	);

	if (!m.quoted || !isViewOnce) {
		return { ok: false, notViewOnce: true };
	}

	const mergedNode = {
		...(quotedEntry?.node || {}),
		...(storedEntry?.node || {}),
	};
	if (!mergedNode.url && m.quoted?.url) mergedNode.url = m.quoted.url;
	if (!mergedNode.directPath && m.quoted?.directPath) mergedNode.directPath = m.quoted.directPath;
	if (!mergedNode.url && mergedNode.directPath) mergedNode.url = `https://mmg.whatsapp.net${mergedNode.directPath}`;
	if (!mergedNode.mediaKey && m.quoted?.mediaKey) mergedNode.mediaKey = m.quoted.mediaKey;
	if (mergedNode.mediaKey) mergedNode.mediaKey = normalizeBinaryKey(mergedNode.mediaKey);

	let resolvedMediaType = (mediaEntry?.type || m.quoted.mediaType || m.quoted.mtype || recoveredPrecheck?.type || '').replace(/Message$/i, '');
	if (!['image', 'video', 'ptv', 'audio'].includes(resolvedMediaType)) {
		resolvedMediaType = recoveredPrecheck?.type || '';
	}

	let buffer = null;
	let lastError = null;

	if (resolvedMediaType && typeof m.quoted.download === 'function' && m.quoted.mediaMessage?.[m.quoted.mediaType]) {
		try {
			buffer = await m.quoted.download();
		} catch (err) {
			lastError = err;
		}
	}

	if ((!Buffer.isBuffer(buffer) || buffer.length === 0) && resolvedMediaType && typeof conn?.downloadM === 'function' && (mergedNode.url || mergedNode.directPath)) {
		try {
			buffer = await conn.downloadM(mergedNode, resolvedMediaType, false);
		} catch (err) {
			lastError = err;
		}
	}

	if ((!Buffer.isBuffer(buffer) || buffer.length === 0) && resolvedMediaType && (mergedNode.url || mergedNode.directPath)) {
		try {
			const stream = await downloadContentFromMessage(mergedNode, resolvedMediaType);
			buffer = await streamToBuffer(stream);
		} catch (err) {
			lastError = err;
		}
	}

	if (
		(!Buffer.isBuffer(buffer) || buffer.length === 0) &&
		resolvedMediaType &&
		(mergedNode.url || mergedNode.directPath) &&
		typeof conn?.updateMediaMessage === 'function'
	) {
		try {
			const mediaProp = `${resolvedMediaType}Message`;
			const webMsg = proto.WebMessageInfo.create({
				key: storedMsg?.key || {
					remoteJid: m.chat,
					fromMe: m.quoted.fromMe,
					id: m.quoted.id,
					...(m.isGroup ? { participant: m.quoted.sender } : {}),
				},
				message: {
					[mediaProp]: mergedNode,
				},
			});
			buffer = await downloadMediaMessage(
				webMsg,
				'buffer',
				{},
				{
					logger: conn.logger,
					reuploadRequest: (msg) => conn.updateMediaMessage(msg),
				}
			);
		} catch (err) {
			lastError = err;
		}
	}

	let via = 'direct';
	let recoveredCopy = null;
	if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
		const senderCandidates = [
			m.quoted?.sender,
			m.msg?.contextInfo?.participant,
			storedMsg?.key?.participant,
			voRecord?.sender,
			stubRecord?.sender,
			!m.isGroup ? m.chat : null,
		].filter(Boolean);

		recoveredCopy = await downloadSenderCopy(conn, senderCandidates, resolvedMediaType || undefined, quotedId);
		if (recoveredCopy && Buffer.isBuffer(recoveredCopy.buffer) && recoveredCopy.buffer.length > 0) {
			buffer = recoveredCopy.buffer;
			via = 'sender-copy';
			if (!resolvedMediaType) resolvedMediaType = recoveredCopy.type;
		}
	}

	if (!['image', 'video', 'ptv', 'audio'].includes(resolvedMediaType)) {
		return { ok: false, notViewOnce: true };
	}

	if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
		const hasPath = Boolean(mergedNode.url || mergedNode.directPath);
		const hasKey = Boolean(mergedNode.mediaKey);
		const reason = !hasPath
			? 'واتساب أرسل الرد بدون رابط أو مسار الوسائط لأن الصورة لم تُحفظ وقت وصولها (أعد إرسال الصورة والرد عليها الآن).'
			: !hasKey
				? 'مفتاح فك التشفير mediaKey مفقود'
				: lastError?.message || 'الوسائط غير متاحة أو منتهية الصلاحية على خادم واتساب';
		return { ok: false, reason };
	}

	const caption = mergedNode?.caption || m.quoted.msg?.caption || m.quoted.caption || recoveredCopy?.caption || '';
	const mimetype = mergedNode?.mimetype || m.quoted.mimetype || recoveredCopy?.mimetype || (resolvedMediaType === 'audio' ? 'audio/mp4' : undefined);
	const ptt = Boolean(mergedNode?.ptt ?? m.quoted.ptt ?? recoveredCopy?.ptt);

	return {
		ok: true,
		via,
		mediaType: resolvedMediaType,
		buffer,
		caption,
		mimetype,
		ptt,
	};
}
