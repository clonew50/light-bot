// plugins/script.js — تحميل سكربت البوت (نسخة MOD) كملف ZIP جاهز للنشر
import fs from 'fs'
import path from 'path'
import { buildZipArchive } from '../lib/aiDocuments.js'

const MAX_FILES = 2500
const MAX_FILE_BYTES = 6 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 40 * 1024 * 1024
const COOLDOWN_MS = 10 * 60 * 1000

// مجلدات وملفات لا تدخل في الحزمة: ضخمة أو خاصة (جلسة/كوكيز/قاعدة بيانات)
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'session', 'sessions', 'auth', 'auth_info', 'tmp', 'temp', 'data',
  '.cache', 'artifacts', 'logs', '.github', '.freebuff', 'debug', 'dist', 'build', 'coverage'
])
// أي ملف فيه جلسة/كوكيز/توكن/قاعدة بيانات لا يخرج من السيرفر أبداً
const SKIP_FILE_RE = /(^\.env|^\.git$|^\.npmrc|creds\.json|cookie|token|secret|panel-config|panel\.json|\.db$|\.db-|\.sqlite3?$|\.session$|\.zip$|\.log$|package-lock\.json$|bun\.lock$|yarn\.lock$|pnpm-lock\.yaml$)/i

/**
 * ملفات تخرج في الحزمة لكن بعد إخفاء البيانات الشخصية (أرقام المالك/الأدمن).
 * الحزمة متاحة لأي مستخدم، فلا يجوز أن تحمل أرقام مالك البوت أو توكناته.
 */
const REDACTED_FILES = new Set(['config.js'])
const PHONE_LITERAL_RE = /(['"])(\+?\d{10,16}(?::\d+)?(?:@s\.whatsapp\.net)?)(['"])/g

function redactSensitiveLiterals(rel, buffer) {
  if (!REDACTED_FILES.has(rel)) return buffer
  const text = buffer.toString('utf8').replace(PHONE_LITERAL_RE, (_all, open, _value, close) => `${open}+201000000000${close}`)
  return Buffer.from(text, 'utf8')
}

const lastRequest = new Map()

function humanSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/** يمشي على ملفات البوت ويجمع [{ name, data }] مع حدود حجم وعدد. */
export function collectBotSourceFiles(rootDir = process.cwd()) {
  const entries = []
  let totalBytes = 0
  let skipped = 0
  let truncated = false

  const walk = (dir, prefix = '') => {
    if (truncated) return
    let items = []
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      if (truncated) return
      const rel = prefix ? `${prefix}/${item.name}` : item.name
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) {
          skipped++
          continue
        }
        walk(path.join(dir, item.name), rel)
        continue
      }
      if (!item.isFile()) continue
      if (SKIP_FILE_RE.test(item.name)) {
        skipped++
        continue
      }
      const abs = path.join(dir, item.name)
      let stat
      try {
        stat = fs.statSync(abs)
      } catch {
        skipped++
        continue
      }
      if (stat.size > MAX_FILE_BYTES) {
        skipped++
        continue
      }
      if (entries.length >= MAX_FILES || totalBytes + stat.size > MAX_ARCHIVE_BYTES) {
        truncated = true
        return
      }
      let data
      try {
        data = fs.readFileSync(abs)
      } catch {
        skipped++
        continue
      }
      	  data = redactSensitiveLiterals(rel, data)
	  entries.push({ name: rel, data })
	  totalBytes += data.length
    }
  }

  walk(rootDir)
  return { entries, totalBytes, skipped, truncated }
}

/** يبني حزمة ZIP كاملة لسكربت البوت. */
export function buildBotScriptArchive({ botName = global.namebot || 'bot' } = {}) {
  const { entries, totalBytes, skipped, truncated } = collectBotSourceFiles()
  if (!entries.length) throw new Error('مفيش ملفات قابلة للتحميل في مجلد البوت.')

  const stamp = new Date().toISOString().slice(0, 10)
  const slug = String(botName).toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '') || 'bot'
  const docs = [
    {
      name: 'README-SCRIPT.txt',
      data: [
        `سكربت ${botName} — نسخة MOD`,
        `تاريخ الحزمة: ${stamp}`,
        `عدد الملفات: ${entries.length}`,
        `الحجم قبل الضغط: ${humanSize(totalBytes)}`,
        '',
        'المصدر: ' + (global.repo || '—'),
        'قناة التحديثات: ' + (global.source || '—'),
        '',
        'طريقة التشغيل:',
        '1) npm install',
        '2) npm start',
        '',
        'ملاحظة: الحزمة لا تحتوي على node_modules ولا ملفات الجلسة/الكوكيز ولا قاعدة البيانات.',
      ].join('\n'),
    },
  ]

  const buffer = buildZipArchive([...docs, ...entries])
  return {
    buffer,
    fileName: `${slug}-script-${stamp}.zip`,
    files: entries.length,
    rawBytes: totalBytes,
    skipped,
    truncated,
  }
}

let handler = async (m, { conn, usedPrefix }) => {
  const sender = m.sender || m.chat
  const last = lastRequest.get(sender) || 0
  if (Date.now() - last < COOLDOWN_MS) {
    const wait = Math.ceil((COOLDOWN_MS - (Date.now() - last)) / 60000)
    	    return m.reply(`⏳ *استنى شوية*\n• تقدر تطلب السكربت تاني بعد ${wait} دقيقة.\n• عشان مانضغطش على السيرفر بطلبات متكررة.\n• الأمر: ${usedPrefix}script`)
  }
  lastRequest.set(sender, Date.now())

  await m.reply('🗂️ *بجهز سكربت البوت...*\n• بجمع الملفات وأضغطها في ZIP.\n• استنى ثواني.')

  try {
    const pack = buildBotScriptArchive()
    await conn.sendMessage(
      m.chat,
      {
        document: pack.buffer,
        fileName: pack.fileName,
        mimetype: 'application/zip',
        caption:
          `📦 *${pack.fileName}*\n\n` +
          `• الملفات: *${pack.files}*\n` +
          `• الحجم: *${humanSize(pack.buffer.length)}*\n` +
          `• المستبعد: *${pack.skipped}* (جلسة/كوكيز/node_modules)\n\n` +
          `• المصدر: ${global.repo || '—'}\n` +
          `• القناة: ${global.source || '—'}\n\n` +
          `_فك الضغط ثم: npm install && npm start_` +
          (pack.truncated ? '\n_ملاحظة: الحزمة اتقصّت عند حد الحجم، الملفات الكبيرة مستبعدة._' : ''),
      },
      { quoted: m }
    )
  } catch (e) {
    await m.reply(`❌ *تعذر تجهيز السكربت*\n• ${e?.message || e}\n• جرّب تاني بعد شوية.`)
  }
}

handler.help = ['script (تحميل سكربت البوت)', 'سكربت البوت', 'البرنامج', 'mod']
handler.tags = ['tools']
handler.command = /^(script|getscript|source|mod|سكربت|البرنامج|برنامج)$/i

export default handler
