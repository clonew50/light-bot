import { recoverViewOnceFromReply } from '../lib/viewOnce.js'

var handler = async (m, { conn }) => {
    const result = await recoverViewOnceFromReply(conn, m)
    if (!result.ok) {
        if (result.notViewOnce) {
            throw '✧✦┇*رد على فيديو أو صورة تم تعيينها للمشاهدة مرة واحدة فقط.*┇✦✧'
        }
        throw `✧✦┇*تعذر تحميل الوسائط، ربما انتهت صلاحيتها أو لم يتم حفظها بعد.*┇✦✧\n\n_السبب: ${result.reason}_`
    }

    let caption = result.caption || ''
    if (result.mediaType === 'image' || result.mediaType === 'video' || result.mediaType === 'ptv') {
        caption += '\n\n لا يسمح لك بإخفاء شيء هنا! هااا 🤫'
    }

    const sendKey = result.mediaType === 'ptv' ? 'video' : result.mediaType
    const msgPayload = result.mediaType === 'audio'
        ? { audio: result.buffer, mimetype: result.mimetype || 'audio/mp4', ptt: Boolean(result.ptt) }
        : { [sendKey]: result.buffer, caption }

    await conn.sendMessage(m.chat, msgPayload, { quoted: m })
}

handler.help = ['readviewonce', 'vv']
handler.tags = ['media']
handler.command = /^فضح|readviewonce|mirar|vv$/i

export default handler
