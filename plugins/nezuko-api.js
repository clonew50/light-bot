/**
 * plugins/nezuko-api.js — كل أدوات Nezuko API من الشات
 * ====================================================
 * .api                      → الأقسام وعدد الأدوات
 * .api list [كلمة]          → الأدوات المطابقة
 * .api <الأداة> [قيم...]    → تشغيل الأداة (قيم بالترتيب أو name=value)
 */
import fs from 'node:fs';
import { listApis, findApi, callApi, paramsFromArgs, resultText, API_CATEGORIES } from '../lib/nezukoApi.js';

const MAX_LIST = 40;

function sectionList() {
	const counts = new Map();
	for (const item of listApis()) counts.set(item.category, (counts.get(item.category) || 0) + 1);
	const lines = [...counts.entries()]
		.sort((a, b) => b[1] - a[1])
		.map(([id, count]) => `• ${API_CATEGORIES[id] || id} — ${count}`);
	return lines.join('\n');
}

const handler = async (m, { args, usedPrefix, command }) => {
	const first = String(args[0] || '').trim();

	if (!first || /^(help|مساعدة|list|قائمة|ليست)$/i.test(first)) {
		const list = listApis();
		return m.reply(
			`🧩 *أدوات API* (${list.length} أداة)\n\n${sectionList()}\n\n` +
			`*طريقة الاستخدام:*\n${usedPrefix}${command} list طقس\n${usedPrefix}${command} weather city=Cairo\n${usedPrefix}${command} qr-generator النص`
		);
	}

	const wantsSearch = args.length > 1 && /^(list|بحث|search)$/i.test(first);
	const query = wantsSearch ? args.slice(1).join(' ') : first;
	const def = wantsSearch ? null : findApi(first);

	if (wantsSearch || !def) {
		const matches = listApis({ q: query }).slice(0, MAX_LIST);
		if (!matches.length) return m.reply(`مفيش أداة بالاسم «${query}».`);
		const lines = matches.map((item) => `• ${item.name} — ${item.description || API_CATEGORIES[item.category] || ''}`);
		return m.reply(`نتائج البحث (${matches.length}):\n${lines.join('\n')}\n\nمثال: ${usedPrefix}${command} ${matches[0].name}`);
	}

	const params = paramsFromArgs(def, args.slice(1));
	const missing = (def.params || []).filter((p) => p.required && !params[p.name]).map((p) => p.name);
	if (missing.length) {
		const shape = (def.params || []).map((p) => (p.required ? `${p.name}*` : p.name)).join(' ');
		return m.reply(
			`⚙️ *${def.name}*\n${def.description || ''}\n\n` +
			`القيم المطلوبة: ${missing.join('، ')}\nالشكل: ${usedPrefix}${command} ${def.name} ${shape}\n` +
			`أو: ${usedPrefix}${command} ${def.name} ${missing[0]}=...`
		);
	}

	await m.reply(`⏳ بتنفيذ ${def.name}...`);
	try {
		const result = await callApi(def.name, params);
		if (result.kind === 'media' && result.file && fs.existsSync(result.file)) {
			const buffer = fs.readFileSync(result.file);
			const type = String(result.contentType || '');
			if (type.startsWith('image/')) {
				return m.reply({ image: buffer, caption: `✅ ${def.name}` });
			}
			if (type.startsWith('audio/')) {
				return m.reply({ audio: buffer, mimetype: type, ptt: false });
			}
			if (type.startsWith('video/')) {
				return m.reply({ video: buffer, caption: `✅ ${def.name}` });
			}
			return m.reply({ document: buffer, mimetype: type || 'application/octet-stream', fileName: `${def.name}`, caption: `✅ ${def.name}` });
		}
		if (result.kind === 'media') return m.reply(`✅ ${def.name}\n${result.mediaUrl || ''}`);
		const text = resultText(result);
		return m.reply(result.ok === false ? `⚠️ ${def.name}:\n${text}` : `✅ *${def.name}*\n\n${text}`);
	} catch (e) {
		return m.reply(`⚠️ ${e.message}`);
	}
};

handler.help = ['api'];
handler.tags = ['tools'];
handler.command = /^(api|nezuko|ادوات)$/i;

export default handler;
