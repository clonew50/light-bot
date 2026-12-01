import { recoverViewOnceFromReply } from '../lib/viewOnce.js';

let handler = async (m, { conn }) => {
	if (!m.quoted) return m.reply('Reply to the image/video you want to view');
	const result = await recoverViewOnceFromReply(conn, m);
	if (!result.ok) {
		if (result.notViewOnce) return m.reply('This is not a view-once message.');
		return m.reply('Failed to execute the media!');
	}

	const sendKey = result.mediaType === 'ptv' ? 'video' : result.mediaType;
	if (sendKey === 'image' || sendKey === 'video' || sendKey === 'audio') {
		await conn.sendMessage(
			m.chat,
			sendKey === 'audio'
				? { audio: result.buffer, mimetype: result.mimetype || 'audio/mp4', ptt: Boolean(result.ptt) }
				: { [sendKey]: result.buffer, caption: result.caption || '' },
			{ quoted: m }
		);
	} else {
		await conn.sendFile(m.chat, result.buffer, 'media', result.caption || '', m);
	}
};

handler.help = ['rvo'];
handler.tags = ['tools'];
handler.command = /^rvo|read$/i;
handler.register = true;

export default handler;
