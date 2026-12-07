/**
 * aiDocuments.js — keyless document understanding & document authoring for the AI agent
 * ------------------------------------------------------------------------------------
 * READ:  extractDocumentText(buffer, { fileName, mimetype }) turns a PDF / DOCX / XLSX /
 *        PPTX / CSV / JSON / HTML / plain-text attachment into readable text.
 * WRITE: createDocument({ format, title, content, fileName }) builds a real file
 *        (PDF, DOCX, TXT, MD, CSV, JSON, HTML) that the bot can send on WhatsApp.
 *
 * Everything here uses Node built-ins plus `pdfkit` (already a dependency): no API key,
 * no external service, no system package.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const DEFAULT_EXTRACT_CHARS = 6000;
export const MAX_DOCUMENT_CHARS = 60000;

const TEXT_EXTENSIONS = new Set([
	'txt',
	'text',
	'log',
	'md',
	'markdown',
	'csv',
	'tsv',
	'json',
	'jsonl',
	'xml',
	'yml',
	'yaml',
	'toml',
	'ini',
	'env',
	'html',
	'htm',
	'rtf',
	'js',
	'mjs',
	'cjs',
	'ts',
	'tsx',
	'jsx',
	'py',
	'php',
	'java',
	'c',
	'h',
	'cpp',
	'cs',
	'go',
	'rs',
	'rb',
	'sql',
	'sh',
	'bash',
]);

const MIME_BY_FORMAT = {
	pdf: 'application/pdf',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	txt: 'text/plain',
	md: 'text/markdown',
	csv: 'text/csv',
	json: 'application/json',
	html: 'text/html',
};

const FORMAT_BY_MIME = {
	'application/pdf': 'pdf',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
	'application/msword': 'docx',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
	'text/csv': 'csv',
	'application/json': 'json',
	'text/html': 'html',
};

const FORMAT_ALIASES = {
	pdf: 'pdf',
	docx: 'docx',
	doc: 'docx',
	word: 'docx',
	txt: 'txt',
	text: 'txt',
	md: 'md',
	markdown: 'md',
	csv: 'csv',
	json: 'json',
	html: 'html',
	htm: 'html',
};

export function normalizeDocumentFormat(value, fallback = 'txt') {
	const key = String(value || '')
		.trim()
		.toLowerCase()
		.replace(/^\./, '');
	return FORMAT_ALIASES[key] || fallback;
}

export function documentMimetype(format) {
	return MIME_BY_FORMAT[normalizeDocumentFormat(format)] || 'application/octet-stream';
}

export function documentExtension(format) {
	const fmt = normalizeDocumentFormat(format);
	return fmt === 'md' ? 'md' : fmt;
}

export function sanitizeDocumentName(name, format) {
	const ext = documentExtension(format);
	const raw = String(name || '').trim() || 'document';
	const withoutExt = raw.replace(/\.[a-z0-9]{1,6}$/i, '');
	const safe = stripControlChars(withoutExt)
		.replace(/[\\/:*?"<>|]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 80);
	return `${safe || 'document'}.${ext}`;
}

/** Remove control characters without a control-character regex (keeps \n and \t). */
function stripControlChars(value) {
	const text = String(value == null ? '' : value);
	let out = '';
	for (const ch of text) {
		const code = ch.codePointAt(0);
		if (code === 9 || code === 10) out += ch;
		else if (code < 32 || code === 127) continue;
		else out += ch;
	}
	return out;
}

function countControlChars(text) {
	let count = 0;
	for (const ch of String(text || '')) {
		const code = ch.codePointAt(0);
		if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) count++;
	}
	return count;
}

export function hasRtlText(text) {
	return /[\u0591-\u07FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(String(text || ''));
}

/* ------------------------------------------------------------------ *
 * ZIP (DOCX / XLSX / PPTX) — minimal reader and store-only writer
 * ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
	const table = new Int32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c;
	}
	return table;
})();

function crc32(buf) {
	let crc = -1;
	for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
	return (crc ^ -1) >>> 0;
}

function buildZipStore(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, 'utf8');
		const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
		const crc = crc32(data);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);

		locals.push(local, nameBuf, data);
		centrals.push(central, nameBuf);
		offset += local.length + nameBuf.length + data.length;
	}

	const centralBuf = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralBuf.length, 12);
	end.writeUInt32LE(offset, 16);

	return Buffer.concat([...locals, centralBuf, end]);
}

/** Build an uncompressed (stored) ZIP archive from [{ name, data }] entries. */
export function buildZipArchive(entries) {
	return buildZipStore(entries);
}

function readZipDirectory(buf) {
	let eocd = -1;
	const floor = Math.max(0, buf.length - 66000);
	for (let i = buf.length - 22; i >= floor; i--) {
		if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error('not a zip archive');
	const count = buf.readUInt16LE(eocd + 10);
	let off = buf.readUInt32LE(eocd + 16);
	const entries = new Map();
	for (let i = 0; i < count && off + 46 <= buf.length; i++) {
		if (buf.readUInt32LE(off) !== 0x02014b50) break;
		const method = buf.readUInt16LE(off + 10);
		const compSize = buf.readUInt32LE(off + 20);
		const nameLen = buf.readUInt16LE(off + 28);
		const extraLen = buf.readUInt16LE(off + 30);
		const commentLen = buf.readUInt16LE(off + 32);
		const localOffset = buf.readUInt32LE(off + 42);
		const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
		entries.set(name, { method, compSize, localOffset });
		off += 46 + nameLen + extraLen + commentLen;
	}
	return entries;
}

function readZipEntry(buf, entry) {
	if (!entry) return null;
	const local = entry.localOffset;
	if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) return null;
	const nameLen = buf.readUInt16LE(local + 26);
	const extraLen = buf.readUInt16LE(local + 28);
	const start = local + 30 + nameLen + extraLen;
	const raw = buf.subarray(start, start + entry.compSize);
	if (entry.method === 0) return Buffer.from(raw);
	if (entry.method === 8) return zlib.inflateRawSync(raw);
	return null;
}

function readZipText(buf, name) {
	const entries = readZipDirectory(buf);
	const entry =
		entries.get(name) ||
		[...entries.entries()].find(([key]) => key.toLowerCase() === String(name).toLowerCase())?.[1];
	const data = readZipEntry(buf, entry);
	return data ? data.toString('utf8') : '';
}

function decodeXmlEntities(text) {
	return String(text || '')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
		.replace(/&amp;/g, '&');
}

function stripXmlTags(xml) {
	return decodeXmlEntities(String(xml || '').replace(/<[^>]+>/g, ''));
}

/* ------------------------------------------------------------------ *
 * Readers
 * ------------------------------------------------------------------ */

function decodeTextBuffer(buffer) {
	const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
	const controls = countControlChars(text);
	if (text.length && controls / text.length > 0.02) return null;
	return text;
}

function decodePdfString(raw) {
	let out = '';
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (ch !== '\\') {
			out += ch;
			continue;
		}
		const next = raw[++i];
		if (next === undefined) break;
		if (next === 'n') out += '\n';
		else if (next === 'r') out += '\r';
		else if (next === 't') out += '\t';
		else if (next === 'b') out += '\b';
		else if (next === 'f') out += '\f';
		else if (next === '\\' || next === '(' || next === ')' || next === '/') out += next;
		else if (/[0-7]/.test(next)) {
			let oct = next;
			while (oct.length < 3 && /[0-7]/.test(raw[i + 1] || '')) oct += raw[++i];
			out += String.fromCharCode(parseInt(oct, 8));
		} else if (next === '\n') {
			/* line continuation */
		} else out += next;
	}
	return out;
}

function inflatePdfStream(chunk) {
	const attempts = [() => zlib.inflateSync(chunk), () => zlib.inflateRawSync(chunk)];
	for (const attempt of attempts) {
		try {
			const out = attempt();
			if (out && out.length) return out;
		} catch {
			/* try the next strategy */
		}
	}
	return null;
}

function pdfStreamDecoded(body) {
	const start = String(body || '').indexOf('stream');
	if (start < 0) return null;
	let dataStart = start + 'stream'.length;
	if (body[dataStart] === '\r') dataStart++;
	if (body[dataStart] === '\n') dataStart++;
	const end = body.indexOf('endstream', dataStart);
	if (end < 0) return null;
	const chunk = Buffer.from(body.slice(dataStart, end), 'latin1');
	const inflated = inflatePdfStream(chunk);
	return (inflated || chunk).toString('latin1');
}

function parseToUnicodeCMap(cmapText) {
	const map = new Map();
	const utf16 = (hex) => {
		let out = '';
		const padded = hex.length % 4 ? hex.padStart(Math.ceil(hex.length / 4) * 4, '0') : hex;
		for (let i = 0; i < padded.length; i += 4) out += String.fromCharCode(parseInt(padded.slice(i, i + 4), 16));
		return out;
	};
	let codeBytes = 1;
	const space = /begincodespacerange\s*<([0-9a-fA-F]+)>/.exec(cmapText);
	if (space) codeBytes = Math.max(1, Math.ceil(space[1].length / 2));

	for (const block of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
		for (const pair of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
			map.set(parseInt(pair[1], 16), utf16(pair[2]));
		}
	}
	for (const block of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
		const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g;
		for (const range of block[1].matchAll(rangeRe)) {
			const lo = parseInt(range[1], 16);
			const hi = parseInt(range[2], 16);
			if (hi < lo) continue;
			if (range[3]) {
				const base = parseInt(range[3], 16);
				for (let code = lo; code <= hi && code - lo < 4096; code++) map.set(code, String.fromCharCode(base + (code - lo)));
			} else if (range[4]) {
				const values = [...range[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((v) => utf16(v[1]));
				for (let code = lo, i = 0; code <= hi && i < values.length; code++, i++) map.set(code, values[i]);
			}
		}
	}
	return { map, codeBytes };
}

/* Glyph names used by PDFs that carry a /Differences encoding and no ToUnicode
 * map (very common in older generators). Covers Latin, punctuation and Arabic. */
const GLYPH_NAMES = {
	space: ' ',
	exclam: '!',
	quotedbl: '"',
	numberSign: '#',
	numbersign: '#',
	dollar: '$',
	percent: '%',
	ampersand: '&',
	quotesingle: "'",
	quoteright: '’',
	quoteleft: '‘',
	parenleft: '(',
	parenright: ')',
	asterisk: '*',
	plus: '+',
	comma: ',',
	hyphen: '-',
	period: '.',
	slash: '/',
	colon: ':',
	semicolon: ';',
	less: '<',
	equal: '=',
	greater: '>',
	question: '?',
	at: '@',
	bracketleft: '[',
	backslash: '\\',
	bracketright: ']',
	asciicircum: '^',
	underscore: '_',
	grave: '`',
	braceleft: '{',
	bar: '|',
	braceright: '}',
	asciitilde: '~',
	quotedblleft: '“',
	quotedblright: '”',
	bullet: '•',
	endash: '–',
	emdash: '—',
	ellipsis: '…',
	nbspace: ' ',
	periodcentered: '·',
	middot: '·',
	section: '§',
	paragraph: '¶',
	degree: '°',
	copyright: '©',
	registered: '®',
	trademark: '™',
	minus: '−',
	fi: 'fi',
	fl: 'fl',
	ff: 'ff',
	ffi: 'ffi',
	ffl: 'ffl',
	alef: 'ا',
	alefhamzaabove: 'أ',
	alefhamzabelow: 'إ',
	alefmaksura: 'ى',
	beh: 'ب',
	teh: 'ت',
	tehmarbuta: 'ة',
	theh: 'ث',
	jeem: 'ج',
	hah: 'ح',
	khah: 'خ',
	dal: 'د',
	thal: 'ذ',
	reh: 'ر',
	zain: 'ز',
	seen: 'س',
	sheen: 'ش',
	sad: 'ص',
	dad: 'ض',
	tah: 'ط',
	zah: 'ظ',
	ain: 'ع',
	ghain: 'غ',
	feh: 'ف',
	qaf: 'ق',
	kaf: 'ك',
	lam: 'ل',
	meem: 'م',
	noon: 'ن',
	heh: 'ه',
	waw: 'و',
	yeh: 'ي',
	hamza: 'ء',
	lamalef: 'لا',
	arabiccomma: '،',
	arabicsemicolon: '؛',
	arabicquestionmark: '؟',
};

const DIGIT_NAMES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
DIGIT_NAMES.forEach((name, index) => {
	GLYPH_NAMES[name] = String(index);
});

const WINANSI_HIGH = {
	0x80: '€',
	0x82: '‚',
	0x83: 'ƒ',
	0x84: '„',
	0x85: '…',
	0x86: '†',
	0x87: '‡',
	0x88: 'ˆ',
	0x89: '‰',
	0x8a: 'Š',
	0x8b: '‹',
	0x8c: 'Œ',
	0x8e: 'Ž',
	0x91: '‘',
	0x92: '’',
	0x93: '“',
	0x94: '”',
	0x95: '•',
	0x96: '–',
	0x97: '—',
	0x98: '˜',
	0x99: '™',
	0x9a: 'š',
	0x9b: '›',
	0x9c: 'œ',
	0x9e: 'ž',
	0x9f: 'Ÿ',
};

function glyphNameToChar(name) {
	const clean = String(name || '').replace(/^\/+/, '');
	if (Object.prototype.hasOwnProperty.call(GLYPH_NAMES, clean)) return GLYPH_NAMES[clean];
	if (/^[A-Za-z]$/.test(clean)) return clean;
	if (/^uni[0-9A-Fa-f]{4}$/.test(clean)) return String.fromCharCode(parseInt(clean.slice(3), 16));
	if (/^u[0-9A-Fa-f]{4,6}$/.test(clean)) return String.fromCodePoint(parseInt(clean.slice(1), 16));
	return '';
}

/** Build a code → character map from /Encoding, including /Differences arrays. */
function pdfEncodingMap(fontBody, objects) {
	const body = String(fontBody || '');
	const encMatch = /\/Encoding\s*(\d+\s+0\s+R|<<[\s\S]*?>>)/.exec(body);
	let encBody = '';
	if (encMatch) {
		encBody = encMatch[1].includes('R') ? objects.get(Number(encMatch[1].trim().split(/\s+/)[0])) || '' : encMatch[1];
	}
	const baseMatch = /\/BaseEncoding\s*\/([A-Za-z0-9]+)/.exec(encBody || body);
	const base = baseMatch ? String(baseMatch[1]).toLowerCase() : '';
	const map = new Map();
	if (base.includes('winansi') || !base) {
		for (const [code, char] of Object.entries(WINANSI_HIGH)) map.set(Number(code), char);
	}
	const differences = /\/Differences\s*\[([\s\S]*?)\]/.exec(encBody);
	if (differences) {
		let code = 0;
		for (const token of differences[1].match(/\d+|\/[A-Za-z0-9#_.+-]+/g) || []) {
			if (token.startsWith('/')) {
				const char = glyphNameToChar(token);
				if (char) map.set(code, char);
				code += 1;
			} else {
				code = Number(token);
			}
		}
	}
	return map.size ? map : null;
}

function buildPdfFontResolver(latin) {
	const objects = new Map();
	for (const m of latin.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g)) objects.set(Number(m[1]), m[2]);

	const resourceNames = new Map();
	const addFontRefs = (dictBody) => {
		for (const ref of String(dictBody || '').matchAll(/\/([A-Za-z0-9#_.+-]+)\s+(\d+)\s+0\s+R/g)) {
			if (!resourceNames.has(ref[1])) resourceNames.set(ref[1], Number(ref[2]));
		}
	};
	for (const fontDict of latin.matchAll(/\/Font\s*<<([\s\S]*?)>>/g)) addFontRefs(fontDict[1]);
	// The resource dictionary itself is usually an indirect object: <</Font 10 0 R>>
	for (const fontDict of latin.matchAll(/\/Font\s+(\d+)\s+0\s+R/g)) addFontRefs(objects.get(Number(fontDict[1])));

	const cache = new Map();
	return (name) => {
		const objNum = resourceNames.get(name);
		if (!objNum) return null;
		if (cache.has(objNum)) return cache.get(objNum);
		let decoded = null;
		const body = objects.get(objNum) || '';
		const toUnicode = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
		if (toUnicode) {
			const cmap = pdfStreamDecoded(objects.get(Number(toUnicode[1])) || '');
			if (cmap) {
				const parsed = parseToUnicodeCMap(cmap);
				if (parsed.map.size) decoded = parsed;
			}
		}
		if (!decoded) {
			const encodingMap = pdfEncodingMap(body, objects);
			if (encodingMap) decoded = { map: encodingMap, codeBytes: 1 };
		}
		cache.set(objNum, decoded);
		return decoded;
	};
}

const RTL_CHAR_RE = /[\u0590-\u05ff\u0600-\u06ff\u0700-\u074f\u0750-\u077f\u08a0-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;
const LTR_RUN_CHAR_RE = /[A-Za-z0-9\u00c0-\u024f\u0660-\u0669]/;

/**
 * PDF text is written in visual order, so a pure Arabic line comes out reversed
 * ("ريرقت" instead of "تقرير"). Reverse the line back, then put Latin words and
 * numbers the right way round again so "42500 جنيه" keeps its digits.
 */
function reorderRtlLine(line) {
	if (!RTL_CHAR_RE.test(line)) return line;
	const chars = [...line].reverse();
	let out = '';
	let run = '';
	const flush = () => {
		if (!run) return;
		out += [...run].reverse().join('');
		run = '';
	};
	for (const char of chars) {
		if (LTR_RUN_CHAR_RE.test(char)) run += char;
		else {
			flush();
			out += char;
		}
	}
	flush();
	return out;
}

function decodePdfBytes(bytes, font) {
	if (!font?.map?.size) {
		let out = '';
		for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
		return out;
	}
	const step = font.codeBytes || 1;
	let out = '';
	for (let i = 0; i + step <= bytes.length; i += step) {
		let code = 0;
		for (let b = 0; b < step; b++) code = (code << 8) | bytes[i + b];
		out += font.map.get(code) ?? '';
	}
	return out;
}

function hexToBytes(hex) {
	const clean = String(hex).replace(/[^0-9a-fA-F]/g, '');
	const buf = Buffer.alloc(Math.floor(clean.length / 2));
	for (let i = 0; i < buf.length; i++) buf[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
	return buf;
}

function pdfTextFromContent(content, resolveFont) {
	const lines = [];
	let current = '';
	let font = null;
	const flush = () => {
		const clean = current.replace(/\s+/g, ' ').trim();
		if (clean) lines.push(reorderRtlLine(clean));
		current = '';
	};
	const tokenRe =
		/\/([A-Za-z0-9#_.+-]+)\s+[-\d.]+\s+Tf|\((?:\\.|[^\\()])*\)\s*Tj|\[([\s\S]*?)\]\s*TJ|<([0-9a-fA-F\s]+)>\s*Tj|'|T\*|Td|TD|ET|BT/g;
	let match;
	while ((match = tokenRe.exec(content))) {
		const token = match[0];
		if (match[1]) {
			font = resolveFont ? resolveFont(match[1]) : null;
			continue;
		}
		if (match[2] !== undefined) {
			const inner = match[2];
			const partRe = /\((?:\\.|[^\\()])*\)|<([0-9a-fA-F\s]+)>/g;
			let part;
			while ((part = partRe.exec(inner))) {
				if (part[1]) current += decodePdfBytes(hexToBytes(part[1]), font);
				else current += decodePdfBytes(Buffer.from(decodePdfString(part[0].slice(1, -1)), 'latin1'), font);
			}
			continue;
		}
		if (match[3] !== undefined) {
			current += decodePdfBytes(hexToBytes(match[3]), font);
			continue;
		}
		if (/^\(/.test(token)) {
			current += decodePdfBytes(Buffer.from(decodePdfString(token.slice(1, token.lastIndexOf(')'))), 'latin1'), font);
			continue;
		}
		flush();
	}
	flush();
	return lines.join('\n');
}

function extractPdfText(buffer) {
	const latin = buffer.toString('latin1');
	if (!latin.includes('%PDF-')) return '';
	const resolveFont = buildPdfFontResolver(latin);
	const blocks = [];
	const streamRe = /stream\r?\n/g;
	let match;
	while ((match = streamRe.exec(latin))) {
		const start = match.index + match[0].length;
		const end = latin.indexOf('endstream', start);
		if (end < 0) break;
		const chunk = buffer.subarray(start, end);
		streamRe.lastIndex = end;
		const inflated = inflatePdfStream(chunk);
		const content = inflated ? inflated.toString('latin1') : null;
		if (content && /(?:Tj|TJ)/.test(content)) {
			const text = pdfTextFromContent(content, resolveFont);
			if (text.trim()) blocks.push(text);
		}
	}
	return blocks
		.join('\n\n')
		.split('\u0000')
		.join('')
		.trim();
}

function extractDocxText(buffer) {
	const doc = readZipText(buffer, 'word/document.xml');
	if (!doc) return '';
	const withBreaks = doc
		.replace(/<w:tab\/>/g, '\t')
		.replace(/<w:br[^>]*\/>/g, '\n')
		.replace(/<\/w:p>/g, '\n\n')
		.replace(/<\/w:tr>/g, '\n')
		.replace(/<\/w:tc>/g, ' | ');
	return stripXmlTags(withBreaks)
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function extractPptxText(buffer) {
	const entries = readZipDirectory(buffer);
	const slideNames = [...entries.keys()]
		.filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
		.sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
	const out = [];
	slideNames.forEach((name, index) => {
		const xml = readZipEntry(buffer, entries.get(name))?.toString('utf8') || '';
		const text = stripXmlTags(xml.replace(/<\/a:p>/g, '\n')).trim();
		if (text) out.push(`— شريحة ${index + 1} —\n${text}`);
	});
	return out.join('\n\n');
}

function extractXlsxText(buffer) {
	const entries = readZipDirectory(buffer);
	const sharedXml = readZipText(buffer, 'xl/sharedStrings.xml');
	const shared = [...String(sharedXml).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
		stripXmlTags(m[1].replace(/<\/t>/g, '')).trim()
	);
	const sheetNames = [...entries.keys()]
		.filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
		.sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
	const out = [];
	sheetNames.slice(0, 3).forEach((name, index) => {
		const xml = readZipEntry(buffer, entries.get(name))?.toString('utf8') || '';
		const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((row) =>
			[...row[1].matchAll(/<c[^>]*?(?:t="(\w+)")?[^>]*>([\s\S]*?)<\/c>/g)]
				.map((cell) => {
					const type = cell[1];
					const value = /<v>([\s\S]*?)<\/v>/.exec(cell[2])?.[1] ?? stripXmlTags(cell[2]);
					if (!value) return '';
					if (type === 's') return shared[Number(value)] ?? '';
					return decodeXmlEntities(value);
				})
				.join(' | ')
		);
		const body = rows.filter(Boolean).join('\n');
		if (body) out.push(`— ورقة ${index + 1} —\n${body}`);
	});
	return out.join('\n\n');
}

/**
 * Extract readable text from a document buffer.
 * @returns {{ format: string, text: string, chars: number, truncated: boolean, supported: boolean }}
 */
export function extractDocumentText(buffer, { fileName = '', mimetype = '', maxChars = DEFAULT_EXTRACT_CHARS } = {}) {
	const empty = { format: 'unknown', text: '', chars: 0, truncated: false, supported: false };
	if (!Buffer.isBuffer(buffer) || !buffer.length) return empty;
	if (buffer.length > MAX_DOCUMENT_BYTES) return { ...empty, format: 'too-large' };

	const ext = String(fileName || '').split('.').pop().toLowerCase();
	const extFormat = FORMAT_BY_MIME[String(mimetype || '').toLowerCase()] || (TEXT_EXTENSIONS.has(ext) ? ext : '');
	let format = extFormat;
	if (!format) {
		if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') format = 'pdf';
		else if (buffer[0] === 0x50 && buffer[1] === 0x4b) format = ext === 'xlsx' ? 'xlsx' : ext === 'pptx' ? 'pptx' : 'docx';
		else format = 'txt';
	}

	let text = '';
	try {
		if (format === 'pdf') text = extractPdfText(buffer);
		else if (format === 'docx' || ext === 'docx') text = extractDocxText(buffer);
		else if (format === 'xlsx' || ext === 'xlsx') text = extractXlsxText(buffer);
		else if (format === 'pptx' || ext === 'pptx') text = extractPptxText(buffer);
		else if (format === 'html' || format === 'htm') {
			text = stripXmlTags(
				String(decodeTextBuffer(buffer) || '')
					.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
					.replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
			);
		} else {
			text = decodeTextBuffer(buffer);
			if (text === null) return { ...empty, format };
		}
	} catch (err) {
		return { ...empty, format, error: err?.message || String(err) };
	}

	const clean = String(text || '')
		.replace(/\r\n?/g, '\n')
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

	if (!clean) {
		return {
			format,
			text: '',
			chars: 0,
			truncated: false,
			supported: false,
			note:
				format === 'pdf'
					? 'الملف PDF بدون طبقة نص (غالباً صورة ممسوحة) — لا يمكن قراءته كنص.'
					: 'الملف لا يحتوي نصاً قابلاً للقراءة.',
		};
	}

	const limit = Math.max(500, Math.min(Number(maxChars) || DEFAULT_EXTRACT_CHARS, MAX_DOCUMENT_CHARS));
	const truncated = clean.length > limit;
	return {
		format,
		text: truncated ? `${clean.slice(0, limit)}\n… (تم اقتطاع باقي النص)` : clean,
		chars: clean.length,
		truncated,
		supported: true,
	};
}

/* ------------------------------------------------------------------ *
 * Writers
 * ------------------------------------------------------------------ */

function escapeXml(value) {
	return stripControlChars(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

function escapeHtml(value) {
	return escapeXml(value).replace(/\n/g, '<br/>');
}

/**
 * Split markdown-ish content into a small set of block types so PDF, DOCX and HTML
 * all render headings, bullets, numbering and code blocks consistently.
 */
export function parseDocumentBlocks(content) {
	const blocks = [];
	let codeBuffer = null;
	for (const rawLine of String(content || '').replace(/\r\n?/g, '\n').split('\n')) {
		const line = rawLine.replace(/\t/g, '    ');
		if (/^```/.test(line.trim())) {
			if (codeBuffer) {
				blocks.push({ type: 'code', text: codeBuffer.join('\n') });
				codeBuffer = null;
			} else {
				codeBuffer = [];
			}
			continue;
		}
		if (codeBuffer) {
			codeBuffer.push(rawLine);
			continue;
		}
		const trimmed = line.trim();
		if (!trimmed) {
			blocks.push({ type: 'space' });
			continue;
		}
		const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
		if (heading) {
			blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() });
			continue;
		}
		const bullet = /^[-*+•]\s+(.*)$/.exec(trimmed);
		if (bullet) {
			blocks.push({ type: 'bullet', text: bullet[1].trim() });
			continue;
		}
		const numbered = /^(\d+)[.)-]\s+(.*)$/.exec(trimmed);
		if (numbered) {
			blocks.push({ type: 'numbered', marker: `${numbered[1]}.`, text: numbered[2].trim() });
			continue;
		}
		if (/^>\s?/.test(trimmed)) {
			blocks.push({ type: 'quote', text: trimmed.replace(/^>\s?/, '') });
			continue;
		}
		blocks.push({ type: 'paragraph', text: trimmed });
	}
	if (codeBuffer) blocks.push({ type: 'code', text: codeBuffer.join('\n') });
	return blocks;
}

function inlinePlain(text) {
	return String(text || '')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
		.replace(/__([^_]+)__/g, '$1')
		.replace(/`([^`]+)`/g, '$1');
}

async function createPdf(bufferParts, { title, content }) {
	const PDFDocument = (await import('pdfkit')).default;
	const doc = new PDFDocument({
		size: 'A4',
		margin: 56,
		bufferPages: false,
		info: { Title: String(title || 'Document'), Creator: 'Elaina AI Agent' },
	});

	const chunks = [];
	const done = new Promise((resolve, reject) => {
		doc.on('data', (chunk) => chunks.push(chunk));
		doc.on('end', () => resolve(Buffer.concat(chunks)));
		doc.on('error', reject);
	});

	if (title) {
		doc.font('Helvetica-Bold').fontSize(20).fillColor('#0f172a').text(String(title), { align: 'left' });
		doc.moveDown(0.4);
		doc
			.moveTo(doc.page.margins.left, doc.y)
			.lineTo(doc.page.width - doc.page.margins.right, doc.y)
			.strokeColor('#cbd5e1')
			.lineWidth(1)
			.stroke();
		doc.moveDown(0.8);
	}

	for (const block of parseDocumentBlocks(content)) {
		switch (block.type) {
			case 'heading':
				doc
					.moveDown(0.3)
					.font('Helvetica-Bold')
					.fontSize(block.level <= 2 ? 15 : 13)
					.fillColor('#0f172a')
					.text(inlinePlain(block.text));
				doc.moveDown(0.3);
				break;
			case 'bullet':
				doc
					.font('Helvetica')
					.fontSize(11)
					.fillColor('#1f2937')
					.text(`•  ${inlinePlain(block.text)}`, { indent: 12 });
				break;
			case 'numbered':
				doc
					.font('Helvetica')
					.fontSize(11)
					.fillColor('#1f2937')
					.text(`${block.marker}  ${inlinePlain(block.text)}`, { indent: 12 });
				break;
			case 'quote':
				doc
					.font('Helvetica-Oblique')
					.fontSize(11)
					.fillColor('#475569')
					.text(inlinePlain(block.text), { indent: 16 });
				break;
			case 'code':
				doc
					.moveDown(0.2)
					.font('Courier')
					.fontSize(9.5)
					.fillColor('#0f172a')
					.text(block.text, { indent: 10, lineGap: 1.5 });
				doc.moveDown(0.4);
				break;
			case 'space':
				doc.moveDown(0.5);
				break;
			default:
				doc
					.font('Helvetica')
					.fontSize(11)
					.fillColor('#1f2937')
					.text(inlinePlain(block.text), { align: 'left', lineGap: 2 });
				doc.moveDown(0.2);
		}
	}

	doc.end();
	bufferParts.push(await done);
}

function docxParagraph(text, { bold = false, size = 22, mono = false, indentLevel = 0 } = {}) {
	const runProps = [
		bold ? '<w:b/>' : '',
		`<w:sz w:val="${size}"/>`,
		mono ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : '',
	].join('');
	const pProps = [
		indentLevel ? `<w:ind w:left="${indentLevel * 360}"/>` : '',
		mono ? '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>' : '',
	].join('');
	return `<w:p><w:pPr>${pProps}</w:pPr><w:r><w:rPr>${runProps}</w:rPr><w:t xml:space="preserve">${escapeXml(
		text
	)}</w:t></w:r></w:p>`;
}

function createDocx({ title, content }) {
	const paragraphs = [];
	if (title) paragraphs.push(docxParagraph(String(title), { bold: true, size: 36 }));
	for (const block of parseDocumentBlocks(content)) {
		switch (block.type) {
			case 'heading':
				paragraphs.push(docxParagraph(inlinePlain(block.text), { bold: true, size: block.level <= 2 ? 30 : 26 }));
				break;
			case 'bullet':
				paragraphs.push(docxParagraph(`• ${inlinePlain(block.text)}`, { indentLevel: 0.5 }));
				break;
			case 'numbered':
				paragraphs.push(docxParagraph(`${block.marker} ${inlinePlain(block.text)}`, { indentLevel: 0.5 }));
				break;
			case 'quote':
				paragraphs.push(docxParagraph(inlinePlain(block.text), { indentLevel: 1 }));
				break;
			case 'code':
				paragraphs.push(
					...String(block.text)
						.split('\n')
						.map((line) => docxParagraph(line, { size: 20, mono: true, indentLevel: 0.5 }))
				);
				break;
			case 'space':
				paragraphs.push('<w:p/>');
				break;
			default:
				paragraphs.push(docxParagraph(inlinePlain(block.text)));
		}
	}

	const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join(
		''
	)}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body></w:document>`;

	const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;

	const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;

	return buildZipStore([
		{ name: '[Content_Types].xml', data: contentTypes },
		{ name: '_rels/.rels', data: rels },
		{ name: 'word/document.xml', data: documentXml },
	]);
}

function createHtml({ title, content }) {
	const body = parseDocumentBlocks(content)
		.map((block) => {
			if (block.type === 'heading') {
				const level = Math.min(4, Math.max(1, block.level));
				return `<h${level}>${escapeHtml(inlinePlain(block.text))}</h${level}>`;
			}
			if (block.type === 'bullet') return `<li>${escapeHtml(inlinePlain(block.text))}</li>`;
			if (block.type === 'numbered') return `<li>${escapeHtml(block.marker)} ${escapeHtml(inlinePlain(block.text))}</li>`;
			if (block.type === 'quote') return `<blockquote>${escapeHtml(inlinePlain(block.text))}</blockquote>`;
			if (block.type === 'code') return `<pre><code>${escapeHtml(block.text)}</code></pre>`;
			if (block.type === 'space') return '';
			return `<p>${escapeHtml(inlinePlain(block.text))}</p>`;
		})
		.join('\n');
	return `<!DOCTYPE html>
<html lang="ar" dir="auto"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>${escapeXml(
		title || 'Document'
	)}</title>
<style>body{font-family:system-ui,"Segoe UI",Tahoma,sans-serif;max-width:820px;margin:40px auto;padding:0 18px;line-height:1.75;color:#111827}h1,h2,h3{color:#0f172a}pre{background:#f1f5f9;padding:12px;border-radius:8px;overflow:auto}blockquote{border-inline-start:4px solid #cbd5e1;margin:0;padding:0 14px;color:#475569}</style>
</head><body>
${body}
</body></html>`;
}

/**
 * Build a real document file the bot can send.
 * Arabic text is written with `docx` formatting; the PDF path uses pdfkit's built-in
 * Latin fonts, so a request for a PDF with Arabic content is automatically produced
 * as a Word document instead (reported back as `format`).
 */
export async function createDocument({ format = 'pdf', title = '', content = '', fileName = '' } = {}) {
	const text = String(content || '').trim();
	if (!text) throw new Error('Document content is empty.');
	if (text.length > MAX_DOCUMENT_CHARS) {
		throw new Error(`Document content is too long (${text.length} > ${MAX_DOCUMENT_CHARS} characters).`);
	}

	let targetFormat = normalizeDocumentFormat(format, 'pdf');
	let switchedFrom = '';
	if (targetFormat === 'pdf' && hasRtlText(text)) {
		targetFormat = 'docx';
		switchedFrom = 'pdf';
	}

	const safeTitle = String(title || '').trim().slice(0, 120);
	const bufferParts = [];

	if (targetFormat === 'pdf') {
		await createPdf(bufferParts, { title: safeTitle, content: text });
	} else if (targetFormat === 'docx') {
		bufferParts.push(createDocx({ title: safeTitle, content: text }));
	} else if (targetFormat === 'html') {
		bufferParts.push(Buffer.from(createHtml({ title: safeTitle, content: text }), 'utf8'));
	} else {
		const plain =
			targetFormat === 'txt' ? parseDocumentBlocks(text).length ? plainTextFromBlocks(text) : text : text;
		bufferParts.push(Buffer.from(`${safeTitle ? `${safeTitle}\n\n` : ''}${plain}`.trim() + '\n', 'utf8'));
	}

	const buffer = Buffer.concat(bufferParts);
	const name = sanitizeDocumentName(fileName || safeTitle || `document-${Date.now()}`, targetFormat);
	return {
		buffer,
		format: targetFormat,
		mimetype: documentMimetype(targetFormat),
		fileName: name,
		bytes: buffer.length,
		switchedFrom,
	};
}

function plainTextFromBlocks(content) {
	return parseDocumentBlocks(content)
		.map((block) => {
			if (block.type === 'heading') return `\n${inlinePlain(block.text)}\n${'='.repeat(Math.min(40, inlinePlain(block.text).length))}`;
			if (block.type === 'bullet') return `- ${inlinePlain(block.text)}`;
			if (block.type === 'numbered') return `${block.marker} ${inlinePlain(block.text)}`;
			if (block.type === 'quote') return `> ${inlinePlain(block.text)}`;
			if (block.type === 'code') return block.text;
			if (block.type === 'space') return '';
			return inlinePlain(block.text);
		})
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/**
 * One-line summary of a created document, for the agent's tool result.
 */
export function describeCreatedDocument(doc) {
	const kb = Math.max(1, Math.round((doc.bytes || 0) / 1024));
	const switchNote = doc.switchedFrom ? ` (${doc.switchedFrom} → ${doc.format}: الخط العربي غير مدعوم في PDF)` : '';
	return `${doc.fileName} — ${doc.format.toUpperCase()}, ${kb}KB${switchNote}`;
}

export function readDocumentFile(filePath) {
	const full = path.resolve(String(filePath || ''));
	if (!fs.existsSync(full)) return null;
	const buffer = fs.readFileSync(full);
	return extractDocumentText(buffer, { fileName: path.basename(full) });
}
