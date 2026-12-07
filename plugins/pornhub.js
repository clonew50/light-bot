//Credits DanielDiod + Yono - merged by Rem - reworked flow/downloads
import axios from 'axios';
import * as cheerio from 'cheerio';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

import { getFfmpegPath } from '../lib/ffmpeg.js';
import { normalizeDigits } from '../lib/imageSearch.js';

const execFileAsync = promisify(execFile);
const TMP_DIR = path.join(process.cwd(), 'data/tmp');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_BYTES = 96 * 1024 * 1024;
const SESSION_TTL_MS = 3 * 60 * 1000;
const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];

const PH_HEADERS = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.5',
    'Referer': 'https://www.pornhub.com/',
};

function ensureTmp() {
    try {
        if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });
        return TMP_DIR;
    } catch { return '/tmp'; }
}

function cleanErr(err) {
    if (!err) return 'خطأ غير معروف';
    const raw = err?.stderr || err?.message || err?.error || err?.json?.message || (typeof err === 'string' ? err : '');
    if (raw) return String(raw).replace(/\s+/g, ' ').slice(0, 220);
    try { return JSON.stringify(err).slice(0, 220); } catch { return String(err).slice(0, 220); }
}

function numEmoji(index) {
    return NUMBER_EMOJIS[index] || `${index + 1})`;
}

function clip(text, max = 70) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function humanSize(bytes) {
    const size = Number(bytes) || 0;
    if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
    if (size >= 1024) return `${(size / 1024).toFixed(0)} KB`;
    return `${size} B`;
}

function absorbCookies(headers, jar) {
    const raw = headers?.['set-cookie'];
    if (!raw) return;
    for (const cookie of Array.isArray(raw) ? raw : [raw]) {
        const pair = String(cookie || '').split(';')[0];
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
}

function cookieHeaderOf(jar) {
    return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
}

function headersWithCookies(cookieHeader) {
    return cookieHeader ? { ...PH_HEADERS, Cookie: cookieHeader } : { ...PH_HEADERS };
}

function formatDuration(value) {
    const seconds = Number(String(value ?? '').replace(/[^\d]/g, ''));
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const rest = seconds % 60;
    return hours
        ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
        : `${minutes}:${String(rest).padStart(2, '0')}`;
}

function qualityLabel(def) {
    const rawQuality = Array.isArray(def?.quality) ? '' : String(def?.quality ?? '').trim();
    if (/^\d{3,4}$/.test(rawQuality)) return `${rawQuality}p`;
    const height = Number(def?.height);
    if (Number.isFinite(height) && height > 0) {
        const shortSide = height > 2000 ? Math.round(height / 2) : height;
        return `${shortSide}p`;
    }
    return 'جودة أصلية';
}

function extractViewkey(url) {
    const q = String(url || '').match(/[?&]viewkey=([a-zA-Z0-9]+)/);
    if (q) return q[1];
    const p = String(url || '').match(/\/video\/([a-zA-Z0-9]+)/);
    if (p) return p[1];
    return null;
}

function isDirectMp4(link) {
    if (!link) return false;
    // The signed get_media token only redirects back to the homepage from a server,
    // so such links are useless for us: the HLS stream is remuxed instead.
    if (/\/video\/get_media/i.test(link)) return false;
    return /\.mp4(?:$|\?)/i.test(link);
}

async function scrapePornhub(url) {
    const viewkey = extractViewkey(url);
    if (!viewkey) throw new Error('لم أجد viewkey في الرابط، تأكد أنه رابط فيديو صحيح.');

    const jar = new Map();
    const canonicalUrl = `https://www.pornhub.com/view_video.php?viewkey=${viewkey}`;
    const response = await axios.get(canonicalUrl, {
        headers: PH_HEADERS,
        timeout: 25000,
        maxRedirects: 5,
        validateStatus: (status) => status >= 200 && status < 400,
    });
    absorbCookies(response.headers, jar);

    const $ = cheerio.load(response.data);
    const pageTitle = $('title').text().replace(/\s*[-–]\s*Pornhub(?:\.com)?\s*$/i, '').trim();
    const thumbnail = $('meta[property="og:image"]').attr('content') || $('meta[name="twitter:image"]').attr('content') || null;
    const uploader = $('.usernameBadgesWrapper a').first().text().trim() || $('.userInfo a').first().text().trim() || 'Unknown';

    let flashvars = null;
    $('script').each(function () {
        if (flashvars) return;
        const raw = $(this).html() || '';
        if (!raw.includes('mediaDefinitions')) return;
        const m = raw.match(/var\s+flashvars_\d+\s*=\s*(\{[\s\S]*?\})\s*;/);
        if (!m) return;
        try { flashvars = JSON.parse(m[1]); } catch {}
    });
    if (!flashvars) throw new Error('الفيديو غير متاح (خاص أو محجوب جغرافياً).');

    const title = clip(flashvars.video_title || pageTitle || 'Unknown Title', 120);
    const duration = formatDuration(flashvars.video_duration);
    const thumbnailUrl = thumbnail || flashvars.image_url || null;
    const mediaDefinitions = Array.isArray(flashvars.mediaDefinitions) ? flashvars.mediaDefinitions : [];
    const cookieHeader = cookieHeaderOf(jar);

    const hls = [];
    const mp4 = [];
    const seen = new Set();
    for (const def of mediaDefinitions) {
        const link = String(def?.videoUrl || '').trim();
        if (!link || seen.has(link)) continue;
        seen.add(link);
        const kind = String(def?.format || '').toLowerCase();
        if (kind === 'hls') hls.push({ type: 'HLS', quality: qualityLabel(def), link });
        else if (kind === 'mp4' && isDirectMp4(link)) mp4.push({ type: 'MP4', quality: qualityLabel(def), link });
    }

    const rank = (value) => Number(String(value).replace(/[^\d]/g, '')) || 0;
    hls.sort((a, b) => rank(b.quality) - rank(a.quality));
    mp4.sort((a, b) => rank(b.quality) - rank(a.quality));

    const formats = [];
    for (const item of hls) formats.push({ type: 'HLS', label: `HLS • ${item.quality}`, link: item.link, quality: item.quality });
    if (hls[0]) {
        formats.push({ type: 'REMUX', label: `MP4 • نسخة كاملة (${hls[0].quality})`, link: hls[0].link, quality: hls[0].quality });
    }
    for (const item of mp4) formats.push({ type: 'MP4', label: `MP4 • ${item.quality}`, link: item.link, quality: item.quality });
    if (thumbnailUrl) formats.push({ type: 'JPG', label: 'JPG • صورة مصغّرة', link: thumbnailUrl, quality: 'Thumbnail' });

    if (!formats.length) throw new Error('لم أجد أي صيغة قابلة للتحميل لهذا الفيديو.');

    return { title, uploader, duration, thumbnail: thumbnailUrl, cookieHeader, formats, sourceUrl: canonicalUrl };
}

async function searchPornhub(query) {
    const response = await axios.get(`https://www.pornhub.com/video/search?search=${encodeURIComponent(query)}`, {
        headers: PH_HEADERS,
        timeout: 20000,
        maxRedirects: 5,
    });
    const $ = cheerio.load(response.data);
    const result = [];
    $('ul#videoSearchResult > li.pcVideoListItem').each(function (a, b) {
        const _title = $(b).find('a').attr('title');
        const _duration = $(b).find('var.duration').text().trim();
        const _views = $(b).find('var.views').text().trim();
        const href = $(b).find('a').attr('href');
        if (_title && href) result.push({ title: _title, duration: _duration, views: _views, url: 'https://www.pornhub.com' + href });
    });
    return result.slice(0, 10);
}

async function downloadToFile(url, { cookieHeader, ext = 'mp4' } = {}) {
    const dir = ensureTmp();
    const file = path.join(dir, `ph_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`);
    const response = await axios.get(url, {
        responseType: 'stream',
        headers: headersWithCookies(cookieHeader),
        timeout: 120000,
        maxRedirects: 5,
        maxContentLength: MAX_BYTES,
        validateStatus: (status) => status >= 200 && status < 400,
    });

    const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
        response.data?.destroy?.();
        throw new Error('السيرفر رجّع صفحة بدل الملف (رابط منتهي أو محظور).');
    }

    const stream = response.data;
    let size = 0;
    await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(file);
        stream.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BYTES) {
                stream.destroy();
                ws.destroy();
                reject(new Error(`الملف أكبر من ${humanSize(MAX_BYTES)} (حد واتساب).`));
            }
        });
        stream.on('error', (err) => { ws.destroy(); reject(err); });
        ws.on('error', reject);
        ws.on('finish', resolve);
        stream.pipe(ws);
    });

    if (!size) {
        try { fs.unlinkSync(file); } catch {}
        throw new Error('الملف نزل فاضي، جرّب جودة أخرى.');
    }
    return { file, size };
}

async function fetchPlaylistText(url, cookieHeader) {
    const response = await axios.get(url, {
        headers: headersWithCookies(cookieHeader),
        timeout: 30000,
        maxRedirects: 5,
        responseType: 'text',
        maxContentLength: 8 * 1024 * 1024,
        validateStatus: (status) => status >= 200 && status < 400,
    });
    return String(response.data || '');
}

async function downloadSegment(url, cookieHeader, dir, name, runningTotal, byteRange) {
    const headers = headersWithCookies(cookieHeader);
    if (byteRange) headers.Range = `bytes=${byteRange.start}-${byteRange.start + byteRange.length - 1}`;
    const response = await axios.get(url, {
        responseType: 'stream',
        headers,
        timeout: 60000,
        maxRedirects: 5,
        maxContentLength: MAX_BYTES,
        validateStatus: (status) => status >= 200 && status < 400,
    });
    const file = path.join(dir, name);
    let size = 0;
    await new Promise((resolve, reject) => {
        const stream = response.data;
        const ws = fs.createWriteStream(file);
        stream.on('data', (chunk) => {
            size += chunk.length;
            if (runningTotal + size > MAX_BYTES) {
                stream.destroy();
                ws.destroy();
                reject(new Error(`الفيديو أكبر من ${humanSize(MAX_BYTES)}، اختر جودة أقل.`));
            }
        });
        stream.on('error', (err) => { ws.destroy(); reject(err); });
        ws.on('error', reject);
        ws.on('finish', resolve);
        stream.pipe(ws);
    });
    if (!size) throw new Error('نزل مقطع فاضي من البث، جرّب تاني.');
    return runningTotal + size;
}

function segmentExtension(name, fallback) {
    const clean = String(name || '').split('?')[0];
    const ext = (clean.match(/\.([a-z0-9]{2,5})$/i) || [])[1];
    return (ext || fallback).toLowerCase();
}

async function hlsToMp4(m3u8Url, cookieHeader) {
    const workDir = fs.mkdtempSync(path.join(ensureTmp(), 'ph-hls-'));
    const output = path.join(ensureTmp(), `ph_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`);

    try {
        // 1) Read the master playlist and resolve the real media playlist.
        let playlistUrl = m3u8Url;
        let playlist = await fetchPlaylistText(playlistUrl, cookieHeader);
        if (!playlist.includes('#EXTM3U')) throw new Error('ملف البث غير صالح (الرابط انتهت صلاحيته).');

        if (playlist.includes('#EXT-X-STREAM-INF')) {
            const variant = playlist.split(/\r?\n/).find((line) => line && !line.startsWith('#'));
            if (!variant) throw new Error('لم أجد مسار الفيديو داخل ملف البث.');
            playlistUrl = new URL(variant.trim(), playlistUrl).href;
            playlist = await fetchPlaylistText(playlistUrl, cookieHeader);
        }

        // 2) Download every segment locally so ffmpeg never touches the network.
        const lines = playlist.split(/\r?\n/);
        const rewritten = [];
        let total = 0;
        let counter = 0;
        // fMP4 playlists address pieces of one file with byte ranges; fetch those pieces
        // with a Range header and turn them into ordinary whole local files.
        let pendingRange = null;
        let rangeCursor = 0;
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) { rewritten.push(line); continue; }

            if (trimmed.startsWith('#EXT-X-BYTERANGE:')) {
                const [lengthText, offsetText] = trimmed.slice('#EXT-X-BYTERANGE:'.length).split('@');
                const length = Number(lengthText);
                if (Number.isFinite(length) && length > 0) {
                    const start = offsetText === undefined ? rangeCursor : Number(offsetText);
                    pendingRange = { start: Number.isFinite(start) ? start : rangeCursor, length };
                    rangeCursor = pendingRange.start + length;
                }
                continue;
            }

            if (trimmed.startsWith('#')) {
                const mapMatch = trimmed.match(/#EXT-X-MAP:URI="([^"]+)"/);
                if (!mapMatch) { rewritten.push(trimmed); continue; }
                const remote = mapMatch[1];
                const name = `init_${counter++}.${segmentExtension(remote, 'mp4')}`;
                const mapRange = trimmed.match(/BYTERANGE="(\d+)(?:@(\d+))?"/);
                const byteRange = mapRange ? { start: Number(mapRange[2] || 0), length: Number(mapRange[1]) } : null;
                total = await downloadSegment(new URL(remote, playlistUrl).href, cookieHeader, workDir, name, total, byteRange);
                rewritten.push(trimmed.replace(mapMatch[1], name).replace(/,?BYTERANGE="[^"]*"/, ''));
                continue;
            }

            const name = `seg_${String(counter++).padStart(5, '0')}.${segmentExtension(trimmed, 'ts')}`;
            total = await downloadSegment(new URL(trimmed, playlistUrl).href, cookieHeader, workDir, name, total, pendingRange);
            pendingRange = null;
            rewritten.push(name);
        }

        const localPlaylist = path.join(workDir, 'local.m3u8');
        fs.writeFileSync(localPlaylist, rewritten.join('\n'));

        // 3) Remux the downloaded segments into a single MP4.
        const args = [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-protocol_whitelist', 'file,crypto,data',
            '-allowed_extensions', 'ALL',
            '-i', localPlaylist,
            '-c', 'copy', '-movflags', 'faststart',
            '-f', 'mp4', output,
        ];
        try {
            await execFileAsync(getFfmpegPath() || 'ffmpeg', args, { timeout: 240000, maxBuffer: 4 * 1024 * 1024 });
        } catch (err) {
            throw new Error(`تعذّر تركيب الفيديو: ${cleanErr(err)}`);
        }

        if (!fs.existsSync(output) || fs.statSync(output).size === 0) throw new Error('ملف الفيديو الناتج فاضي، جرّب جودة أقل.');
        const size = fs.statSync(output).size;
        if (size > MAX_BYTES) throw new Error(`الفيديو أكبر من ${humanSize(MAX_BYTES)}، اختر جودة أقل.`);
        return { file: output, size };
    } catch (err) {
        try { if (fs.existsSync(output)) fs.unlinkSync(output); } catch {}
        throw err;
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
}

function buildFormatCaption(meta, formats) {
    const lines = [
        '╭───┈「 🎬 P O R N H U B 」┈───╮',
        '│',
        `│ 📌 ${clip(meta.title)}`,
        `│ 👤 ${clip(meta.uploader, 40)}`,
    ];
    if (meta.duration) lines.push(`│ ⏱️ ${meta.duration}`);
    lines.push('│', '╰───────────────────────────╯', '', '*اختر الصيغة بالرقم:*', '');
    formats.forEach((format, index) => lines.push(`${numEmoji(index)} ${format.label}`));
    lines.push('', '> ردّ بالرقم فقط • تنتهي القائمة بعد 3 دقائق');
    return lines.join('\n');
}

function buildSearchCaption(query, results) {
    const lines = [
        '╭───┈「 🔎 P O R N H U B 」┈───╮',
        '│',
        `│ 🔍 ${clip(query, 60)}`,
        '│',
        '╰───────────────────────────╯',
        '',
    ];
    results.forEach((item, index) => {
        lines.push(`${numEmoji(index)} *${clip(item.title, 80)}*`);
        const meta = [item.duration ? `⏱️ ${item.duration}` : '', item.views ? `👁️ ${item.views}` : ''].filter(Boolean).join(' • ');
        if (meta) lines.push(`   ${meta}`);
        lines.push('');
    });
    lines.push(`> ردّ برقم الفيديو (1-${results.length}) لتحميله • تنتهي القائمة بعد دقيقتين`);
    return lines.join('\n');
}

async function sendCaptionWithThumb(conn, m, thumbnail, caption) {
    if (thumbnail) {
        try {
            await conn.sendMessage(m.chat, { image: { url: thumbnail }, caption }, { quoted: m });
            return;
        } catch {}
    }
    await conn.reply(m.chat, caption, m);
}

function sessionsOf(conn) {
    conn.pornhubSessions = conn.pornhubSessions || {};
    return conn.pornhubSessions;
}

function dropSession(conn, key) {
    const sessions = sessionsOf(conn);
    const session = sessions[key];
    if (!session) return;
    if (session.timeout) clearTimeout(session.timeout);
    delete sessions[key];
}

function keepSession(conn, key, session, ttlMs = SESSION_TTL_MS) {
    dropSession(conn, key);
    const sessions = sessionsOf(conn);
    sessions[key] = session;
    session.timeout = setTimeout(() => {
        const current = sessions[key];
        if (current === session) delete sessions[key];
    }, ttlMs);
    if (typeof session.timeout?.unref === 'function') session.timeout.unref();
}

async function sendFormatMenu(conn, m, data) {
    const caption = buildFormatCaption(data, data.formats);
    await sendCaptionWithThumb(conn, m, data.thumbnail, caption);
}

async function react(conn, m, emoji) {
    try {
        if (typeof m.react === 'function') await m.react(emoji);
        else await conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } });
    } catch {}
}

async function startDownload(conn, m, session, format) {
    const captionLines = [
        '╭───┈「 🎬 P O R N H U B 」┈───╮',
        `│ 📌 ${clip(session.title)}`,
        session.uploader ? `│ 👤 ${clip(session.uploader, 40)}` : '',
        `│ 🎚️ ${format.quality}`,
        '╰───────────────────────────╯',
    ].filter(Boolean);
    const caption = captionLines.join('\n');

    if (format.type === 'JPG') {
        const { file } = await downloadToFile(format.link, { cookieHeader: session.cookieHeader, ext: 'jpg' });
        try {
            await conn.sendFile(m.chat, file, 'thumbnail.jpg', caption, m);
        } finally {
            try { fs.unlinkSync(file); } catch {}
        }
        return '✅';
    }

    let file = null;
    try {
        if (format.type === 'HLS' || format.type === 'REMUX') {
            ({ file } = await hlsToMp4(format.link, session.cookieHeader));
        } else {
            ({ file } = await downloadToFile(format.link, { cookieHeader: session.cookieHeader, ext: 'mp4' }));
        }
        await conn.sendFile(m.chat, file, 'video.mp4', caption, m);
        return '✅';
    } finally {
        if (file) { try { fs.unlinkSync(file); } catch {} }
    }
}

let handler = async (m, { conn, text, usedPrefix, command }) => {
    const key = m.sender || m.chat;
    dropSession(conn, key);

    if (!text) {
        return conn.reply(
            m.chat,
            [
                '╭───┈「 🎬 P O R N H U B 」┈───╮',
                '│',
                `│ ⌑ بحث: \`${usedPrefix + command} <كلمة>\``,
                `│ ⌑ رابط مباشر: \`${usedPrefix + command} <رابط الفيديو>\``,
                '│',
                '│ مثال:',
                `│ \`${usedPrefix}phsearch arab\``,
                `│ \`${usedPrefix}ph https://www.pornhub.com/view_video.php?viewkey=xxx\``,
                '│',
                '╰───────────────────────────╯',
                '',
                '> ردّ برقم من القائمة لاختيار الفيديو، ثم برقم الصيغة للتحميل.',
            ].join('\n'),
            m
        );
    }

    if (isLink(text)) {
        try {
            await react(conn, m, '⏳');
            const data = await scrapePornhub(String(text).trim());
            keepSession(conn, key, { stage: 'format', ...data });
            await sendFormatMenu(conn, m, data);
            await react(conn, m, '✅');
        } catch (err) {
            await react(conn, m, '❌');
            await conn.reply(m.chat, `⚠️ تعذّر جلب الفيديو:\n${cleanErr(err)}`, m);
        }
        return;
    }

    try {
        await react(conn, m, '🔍');
        const results = await searchPornhub(text);
        if (!results.length) {
            await react(conn, m, '❌');
            return conn.reply(m.chat, `❌ مفيش نتائج لـ *${clip(text, 60)}*`, m);
        }
        await conn.reply(m.chat, buildSearchCaption(text, results), m);
        keepSession(conn, key, { stage: 'search', results }, 2 * 60 * 1000);
        await react(conn, m, '✅');
    } catch (err) {
        await react(conn, m, '❌');
        await conn.reply(m.chat, `⚠️ تعذّر البحث:\n${cleanErr(err)}`, m);
    }
};

handler.before = async (m, { conn }) => {
    const key = m.sender || m.chat;
    const session = sessionsOf(conn)[key];
    if (!session) return;

    const digits = normalizeDigits(String(m.text || '').trim());
    if (!/^\d{1,2}$/.test(digits)) return;

    const choice = parseInt(digits, 10) - 1;

    if (session.stage === 'search') {
        if (choice < 0 || choice >= session.results.length) {
            await conn.reply(m.chat, `⚠️ اختار رقم من 1 إلى ${session.results.length}.`, m);
            return true;
        }
        const picked = session.results[choice];
        dropSession(conn, key);
        try {
            await react(conn, m, '⏳');
            const data = await scrapePornhub(picked.url);
            keepSession(conn, key, { stage: 'format', ...data });
            await sendFormatMenu(conn, m, data);
            await react(conn, m, '✅');
        } catch (err) {
            await react(conn, m, '❌');
            await conn.reply(m.chat, `⚠️ تعذّر جلب الفيديو:\n${cleanErr(err)}`, m);
        }
        return true;
    }

    if (session.stage === 'format') {
        if (choice < 0 || choice >= session.formats.length) {
            await conn.reply(m.chat, `⚠️ اختار رقم من 1 إلى ${session.formats.length}.`, m);
            return true;
        }
        dropSession(conn, key);
        try {
            await react(conn, m, '⬇️');
            const wanted = session.formats[choice];
            let done;
            try {
                done = await startDownload(conn, m, session, wanted);
            } catch (firstError) {
                // Signed media links expire fast: refresh the page once and retry the same quality.
                if (!session.sourceUrl) throw firstError;
                const fresh = await scrapePornhub(session.sourceUrl);
                const replacement = fresh.formats.find((item) => item.type === wanted.type && item.quality === wanted.quality)
                    || fresh.formats.find((item) => item.quality === wanted.quality);
                if (!replacement) throw firstError;
                done = await startDownload(conn, m, { ...session, ...fresh }, replacement);
            }
            await react(conn, m, done);
        } catch (err) {
            await react(conn, m, '❌');
            await conn.reply(m.chat, `⚠️ تعذّر التحميل:\n${cleanErr(err)}`, m);
        }
        return true;
    }

    return;
};

handler.help = ['phsearch <query>', 'ph <url>'];
handler.tags = ['adult'];
handler.command = ['phsearch', 'pornhubsearch', 'ph', 'pornhub'];

// OWNER / DEVELOPER ONLY
handler.owner = true;
handler.rowner = true;
handler.mods = false;
handler.premium = false;

export default handler;

function isLink(text) {
    if (!text) return null;
    return String(text).match(/https?:\/\/\S+/i);
}
