import { ytdown } from './down-ytmp3.js';
import { sendApisMedia } from '../lib/apiFallback.js';

let handler = async (m, { conn, usedPrefix, command, text }) => {
	if (!text) throw `Usage: ${usedPrefix + command} <YouTube Video URL>`;
	m.react('🔁');
	try {
		const dl = await ytdown(text, 'video');
		const info = dl.info;
		const sthumb = await conn.adReply(
			m.chat,
			`– 乂 *YouTube - Video*\n> *- Title :* ${info.title}\n> *- Channel :* ${info.uploader}\n> *- Duration :* ${info.duration}\n> *- Views :* ${info.views}\n> *- Size :* ${info.size}`,
			info.thumbnail,
			m,
			{ title: info.title, source: text }
		);

		await conn.sendMessage(
			m.chat,
			{
				video: dl.buffer,
				fileName: `${info.title}.mp4`,
				mimetype: 'video/mp4',
			},
			{ quoted: sthumb }
		);
	} catch (e) {
		// yt-dlp محجوب؟ المزوّد يجيب نفس الفيديو من سيرفره.
		try {
			await sendApisMedia(conn, m, { url: text, kind: 'video' });
			return;
		} catch {
			return m.reply(e.message);
		}
	}
};

handler.help = ['ytmp4'];
handler.tags = ['downloader'];
handler.command = /^(ytv|ytmp4|ytvideo)$/i;
handler.limit = true;

export default handler;

// Hi
