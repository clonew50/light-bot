import { runAiAgent, isBotGeneratedMessage, clearAiAgentMemory } from '../lib/aiAgent.js';
import { hasMediaAttachment } from '../lib/aiAttachments.js';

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
				`• *بحث في النت:* يبحث ويفتح الصفحات ويجاوبك من المصادر الحقيقية.\n\n` +
				`• لإيقاف الوضع اكتب: *${trig}*\n` +
				`• لمسح الذاكرة اكتب: *${trig} reset*`
			);
		}
		return m.reply(`🛑 *تم إيقاف وضع الوكيل الذكي في هذا الشات.*\nلتشغيله مرة تانية اكتب: *${trig}*`);
	}

	// 2. طلب واحد (مباشر، عبر رد على رسالة، أو عبر صورة/ستيكر/صوت/فيديو مرفق).
	const prompt = trimmed || String(m.quoted?.text || '').trim();
	if (!prompt && !hasMediaAttachment(m)) return false;

	try {
		await conn.sendMessage(m.chat, { react: { text: '🤖', key: m.key } }).catch(() => {});
		const result = await runAiAgent(prompt, m, extra);
		if (result?.text) {
			await sendAgentReply((part) => m.reply(part), result.text);
		}
		await sendAgentDocuments(conn, m, result?.documents, (part) => m.reply(part));
		await conn.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {});
	} catch (err) {
		console.error('[AI-AGENT]', err);
		await conn.sendMessage(m.chat, { react: { text: '❌', key: m.key } }).catch(() => {});
		await sendAgentReply((part) => m.reply(part), friendlyAgentError(err));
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

	try {
		const result = await runAiAgent(text, m, { ...extra, conn: this, sock: this }, { maxTurns: 10 });
		if (result?.text) {
			await sendAgentReply((part) => m.reply(part), result.text);
		}
		await sendAgentDocuments(this, m, result?.documents, (part) => m.reply(part));
		await this.sendMessage(m.chat, { react: { text: '✅', key: m.key } }).catch(() => {});
	} catch (err) {
		console.error('[AI-AGENT:AUTO]', err);
		await this.sendMessage(m.chat, { react: { text: '❌', key: m.key } }).catch(() => {});
		await sendAgentReply((part) => m.reply(part), friendlyAgentError(err));
	}

	return true;
};

handler.help = ['ai (تفعيل/إيقاف/مسح)', 'ai <طلب>', 'ai ملف/مستند <طلب>', 'ذكي', 'وكيل', 'مساعد'];
handler.tags = ['ai', 'tools'];
handler.command = new RegExp(`^(ai|agent|aiagent|ذكاء|ذكي|وكيل|مساعد)$`, 'i');

export default handler;
