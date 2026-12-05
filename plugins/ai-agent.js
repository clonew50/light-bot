import { runAiAgent, isBotGeneratedMessage, clearAiAgentMemory } from '../lib/aiAgent.js';
import { hasMediaAttachment } from '../lib/aiAttachments.js';
import { buildWhatsAppMediaContent } from '../lib/aiMediaSend.js';
import { startScheduler } from '../lib/aiScheduler.js';

// ---------------------------------------------------------------- abuse guard
// Every AI request costs quota and CPU, so one chat cannot flood the bot.
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX_REQUESTS = 15;
const rateBuckets = new Map();
const busyChats = new Set();

function rateLimitKey(m) {
	return `${m?.chat || ''}::${m?.sender || ''}`;
}

function reserveAgentSlot(m) {
	const key = rateLimitKey(m);
	const now = Date.now();
	const bucket = (rateBuckets.get(key) || []).filter((at) => now - at < RATE_WINDOW_MS);
	if (bucket.length >= RATE_MAX_REQUESTS) {
		const retryAfterMs = RATE_WINDOW_MS - (now - bucket[0]);
		return { ok: false, retryAfterMs, reason: `⚠️ بعتّ طلبات كتير في وقت قصير. استنى ${Math.ceil(retryAfterMs / 60000)} دقيقة وجرّب تاني.` };
	}
	if (busyChats.has(m?.chat)) {
		return { ok: false, retryAfterMs: 5000, reason: '⏳ فيه طلب شغال بالفعل في الشات ده — استنى رده الأول.' };
	}
	bucket.push(now);
	rateBuckets.set(key, bucket);
	if (rateBuckets.size > 500) {
		for (const [oldKey, times] of rateBuckets) {
			if (!times.some((at) => now - at < RATE_WINDOW_MS)) rateBuckets.delete(oldKey);
		}
	}
	if (m?.chat) busyChats.add(m.chat);
	return { ok: true };
}

function releaseAgentSlot(m) {
	if (m?.chat) busyChats.delete(m.chat);
}

// ------------------------------------------------------------ task scheduler
let schedulerStarted = false;
function ensureScheduler() {
	if (schedulerStarted) return;
	schedulerStarted = true;
	startScheduler({
		deliver: async (task) => {
			// Wait briefly for the socket after a restart instead of burning retries.
			for (let i = 0; i < 10 && !global.conn?.sendMessage; i++) {
				await new Promise((resolve) => setTimeout(resolve, 2000));
			}
			if (!global.conn?.sendMessage) throw new Error('WhatsApp connection is not ready.');
			await global.conn.sendMessage(task.chat, { text: `⏰ *تذكير*\n${task.message}` });
		},
	});
}

ensureScheduler();

// الأمر الأساسي المعروض للمستخدم (نصي،不是 regex) لتفادي طباعة الـ regex في الرسائل.
const PRIMARY_TRIGGER = 'ai';

// WhatsApp truncates very long messages, so long answers are split on paragraph
// boundaries into a few clean messages instead of one unreadable wall of text.
const WHATSAPP_TEXT_LIMIT = 3500;

function splitWhatsAppText(text, limit = WHATSAPP_TEXT_LIMIT) {
	const raw = String(text || '').trim();
	if (!raw) return [];
	if (raw.length <= limit) return [raw];

	const chunks = [];
	let current = '';
	for (const block of raw.split(/\n{2,}/)) {
		const piece = block.length > limit ? block.slice(0, limit) : block;
		if (!current) current = piece;
		else if (current.length + 2 + piece.length <= limit) current += `\n\n${piece}`;
		else {
			chunks.push(current);
			current = piece;
		}
	}
	if (current) chunks.push(current);

	const hardSplit = new RegExp(`[\\s\\S]{1,${limit}}`, 'g');
	return chunks
		.flatMap((chunk) => (chunk.length <= limit ? [chunk] : chunk.match(hardSplit) || [chunk]))
		.slice(0, 4);
}

async function sendAgentReply(replyFn, text) {
	const parts = splitWhatsAppText(text);
	for (const part of parts) {
		await replyFn(part);
	}
}

// Documents the agent built (PDF/DOCX/TXT/…) are delivered as real WhatsApp files.
async function sendAgentDocuments(conn, m, documents, replyFn) {
	for (const doc of Array.isArray(documents) ? documents : []) {
		if (!doc?.buffer?.length) continue;
		try {
			await conn.sendMessage(
				m.chat,
				{
					document: doc.buffer,
					mimetype: doc.mimetype || 'application/octet-stream',
					fileName: doc.fileName || 'document',
					caption: `📎 *${doc.fileName || 'document'}*`,
				},
				{ quoted: m }
			);
		} catch (err) {
			console.error('[AI-AGENT:DOC]', doc?.fileName, err?.message || err);
			await replyFn(`⚠️ تم إنشاء الملف *${doc.fileName}* لكن إرساله فشل، جرّب تاني.`).catch(() => {});
		}
	}
}

// Real binary files (APK, EXE, ZIP, images, video, audio…) the agent resolved are
// delivered as actual WhatsApp media/document messages.
async function sendAgentMedia(conn, m, media, replyFn) {
	for (const item of Array.isArray(media) ? media : []) {
		if (!item?.buffer?.length) continue;
		try {
			const content = buildWhatsAppMediaContent(item, item.caption || '');
			await conn.sendMessage(m.chat, content, { quoted: m });
		} catch (err) {
			console.error('[AI-AGENT:MEDIA]', item?.fileName, err?.message || err);
			await replyFn(`⚠️ تم تجهيز *${item?.fileName || 'الملف'}* لكن إرساله فشل، جرّب تاني.`).catch(() => {});
		}
	}
}

function friendlyAgentError(err) {
	const raw = String(err?.message || err || '').trim();
	const short = raw && raw.length <= 160 && !/https?:\/\//i.test(raw) ? `\n_${raw}_` : '';
	return `⚠️ *تعذر تنفيذ الطلب*\n• حصلت مشكلة مؤقتة في مزود الذكاء الاصطناعي.\n• جرّب تبعت الطلب تاني بعد لحظات.${short}`;
}

const handledAutoMsgIds = new Set();
function trackHandledMessage(msgId) {
	if (!msgId) return;
	handledAutoMsgIds.add(msgId);
	if (handledAutoMsgIds.size > 500) {
		const oldest = handledAutoMsgIds.values().next().value;
		handledAutoMsgIds.delete(oldest);
	}
}

function getChatRecord(chatId) {
	if (!global.db) global.db = { data: {} };
	if (!global.db.data) global.db.data = {};
	if (!global.db.data.chats) global.db.data.chats = {};
	if (!global.db.data.chats[chatId]) global.db.data.chats[chatId] = {};
	return global.db.data.chats[chatId];
}

const handler = async (m, extra) => {
	const { conn, text, usedPrefix, isAdmin, isOwner } = extra;
	const trimmed = String(text || '').trim();
	const chat = getChatRecord(m.chat);

	// 1. وضع التشغيل/الإيقاف عند استدعاء بدون نص/اقتباس، أو بمفاتيح التشغيل/الإيقاف/المسح.
	const isExplicitOn = /^(on|enable|تفعيل|تشغيل|فتح|1)$/i.test(trimmed);
	const isExplicitOff = /^(off|disable|تعطيل|ايقاف|إيقاف|قفل|0)$/i.test(trimmed);
	const isReset = /^(reset|clear|مسح|تصفير)$/i.test(trimmed);
	const isBareToggle = !trimmed && !m.quoted?.text;

	if (isBareToggle || isExplicitOn || isExplicitOff || isReset) {
		if (m.isGroup && !(isAdmin || isOwner)) {
			if (typeof global.dfail === 'function') {
				return global.dfail('admin', m, conn);
			}
			return m.reply('❌ تشغيل أو إيقاف وضع الذكاء الاصطناعي في الجروب متاح للمشرفين فقط.');
		}

		if (isReset) {
			clearAiAgentMemory(m.chat, m.sender);
			chat.aiAgent = false;
			return m.reply('🗑️ *تم مسح ذاكرة الوكيل الذكي وإيقاف الوضع في هذا الشات.*');
		}

		const nextState = isExplicitOn ? true : isExplicitOff ? false : !chat.aiAgent;
		chat.aiAgent = nextState;

		const trig = `${usedPrefix || '.'}${PRIMARY_TRIGGER}`;
		if (nextState) {
			return m.reply(
				`🤖 *تم تفعيل وضع الوكيل الذكي في هذا الشات!*\n` +
				`اكتب أي طلب مباشرة من غير ما تكتب أمر، وأنا هفهمه وأشغله لك تلقائياً.\n\n` +
				`• *أكواد مؤقتة:* يشغّل كود لحل أي طلب (طقس، أخبار، حسابات، APIs).\n` +
				`• *فهم البيئة:* يحلل البوت و node_modules قبل ما يكتب الكود.\n` +
				`• *ذاكرة مؤقتة:* بيفتكر اللي قلته في الشات.\n` +
				`• *مرفقات:* صور، ستيكرات، صوت وفيديو.\n` +
				`• *مستندات:* يقرا PDF و Word و Excel ويصنع لك ملف جاهز.\n` +
				`• *بحث في النت:* يبحث ويفتح الصفحات ويجاوبك من المصادر الحقيقية.\n` +
				`• *ملفات ووسائط:* يبعتلك APK أو برنامج أو صورة أو فيديو أو صوت كملف حقيقي.\n` +
				`• *ذاكرة دائمة:* يفتكر تفضيلاتك بعد إعادة التشغيل وفي أي محادثة.\n` +
				`• *مستندات من رابط:* يقرا PDF/Word/Excel من أي لينك ويلخصه.\n` +
				`• *تذكيرات دائمة:* "فكرني بعد ساعة" — بتفضل محفوظة حتى بعد إعادة التشغيل.\n` +
				`• *توسيع البوت (للمالك):* يضيف أمر جديد أو يصلّح كود بلجن بنفسه.\n\n` +
				`• لإيقاف الوضع اكتب: *${trig}*\n` +
				`• لمسح الذاكرة اكتب: *${trig} reset*`
			);
		}
		return m.reply(`🛑 *تم إيقاف وضع الوكيل الذكي في هذا الشات.*\nلتشغيله مرة تانية اكتب: *${trig}*`);
	}

	// 2. طلب واحد (مباشر، عبر رد على رسالة، أو عبر صورة/ستيكر/صوت/فيديو مرفق).
	const prompt = trimmed || String(m.quoted?.text || '').trim();
	if (!prompt && !hasMediaAttachment(m)) return false;

	const slot = reserveAgentSlot(m);
	if (!slot.ok) return m.reply(slot.reason);

	try {
		await conn.sendMessage(m.chat, { react: { text: '🤖', key: m.key } }).catch(() => {});
		const result = await runAiAgent(prompt, m, extra);
		if (result?.text) {
			await sendAgentReply((part) => m.reply(part), result.text);
		}
		await sendAgentDocuments(conn, m, result?.documents, (part) => m.reply(part));
		await sendAgentMedia(conn, m, result?.media, (part) => m.reply(part));
		await conn.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {});
	} catch (err) {
		console.error('[AI-AGENT]', err);
		await conn.sendMessage(m.chat, { react: { text: '❌', key: m.key } }).catch(() => {});
		await sendAgentReply((part) => m.reply(part), friendlyAgentError(err));
	} finally {
		releaseAgentSlot(m);
	}

	return true;
};

handler.before = async function (m, extra) {
	if (!m || m.isBaileys) return false;
	const text = typeof m.text === 'string' ? m.text.trim() : '';
	if (!text && !hasMediaAttachment(m)) return false;

	// لا نعترض الأوامر prefixes (مثل .ai، .menu، .ping، > ...) حتى تُكمل سيرها الطبيعي.
	// match[0][0] هو أول مجموعة capturing من exec؛ لو فاضي/Null فالرسالة ليست أمر.
	if (extra?.match?.[0]?.[0]) return false;
	if (/^=?>\s/.test(text)) return false;

	const chat = global.db?.data?.chats?.[m.chat];
	if (!chat?.aiAgent) return false;
	// حتى لو الرسالة من غير نص، لو فيها صورة/ستيكر/صوت/فيديو (أو رد عليها) لازم الوكيل يقراها.
	if (!text && !hasMediaAttachment(m)) return false;

	// لا تُرد على رسالة لبوت آخر — يمنع حلقات الصدى بين البوتات في الجروب.
	try {
		if (isBotGeneratedMessage(m, this)) return false;
	} catch {}

	const msgId = m.key?.id;
	if (msgId && handledAutoMsgIds.has(msgId)) return false;
	trackHandledMessage(msgId);

	const slot = reserveAgentSlot(m);
	if (!slot.ok) return false;

	try {
		const result = await runAiAgent(text, m, { ...extra, conn: this, sock: this }, { maxTurns: 10 });
		if (result?.text) {
			await sendAgentReply((part) => m.reply(part), result.text);
		}
		await sendAgentDocuments(this, m, result?.documents, (part) => m.reply(part));
		await sendAgentMedia(this, m, result?.media, (part) => m.reply(part));
		await this.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {});
	} catch (err) {
		console.error('[AI-AGENT:AUTO]', err);
		await this.sendMessage(m.chat, { react: { text: '❌', key: m.key } }).catch(() => {});
		await sendAgentReply((part) => m.reply(part), friendlyAgentError(err));
	} finally {
		releaseAgentSlot(m);
	}

	return true;
};

handler.help = ['ai (تفعيل/إيقاف/مسح)', 'ai <طلب>', 'ai ملف/مستند <طلب>', 'ai ملف/صورة/فيديو <طلب>', 'ai ذاكرني بـ...', 'ai ضيف أمر ... (للمالك)', 'ذكي', 'وكيل', 'مساعد'];
handler.tags = ['ai', 'tools'];
handler.command = new RegExp(`^(ai|agent|aiagent|ذكاء|ذكي|وكيل|مساعد)$`, 'i');

export default handler;
