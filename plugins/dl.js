/**
 * plugins/dl.js — تحميل من أي رابط عبر أدوات الـAPI
 * =================================================
 * .dl <رابط>        → أفضل جودة فيديو
 * .dl -a <رابط>     → صوت mp3
 * .dl -i <رابط>     → صورة/غلاف
 * بيشتغل مع يوتيوب، فيسبوك، إنستجرام، تويتر، ساوند كلاود، تيك توك وأي رابط
 * بيفهمه مزوّد الاستخراج — من غير أي مفتاح API.
 */
import { sendApisMedia } from '../lib/apiFallback.js';

const FLAGS = { '-a': 'audio', '--audio': 'audio', mp3: 'audio', '-i': 'image', '--image': 'image' };

const handler = async (m, { conn, text, usedPrefix, command }) => {
	const raw = String((m.quoted && m.quoted.text) || text || '').trim();
	const link = (raw.match(/https?:\/\/[^\s]+/i) || [])[0];
	if (!link) {
		return m.reply(
			`*تحميل من أي رابط*\n\n> ${usedPrefix}${command} <رابط>\n> ${usedPrefix}${command} -a <رابط> (صوت)\n> ${usedPrefix}${command} -i <رابط> (صورة/غلاف)\n\n` +
				'يدعم يوتيوب • فيسبوك • إنستجرام • تويتر • تيك توك • ساوند كلاود وغيرها'
		);
	}

	const flag = raw.split(/\s+/).find((part) => FLAGS[part.toLowerCase()]);
	const kind = FLAGS[flag?.toLowerCase()] || 'video';

	m.react('🔁');
	try {
		const result = await sendApisMedia(conn, m, { url: link, kind });
		if (result.downloaded) m.react('✅');
		else m.react('🔗');
	} catch (e) {
		m.react('❌');
		return m.reply(`تعذّر التحميل: ${e.message}`);
	}
};

handler.help = ['dl'];
handler.tags = ['downloader'];
handler.command = /^(dl|download|تحميل|تنزيل)$/i;
handler.limit = true;

export default handler;
