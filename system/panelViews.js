/**
 * panelViews.js — Bespoke Arabic-first web portal & admin studio for Yono
 * -------------------------------------------------------------------------
 * Exports:
 *   - renderPublicPortalHtml
 *   - renderAdminLoginHtml
 *   - renderAdminPanelHtml
 *   - renderMaintenanceHtml
 *   - INSTALL_RENDER_JS
 */
import { PANEL_CSS } from './panelStyles.js';
import { PANEL_MOTION_JS } from './panelMotion.js';
import { listImageSources, IMAGE_GEN_MODELS } from '../lib/publicTools.js';

/* Image-generation engines offered on /tools (same list the API validates). */
const IMAGE_GEN_MODEL_OPTIONS = IMAGE_GEN_MODELS
	.map((model) => `            <option value="${model.id}">${model.label}</option>`)
	.join('\n');

/* Source filter chips shown on /tools (generated from the image-search registry). */
const IMAGE_SOURCE_CHIPS_HTML = listImageSources()
	.map((src) => `            <label class="src-chip"><input type="checkbox" value="${src.id}" onchange="imSyncSources()"/><span>${src.label}</span></label>`)
	.join('\n');

function esc(s) {
	return String(s == null ? '' : s)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

const CODE_TILES_HELPER_JS = `function buildCodeTilesHtml(code, targetId){
  const raw = String(code || '').trim();
  if(!raw) return '';
  const parts = raw.split('-');
  let html = '<div class="code-tiles" role="button" tabindex="0" title="اضغط لنسخ الكود" data-code="' + esc(raw) + '" onclick="copyCodeValue(this.dataset.code, this)" onkeydown="if(event.key===\\'Enter\\'||event.key===\\' \\'){event.preventDefault();copyCodeValue(this.dataset.code, this)}">';
  parts.forEach((part, pIdx) => {
    for(let i = 0; i < part.length; i++){
      const delay = ((pIdx * 4 + i) * 35);
      html += '<span class="code-tile" style="animation-delay:' + delay + 'ms">' + esc(part[i]) + '</span>';
    }
    if(pIdx < parts.length - 1){
      html += '<span class="code-dash">-</span>';
    }
  });
  html += '</div>';
  if(targetId) html += '<span class="hidden" id="' + esc(targetId) + '">' + esc(raw) + '</span>';
  return html;
}`;

const COPY_HELPER_JS = `function execCopySync(text){
  try{
    const prevActive = document.activeElement;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.setAttribute('aria-hidden', 'true');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.width = '2em';
    ta.style.height = '2em';
    ta.style.padding = '0';
    ta.style.border = 'none';
    ta.style.outline = 'none';
    ta.style.boxShadow = 'none';
    ta.style.background = 'transparent';
    ta.style.opacity = '0.01';
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    try{ ta.setSelectionRange(0, text.length); }catch{}
    let ok = false;
    try{ ok = document.execCommand('copy'); }catch{ ok = false; }
    ta.remove();
    if(prevActive && typeof prevActive.focus === 'function' && prevActive !== document.body){
      try{ prevActive.focus({ preventScroll: true }); }catch{}
    }
    return !!ok;
  }catch{ return false; }
}

function showCopyFeedback(el){
  if(!el) return;
  if(el._copyTimer){ clearTimeout(el._copyTimer); el._copyTimer = null; }
  if(el.classList && el.classList.contains('cmd-card')){
    const meta = el.querySelector('.cmd-meta');
    if(meta){
      if(!meta.dataset.origText) meta.dataset.origText = meta.textContent;
      meta.textContent = 'تم النسخ ✓';
    }
    el.classList.add('copied');
    el._copyTimer = setTimeout(() => {
      el.classList.remove('copied');
      if(meta && meta.dataset.origText){
        meta.textContent = meta.dataset.origText;
      }
      el._copyTimer = null;
    }, 1400);
    return;
  }
  if(el.classList && el.classList.contains('code-tiles')){
    el.classList.add('copied');
    el._copyTimer = setTimeout(() => {
      el.classList.remove('copied');
      el._copyTimer = null;
    }, 1400);
    return;
  }
  if(el.children && el.children.length === 0){
    if(!el.dataset.origText) el.dataset.origText = el.textContent;
    el.textContent = 'تم النسخ ✓';
    el.classList.add('copied');
    el._copyTimer = setTimeout(() => {
      el.textContent = el.dataset.origText || 'نسخ';
      el.classList.remove('copied');
      el._copyTimer = null;
    }, 1400);
  }
}

function showManualCopyToast(clean){
  const wrap = $('toasts');
  if(!wrap) return;
  const old = wrap.querySelector('.manual-copy-toast');
  if(old) old.remove();
  const box = document.createElement('div');
  box.className = 'toast warn manual-copy-toast';
  const lbl = document.createElement('div');
  lbl.textContent = 'تعذر النسخ التلقائي — حدد النص وانسخه يدوياً:';
  lbl.style.marginBottom = '6px';
  const row = document.createElement('div');
  row.style.display = 'flex';
  row.style.gap = '6px';
  row.style.alignItems = 'center';
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.readOnly = true;
  inp.value = clean;
  inp.className = 'mono ltr manual-copy-input';
  inp.onclick = () => { inp.focus(); inp.select(); try{ inp.setSelectionRange(0, clean.length); }catch{} };
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn sm ghost';
  closeBtn.textContent = 'إغلاق';
  closeBtn.onclick = () => box.remove();
  row.appendChild(inp);
  row.appendChild(closeBtn);
  box.appendChild(lbl);
  box.appendChild(row);
  wrap.appendChild(box);
  setTimeout(() => { inp.focus({ preventScroll: true }); inp.select(); try{ inp.setSelectionRange(0, clean.length); }catch{} }, 10);
  setTimeout(() => { if(box.isConnected) box.remove(); }, 9000);
}

async function copyCodeValue(text, el){
  const clean = String(text || '').trim();
  if(!clean || clean === '-') return false;
  let copied = execCopySync(clean);
  if(!copied && window.isSecureContext && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'){
    try{
      await navigator.clipboard.writeText(clean);
      copied = true;
    }catch{ copied = false; }
  }
  if(copied){
    toast('تم نسخ: ' + clean, 'ok');
    showCopyFeedback(el);
    return true;
  }
  showManualCopyToast(clean);
  return false;
}`;

const SHARED_HEAD_ASSETS = `<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Cairo:wght@600;700&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans+Arabic:wght@400;500;600;700&display=swap" media="print" onload="this.media='all'"/>`;

const AMBIENT_EFFECTS_JS = `const THEME_ACCENTS = {
  emerald: '16,185,129',
  gold: '224,169,79',
  cyan: '34,211,238',
  violet: '167,139,250'
};
const canvasBursts = [];
function getAccentRgb(){
  const t = document.documentElement.getAttribute('data-theme') || 'emerald';
  return THEME_ACCENTS[t] || THEME_ACCENTS.emerald;
}
function spawnBurst(x, y){
  if(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cx = typeof x === 'number' ? x : window.innerWidth / 2;
  const cy = typeof y === 'number' ? y : window.innerHeight / 2;
  for(let i = 0; i < 16; i++){
    const ang = (Math.PI * 2 * i) / 16 + Math.random() * 0.25;
    const spd = 1.6 + Math.random() * 3.4;
    canvasBursts.push({ x: cx, y: cy, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, life: 1, r: 1.8 + Math.random() * 2.2 });
  }
}
function setPanelTheme(name, persist = true){
  const valid = THEME_ACCENTS[name] ? name : 'emerald';
  document.documentElement.setAttribute('data-theme', valid);
  document.querySelectorAll('.theme-swatch').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-theme-pick') === valid);
  });
  if(persist){
    try{ localStorage.setItem('yono_panel_theme', valid); }catch{}
  }
}
function initAmbientCanvas(){
  try{
    const saved = localStorage.getItem('yono_panel_theme');
    if(saved && THEME_ACCENTS[saved]) setPanelTheme(saved, false);
  }catch{}
  const canvas = document.getElementById('ambientCanvas');
  if(!canvas) return;
  if(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const ctx = canvas.getContext('2d');
  if(!ctx) return;
  let w = 0, h = 0;
  const mouse = { x: -9999, y: -9999 };
  function resize(){
    w = canvas.width = window.innerWidth;
    h = canvas.height = window.innerHeight;
  }
  resize();
  window.addEventListener('resize', resize, { passive: true });
  window.addEventListener('pointermove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });
  const pts = [];
  const lite = document.documentElement.classList.contains('lite-motion');
  const count = lite ? 9 : Math.min(34, Math.max(16, Math.floor(window.innerWidth / 46)));
  for(let i = 0; i < count; i++){
    pts.push({
      x: Math.random() * w,
      y: Math.random() * h,
      vx: (Math.random() - 0.5) * 0.32,
      vy: (Math.random() - 0.5) * 0.32,
      r: 1.2 + Math.random() * 1.4
    });
  }
  function tick(){
    if(document.hidden){ requestAnimationFrame(tick); return; }
    ctx.clearRect(0, 0, w, h);
    const rgb = getAccentRgb();
    for(let i = 0; i < pts.length; i++){
      const p = pts[i];
      p.x += p.vx;
      p.y += p.vy;
      if(p.x < 0 || p.x > w) p.vx *= -1;
      if(p.y < 0 || p.y > h) p.vy *= -1;
      const dxm = mouse.x - p.x, dym = mouse.y - p.y;
      const dm = Math.hypot(dxm, dym);
      if(dm < 140 && dm > 1){
        p.x -= (dxm / dm) * 0.25;
        p.y -= (dym / dm) * 0.25;
      }
      ctx.fillStyle = 'rgba(' + rgb + ',0.32)';
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
      for(let j = i + 1; j < pts.length; j++){
        const q = pts[j];
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if(d < 130){
          ctx.strokeStyle = 'rgba(' + rgb + ',' + ((1 - d / 130) * 0.14).toFixed(3) + ')';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(q.x, q.y);
          ctx.stroke();
        }
      }
    }
    for(let k = canvasBursts.length - 1; k >= 0; k--){
      const b = canvasBursts[k];
      b.x += b.vx;
      b.y += b.vy;
      b.vx *= 0.96;
      b.vy *= 0.96;
      b.life -= 0.032;
      if(b.life <= 0){ canvasBursts.splice(k, 1); continue; }
      ctx.fillStyle = 'rgba(' + rgb + ',' + (b.life * 0.75).toFixed(3) + ')';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r * b.life, 0, Math.PI * 2);
      ctx.fill();
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}
function initTiltCards(){
  if(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.querySelectorAll('.tilt-card').forEach((card) => {
    card.addEventListener('pointermove', (e) => {
      const rect = card.getBoundingClientRect();
      const px = ((e.clientX - rect.left) / rect.width) * 100;
      const py = ((e.clientY - rect.top) / rect.height) * 100;
      const rx = ((py - 50) / 50) * -4.5;
      const ry = ((px - 50) / 50) * 4.5;
      card.style.setProperty('--mx', px.toFixed(1) + '%');
      card.style.setProperty('--my', py.toFixed(1) + '%');
      card.style.setProperty('--rx', rx.toFixed(2) + 'deg');
      card.style.setProperty('--ry', ry.toFixed(2) + 'deg');
    });
    card.addEventListener('pointerleave', () => {
      card.style.setProperty('--rx', '0deg');
      card.style.setProperty('--ry', '0deg');
    });
  });
}`;

/* =====================================================================
 * PUBLIC PORTAL (Sub-Bot Pairing + Full Commands Menu + Live Status)
 * ===================================================================== */
export function renderPublicPortalHtml(err) {
	return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="emerald">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Yono — بوابة ربط البوت وقائمة الأوامر</title>
${SHARED_HEAD_ASSETS}
<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js" defer></script>
<style>${PANEL_CSS}</style>
${PANEL_MOTION_JS}
</head>
<body>
<canvas id="ambientCanvas" aria-hidden="true"></canvas>

<header class="topbar">
  <div class="topbar-inner">
    <a class="wordmark" href="/">
      <span class="wordmark-icon">Y</span>
      <span id="topBotName">Yono</span>
    </a>
    <nav class="topnav" aria-label="التنقل الرئيسي">
      <a href="#pair">ربط رقمك</a>
      <a href="/tools">الأدوات</a>
      <a href="#commands">قائمة الأوامر</a>
      <a href="#report-error">بلاغ خطأ</a>
    </nav>
    <div class="top-cta">
      <a class="btn sm ghost" href="/admin">لوحة الإدارة</a>
    </div>
  </div>
</header>

<main class="container">
  <!-- Hero Visual Banner + Theme Studio -->
  <section class="hero-banner-shell reveal" aria-label="واجهة المنصة">
    <div class="hero-banner-copy">
      <div class="hero-kicker">
        <span>منصة التحكم والذكاء الاصطناعي</span>
        <span aria-hidden="true">·</span>
        <span>ربط فوري وتشغيل مستقل</span>
      </div>
      <h1 class="hero-headline">بوابة يونو الذكية — اربط رقمك واصنع أوامرك الاحترافية في ثوانٍ</h1>
      <p class="hero-desc">
        استكشف أدوات توليد الصور والفيديو والموسيقى بدون مفاتيح، وابحث عبر 14 موقع صور دفعة واحدة، أو أدر بوتك الفرعي الخاص بك بالكامل من هنا.
      </p>
      <div class="hero-actions-row">
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <a class="btn primary" href="#pair">ابدأ ربط رقمك</a>
          <a class="btn" href="/tools">جرّب الأدوات المجانية</a>
          <a class="btn" href="#commands">تصفّح الأوامر</a>
        </div>
        <div class="theme-bar" role="group" aria-label="اختيار سمة الألوان">
          <span class="theme-label">المظهر</span>
          <button type="button" class="theme-swatch active" data-theme-pick="emerald" title="زمردي" onclick="setPanelTheme('emerald')"><span class="theme-dot" style="background:#10b981"></span></button>
          <button type="button" class="theme-swatch" data-theme-pick="gold" title="ذهبي" onclick="setPanelTheme('gold')"><span class="theme-dot" style="background:#e0a94f"></span></button>
          <button type="button" class="theme-swatch" data-theme-pick="cyan" title="سماوي" onclick="setPanelTheme('cyan')"><span class="theme-dot" style="background:#22d3ee"></span></button>
          <button type="button" class="theme-swatch" data-theme-pick="violet" title="بنفسجي" onclick="setPanelTheme('violet')"><span class="theme-dot" style="background:#a78bfa"></span></button>
        </div>
      </div>
    </div>
    <div class="hero-media-pane">
      <img class="hero-banner-img" src="/panel-assets/hero-banner.jpg" alt="واجهة منصة يونو المعمارية" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>
      <div class="hero-banner-scrim"></div>
      <div class="hero-avatar-lockup">
        <img class="hero-avatar-img" src="/panel-assets/bot-avatar.jpg" alt="شعار بوت يونو" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>
        <div>
          <div style="font-size:13px;font-weight:700;color:var(--txt)">Yono Multi-Device</div>
          <div style="font-size:11.5px;color:var(--mut)">متاح 24/7 · بدون مفاتيح API</div>
        </div>
      </div>
    </div>
  </section>

  <!-- Hero Workspace Split -->
  <div class="hero-split">
    <!-- Primary Anchor: Sub-Bot Pairing & Control -->
    <section class="surface reveal" id="pair">
      <div class="surface-head">
        <div>
          <h1 class="surface-title">ربط وإدارة البوت الفرعي</h1>
          <p class="surface-sub">اربط رقم واتساب الخاص بك ليصبح بوتاً مستقلاً بكامل أوامر النظام</p>
        </div>
        <span class="meta-line" id="subSessionBadge">غير مسجل</span>
      </div>

      <div id="subAuthArea">
        <div class="seg-bar" role="tablist" aria-label="وضع الدخول">
          <button type="button" class="seg-btn active" id="tabNewBtn" role="tab" aria-selected="true" onclick="switchTab('new')">ربط رقم جديد</button>
          <button type="button" class="seg-btn" id="tabLoginBtn" role="tab" aria-selected="false" onclick="switchTab('login')">لدي كود تحكم</button>
        </div>

        <!-- Tab 1: New pairing -->
        <div id="tabNewPanel">
          <p class="hint" style="margin-bottom:14px">
            أدخل رقم هاتفك بالرمز الدولي بدون علامة + أو أصفار في البداية، ثم اختر طريقة الربط المناسبة.
          </p>
          <div class="form-row">
            <div class="field">
              <label for="subPhone">رقم الهاتف (مع رمز الدولة)</label>
              <input id="subPhone" class="mono ltr" inputmode="numeric" placeholder="201xxxxxxxxx"/>
            </div>
            <div class="field">
              <label for="subPairMode">طريقة الربط</label>
              <select id="subPairMode">
                <option value="code">كود ربط (8 خانات)</option>
                <option value="qr">رمز QR</option>
              </select>
            </div>
          </div>
          <button type="button" class="primary" id="btnPairSub" onclick="pairSubBot()">إصدار كود الربط الآن</button>
          <div id="subPairMsg" class="hidden" style="margin-top:12px"></div>
          <div style="margin-top:18px;padding-top:14px;border-top:1px solid var(--line)">
            <div style="font-size:12.5px;font-weight:600;color:var(--txt);margin-bottom:6px">كيف يتم الربط خلال ثوانٍ؟</div>
            <ol class="steps-ordered" style="margin-top:0">
              <li>أدخل رقمك بالرمز الدولي واضغط <b>إصدار كود الربط الآن</b> للحصول على كود من 8 خانات.</li>
              <li>في واتساب افتح <b>الأجهزة المرتبطة ← ربط جهاز ← الربط برقم الهاتف</b> وأدخل الكود.</li>
              <li>احتفظ بـ <b>كود التحكم</b> لتعديل البادئة واسم البوت أو إيقاف الردود لاحقاً.</li>
            </ol>
          </div>
        </div>

        <!-- Tab 2: Control code login -->
        <div id="tabLoginPanel" class="hidden">
          <p class="hint" style="margin-bottom:14px">
            استخدم رقم الهاتف وكود التحكم الخاص بك (مثال: LB-XXXX-YYYY) لإدارة الإعدادات أو إعادة الربط.
          </p>
          <div class="form-row">
            <div class="field">
              <label for="authPhone">رقم الهاتف</label>
              <input id="authPhone" class="mono ltr" inputmode="numeric" placeholder="201xxxxxxxxx"/>
            </div>
            <div class="field">
              <label for="authCode">كود التحكم</label>
              <input id="authCode" class="mono ltr" placeholder="LB-XXXX-YYYY"/>
            </div>
          </div>
          <button type="button" class="primary" onclick="loginSubBot()">فتح لوحة البوت الفرعي</button>
          <div id="subAuthMsg" class="hidden" style="margin-top:12px"></div>
        </div>
      </div>

      <!-- Authenticated / Active Sub-Bot View -->
      <div id="subActivePanel" class="hidden">
        <div class="kv-row">
          <span class="kv-key">الرقم المسجل</span>
          <span class="kv-val ltr" id="sbPhone">-</span>
        </div>
        <div class="kv-row">
          <span class="kv-key">الحالة في واتساب</span>
          <span class="kv-val" id="sbState">-</span>
        </div>
        <div class="kv-row">
          <span class="kv-key">كود التحكم الخاص بك</span>
          <span style="display:flex;align-items:center;gap:8px">
            <span class="kv-val ltr" id="sbControlCode" style="color:var(--acc);font-weight:700">-</span>
            <button type="button" class="btn sm ghost" onclick="copyCodeValue($('sbControlCode').textContent, this)">نسخ</button>
          </span>
        </div>

        <!-- Live Pairing Code / QR Stage -->
        <div id="sbPairingBox" class="pair-stage hidden">
          <div class="hint" id="sbPairingTitle" style="text-align:center">أدخل هذا الكود في واتساب للربط:</div>
          <div id="sbPairCodeWrap"></div>
          <div id="sbQrBox" class="qr-frame hidden"></div>
          <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-top:10px" id="sbCopyCodeWrap">
            <button type="button" class="btn sm primary" id="sbCopyCodeBtn" onclick="copyCodeValue(currentSubPairCode || ($('sbPairCodeWrap')?.querySelector('.code-tiles')?.dataset?.code || ''), this)">نسخ كود واتساب</button>
            <button type="button" class="btn sm" onclick="subAction('repair','code')">إصدار كود جديد</button>
            <button type="button" class="btn sm" onclick="subAction('repair','qr')">عرض QR بدلاً من الكود</button>
          </div>
          <ol class="steps-ordered">
            <li>افتح تطبيق واتساب ثم انتقل إلى <b>الأجهزة المرتبطة (Linked Devices)</b>.</li>
            <li>اضغط <b>ربط جهاز</b> ثم اختر <b>الربط برقم الهاتف</b> أسفل الشاشة.</li>
            <li>أدخل الكود المكون من 8 خانات أعلاه واضغط تأكيد.</li>
          </ol>
        </div>

        <div id="sbErrorBanner" class="banner err hidden"></div>

        <!-- Sub-Bot Settings -->
        <div style="margin-top:16px">
          <div class="form-row">
            <div class="field">
              <label for="sbMode">وضع التشغيل</label>
              <select id="sbMode">
                <option value="public">عام — يرد على الجميع</option>
                <option value="self">خاص — يرد على رقمك فقط</option>
              </select>
            </div>
            <div class="field">
              <label for="sbPrefix">بادئة الأوامر</label>
              <input id="sbPrefix" class="mono ltr" maxlength="4" value="." oninput="refreshCmdPrefixes()"/>
            </div>
          </div>
          <div class="form-row">
            <div class="field">
              <label for="sbCustomName">اسم البوت المخصص</label>
              <input id="sbCustomName" placeholder="Yono Sub-Bot"/>
            </div>
            <div class="field">
              <label for="sbNotes">ملاحظة شخصية</label>
              <input id="sbNotes" placeholder="مثال: بوت إدارة جروب الشغل"/>
            </div>
          </div>

          <label class="switch-row">
            <div class="switch-info">
              <div class="switch-title">رسائل الترحيب في المجموعات</div>
              <div class="switch-desc">تفعيل رسائل الترحيب التلقائية عند دخول أعضاء جدد</div>
            </div>
            <span class="switch-ctl"><input type="checkbox" id="sbWelcome"/><span class="switch-track"></span></span>
          </label>
          <label class="switch-row">
            <div class="switch-info">
              <div class="switch-title">الردود التلقائية</div>
              <div class="switch-desc">السماح للبوت الفرعي بمعالجة الأوامر والردود</div>
            </div>
            <span class="switch-ctl"><input type="checkbox" id="sbAutoReply"/><span class="switch-track"></span></span>
          </label>
          <label class="switch-row">
            <div class="switch-info">
              <div class="switch-title">إيقاف الردود مؤقتاً</div>
              <div class="switch-desc">تعطيل استقبال الأوامر دون حذف الجلسة</div>
            </div>
            <span class="switch-ctl"><input type="checkbox" id="sbPaused"/><span class="switch-track"></span></span>
          </label>

          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:16px">
            <button type="button" class="primary" onclick="saveSubSettings()">حفظ الإعدادات</button>
            <button type="button" class="btn" onclick="subAction('repair','code')">إعادة الربط</button>
            <button type="button" class="btn" onclick="subAction('regenerate-code')">تغيير كود التحكم</button>
            <button type="button" class="btn" onclick="subAction('disconnect')">فصل مؤقت</button>
            <button type="button" class="btn danger" onclick="subAction('reset-session')">حذف الجلسة</button>
            <button type="button" class="btn ghost" onclick="subAction('logout')">خروج</button>
          </div>
          <div id="sbActionMsg" class="hidden" style="margin-top:10px"></div>
        </div>
      </div>
    </section>

    <!-- Companion Column: Bot Status & Command Distribution -->
    <section class="surface reveal-d1" id="status">
      <div class="surface-head">
        <div>
          <h2 class="surface-title">حالة البوت وتوزيع الأوامر</h2>
          <p class="surface-sub">ملخص التشغيل الحي وأقسام الأوامر المتاحة لجميع المستخدمين</p>
        </div>
        <span class="meta-line">مباشر</span>
      </div>

      <div id="catBars" style="margin-bottom:18px"></div>

      <div style="border-top:1px solid var(--line);padding-top:12px;margin-top:auto">
        <div class="kv-row"><span class="kv-key">وضع البوت الأساسي</span><span class="kv-val" id="s-botmode">-</span></div>
        <div class="kv-row"><span class="kv-key">حالة الجلسة</span><span class="kv-val" id="s-reg">-</span></div>
        <div class="kv-row"><span class="kv-key">المستخدمون / المجموعات</span><span class="kv-val ltr" id="s-users">-</span></div>
        <div class="kv-row"><span class="kv-key">طريقة الربط الافتراضية</span><span class="kv-val" id="s-mode">-</span></div>
        <div class="kv-row"><span class="kv-key">الإصدار</span><span class="kv-val ltr" id="s-commit">-</span></div>
      </div>
    </section>
  </div>

  <!-- Full-Width 4-KPI Strip Below Hero Split -->
  <section class="kpi-strip reveal-d2" aria-label="ملخص الحالة">
    <div class="kpi">
      <div class="kpi-label">حالة البوت الأساسي</div>
      <div class="kpi-val" id="k-conn">جاري الاتصال</div>
      <div class="kpi-sub" id="k-conn-sub">يتم التحديث تلقائياً كل 3 ثوانٍ</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">الأوامر المتاحة</div>
      <div class="kpi-val" id="k-plugins">-</div>
      <div class="kpi-sub" id="k-cats">- تصنيف نشط</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">البوتات الفرعية النشطة</div>
      <div class="kpi-val ltr" id="k-subs">-</div>
      <div class="kpi-sub">متصل / إجمالي المسجلين</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">مدة التشغيل</div>
      <div class="kpi-val ltr" id="k-uptime">-</div>
      <div class="kpi-sub" id="k-mem">- MB ذاكرة</div>
    </div>
  </section>

  <!-- Interactive 4-Card Capabilities Showcase -->
  <section class="showcase-grid reveal-d2" aria-label="أبرز قدرات المنصة">
    <button type="button" class="tilt-card" onclick="document.getElementById('pair')?.scrollIntoView({behavior:'smooth'})">
      <div class="showcase-thumb">
        <img src="/panel-assets/subbot-node.jpg" alt="عقد البوتات الفرعية" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>
      </div>
      <div class="showcase-kicker">01 · بوت مستقل</div>
      <div class="showcase-title">ربط سريع برقمك</div>
      <div class="showcase-desc">احصل على كود 8 خانات أو QR وشغّل بوتك المستقل مع تحكم كامل في البادئة والترحيب.</div>
    </button>

    <button type="button" class="tilt-card" onclick="document.getElementById('commands')?.scrollIntoView({behavior:'smooth'})">
      <div class="showcase-thumb">
        <img src="/panel-assets/hero-banner.jpg" alt="استوديو الذكاء الاصطناعي" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>
      </div>
      <div class="showcase-kicker">02 · ذكاء اصطناعي وأوامر Rich</div>
      <div class="showcase-title">استوديو التوليد وصانع الأوامر</div>
      <div class="showcase-desc">أوامر .rich و .توليد تتيح لك تركيب الأوامر وتوليد الصور والفيديوهات والموسيقى فوراً.</div>
    </button>

    <button type="button" class="tilt-card" onclick="document.getElementById('commands')?.scrollIntoView({behavior:'smooth'})">
      <div class="showcase-thumb" style="background:radial-gradient(circle at 25% 25%,var(--acc-soft),var(--bg) 75%)">
        <svg width="100%" height="100%" viewBox="0 0 320 110" fill="none" aria-hidden="true" style="display:block">
          <defs>
            <pattern id="cmdGrid" width="24" height="24" patternUnits="userSpaceOnUse">
              <path d="M 24 0 L 0 0 0 24" stroke="rgba(255,255,255,0.05)" stroke-width="1"/>
            </pattern>
          </defs>
          <rect width="320" height="110" fill="url(#cmdGrid)"/>
          <rect x="26" y="18" width="124" height="32" rx="6" fill="rgba(16,185,129,0.08)" stroke="var(--acc)" stroke-opacity="0.45"/>
          <rect x="166" y="18" width="128" height="32" rx="6" fill="rgba(255,255,255,0.03)" stroke="rgba(255,255,255,0.12)"/>
          <rect x="26" y="60" width="166" height="32" rx="6" fill="rgba(255,255,255,0.03)" stroke="rgba(255,255,255,0.12)"/>
          <rect x="208" y="60" width="86" height="32" rx="6" fill="rgba(16,185,129,0.1)" stroke="var(--acc)" stroke-opacity="0.5"/>
          <circle cx="42" cy="34" r="4" fill="var(--acc)"/>
          <rect x="54" y="30" width="76" height="8" rx="3" fill="rgba(255,255,255,0.28)"/>
          <rect x="182" y="30" width="92" height="8" rx="3" fill="rgba(255,255,255,0.18)"/>
          <rect x="42" y="72" width="126" height="8" rx="3" fill="rgba(255,255,255,0.2)"/>
          <circle cx="224" cy="76" r="4" fill="var(--acc)"/>
          <rect x="236" y="72" width="44" height="8" rx="3" fill="var(--acc)" fill-opacity="0.65"/>
        </svg>
      </div>
      <div class="showcase-kicker">03 · بحث 14 موقعاً</div>
      <div class="showcase-title">موسوعة الأوامر الفورية</div>
      <div class="showcase-desc">تصفّح كل أوامر البوت، ابحث بالاسم أو التصنيف، وانسخ الأمر جاهزاً للاستخدام.</div>
    </button>

    <button type="button" class="tilt-card" onclick="document.getElementById('report-error')?.scrollIntoView({behavior:'smooth'})">
      <div class="showcase-thumb">
        <img src="/panel-assets/support-card.jpg" alt="الدعم الفني المباشر" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>
      </div>
      <div class="showcase-kicker">04 · إشعار فوري للمالك</div>
      <div class="showcase-title">إبلاغ مباشر عن الأخطاء</div>
      <div class="showcase-desc">اكتب أي ملاحظة أو عطل وسيصل البلاغ فوراً لحساب المالك على واتساب عبر البوت الأساسي.</div>
    </button>
  </section>

  <!-- Full Commands Directory (Available to All Users) -->
  <section class="surface section-gap reveal-d3" id="commands">
    <div class="surface-head">
      <div>
        <h2 class="surface-title">قائمة أوامر البوت</h2>
        <p class="surface-sub">جميع الأوامر المتاحة لجميع المستخدمين للاستخدام في واتساب — ابحث أو اختر القسم واضغط على أي أمر لنسخه</p>
      </div>
      <span class="meta-line" id="pubCmdMeta">-</span>
    </div>

    <div class="cmd-toolbar">
      <div class="field" style="margin-bottom:0">
        <label for="pubCmdSearch">بحث في الأوامر</label>
        <input id="pubCmdSearch" placeholder="ابحث باسم الأمر أو الوصف أو التصنيف (مثال: menu، ستيكر، تحميل)..." oninput="filterPublicCommands()"/>
      </div>
    </div>

    <div class="cat-bar" id="pubCatBar" role="group" aria-label="تصنيفات الأوامر">
      <button type="button" class="cat-btn active" onclick="selectPubCatEl(this)">الكل</button>
    </div>

    <div class="cmd-grid" id="pubCmdGrid" style="max-height:540px">
      <div class="muted">جاري تحميل قائمة الأوامر...</div>
    </div>
  </section>

  <!-- Bug Reporting Section (Sends to Owner via Main Bot) -->
  <section class="surface section-gap" id="report-error">
    <div class="surface-head">
      <div>
        <h2 class="surface-title">الإبلاغ عن خطأ أو مشكلة فنية</h2>
        <p class="surface-sub">هل واجهت مشكلة في أحد الأوامر أو في البوت الفرعي؟ اكتبها هنا وسيتم توجيهها فوراً إلى المالك عبر البوت الأساسي</p>
      </div>
      <span class="meta-line">إرسال مباشر للمالك</span>
    </div>

    <div class="bug-split">
      <div>
        <div class="form-row">
          <div class="field">
            <label for="bugCategory">نوع البلاغ</label>
            <select id="bugCategory">
              <option value="bug">خطأ برمجي / تعطل أمر</option>
              <option value="command">نتيجة غير متوقعة في أمر</option>
              <option value="subbot">مشكلة في البوت الفرعي</option>
              <option value="suggestion">اقتراح تحسين</option>
            </select>
          </div>
          <div class="field">
            <label for="bugTitle">عنوان مختصر</label>
            <input id="bugTitle" placeholder="مثال: تعذر توليد صورة بأمر .ارسم"/>
          </div>
        </div>
        <div class="form-row">
          <div class="field">
            <label for="bugCommand">الأمر المستخدم (اختياري)</label>
            <input id="bugCommand" class="mono" dir="auto" placeholder=".ارسم أسد يطير"/>
          </div>
          <div class="field">
            <label for="bugContact">رقمك أو معرفك للتواصل (اختياري)</label>
            <input id="bugContact" class="ltr" placeholder="201xxxxxxxxx"/>
          </div>
        </div>
        <div class="field">
          <label for="bugDetails">وصف المشكلة أو نص الخطأ</label>
          <textarea id="bugDetails" placeholder="اشرح ما حدث أو الصق رسالة الخطأ التي ظهرت لك..."></textarea>
        </div>
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
          <button type="button" class="primary" id="btnSubmitBug" onclick="submitBugReport()">إرسال البلاغ للمالك</button>
          <span class="hint">يُسلَّم مباشرة على واتساب المالك ويُحفظ في سجل الإدارة</span>
        </div>
        <div id="bugResultBox" class="hidden" style="margin-top:12px"></div>
      </div>

      <div class="bug-art-card">
        <div class="bug-art-media">
          <img src="/panel-assets/support-card.jpg" alt="قنوات التواصل والدعم الفني" referrerpolicy="no-referrer" onerror="this.style.display='none'"/>
        </div>
        <div class="bug-art-body">
          <div style="font-size:14.5px;font-weight:700;color:var(--txt)">خط دعم مباشر مع المطور</div>
          <p class="hint">
            عند إرسال أي بلاغ من هنا يقوم البوت الأساسي بإرسال إشعار منظم يحتوي على تفاصيل المشكلة ورقم تتبع فوري لحساب المالك.
          </p>
          <div class="kv-row" style="margin-top:auto">
            <span class="kv-key">مسار التوجيه</span>
            <span class="kv-val ok">البوت الأساسي ← المالك</span>
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- Live Events Log -->
  <section class="surface section-gap" id="events">
    <div class="surface-head">
      <div>
        <h2 class="surface-title">سجل الأحداث المباشر</h2>
        <p class="surface-sub">آخر تحديثات الاتصال وحالة الربط</p>
      </div>
      <span class="meta-line" id="eventsCount">0 حدث</span>
    </div>
    <div class="log-box" id="log"></div>
  </section>

</main>

<div class="toast-wrap" id="toasts" aria-live="polite"></div>

${err ? `<div style="position:fixed;bottom:16px;right:16px;max-width:460px;z-index:90" class="err-banner">${esc(err)}</div>` : ''}

<script>
const $ = (id) => document.getElementById(id);
let subQrObj = null, lastSubQr = null, currentSubPairCode = '', currentPubCat = '', lastCatsSig = '';

function toast(msg, kind = 'ok'){
  const wrap = $('toasts');
  if(!wrap) return;
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => { el.remove(); }, 2800);
}

async function api(path, opts){
  const r = await fetch(path, opts);
  if(r.status === 503){ location.reload(); throw new Error('maintenance'); }
  const data = await r.json().catch(() => ({}));
  return { status: r.status, ...data };
}

function esc(s){
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

${CODE_TILES_HELPER_JS}

function showMsg(el, text, isErr){
  if(!el) return;
  el.textContent = text;
  el.className = isErr ? 'err-banner' : 'ok-banner';
}

${COPY_HELPER_JS}

function switchTab(name){
  const isNew = name === 'new';
  $('tabNewBtn').className = isNew ? 'seg-btn active' : 'seg-btn';
  $('tabLoginBtn').className = !isNew ? 'seg-btn active' : 'seg-btn';
  $('tabNewBtn').setAttribute('aria-selected', String(isNew));
  $('tabLoginBtn').setAttribute('aria-selected', String(!isNew));
  $('tabNewPanel').className = isNew ? '' : 'hidden';
  $('tabLoginPanel').className = !isNew ? '' : 'hidden';
}

function refreshCmdPrefixes(){
  const prefix = ($('sbPrefix') && $('sbPrefix').value.trim()) || '.';
  document.querySelectorAll('#pubCmdGrid .cmd-card').forEach((card) => {
    const cmd = card.dataset?.cmd || '';
    const codeEl = card.querySelector('.cmd-code');
    if(cmd && codeEl) codeEl.textContent = prefix + cmd;
  });
}

function renderSubQr(qr){
  const box = $('sbQrBox');
  if(!box) return;
  if(!qr){ box.className = 'qr-frame hidden'; box.innerHTML = ''; lastSubQr = null; return; }
  box.className = 'qr-frame';
  if(qr === lastSubQr) return;
  lastSubQr = qr;
  box.innerHTML = '';
  try {
    subQrObj = new QRCode(box, { text: qr, width: 200, height: 200, correctLevel: QRCode.CorrectLevel.M });
  } catch { box.textContent = qr; }
}

function applySubBotView(bot){
  if(!bot){
    $('subAuthArea').className = '';
    $('subActivePanel').className = 'hidden';
    $('subSessionBadge').textContent = 'غير مسجل';
    currentSubPairCode = '';
    return;
  }
  $('subAuthArea').className = 'hidden';
  $('subActivePanel').className = '';
  $('subSessionBadge').textContent = bot.pairStatus === 'connected' ? 'متصل الآن ✓' : (bot.pairStatus || 'جاهز');
  $('sbPhone').textContent = '+' + bot.phone;
  $('sbControlCode').textContent = bot.controlCode || '-';

  const stEl = $('sbState');
  if(bot.pairStatus === 'connected' || bot.connection === 'open'){
    stEl.textContent = 'متصل بالواتساب ✓';
    stEl.className = 'kv-val ok';
  } else if(bot.pairStatus === 'pairing_code'){
    stEl.textContent = 'بانتظار إدخال كود الربط';
    stEl.className = 'kv-val warn';
  } else if(bot.pairStatus === 'qr'){
    stEl.textContent = 'بانتظار مسح QR';
    stEl.className = 'kv-val warn';
  } else if(bot.pairStatus === 'error' || bot.pairStatus === 'logged_out'){
    stEl.textContent = 'غير متصل (' + bot.pairStatus + ')';
    stEl.className = 'kv-val err';
  } else {
    stEl.textContent = bot.connection || bot.pairStatus || 'خامل';
    stEl.className = 'kv-val';
  }

  const pairBox = $('sbPairingBox');
  const codeWrap = $('sbPairCodeWrap');
  const copyBtn = $('sbCopyCodeBtn');
  if(bot.pairStatus !== 'connected' && (bot.pairingCode || bot.qr)){
    pairBox.className = 'pair-stage';
    if(bot.pairingCode){
      if(currentSubPairCode !== bot.pairingCode){
        currentSubPairCode = bot.pairingCode;
        codeWrap.innerHTML = buildCodeTilesHtml(bot.pairingCode);
      }
      if(copyBtn) copyBtn.className = 'btn sm primary';
      $('sbPairingTitle').textContent = 'أدخل كود الربط في واتساب (الأجهزة المرتبطة):';
    } else {
      currentSubPairCode = '';
      codeWrap.innerHTML = '';
      if(copyBtn) copyBtn.className = 'btn sm primary hidden';
      $('sbPairingTitle').textContent = 'امسح رمز QR من تطبيق واتساب:';
    }
    renderSubQr(bot.qr || null);
  } else {
    currentSubPairCode = '';
    pairBox.className = 'pair-stage hidden';
    codeWrap.innerHTML = '';
    renderSubQr(null);
  }

  const errEl = $('sbErrorBanner');
  if(bot.pairError){
    errEl.className = 'banner err';
    errEl.textContent = 'تنبيه: ' + bot.pairError;
  } else {
    errEl.className = 'banner err hidden';
  }

  const actId = document.activeElement ? document.activeElement.id : '';
  if(!['sbMode','sbPrefix','sbCustomName','sbNotes','sbWelcome','sbAutoReply','sbPaused'].includes(actId) && bot.settings){
    $('sbMode').value = bot.settings.mode === 'self' ? 'self' : 'public';
    $('sbPrefix').value = bot.settings.prefix || '.';
    $('sbCustomName').value = bot.settings.customName || '';
    $('sbNotes').value = bot.settings.notes || '';
    $('sbWelcome').checked = bot.settings.welcome !== false;
    $('sbAutoReply').checked = bot.settings.autoReply !== false;
    $('sbPaused').checked = !!bot.settings.paused;
    refreshCmdPrefixes();
  }
}

async function pairSubBot(){
  const phone = ($('subPhone').value || '').trim();
  const mode = $('subPairMode').value || 'code';
  const msg = $('subPairMsg');
  const btn = $('btnPairSub');
  if(!phone){ showMsg(msg, 'أدخل رقم الهاتف أولاً مع رمز الدولة', true); return; }
  btn.disabled = true;
  btn.textContent = 'جاري إنشاء جلسة الربط...';
  try{
    const r = await api('/api/public/sub/pair', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ phone, mode })
    });
    if(r.ok && r.bot){
      showMsg(msg, r.message || 'تم إصدار بيانات الربط', false);
      toast('تم إنشاء جلسة البوت الفرعي', 'ok');
      applySubBotView({ ...r.bot, pairingCode: r.bot.pairingCode || r.pairingCode || null, qr: r.bot.qr || r.qr || null });
    } else {
      showMsg(msg, r.error || 'تعذر بدء الربط', true);
    }
  } catch(e){
    showMsg(msg, e.message || 'حدث خطأ في الاتصال', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'إصدار كود الربط الآن';
  }
}

async function loginSubBot(){
  const phone = ($('authPhone').value || '').trim();
  const code = ($('authCode').value || '').trim();
  const msg = $('subAuthMsg');
  try{
    const r = await api('/api/public/sub/auth', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ phone, code })
    });
    if(r.ok && r.bot){
      msg.className = 'hidden';
      toast('تم فتح لوحة البوت الفرعي', 'ok');
      applySubBotView(r.bot);
    } else {
      showMsg(msg, r.error || 'بيانات الدخول غير صحيحة', true);
    }
  } catch(e){ showMsg(msg, e.message, true); }
}

async function saveSubSettings(){
  const msg = $('sbActionMsg');
  try{
    const r = await api('/api/public/sub/settings', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        mode: $('sbMode').value,
        prefix: $('sbPrefix').value,
        customName: $('sbCustomName').value,
        notes: $('sbNotes').value,
        welcome: $('sbWelcome').checked,
        autoReply: $('sbAutoReply').checked,
        paused: $('sbPaused').checked
      })
    });
    if(r.ok){
      showMsg(msg, r.message || 'تم الحفظ', false);
      toast('تم حفظ إعدادات البوت الفرعي', 'ok');
      if(r.bot) applySubBotView(r.bot);
    } else showMsg(msg, r.error || 'فشل الحفظ', true);
  } catch(e){ showMsg(msg, e.message, true); }
}

async function subAction(action, mode){
  if(action === 'reset-session' && !confirm('هل تريد حذف جلسة واتساب لهذا البوت الفرعي؟')) return;
  const msg = $('sbActionMsg');
  showMsg(msg, 'جاري التنفيذ...', false);
  try{
    const r = await api('/api/public/sub/action', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ action, mode })
    });
    if(action === 'logout'){
      applySubBotView(null);
      toast('تم تسجيل الخروج', 'ok');
      return;
    }
    if(r.ok){
      showMsg(msg, r.message || 'تم التنفيذ', false);
      toast(r.message || 'تم التنفيذ', 'ok');
      if(r.bot) applySubBotView({ ...r.bot, pairingCode: r.bot.pairingCode || r.pairingCode || null, qr: r.bot.qr || r.qr || null });
    } else {
      showMsg(msg, r.error || 'تعذر تنفيذ الطلب', true);
    }
  } catch(e){ showMsg(msg, e.message, true); }
}

function fmtUptime(sec){
  const s = Math.floor(sec || 0);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return (d ? d + 'd ' : '') + h + 'h ' + m + 'm';
}

function selectPubCatEl(btn){
  currentPubCat = btn ? (btn.dataset.cat || '') : '';
  document.querySelectorAll('#pubCatBar .cat-btn').forEach((b) => b.classList.remove('active'));
  if(btn) btn.classList.add('active');
  filterPublicCommands();
}

async function filterPublicCommands(){
  const q = ($('pubCmdSearch') && $('pubCmdSearch').value) || '';
  try{
    const r = await api('/api/public/commands?q=' + encodeURIComponent(q) + '&cat=' + encodeURIComponent(currentPubCat));
    if(!r.ok) return;
    const catSig = (r.categories || []).map((c) => c.id + ':' + c.count).join('|');
    if(catSig !== lastCatsSig){
      lastCatsSig = catSig;
      const bar = $('pubCatBar');
      if(bar){
        let h = '<button type="button" class="cat-btn' + (currentPubCat === '' ? ' active' : '') + '" data-cat="" onclick="selectPubCatEl(this)">الكل (' + (r.total || 0) + ')</button>';
        (r.categories || []).forEach((c) => {
          h += '<button type="button" class="cat-btn' + (currentPubCat === c.id ? ' active' : '') + '" data-cat="' + esc(c.id) + '" onclick="selectPubCatEl(this)">' + esc(c.label) + ' (' + c.count + ')</button>';
        });
        bar.innerHTML = h;
      }
    }
    const grid = $('pubCmdGrid');
    const prefix = ($('sbPrefix') && $('sbPrefix').value.trim()) || '.';
    if(grid){
      grid.innerHTML = (r.commands || []).map((c) =>
        '<button type="button" class="cmd-card" title="اضغط لنسخ الأمر" data-cmd="' + esc(c.primary) + '" onclick="pickPublicCommandEl(this)">'
        + '<div class="cmd-card-top"><span class="cmd-code">' + esc(prefix + c.primary) + '</span><span class="cmd-meta">' + esc(c.categoryLabel) + '</span></div>'
        + '<div class="cmd-desc">' + esc(c.description || c.primary) + '</div>'
        + '</button>'
      ).join('') || '<div class="muted">لا توجد أوامر مطابقة للبحث.</div>';
    }
    if($('pubCmdMeta')) $('pubCmdMeta').textContent = (r.filtered || 0) + ' من ' + (r.total || 0) + ' أمر';
  } catch {}
}

function pickPublicCommandEl(el){
  const cmd = el?.dataset?.cmd || '';
  if(!cmd) return;
  const prefix = ($('sbPrefix') && $('sbPrefix').value.trim()) || '.';
  copyCodeValue(prefix + cmd, el);
}

function renderCategoryBars(cats){
  const wrap = $('catBars');
  if(!wrap || !Array.isArray(cats) || !cats.length) return;
  const max = Math.max(1, ...cats.map((c) => c.count || 0));
  wrap.innerHTML = cats.slice(0, 6).map((c) => {
    const pct = Math.max(6, Math.round(((c.count || 0) / max) * 100));
    return '<div class="bar-row">'
      + '<div class="bar-head"><span>' + esc(c.label) + '</span><span class="mono">' + (c.count || 0) + '</span></div>'
      + '<div class="bar-track"><div class="bar-fill" style="transform:scaleX(' + (pct / 100) + ')"></div></div>'
      + '</div>';
  }).join('');
}

async function refresh(){
  try{
    const s = await api('/api/public/status');
    if(s.ok){
      if(s.connected){
        $('k-conn').textContent = 'متصل ✓';
        $('k-conn').className = 'kpi-val ok';
        $('k-conn-sub').textContent = 'يعمل ويستقبل الرسائل الآن';
      } else if(s.connection === 'connecting' || s.connection === 'starting'){
        $('k-conn').textContent = 'جاري الاتصال';
        $('k-conn').className = 'kpi-val warn';
        $('k-conn-sub').textContent = 'جاري تهيئة الجلسة مع واتساب';
      } else {
        $('k-conn').textContent = 'غير متصل';
        $('k-conn').className = 'kpi-val err';
        $('k-conn-sub').textContent = 'بانتظار إتمام الربط من لوحة الإدارة';
      }
      if(s.botName){
        $('topBotName').textContent = s.botName;
      }
      $('k-plugins').textContent = s.commands || 0;
      $('k-cats').textContent = (s.categoriesCount || 0) + ' تصنيف نشط';
      $('k-subs').textContent = (s.activeSubBotsCount || 0) + ' / ' + (s.subBotsCount || 0);
      $('k-uptime').textContent = fmtUptime(s.uptimeSec);
      $('k-mem').textContent = (s.memoryMB || 0) + ' MB ذاكرة';

      $('s-botmode').textContent = (s.botMode === 'self' ? 'خاص' : 'عام') + ' · ' + (s.gconly ? 'مجموعات فقط' : 'الخاص والمجموعات');
      $('s-reg').textContent = s.sessionRegistered ? 'مسجلة' : 'غير مسجلة';
      $('s-users').textContent = (s.usersCount || 0) + ' / ' + (s.groupsCount || 0);
      $('s-mode').textContent = s.loginMode === 'qr' ? 'QR' : 'Pairing Code';
      $('s-commit').textContent = s.commit || 'v2.0.0';

      if(s.topCategories) renderCategoryBars(s.topCategories);

      const evs = s.events || [];
      if($('eventsCount')) $('eventsCount').textContent = evs.length + ' حدث';
      const log = $('log');
      if(log){
        log.innerHTML = evs.map(e => {
          const t = new Date(e.ts || Date.now()).toLocaleTimeString();
          return '<div class="log-line"><span class="log-time">'+esc(t)+'</span><span class="log-msg">'+esc(e.text || '')+'</span></div>';
        }).join('') || '<div class="muted">لا توجد أحداث مسجلة بعد</div>';
        log.scrollTop = log.scrollHeight;
      }
    }
  } catch {}

  try{
    const sub = await api('/api/public/sub/me');
    if(sub.authenticated && sub.bot) applySubBotView(sub.bot);
  } catch {}
}


async function submitBugReport(){
  const btn = $('btnSubmitBug');
  const box = $('bugResultBox');
  const category = ($('bugCategory') && $('bugCategory').value) || 'bug';
  const title = ($('bugTitle') && $('bugTitle').value.trim()) || '';
  const command = ($('bugCommand') && $('bugCommand').value.trim()) || '';
  const contact = ($('bugContact') && $('bugContact').value.trim()) || '';
  const details = ($('bugDetails') && $('bugDetails').value.trim()) || '';
  if(details.length < 4){
    showMsg(box, 'يرجى كتابة وصف واضح للخطأ (4 أحرف على الأقل).', true);
    return;
  }
  btn.disabled = true;
  btn.textContent = 'جاري إرسال البلاغ...';
  try{
    const r = await api('/api/public/report-error', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ category, title, command, contact, details })
    });
    if(r.ok){
      showMsg(box, r.message || 'تم إرسال البلاغ بنجاح ✓', false);
      toast('تم إرسال البلاغ للمالك ✓', 'ok');
      spawnBurst(window.innerWidth / 2, window.innerHeight / 2);
      if($('bugTitle')) $('bugTitle').value = '';
      if($('bugDetails')) $('bugDetails').value = '';
      refresh();
    } else {
      showMsg(box, r.error || 'تعذر إرسال البلاغ', true);
    }
  } catch(e){
    showMsg(box, e.message || 'حدث خطأ أثناء الإرسال', true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'إرسال البلاغ للمالك';
  }
}

${AMBIENT_EFFECTS_JS}

setInterval(refresh, 3000);
refresh();
filterPublicCommands();
initAmbientCanvas();
initTiltCards();
</script>
</body>
</html>`;
}

/* =====================================================================
 * ADMIN LOGIN (/admin unauthenticated)
 * ===================================================================== */
export function renderAdminLoginHtml(err) {
	return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="emerald">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>دخول الإدارة — Yono</title>
${SHARED_HEAD_ASSETS}
<style>${PANEL_CSS}</style>
${PANEL_MOTION_JS}
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <a class="wordmark" href="/"><span class="wordmark-icon">Y</span><span>Yono</span></a>
    <nav class="topnav" aria-label="التنقل">
      <a href="/">البوابة العامة</a>
      <a href="/admin">لوحة الإدارة</a>
    </nav>
    <div class="top-cta"><a class="btn sm ghost" href="/">البوابة العامة</a></div>
  </div>
</header>
<div class="login-wrap auth-wrap">
  <div class="login-card">
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px">
      <div class="wordmark-icon" style="width:40px;height:40px;font-size:17px">Y</div>
      <div>
        <h1 class="login-title" style="margin-bottom:0">لوحة تحكم الإدارة</h1>
        <div class="muted">إدارة البوت الأساسي · الإعدادات · البوتات الفرعية</div>
      </div>
    </div>
    ${err ? `<div class="err-banner" style="margin-bottom:16px">${esc(err)}</div>` : ''}
    <form method="POST" action="/login">
      <div class="field">
        <label for="password">كلمة مرور الإدارة (من ملف system/panel-config.json)</label>
        <div style="display:flex;gap:8px">
          <input id="password" name="password" type="password" class="mono ltr" required autofocus placeholder="أدخل كلمة المرور"/>
          <button type="button" class="btn sm ghost" id="togglePwBtn" onclick="const p=document.getElementById('password');const s=p.type==='password';p.type=s?'text':'password';this.textContent=s?'إخفاء':'إظهار';">إظهار</button>
        </div>
      </div>
      <div style="display:flex;gap:10px;align-items:center;justify-content:space-between;margin-top:20px">
        <button type="submit" class="primary">تسجيل الدخول</button>
        <a class="btn ghost sm" href="/">العودة للبوابة العامة</a>
      </div>
    </form>
  </div>
</div>
</body>
</html>`;
}

/* =====================================================================
 * INSTALL RENDER JS (Admin main bot pairing box)
 * ===================================================================== */
export const INSTALL_RENDER_JS = `${CODE_TILES_HELPER_JS}
function formatPairErr(err, cooldownSec){
  const raw = String(err || '').trim();
  if(!raw) return '';
  if(/rate-?overlimit/i.test(raw)){
    const waitHint = cooldownSec > 0 ? ('انتظر ' + cooldownSec + ' ثانية') : 'انتظر 1-2 دقيقة';
    return 'فرض واتساب تقييداً مؤقتاً لكثرة طلبات كود الربط (rate-overlimit). ' + waitHint + ' ثم اضغط إصدار كود الربط الآن، أو اختر رمز QR.';
  }
  return 'تعذر إصدار كود الربط: ' + raw;
}
function renderInstall(d){
  const box = document.getElementById('installBody');
  if(!box) return;
  const activeId = document.activeElement ? document.activeElement.id : '';
  if(activeId === 'lm' || activeId === 'ph') return;
  const showQr = d.loginMode === 'qr' && !!d.qr;
  const cooldownSec = d.pairingCooldownUntil && d.pairingCooldownUntil > Date.now()
    ? Math.max(1, Math.ceil((d.pairingCooldownUntil - Date.now()) / 1000))
    : 0;
  const sig = [!!d.connected, d.pairingCode || '', d.pairingError || '', cooldownSec > 0 ? 'cd' : '', showQr ? '1' : '0', d.loginMode || '', d.configuredPhone || ''].join('|');
  if(window._lastInstallSig === sig && cooldownSec === 0) return;
  window._lastInstallSig = sig;
  if(d.connected){
    box.innerHTML = '<div class="ok-banner">البوت الأساسي متصل بالواتساب بنجاح ✓ — لتغيير الرقم استخدم <b>إعادة ضبط الجلسة</b>.</div>';
    return;
  }
  let html = '';
  if(d.pairingCode && d.loginMode !== 'qr'){
    html += '<div class="pair-stage">'
      + '<div class="hint" style="text-align:center">افتح واتساب ← الأجهزة المرتبطة ← الربط برقم الهاتف ثم أدخل الكود:</div>'
      + buildCodeTilesHtml(d.pairingCode, 'mainPairCodeVal')
      + '<div style="display:flex;justify-content:center;gap:8px;margin-top:8px"><button type="button" class="btn sm primary" onclick="copyCodeValue(document.getElementById(\\'mainPairCodeVal\\')?.textContent, this)">نسخ كود الربط</button></div>'
      + '</div>';
  }
  if(showQr){
    html += '<div class="pair-stage"><div class="hint" style="text-align:center">امسح رمز QR من تطبيق واتساب:</div><div class="qr-frame" id="qr"></div></div>';
  }
  if(d.pairingError && d.loginMode !== 'qr' && !d.pairingCode){
    html += '<div class="banner err">' + esc(formatPairErr(d.pairingError, cooldownSec)) + '</div>';
  } else if(!d.pairingCode && !showQr){
    if(d.loginMode === 'qr'){
      html += '<div class="hint">بانتظار استجابة خادم واتساب لإصدار رمز QR...</div>';
    } else if(!d.configuredPhone){
      html += '<div class="hint">أدخل رقم البوت بالرمز الدولي ثم اضغط <b>إصدار كود الربط الآن</b>.</div>';
    } else {
      html += '<div class="hint">جاهز للربط بالرقم <b class="ltr mono">' + esc(d.configuredPhone) + '</b> — اضغط <b>إصدار كود الربط الآن</b> عند استعدادك لإدخاله في واتساب (تم إيقاف الطلب التلقائي عند التشغيل لتفادي rate-overlimit).</div>';
    }
  }
  html += '<div style="margin-top:16px"><div class="form-row">'
     + '<div class="field"><label for="lm">طريقة الربط</label>'
     + '<select id="lm"><option value="code"' + (d.loginMode === 'code' ? ' selected' : '') + '>كود ربط (Pairing Code)</option>'
     + '<option value="qr"' + (d.loginMode === 'qr' ? ' selected' : '') + '>رمز QR</option></select></div>'
     + '<div class="field"><label for="ph">رقم البوت الأساسي</label>'
     + '<input id="ph" class="ltr mono" value="' + esc(d.configuredPhone) + '" placeholder="201505xxxxxx"></div></div>'
     + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
     + '<button type="button" id="pairMainBtn" class="primary sm"' + (cooldownSec > 0 ? ' disabled' : '') + ' onclick="pairMainNow()">' + (cooldownSec > 0 ? ('انتظر ' + cooldownSec + 'ث') : 'إصدار كود الربط الآن') + '</button>'
     + '<button type="button" class="btn sm" onclick="applyLogin()">حفظ وتطبيق الطريقة</button>'
     + '<button type="button" class="btn sm ghost" onclick="refresh()">تحديث</button></div></div>';
  box.innerHTML = html;
  if(showQr) renderQR(d.qr);
}`;

/* =====================================================================
 * ADMIN STUDIO (authenticated Sidebar + Workspace)
 * ===================================================================== */
export function renderAdminPanelHtml(installRenderJs) {
	const IJS = installRenderJs || INSTALL_RENDER_JS;
	return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="emerald">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>لوحة الإدارة — Yono</title>
${SHARED_HEAD_ASSETS}
<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js" defer></script>
<style>${PANEL_CSS}</style>
${PANEL_MOTION_JS}
</head>
<body>
<canvas id="ambientCanvas" aria-hidden="true"></canvas>

<div class="admin-shell">
  <!-- Sidebar -->
  <aside class="sidebar" aria-label="أقسام لوحة الإدارة">
    <a class="wordmark" href="/admin">
      <span class="wordmark-icon">Y</span>
      <span>Yono الإدارة</span>
    </a>

    <nav class="side-nav" id="sideNav">
      <button type="button" class="side-btn active" data-sec="all" onclick="showSection('all', this)"><span>نظرة شاملة</span><span class="side-count">الكل</span></button>
      <button type="button" class="side-btn" data-sec="pairing" onclick="showSection('pairing', this)"><span>الربط والاتصال</span><span class="side-count" id="navConnBadge">-</span></button>
      <button type="button" class="side-btn" data-sec="settings" onclick="showSection('settings', this)"><span>سلوك البوت</span><span class="side-count" id="navModeBadge">-</span></button>
      <button type="button" class="side-btn" data-sec="subbots" onclick="showSection('subbots', this)"><span>البوتات الفرعية</span><span class="side-count" id="navSubCount">0</span></button>
      <button type="button" class="side-btn" data-sec="send" onclick="showSection('send', this)"><span>استوديو الإرسال</span></button>
      <button type="button" class="side-btn" data-sec="downloads" onclick="showSection('downloads', this)"><span>التحميلات</span><span class="side-count" id="navDlCount">0</span></button>
      <button type="button" class="side-btn" data-sec="apis" onclick="showSection('apis', this)"><span>أدوات API</span><span class="side-count" id="navApiCount">—</span></button>
      <button type="button" class="side-btn" data-sec="bugs" onclick="showSection('bugs', this)"><span>بلاغات الأخطاء</span><span class="side-count" id="navBugCount">0</span></button>
      <button type="button" class="side-btn" data-sec="commands" onclick="showSection('commands', this)"><span>الأوامر والإحصائيات</span><span class="side-count" id="navCmdCount">0</span></button>
      <button type="button" class="side-btn" data-sec="security" onclick="showSection('security', this)"><span>الصيانة والسجل</span></button>
    </nav>

    <div style="margin-top:auto;border-top:1px solid var(--line);padding-top:14px;display:flex;flex-direction:column;gap:8px">
      <a class="btn sm ghost" href="/">البوابة العامة</a>
      <button type="button" class="btn sm danger" onclick="logout()">تسجيل الخروج</button>
    </div>
  </aside>

  <div class="admin-main">
    <header class="admin-topbar">
      <div class="breadcrumb">
        <span>لوحة الإدارة</span>
        <span>/</span>
        <b id="crumbSection">نظرة شاملة</b>
      </div>
      <div style="display:flex;align-items:center;gap:10px">
        <span class="meta-line" id="topConnLabel">جاري الفحص...</span>
        <a class="btn sm ghost" href="/">البوابة العامة</a>
      </div>
    </header>

    <div class="mobile-nav" id="mobileNav">
      <button type="button" class="seg-btn active" data-sec="all" onclick="showSection('all', this)">الكل</button>
      <button type="button" class="seg-btn" data-sec="pairing" onclick="showSection('pairing', this)">الربط</button>
      <button type="button" class="seg-btn" data-sec="settings" onclick="showSection('settings', this)">الإعدادات</button>
      <button type="button" class="seg-btn" data-sec="subbots" onclick="showSection('subbots', this)">الفرعية</button>
      <button type="button" class="seg-btn" data-sec="send" onclick="showSection('send', this)">إرسال</button>
      <button type="button" class="seg-btn" data-sec="downloads" onclick="showSection('downloads', this)">تحميل</button>
      <button type="button" class="seg-btn" data-sec="apis" onclick="showSection('apis', this)">API</button>
      <button type="button" class="seg-btn" data-sec="bugs" onclick="showSection('bugs', this)">البلاغات</button>
      <button type="button" class="seg-btn" data-sec="commands" onclick="showSection('commands', this)">الأوامر</button>
      <button type="button" class="seg-btn" data-sec="security" onclick="showSection('security', this)">السجل</button>
    </div>

    <main class="admin-content">
      <div id="maintBanner" class="maint-banner hidden">
        <span>⚠</span><span>وضع الصيانة <b>مفعّل</b> — الزوار يرون شاشة الصيانة حالياً.</span>
      </div>

      <!-- KPIs -->
      <section class="kpi-strip reveal" style="margin-top:0;margin-bottom:20px" data-group="overview">
        <div class="kpi">
          <div class="kpi-label">حالة الاتصال</div>
          <div class="kpi-val" id="k-admin-conn">-</div>
          <div class="kpi-sub" id="s-phone">-</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">المستخدمون المسجلون</div>
          <div class="kpi-val" id="k-admin-users">0</div>
          <div class="kpi-sub" id="k-admin-groups">0 مجموعة · 0 محادثة</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">إجمالي تنفيذ الأوامر</div>
          <div class="kpi-val" id="k-admin-hits">0</div>
          <div class="kpi-sub" id="k-admin-cmds">0 أمر مفعّل</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">الموارد والتشغيل</div>
          <div class="kpi-val ltr" id="s-uptime">-</div>
          <div class="kpi-sub" id="s-mem">- MB</div>
        </div>
      </section>

      <!-- Section: Pairing & Main Controls -->
      <section class="grid-12 reveal-d1" data-section="pairing">
        <div class="surface col-8">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">ربط البوت الأساسي بواتساب</h2>
              <p class="surface-sub">إصدار كود الربط أو رمز QR والتحكم في الجلسة</p>
            </div>
            <span class="meta-line" id="s-reg">-</span>
          </div>
          <div id="installBody"></div>
        </div>

        <div class="surface col-4">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">معلومات وتشغيل البوت</h2>
              <p class="surface-sub">أوامر الخادم المباشرة</p>
            </div>
          </div>
          <div class="kv-row"><span class="kv-key">الاسم</span><span class="kv-val" id="s-name">-</span></div>
          <div class="kv-row"><span class="kv-key">طريقة الربط</span><span class="kv-val" id="s-mode">-</span></div>
          <div class="kv-row"><span class="kv-key">الإضافات</span><span class="kv-val" id="s-plugins">-</span></div>
          <div class="kv-row"><span class="kv-key">الإصدار</span><span class="kv-val ltr" id="s-commit">-</span></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:14px">
            <button type="button" class="btn sm" onclick="act('restart')">↻ إعادة تشغيل</button>
            <button type="button" class="btn sm danger" onclick="act('reset-session')">إعادة ضبط الجلسة</button>
            <button type="button" class="btn sm" onclick="act('stop')">■ إيقاف</button>
            <button type="button" class="btn sm primary" onclick="act('start')">▶ تشغيل</button>
          </div>
        </div>
      </section>

      <!-- Section: Bot Settings & Send Studio -->
      <section class="grid-12 section-gap reveal-d2" data-section="settings send">
        <div class="surface col-6">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">إعدادات سلوك البوت الأساسي</h2>
              <p class="surface-sub">تطبيق فوري على قاعدة البيانات وإعدادات الاستقبال</p>
            </div>
          </div>

          <label class="switch-row">
            <div class="switch-info">
              <div class="switch-title">الوضع العام (Public Mode)</div>
              <div class="switch-desc">عند التفعيل يرد البوت على جميع المستخدمين وليس المالك فقط</div>
            </div>
            <span class="switch-ctl"><input type="checkbox" id="bsPublic"/><span class="switch-track"></span></span>
          </label>
          <label class="switch-row">
            <div class="switch-info">
              <div class="switch-title">قصر الرد على المجموعات فقط (gconly)</div>
              <div class="switch-desc">أوقفه للسماح للبوت بالرد داخل المحادثات الخاصة (DM)</div>
            </div>
            <span class="switch-ctl"><input type="checkbox" id="bsGconly"/><span class="switch-track"></span></span>
          </label>
          <label class="switch-row">
            <div class="switch-info">
              <div class="switch-title">القراءة التلقائية (Auto-Read)</div>
              <div class="switch-desc">تحديد الرسائل الواردة كمقروءة تلقائياً</div>
            </div>
            <span class="switch-ctl"><input type="checkbox" id="bsAutoread"/><span class="switch-track"></span></span>
          </label>
          <label class="switch-row">
            <div class="switch-info">
              <div class="switch-title">رفض المكالمات (Anti-Call)</div>
              <div class="switch-desc">رفض المكالمات الصوتية والمرئية الواردة تلقائياً</div>
            </div>
            <span class="switch-ctl"><input type="checkbox" id="bsAnticall"/><span class="switch-track"></span></span>
          </label>

          <div style="margin-top:16px;display:flex;align-items:center;gap:12px">
            <button type="button" class="primary" onclick="saveBotSettings()">حفظ وتطبيق الإعدادات</button>
            <span id="bsMsg" class="muted"></span>
          </div>
        </div>

        <div class="surface col-6">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">إرسال رسالة من البوت</h2>
              <p class="surface-sub">أرسل رسالة نصية مباشرة من رقم البوت الأساسي</p>
            </div>
          </div>
          <div class="field">
            <label for="sendNum">رقم المستلم (مع رمز الدولة)</label>
            <input id="sendNum" class="mono ltr" inputmode="numeric" placeholder="201xxxxxxxxx"/>
          </div>
          <div class="field">
            <label for="sendMsg">نص الرسالة</label>
            <textarea id="sendMsg" placeholder="اكتب رسالتك هنا..."></textarea>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">
            <button type="button" class="cat-btn" onclick="$('sendMsg').value='أهلاً! البوت يعمل بشكل سليم الآن.'">قالب ترحيب</button>
            <button type="button" class="cat-btn" onclick="$('sendMsg').value='تم تحديث البوت وإعادة تشغيله بنجاح.'">إشعار تحديث</button>
          </div>
          <div style="display:flex;align-items:center;gap:12px">
            <button type="button" class="primary" onclick="sendMsg()">إرسال الرسالة الآن</button>
            <span id="ctrlMsg" class="muted"></span>
          </div>
        </div>
      </section>

      <!-- Section: Sub-Bots Fleet -->
      <section class="surface section-gap" data-section="subbots">
        <div class="surface-head">
          <div>
            <h2 class="surface-title">إدارة البوتات الفرعية (Sub-Bots)</h2>
            <p class="surface-sub">مراقبة، إيقاف مؤقت، أو إعادة ضبط جلسات البوتات الفرعية</p>
          </div>
          <span class="meta-line" id="subCountMeta">0 مسجل</span>
        </div>
        <div class="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th>الرقم</th>
                <th>الاسم</th>
                <th>البادئة</th>
                <th>الحالة</th>
                <th>الوضع</th>
                <th>إجراءات</th>
              </tr>
            </thead>
            <tbody id="subBotsTable">
              <tr><td colspan="6" class="muted">لا توجد بوتات فرعية مسجلة</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Section: Commands & Stats -->
      <section class="grid-12 section-gap" data-section="commands">
        <div class="surface col-8">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">متصفح الأوامر</h2>
              <p class="surface-sub">اضغط على أي أمر لنسخه فوراً</p>
            </div>
            <span class="meta-line" id="cmdMeta">-</span>
          </div>
          <div class="form-row" style="margin-bottom:12px">
            <div class="field" style="margin-bottom:0"><input id="cmdSearch" placeholder="ابحث عن أمر..." oninput="loadCommands()"/></div>
            <div class="field" style="margin-bottom:0"><select id="cmdCat" onchange="loadCommands()"><option value="">كل التصنيفات</option></select></div>
          </div>
          <div class="cmd-grid" id="cmdList"></div>
        </div>

        <div class="surface col-4">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">الأكثر استخداماً</h2>
              <p class="surface-sub">أكثر الأوامر تنفيذاً</p>
            </div>
          </div>
          <div id="topCmdBars"><div class="muted">لا توجد إحصائيات استخدام مسجلة بعد</div></div>
        </div>
      </section>

      <!-- Section: Media Downloads -->
      <section class="surface section-gap" data-section="downloads">
        <div class="surface-head">
          <div>
            <h2 class="surface-title">تحميل الفيديو والأغاني</h2>
            <p class="surface-sub">الصق رابط من يوتيوب، تيك توك، فيسبوك، انستجرام، تويتر، ساوند كلاود أو أي رابط وسائط مباشر — اختار الجودة والملف ينزل على جهازك</p>
          </div>
          <span class="meta-line" id="dlEngine">جاري الفحص...</span>
        </div>

        <div id="dlSetupBox" class="hidden" style="border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:14px">
          <div class="switch-title">محرّك التحميل غير مثبّت على هذا الخادم</div>
          <div class="switch-desc" style="margin-bottom:10px">تحتاج نسخة yt-dlp واحدة (ملف واحد داخل مجلد البوت) لتحميل الوسائط من المواقع. اضغط الزر وسيتم تثبيتها تلقائياً، ثم أعد المحاولة.</div>
          <button type="button" class="btn sm primary" onclick="dlInstall()">تثبيت محرّك التحميل</button>
          <span id="dlSetupMsg" class="muted" style="margin-inline-start:10px"></span>
        </div>

        <div class="form-row" style="margin-bottom:10px">
          <div class="field" style="margin-bottom:0">
            <input id="dlUrl" class="ltr mono" dir="ltr" placeholder="https://www.youtube.com/watch?v=..." onkeydown="if(event.key==='Enter'){event.preventDefault();dlProbe();}"/>
          </div>
          <button type="button" class="btn sm primary" onclick="dlProbe()" id="dlProbeBtn">فحص الرابط</button>
        </div>
        <p class="hint" style="margin:0 0 10px">يدعم يوتيوب · تيك توك · فيسبوك · إنستجرام · تويتر/X · ساوند كلاود · وأي رابط وسائط مباشر. لو موقع رفض الطلب من عنوان الخادم (يوتيوب خصوصاً)، افتح «كوكيز يوتيوب» تحت والصق كوكيزك — أو ضع ملف Netscape في <span class="mono">data/yt-cookies.txt</span> واضبط <span class="mono">PANEL_YTDLP_COOKIES</span>.</p>

        <details class="dl-cookie-box" style="border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:12px">
          <summary style="cursor:pointer;font-weight:600;font-size:13px">كوكيز يوتيوب — الحل لو يوتيوب رفض الخادم</summary>
          <p class="hint" style="margin:8px 0">يوتيوب بيعتبر عنوان IP بتاع الخادم «بوت» في بعض الأحيان ويرفض كل الفيديوهات. الصق كوكيز حسابك مرة واحدة وهتُستخدم تلقائياً في الفحص والتحميل. الحالة: <span id="dlCookieState" class="mono">جاري الفحص...</span></p>
          <textarea id="dlCookieText" class="mono" dir="ltr" rows="4" placeholder="SID=...; HSID=...; SSID=...; __Secure-1PSID=..." style="width:100%;box-sizing:border-box;resize:vertical"></textarea>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px">
            <button type="button" class="btn sm primary" onclick="dlSaveCookies()">حفظ الكوكيز</button>
            <button type="button" class="btn sm ghost" onclick="dlTestCookies()" id="dlCookieTestBtn">اختبار الكوكيز</button>
            <button type="button" class="btn sm ghost" onclick="dlClearCookies()">حذف المحفوظ</button>
            <span id="dlCookieMsg" class="muted"></span>
          </div>
          <ol class="hint" style="margin:10px 0 0;padding-inline-start:18px">
            <li>سجّل الدخول ليوتيوب في متصفحك.</li>
            <li>افتح أي فيديو ← F12 ← تبويب Network ← اختار أي طلب على youtube.com ← انسخ قيمة هيدر <span class="mono">Cookie</span>.</li>
            <li>الصقها فوق واضغط حفظ (يقبل كذلك محتوى ملف Netscape من إضافة «Get cookies.txt LOCALLY»).</li>
          </ol>
        </details>

        <p id="dlMsg" class="muted" style="margin-bottom:8px"></p>

        <div id="dlResult" class="hidden" style="border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:16px;display:flex;gap:14px;flex-wrap:wrap">
          <img id="dlThumb" alt="" style="width:180px;max-width:100%;border-radius:10px;object-fit:cover"/>
          <div style="flex:1;min-width:220px">
            <div id="dlTitle" style="font-weight:700;margin-bottom:6px"></div>
            <div id="dlMeta" class="muted" style="font-size:12px;margin-bottom:10px"></div>
            <div class="field" style="margin-bottom:10px">
              <label for="dlChoice">الجودة والصيغة</label>
              <select id="dlChoice"></select>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <button type="button" class="primary" onclick="dlStart()" id="dlStartBtn">⤓ ابدأ التحميل</button>
              <button type="button" class="btn ghost hidden" onclick="dlBrowserDownload()" id="dlBrowserBtn" title="لما مزوّد الاستخراج يحمي الملف بـCloudflare">↗ نزّل في المتصفح</button>
              <span id="dlStartMsg" class="muted"></span>
            </div>
          </div>
        </div>

        <div class="surface-head" style="margin-top:10px">
          <div>
            <h2 class="surface-title" style="font-size:15px">الملفات الجارية والجاهزة</h2>
            <p class="surface-sub">روابط التحميل تنتهي بعد ساعة، والحد الأقصى لحجم الملف حسب إعدادات الخادم</p>
          </div>
        </div>
        <div id="dlJobs"><div class="muted">لا توجد تحميلات بعد</div></div>
      </section>

      <!-- Section: Nezuko API tools -->
      <section class="surface section-gap" data-section="apis">
        <div class="surface-head">
          <div>
            <h2 class="surface-title">أدوات API</h2>
            <p class="surface-sub">كل أدوات المزوّدين (ذكاء اصطناعي، توليد صور، تحميل، بحث، معلومات، أدوات نص) — اختار أداة، املأ القيم، وشوف النتيجة هنا</p>
          </div>
          <span class="meta-line" id="apiCount">جاري التحميل...</span>
        </div>

        <div class="form-row" style="margin-bottom:10px">
          <div class="field" style="margin-bottom:0">
            <input id="apiSearch" placeholder="ابحث: طقس، تيك توك، أنمي، صور..." oninput="apiFilter()"/>
          </div>
          <select id="apiCat" onchange="apiFilter()" style="max-width:220px"></select>
        </div>

        <div id="apiList" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;max-height:300px;overflow:auto;padding:2px"></div>

        <div id="apiRunBox" class="hidden" style="border:1px solid var(--line);border-radius:14px;padding:14px;margin-top:14px">
          <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;margin-bottom:10px">
            <div>
              <div id="apiRunName" class="mono" style="font-weight:700"></div>
              <div id="apiRunDesc" class="muted" style="font-size:12px"></div>
            </div>
            <span id="apiRunMethod" class="meta-line"></span>
          </div>
          <div id="apiFields" class="form-row" style="flex-wrap:wrap;gap:8px"></div>
          <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
            <button type="button" class="btn sm primary" onclick="apiRun()" id="apiRunBtn">▶ تشغيل</button>
            <span id="apiRunMsg" class="muted"></span>
          </div>
          <div id="apiMedia" style="margin-top:12px"></div>
          <pre id="apiOut" class="mono" dir="ltr" style="margin-top:10px;max-height:300px;overflow:auto;white-space:pre-wrap;font-size:12px"></pre>
        </div>
      </section>

      <!-- Section: Bug Reports Inbox -->
      <section class="surface section-gap" data-section="bugs">
        <div class="surface-head">
          <div>
            <h2 class="surface-title">صندوق بلاغات الأخطاء والملاحظات</h2>
            <p class="surface-sub">البلاغات الواردة من البوابة العامة — تُرسل أيضاً لحساب المالك عبر البوت الأساسي</p>
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            <span class="meta-line" id="bugCountMeta">0 بلاغ</span>
            <button type="button" class="btn sm ghost" onclick="act('bug-clear')">مسح المحلولة</button>
          </div>
        </div>
        <div class="bug-list" id="bugReportsList">
          <div class="muted">لا توجد بلاغات أخطاء مسجلة حتى الآن</div>
        </div>
      </section>

      <!-- Section: Security, Maintenance, Updates & Log -->
      <section class="grid-12 section-gap" data-section="security">
        <div class="surface col-5">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">الصيانة والأمان والتحديثات</h2>
              <p class="surface-sub">فحص التحديثات التلقائية وتدوير كلمة المرور</p>
            </div>
          </div>
          <div class="kv-row"><span class="kv-key">وضع الصيانة</span><span class="kv-val" id="maintState">-</span></div>
          <div class="kv-row"><span class="kv-key">فترة التحديث التلقائي</span><span class="kv-val">كل <span id="autoInt">60</span> دقيقة</span></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px">
            <button type="button" class="btn danger sm" onclick="setMaint(true)">تفعيل الصيانة</button>
            <button type="button" class="btn sm" onclick="setMaint(false)">إيقاف الصيانة</button>
            <button type="button" class="btn sm" onclick="rotatePw()">تغيير كلمة المرور</button>
            <button type="button" class="btn sm" onclick="checkUpdate()">فحص التحديثات</button>
            <button type="button" class="btn primary sm" onclick="applyUpdate()">تطبيق التحديث</button>
          </div>
          <p id="maintMsg" class="muted" style="margin-top:10px"></p>
          <p id="pwMsg" class="muted" style="margin-top:4px"></p>
          <p id="updMsg" class="muted" style="margin-top:4px"></p>
        </div>

        <div class="surface col-7">
          <div class="surface-head">
            <div>
              <h2 class="surface-title">سجل الأحداث المباشر</h2>
              <p class="surface-sub">أحداث النظام والربط والإعدادات</p>
            </div>
          </div>
          <div class="log-box" id="log"></div>
        </div>
      </section>
    </main>
  </div>
</div>

<div class="toast-wrap" id="toasts" aria-live="polite"></div>

<script>
const $ = (id) => document.getElementById(id);
let lastQR = null, qrObj = null, lastCmdSig = '';

function toast(msg, kind = 'ok'){
  const wrap = $('toasts');
  if(!wrap) return;
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => { el.remove(); }, 2800);
}

const SEC_LABELS = {
  all: 'نظرة شاملة',
  pairing: 'الربط والاتصال',
  settings: 'سلوك البوت',
  subbots: 'البوتات الفرعية',
  send: 'استوديو الإرسال',
  downloads: 'التحميلات',
  apis: 'أدوات API',
  bugs: 'بلاغات الأخطاء',
  commands: 'الأوامر والإحصائيات',
  security: 'الصيانة والسجل'
};

function showSection(sec, triggerBtn){
  document.querySelectorAll('#sideNav .side-btn, #mobileNav .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-sec') === sec);
  });
  if($('crumbSection')) $('crumbSection').textContent = SEC_LABELS[sec] || 'نظرة شاملة';
  document.querySelectorAll('[data-section]').forEach((el) => {
    const tags = (el.getAttribute('data-section') || '').split(/\\s+/);
    const visible = sec === 'all' || tags.includes(sec);
    el.classList.toggle('hidden', !visible);
  });
  if(triggerBtn && sec !== 'all') window.scrollTo({ top: 0, behavior: 'smooth' });
  if(sec === 'downloads') dlStatus();
  if(sec === 'apis') apiInit();
}

async function api(path, opts){
  const r = await fetch(path, opts);
  if(r.status === 401){ location.reload(); throw new Error('auth'); }
  if(r.status === 503){ location.reload(); throw new Error('maintenance'); }
  return r.json().catch(() => ({}));
}
function esc(s){
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
${COPY_HELPER_JS}

async function logout(){
  await api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'logout'})});
  location.reload();
}

${IJS}

let pairMainBusy = false;
function pairMainNow(){
  if(pairMainBusy) return;
  const phoneEl = $('ph');
  const modeEl = $('lm');
  const phone = (phoneEl && phoneEl.value || '').trim();
  const mode = (modeEl && modeEl.value) || 'code';
  if(mode === 'qr'){
    applyLogin();
    return;
  }
  if(phoneEl && document.activeElement === phoneEl) phoneEl.blur();
  if(modeEl && document.activeElement === modeEl) modeEl.blur();
  const el = $('ctrlMsg');
  const btn = $('pairMainBtn');
  pairMainBusy = true;
  if(btn) btn.disabled = true;
  if(el) el.textContent = 'جاري إصدار كود الربط...';
  api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action:'pair-main',phone,loginMode:mode})})
    .then(r => {
      if(r.error){
        const msg = /rate-?overlimit/i.test(r.error) ? formatPairErr(r.error, r.cooldownSeconds || 0) : r.error;
        if(el) el.textContent = '⚠ ' + msg;
        toast(msg, 'err');
      } else {
        const txt = r.pairingCode ? ('كود الربط: ' + r.pairingCode) : (r.message || 'تم');
        if(el) el.textContent = txt;
        toast(txt, 'ok');
        if(r.pairingCode){
          window._lastInstallSig = '';
          renderInstall({
            connected: false,
            pairingCode: r.pairingCode,
            pairingError: null,
            pairingCooldownUntil: 0,
            loginMode: 'code',
            configuredPhone: r.phone || phone
          });
        }
      }
      window._lastInstallSig = '';
      refresh();
    })
    .catch(e => { if(el) el.textContent = '⚠ ' + e.message; refresh(); })
    .finally(() => { pairMainBusy = false; if(btn) btn.disabled = false; });
}
function applyLogin(){
  const phone = ($('ph') && $('ph').value || '').trim();
  const mode = ($('lm') && $('lm').value) || 'code';
  api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({action:'set-login',phone,loginMode:mode})})
    .then(r => { const el=$('ctrlMsg'); const msg=r.message||'تم الحفظ'; if(el) el.textContent = msg; toast(msg, 'ok'); })
    .catch(e => { const el=$('ctrlMsg'); if(el) el.textContent = '⚠ ' + e.message; });
}

async function saveBotSettings(){
  const msgEl = $('bsMsg');
  try{
    const r = await api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        action:'save-bot-settings',
        public: $('bsPublic').checked,
        gconly: $('bsGconly').checked,
        autoread: $('bsAutoread').checked,
        anticall: $('bsAnticall').checked
      })});
    const m = r.message || (r.ok ? 'تم الحفظ' : 'فشل الحفظ');
    if(msgEl) msgEl.textContent = m;
    toast(m, r.ok ? 'ok' : 'err');
    refresh();
  } catch(e){ if(msgEl) msgEl.textContent = '⚠ ' + e.message; }
}

async function act(action, extra){
  if(action==='reset-session' && !confirm('نقل الجلسة الحالية لنسخة احتياطية وإعادة التشغيل؟')) return;
  if(action==='stop' && !confirm('إيقاف البوت الأساسي؟')) return;
  const el=$('ctrlMsg'); if(el) el.textContent='جاري التنفيذ...';
  try{
    const r = await api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action, ...(extra||{})})});
    const m = r.message || (r.ok ? 'تم' : 'فشل');
    if(el) el.textContent = m;
    toast(m, r.ok ? 'ok' : 'err');
    refresh();
  }catch(e){ if(el) el.textContent='⚠ '+e.message; toast(e.message, 'err'); }
}
async function sendMsg(){
  const el=$('ctrlMsg');
  try{
    const r = await api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'send',to:$('sendNum').value,text:$('sendMsg').value})});
    const m = r.ok ? ('✓ ' + (r.message||'تم الإرسال')) : ('⚠ '+(r.message||'فشل الإرسال'));
    if(el) el.textContent = m;
    toast(m, r.ok ? 'ok' : 'err');
  }catch(e){ if(el) el.textContent='⚠ '+e.message; }
}

let dlInfo = null, dlPolling = false;

function dlMsg(text, kind){
  const el = $('dlMsg');
  if(!el) return;
  el.textContent = text || '';
  el.style.color = kind === 'err' ? 'var(--err)' : (kind === 'ok' ? 'var(--acc)' : '');
}

async function dlStatus(){
  let s;
  try{ s = await api('/api/downloads'); }catch(e){ return; }
  const eng = s.engine || {};
  if($('dlEngine')) $('dlEngine').textContent = (eng.installed
    ? ('yt-dlp ' + (eng.version || ''))
    : (eng.installing ? 'جاري تثبيت المحرّك...' : 'المحرّك غير مثبّت')) + (s.proxy ? ' · بروكسي ✓' : '');
  const box = $('dlSetupBox');
  if(box) box.classList.toggle('hidden', !!eng.installed);
  renderDlCookieState(s.cookies);
  const jobs = s.jobs || [];
  const active = jobs.filter(function(j){ return j.status === 'running' || j.status === 'queued'; }).length;
  if($('navDlCount')) $('navDlCount').textContent = active;
  renderDlJobs(jobs);
  if(active) setTimeout(dlStatus, 2500);
}

function renderDlCookieState(c){
  const el = $('dlCookieState');
  if(!el) return;
  if(!c || !c.present){ el.textContent = 'لا توجد كوكيز محفوظة'; el.style.color = ''; return; }
  // The backend only says "verified" after YouTube actually accepted the file,
  // so an old/rejected file can never show as ready here.
  const parts = [c.healthText || 'محمّلة'];
  if(c.count) parts.push(c.count + ' كوكي');
  try{
    if(c.checkedAt) parts.push('اتفحصت ' + new Date(c.checkedAt).toLocaleString('ar-EG'));
    else if(c.updatedAt) parts.push('آخر تحديث ' + new Date(c.updatedAt).toLocaleDateString('ar-EG'));
  }catch(e){}
  el.textContent = parts.join(' · ');
  const bad = c.health === 'rejected' || c.health === 'expired' || c.health === 'blocked';
  el.style.color = c.health === 'verified' ? 'var(--acc)' : bad ? 'var(--err)' : '';
}

async function dlTestCookies(afterSave){
  const msg = $('dlCookieMsg');
  const btn = $('dlCookieTestBtn');
  if(btn) btn.disabled = true;
  if(msg) msg.textContent = afterSave ? 'تم الحفظ — بختبرها على يوتيوب...' : 'جاري اختبار الكوكيز على يوتيوب...';
  try{
    const r = await api('/api/downloads/cookies/test', {method:'POST'});
    if(r && r.ok === false) throw new Error(r.error || 'فشل الاختبار');
    renderDlCookieState(r);
    if(msg) msg.textContent = (r.health === 'verified' || r.health === 'login_ok') ? 'الكوكيز شغالة ✓' : (r.healthText || 'تم الاختبار');
  }catch(e){ if(msg) msg.textContent = '⚠ ' + e.message; }
  finally{ if(btn) btn.disabled = false; }
}

async function dlSaveCookies(){
  const box = $('dlCookieText');
  const text = (box && box.value || '').trim();
  const msg = $('dlCookieMsg');
  if(!text){ if(msg) msg.textContent = 'الصق الكوكيز الأول.'; return; }
  if(msg) msg.textContent = 'جاري الحفظ...';
  try{
    const r = await api('/api/downloads/cookies', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({text})});
    if(r && r.ok === false) throw new Error(r.error || 'فشل الحفظ');
    if(msg) msg.textContent = 'تم حفظ ' + (r.saved || 0) + ' كوكي';
    if(box) box.value = '';
    renderDlCookieState(r);
    toast('تم حفظ كوكيز التحميل', 'ok');
    dlTestCookies(true);
  }catch(e){ if(msg) msg.textContent = '⚠ ' + e.message; }
}

async function dlClearCookies(){
  const msg = $('dlCookieMsg');
  if(msg) msg.textContent = 'جاري الحذف...';
  try{
    const r = await api('/api/downloads/cookies/clear', {method:'POST'});
    if(msg) msg.textContent = r && r.removed ? 'تم الحذف' : 'لا يوجد ملف محفوظ من اللوحة';
    renderDlCookieState(r);
  }catch(e){ if(msg) msg.textContent = '⚠ ' + e.message; }
}

async function dlInstall(){
  const el = $('dlSetupMsg');
  if(el) el.textContent = 'جاري تنزيل المحرّك من GitHub...';
  try{
    const r = await api('/api/downloads/setup', {method:'POST'});
    if(r && r.ok === false) throw new Error(r.error || 'فشل التثبيت');
    if(el) el.textContent = 'بدأ التثبيت، انتظر دقيقة تقريباً ثم اضغط فحص الرابط.';
    setTimeout(dlStatus, 5000);
  }catch(e){ if(el) el.textContent = '⚠ ' + e.message; }
}

async function dlProbe(){
  const urlEl = $('dlUrl');
  const url = (urlEl && urlEl.value || '').trim();
  if(!url){ dlMsg('الصق رابط أولاً.', 'err'); return; }
  const btn = $('dlProbeBtn'); if(btn) btn.disabled = true;
  dlMsg('جاري قراءة بيانات الرابط...');
  try{
    const r = await api('/api/downloads/probe', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url})});
    if(!r.ok){
      dlMsg('⚠ ' + (r.error || 'فشل الفحص'), 'err');
      if(r.code === 'YTDLP_MISSING'){ const b = $('dlSetupBox'); if(b) b.classList.remove('hidden'); }
      if(/كوكيز|بوت/.test(r.error || '')){ const cbox = document.querySelector('.dl-cookie-box'); if(cbox) cbox.open = true; }
      const res = $('dlResult'); if(res) res.classList.add('hidden');
      return;
    }
    dlInfo = r;
    const res = $('dlResult'); if(res) res.classList.remove('hidden');
    const thumb = $('dlThumb');
    if(thumb){
      if(r.thumbnail){ thumb.src = r.thumbnail; thumb.style.display = ''; }
      else { thumb.removeAttribute('src'); thumb.style.display = 'none'; }
    }
    if($('dlTitle')) $('dlTitle').textContent = r.title || 'وسائط';
    const meta = [];
    if(r.site) meta.push(r.site);
    if(r.remote) meta.push('استخراج خارجي');
    const browserBtn = $('dlBrowserBtn');
    if(browserBtn) browserBtn.classList.toggle('hidden', !r.remote);
    if(r.duration) meta.push('⏱ ' + r.duration);
    if(r.uploader) meta.push('👤 ' + r.uploader);
    if(r.isLive) meta.push('بث مباشر');
    if($('dlMeta')) $('dlMeta').textContent = meta.join(' • ');
    const sel = $('dlChoice');
    if(sel){
      sel.innerHTML = '';
      const gv = document.createElement('optgroup'); gv.label = 'فيديو';
      (r.choices || []).forEach(function(c){ const o = document.createElement('option'); o.value = c.id; o.textContent = c.label; gv.appendChild(o); });
      sel.appendChild(gv);
      const ga = document.createElement('optgroup'); ga.label = 'صوت فقط (M4A / MP3)';
      (r.audioChoices || []).forEach(function(c){ const o = document.createElement('option'); o.value = c.id; o.textContent = c.label; ga.appendChild(o); });
      sel.appendChild(ga);
    }
    dlMsg('تم العثور على الوسائط. اختار الجودة واضغط ابدأ التحميل.', 'ok');
  }catch(e){ dlMsg('⚠ ' + e.message, 'err'); }
  finally{ if(btn) btn.disabled = false; }
}

async function dlStart(){
  if(!dlInfo){ dlMsg('افحص الرابط أولاً.', 'err'); return; }
  const sel = $('dlChoice');
  const choiceId = sel && sel.value;
  if(!choiceId){ dlMsg('اختار الجودة.', 'err'); return; }
  const btn = $('dlStartBtn'); if(btn) btn.disabled = true;
  try{
    const r = await api('/api/downloads/start', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({url: dlInfo.url, choiceId: choiceId, title: dlInfo.title, thumbnail: dlInfo.thumbnail, remote: !!dlInfo.remote})});
    if(!r.ok) throw new Error(r.error || 'فشل بدء التحميل');
    if($('dlStartMsg')) $('dlStartMsg').textContent = 'أضيف للقائمة';
    toast('بدأ التحميل', 'ok');
    dlStatus();
  }catch(e){ if($('dlStartMsg')) $('dlStartMsg').textContent = '⚠ ' + e.message; }
  finally{ if(btn) btn.disabled = false; }
}

async function dlBrowserDownload(){
  if(!dlInfo){ dlMsg('افحص الرابط أولاً.', 'err'); return; }
  const sel = $('dlChoice');
  const choiceId = sel && sel.value;
  if(!choiceId){ dlMsg('اختار الجودة.', 'err'); return; }
  const btn = $('dlBrowserBtn'); if(btn) btn.disabled = true;
  try{
    const r = await api('/api/downloads/remote-link', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({url: dlInfo.url, choiceId: choiceId})});
    if(!r.ok) throw new Error(r.error || 'تعذّر تجهيز الرابط');
    window.open('/api/downloads/remote-file?id=' + encodeURIComponent(r.id), '_blank');
    if($('dlStartMsg')) $('dlStartMsg').textContent = 'فتحنا التحميل في المتصفح';
  }catch(e){ if($('dlStartMsg')) $('dlStartMsg').textContent = '⚠ ' + e.message; }
  finally{ if(btn) btn.disabled = false; }
}

/* ---------------- API tools (all provider endpoints) ---------------- */
let apiCatalog = null;
let apiSelected = null;

async function apiInit(){
  if(!apiCatalog){
    try{
      const r = await api('/api/apis');
      if(!r.ok) return;
      apiCatalog = r.apis || [];
      if($('apiCount')) $('apiCount').textContent = apiCatalog.length + ' أداة';
      if($('navApiCount')) $('navApiCount').textContent = apiCatalog.length;
      const cat = $('apiCat');
      if(cat){
        cat.innerHTML = '<option value="">كل الأقسام</option>' + (r.categories || [])
          .map(function(c){ return '<option value="' + esc(c.id) + '">' + esc(c.label) + '</option>'; }).join('');
      }
    }catch(e){ return; }
  }
  apiFilter();
}

function apiFilter(){
  const wrap = $('apiList'); if(!wrap) return;
  const q = (($('apiSearch') && $('apiSearch').value) || '').trim().toLowerCase();
  const cat = ($('apiCat') && $('apiCat').value) || '';
  const items = (apiCatalog || []).filter(function(a){
    return (!cat || a.category === cat)
      && (!q || (a.name + ' ' + a.description + ' ' + a.path).toLowerCase().indexOf(q) >= 0);
  });
  if(!items.length){ wrap.innerHTML = '<div class="muted">مفيش أداة مطابقة</div>'; return; }
  wrap.innerHTML = items.map(function(a){
    return '<button type="button" class="btn sm ghost" style="display:block;text-align:start;overflow:hidden" data-n="' + esc(a.name) + '" onclick="apiPick(this.dataset.n)" title="' + esc(a.description) + '">'
      + '<span class="mono" style="font-size:11px">' + esc(a.name) + '</span><br>'
      + '<span class="muted" style="font-size:11px">' + esc(a.description || '') + (a.provider ? ' · ' + esc(a.provider) : '') + '</span></button>';
  }).join('');
}

function apiPick(name){
  const found = (apiCatalog || []).find(function(a){ return a.name === name; });
  if(!found) return;
  apiSelected = found;
  if($('apiRunBox')) $('apiRunBox').classList.remove('hidden');
  if($('apiRunName')) $('apiRunName').textContent = found.name;
  if($('apiRunDesc')) $('apiRunDesc').textContent = found.description || '';
  if($('apiRunMethod')) $('apiRunMethod').textContent = found.method + (found.provider ? ' · ' + found.provider : '');
  if($('apiOut')) $('apiOut').textContent = '';
  if($('apiMedia')) $('apiMedia').innerHTML = '';
  if($('apiRunMsg')) $('apiRunMsg').textContent = '';
  const box = $('apiFields');
  if(!box) return;
  const params = found.params || [];
  box.innerHTML = params.length ? params.map(function(p){
    const label = esc(p.name) + (p.required ? ' *' : '');
    if(p.type === 'boolean'){
      return '<div class="field" style="margin-bottom:0;min-width:170px;flex:1"><label>' + label + '</label>'
        + '<select data-p="' + esc(p.name) + '"><option value="">—</option><option value="true">true</option><option value="false">false</option></select></div>';
    }
    return '<div class="field" style="margin-bottom:0;min-width:170px;flex:1"><label>' + label + '</label>'
      + '<input data-p="' + esc(p.name) + '" class="' + (/url|image|file|img/i.test(p.name) ? 'ltr mono' : '') + '" dir="auto" placeholder="' + esc(p.name === 'file' || p.name === 'image' ? 'رابط صورة (https://...)' : (p.type || 'text')) + '"/></div>';
  }).join('') : '<div class="muted">الأداة مش محتاجة قيم</div>';
}

async function apiRun(){
  if(!apiSelected) return;
  const params = {};
  document.querySelectorAll('#apiFields [data-p]').forEach(function(el){
    if(el.value !== '') params[el.dataset.p] = el.value;
  });
  const btn = $('apiRunBtn'); if(btn) btn.disabled = true;
  if($('apiRunMsg')) $('apiRunMsg').textContent = 'جاري التشغيل...';
  try{
    const r = await api('/api/apis/run', {method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({name: apiSelected.name, params: params})});
    if(!r.ok) throw new Error(r.error || 'فشل التشغيل');
    const res = r.result || {};
    if($('apiRunMsg')) $('apiRunMsg').textContent = 'HTTP ' + (res.status || '') + (res.ok === false ? ' — رجّعت خطأ' : '');
    const media = $('apiMedia');
    if(media){
      media.innerHTML = '';
      const type = String(res.contentType || '');
      if(res.kind === 'media' && res.mediaUrl){
        if(type.indexOf('image/') === 0) media.innerHTML = '<img alt="" src="' + res.mediaUrl + '" style="max-width:100%;border-radius:12px"/>';
        else if(type.indexOf('audio/') === 0) media.innerHTML = '<audio controls src="' + res.mediaUrl + '"></audio>';
        else if(type.indexOf('video/') === 0) media.innerHTML = '<video controls src="' + res.mediaUrl + '" style="max-width:100%;border-radius:12px"></video>';
        else media.innerHTML = '<a class="btn sm" href="' + res.mediaUrl + '" target="_blank" rel="noopener">فتح الملف</a>';
      } else {
        const data = res.data || {};
        const link = data.url || data.download_url || data.image || data.thumbnail || data.audio_url
          || (data.data && (data.data.url || data.data.download_url));
        if(typeof link === 'string' && /^https?:/i.test(link)){
          const lower = String(link).toLowerCase();
          const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].some(function(ext){ return lower.indexOf(ext) >= 0; })
            || apiSelected.category === 'aiimg';
          media.innerHTML = isImage
            ? '<img alt="" src="' + esc(link) + '" style="max-width:100%;border-radius:12px"/>'
            : '<a class="btn sm" href="' + esc(link) + '" target="_blank" rel="noopener">فتح الرابط</a>';
        }
      }
    }
    if($('apiOut')) $('apiOut').textContent = res.kind === 'json' ? JSON.stringify(res.data == null ? res.text : res.data, null, 2) : String(res.text || '');
  }catch(e){ if($('apiRunMsg')) $('apiRunMsg').textContent = '⚠ ' + e.message; }
  finally{ if(btn) btn.disabled = false; }
}

function dlStatText(job){
  if(job.status === 'queued') return 'في الانتظار';
  if(job.status === 'running') return job.indeterminate ? 'جاري التحميل' : 'جاري التحميل ' + (job.percent || 0) + '%';
  if(job.status === 'done') return 'جاهز للتحميل';
  if(job.status === 'cancelled') return 'ملغي';
  return 'فشل';
}

function renderDlJobs(jobs){
  const wrap = $('dlJobs');
  if(!wrap) return;
  if(!jobs.length){ wrap.innerHTML = '<div class="muted">لا توجد تحميلات بعد</div>'; return; }
  wrap.innerHTML = jobs.map(function(job){
    const pct = Math.max(0, Math.min(100, job.status === 'done' ? 100 : (job.percent || 0)));
    const meta = [];
    if(job.status === 'running'){ if(job.downloadedText) meta.push('اتنزّل ' + job.downloadedText); if(job.speed) meta.push(job.speed); if(job.eta) meta.push('ETA ' + job.eta); }
    if(job.size) meta.push(job.sizeText || '');
    if(job.error) meta.push(job.error);
    const actions = [];
    if(job.fileReady) actions.push('<a class="btn sm primary" href="/api/downloads/file?id=' + encodeURIComponent(job.id) + '">⤓ تحميل الملف</a>');
    if(job.browserLink) actions.push('<a class="btn sm primary" href="' + esc(job.browserLink) + '" target="_blank" rel="noopener">↗ نزّل في المتصفح</a>');
    if(job.status === 'running' || job.status === 'queued') actions.push('<button type="button" class="btn sm danger" data-id="' + job.id + '" onclick="dlCancel(this.dataset.id)">إلغاء</button>');
    else actions.push('<button type="button" class="btn sm ghost" data-id="' + job.id + '" onclick="dlRemove(this.dataset.id)">حذف</button>');
    return '<div style="border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:10px">'
      + '<div style="display:flex;gap:10px;justify-content:space-between;align-items:flex-start;flex-wrap:wrap">'
      + '<div style="flex:1;min-width:180px"><div style="font-weight:600;font-size:13px">' + esc(job.title || job.url) + '</div>'
      + '<div class="muted" style="font-size:11px;margin-top:3px">' + esc(dlStatText(job) + (meta.filter(Boolean).length ? ' • ' + meta.filter(Boolean).join(' • ') : '')) + '</div></div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap">' + actions.join('') + '</div></div>'
      + '<div class="bar-track" style="margin-top:9px"><div class="bar-fill' + ((job.indeterminate && job.status === 'running') ? ' indeterminate' : '') + '" style="' + ((job.indeterminate && job.status === 'running') ? '' : 'transform:scaleX(' + (pct / 100) + ')') + '"></div></div>'
      + '</div>';
  }).join('');
}

async function dlCancel(id){
  await api('/api/downloads/cancel', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id: id})});
  dlStatus();
}
async function dlRemove(id){
  await api('/api/downloads/remove', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id: id})});
  dlStatus();
}

async function checkUpdate(){
  const el=$('updMsg'); if(el) el.textContent='جاري الفحص...';
  const r = await api('/api/update-check');
  if(el) el.textContent = r.error ? ('⚠ '+r.error) : (r.upToDate ? '✓ محدث لآخر إصدار' : ('⬇ متاح تحديث: '+r.download.length+' ملف'));
}
async function applyUpdate(){
  const el=$('updMsg'); if(el) el.textContent='جاري التحديث...';
  await api('/api/update',{method:'POST'});
  if(el) el.textContent='⏳ يتم تطبيق التحديث...';
}

async function setMaint(on){
  const r = await api('/api/maintenance',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:!!on})});
  const el=$('maintMsg'); if(el) el.textContent = r.message || 'تم';
  toast(r.message || 'تم', 'ok');
  refresh();
}
async function rotatePw(){
  if(!confirm('توليد كلمة مرور جديدة وإنهاء الجلسات الأخرى؟')) return;
  const r = await api('/api/rotate-password',{method:'POST'});
  const el=$('pwMsg');
  if(el){
    if(r.password){
      el.innerHTML = 'كلمة المرور الجديدة: <span class="mono ltr" style="color:var(--acc)">' + esc(r.password) + '</span> <button type="button" class="btn sm ghost" data-pw="' + esc(r.password) + '" onclick="copyCodeValue(this.dataset.pw, this)">نسخ</button>';
    } else {
      el.textContent = 'فشل التوليد';
    }
  }
  if(r.password) toast('تم توليد كلمة مرور جديدة', 'ok');
}

async function loadCommands(){
  const q = $('cmdSearch').value || '';
  const cat = $('cmdCat').value || '';
  const r = await api('/api/commands?q='+encodeURIComponent(q)+'&cat='+encodeURIComponent(cat));
  if(!r.ok) return;
  const sel = $('cmdCat');
  if(sel && sel.options.length <= 1 && r.categories){
    for(const c of r.categories){ const o=document.createElement('option'); o.value=c.id; o.textContent=c.label+' ('+c.count+')'; sel.appendChild(o); }
  }
  const sig = r.commands.map(c => c.primary).join('|') + '#' + r.filtered;
  if(sig === lastCmdSig) return; lastCmdSig = sig;
  const list = $('cmdList');
  if(list) list.innerHTML = r.commands.map(c =>
    '<button type="button" class="cmd-card" title="اضغط لنسخ الأمر" data-cmd="' + esc('.' + c.primary) + '" onclick="copyCodeValue(this.dataset.cmd, this)">'
    + '<div class="cmd-card-top"><span class="cmd-code">.' + esc(c.primary) + '</span><span class="cmd-meta">' + esc(c.categoryLabel) + '</span></div>'
    + '<div class="cmd-desc">' + esc(c.description || c.primary) + '</div>'
    + '</button>'
        ).join('') || '<div class="muted">لا توجد أوامر مطابقة للبحث.</div>';
  const meta=$('cmdMeta'); if(meta) meta.textContent = r.filtered+' من '+r.total+' أمر'+(r.truncated?' (مقتطع)':'');
}

function fmtUptime(sec){
  const s=Math.floor(sec||0), d=Math.floor(s/86400), h=Math.floor((s%86400)/3600), m=Math.floor((s%3600)/60);
  return (d?d+'d ':'')+h+'h '+m+'m';
}
function renderQR(qr){
  if(!qr){ const e=$('qr'); if(e) e.innerHTML=''; lastQR=null; return; }
  if(qr===lastQR) return; lastQR=qr;
  const e=$('qr'); if(!e) return; e.innerHTML='';
  try{ qrObj = new QRCode(e,{text:qr,width:200,height:200,correctLevel:QRCode.CorrectLevel.M}); }
  catch(e2){ e.textContent=qr; }
}

async function refresh(){
  let s;
  try{ s = await api('/api/status'); }catch(e){ return; }

  const connEl = $('k-admin-conn');
  if(s.connected){
    if(connEl){ connEl.textContent = 'متصل ✓'; connEl.className = 'kpi-val ok'; }
    if($('topConnLabel')) $('topConnLabel').textContent = 'متصل بواتساب ✓';
    if($('navConnBadge')) $('navConnBadge').textContent = 'متصل';
  } else {
    const isWait = s.connection === 'connecting' || s.connection === 'starting';
    if(connEl){ connEl.textContent = isWait ? 'جاري الاتصال' : 'غير متصل'; connEl.className = isWait ? 'kpi-val warn' : 'kpi-val err'; }
    if($('topConnLabel')) $('topConnLabel').textContent = isWait ? 'جاري الاتصال...' : 'غير متصل';
    if($('navConnBadge')) $('navConnBadge').textContent = isWait ? 'انتظار' : 'متوقف';
  }

  if($('s-reg')) $('s-reg').textContent = s.sessionRegistered ? 'جلسة مسجلة' : 'غير مسجلة';
  if($('s-mode')) $('s-mode').textContent = s.loginMode === 'qr' ? 'QR' : 'Pairing Code';
  if($('s-phone')) $('s-phone').textContent = s.configuredPhone || s.phone || '-';
  if($('s-name')) $('s-name').textContent = s.name || '-';
  if($('s-plugins')) $('s-plugins').textContent = s.commands || 0;
  if($('s-mem')) $('s-mem').textContent = (s.memoryMB || 0) + ' MB ذاكرة';
  if($('s-uptime')) $('s-uptime').textContent = fmtUptime(s.uptimeSec || 0);
  if($('s-commit')) $('s-commit').textContent = s.commit || 'v2.0.0';
  if($('autoInt') && s.autoUpdateIntervalMin) $('autoInt').textContent = s.autoUpdateIntervalMin;
  if($('navCmdCount')) $('navCmdCount').textContent = s.commands || 0;

  if(s.stats){
    if($('k-admin-users')) $('k-admin-users').textContent = s.stats.usersCount || 0;
    if($('k-admin-groups')) $('k-admin-groups').textContent = (s.stats.groupsCount || 0) + ' مجموعة · ' + (s.stats.chatsCount || 0) + ' محادثة';
    if($('k-admin-hits')) $('k-admin-hits').textContent = s.stats.totalCommandsRun || 0;
    if($('k-admin-cmds')) $('k-admin-cmds').textContent = (s.commands || 0) + ' أمر مفعّل';

    const topWrap = $('topCmdBars');
    const top = s.stats.topCommands || [];
    if(topWrap && top.length){
      const maxH = Math.max(1, ...top.map((t) => t.hits));
      topWrap.innerHTML = top.map((t) => {
        const pct = Math.max(8, Math.round((t.hits / maxH) * 100));
        return '<div class="bar-row">'
          + '<div class="bar-head"><span class="mono ltr">.' + esc(t.name) + '</span><span class="mono">' + t.hits + '</span></div>'
          + '<div class="bar-track"><div class="bar-fill" style="transform:scaleX(' + (pct / 100) + ')"></div></div>'
          + '</div>';
      }).join('');
    }
  }

  if(s.botSettings){
    if($('navModeBadge')) $('navModeBadge').textContent = s.botSettings.public ? 'عام' : 'خاص';
    const actId = document.activeElement ? document.activeElement.id : '';
    if(!['bsPublic','bsGconly','bsAutoread','bsAnticall'].includes(actId)){
      if($('bsPublic')) $('bsPublic').checked = !!s.botSettings.public;
      if($('bsGconly')) $('bsGconly').checked = !!s.botSettings.gconly;
      if($('bsAutoread')) $('bsAutoread').checked = !!s.botSettings.autoread;
      if($('bsAnticall')) $('bsAnticall').checked = !!s.botSettings.anticall;
    }
  }

  const mb=$('maintBanner'); if(mb) mb.className = s.maintenance ? 'maint-banner' : 'maint-banner hidden';
  if($('maintState')) $('maintState').textContent = s.maintenance ? 'مفعّل' : 'متوقف';

  try{ renderInstall(s); }catch(e){}

  const subs = s.subBots || [];
  if($('subCountMeta')) $('subCountMeta').textContent = subs.length + ' مسجل';
  if($('navSubCount')) $('navSubCount').textContent = subs.length;
  const tb = $('subBotsTable');
  if(tb){
    tb.innerHTML = subs.length ? subs.map(sb =>
      '<tr>'
      + '<td class="ltr mono">+'+esc(sb.phone)+'</td>'
      + '<td>'+esc(sb.customName || sb.waName || '-')+'</td>'
      + '<td class="mono ltr">'+esc(sb.prefix || '.')+'</td>'
      + '<td class="mono">'+esc(sb.pairStatus)+'</td>'
      + '<td>'+(sb.paused ? 'متوقف مؤقتاً' : (sb.mode === 'self' ? 'خاص' : 'عام'))+'</td>'
      + '<td><div style="display:flex;gap:6px;flex-wrap:wrap">'
      + '<button type="button" class="btn sm" onclick="act(\\'sub-toggle-pause\\',{phone:\\''+esc(sb.phone)+'\\'})">'+(sb.paused ? 'تفعيل' : 'إيقاف مؤقت')+'</button>'
      + '<button type="button" class="btn sm" onclick="act(\\'sub-stop\\',{phone:\\''+esc(sb.phone)+'\\'})">فصل</button>'
      + '<button type="button" class="btn sm danger" onclick="act(\\'sub-reset\\',{phone:\\''+esc(sb.phone)+'\\'})">حذف الجلسة</button>'
      + '</div></td></tr>'
    ).join('') : '<tr><td colspan="6" class="muted">لا توجد بوتات فرعية مسجلة</td></tr>';
  }

  const bugs = s.bugReports || [];
  const openBugs = bugs.filter((b) => b.status !== 'resolved').length;
  if($('navBugCount')) $('navBugCount').textContent = openBugs;
  if($('bugCountMeta')) $('bugCountMeta').textContent = openBugs + ' مفتوح · ' + bugs.length + ' إجمالي';
  const bugWrap = $('bugReportsList');
  if(bugWrap){
    bugWrap.innerHTML = bugs.length ? bugs.map((b) =>
      '<div class="bug-item' + (b.status === 'resolved' ? ' resolved' : '') + '">'
      + '<div class="bug-item-head">'
      + '<div><strong>' + esc(b.title || 'بلاغ خطأ') + '</strong> <span class="mono" style="font-size:11px;color:var(--dim)">' + esc(b.id) + '</span></div>'
      + '<div style="display:flex;gap:6px">'
      + '<button type="button" class="btn sm" onclick="act(\\'bug-resolve\\',{id:\\'' + esc(b.id) + '\\'})">' + (b.status === 'resolved' ? 'إعادة فتح' : 'تم الحل ✓') + '</button>'
      + '<button type="button" class="btn sm danger" onclick="act(\\'bug-delete\\',{id:\\'' + esc(b.id) + '\\'})">حذف</button>'
      + '</div></div>'
      + '<div class="bug-item-meta">'
      + '<span>' + esc(b.category || 'bug') + '</span>'
      + (b.commandRef ? '<span>·</span><span class="mono ltr">' + esc(b.commandRef) + '</span>' : '')
      + (b.contact ? '<span>·</span><span class="ltr">' + esc(b.contact) + '</span>' : '')
      + '<span>·</span><span>' + (b.deliveredToOwner ? 'أُرسل للمالك ✓' : 'محفوظ باللوحة') + '</span>'
      + '</div>'
      + '<div class="bug-item-text">' + esc(b.details || '') + '</div>'
      + '</div>'
    ).join('') : '<div class="muted">لا توجد بلاغات أخطاء مسجلة حتى الآن</div>';
  }

  const log=$('log');
  if(log){
    log.innerHTML = (s.events||[]).map(e => {
      const t = new Date(e.ts || Date.now()).toLocaleTimeString();
      return '<div class="log-line"><span class="log-time">'+esc(t)+'</span><span class="log-msg">'+esc(e.text||'')+'</span></div>';
    }).join('') || '<div class="muted">لا توجد أحداث</div>';
    log.scrollTop = log.scrollHeight;
  }
}

${AMBIENT_EFFECTS_JS}

// Start on the overview exactly like the sidebar/mobile nav say, so no section
// is stacked on top of another before the first click.
showSection('all');
setInterval(refresh, 3000);
setInterval(loadCommands, 15000);
refresh();
loadCommands();
dlStatus();
initAmbientCanvas();
</script>
</body>
</html>`;
}

/* =====================================================================
 * 404 — same shell, header and typography as every other panel page
 * ===================================================================== */
export function renderToolsPageHtml() {
	return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="emerald">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>أدوات يونو — بحث وتحميل وصناعة مستندات</title>
${SHARED_HEAD_ASSETS}
<style>${PANEL_CSS}</style>
${PANEL_MOTION_JS}
</head>
<body>
<canvas id="ambientCanvas" aria-hidden="true"></canvas>

<header class="topbar">
  <div class="topbar-inner">
    <a class="wordmark" href="/">
      <span class="wordmark-icon">Y</span>
      <span>أدوات يونو</span>
    </a>
    <nav class="topnav" aria-label="التنقل">
      <a href="/">البوابة</a>
      <a href="/tools">الأدوات</a>
      <a href="#video">فيديو</a>
      <a href="#images">صور</a>
      <a href="#docs">مستندات</a>
      <a href="#gen">توليد صور</a>
    </nav>
    <div class="top-cta">
      <a class="btn sm ghost" href="/admin">لوحة الإدارة</a>
    </div>
  </div>
</header>

<main class="container">
  <section class="tool-hero reveal" aria-label="أدوات يونو المجانية">
    <div>
      <div class="tool-kicker"><span class="dot-live" aria-hidden="true"></span> مجاني للجميع · بدون تسجيل · بدون مفاتيح</div>
      <h1 class="tool-hero-title">كل الأدوات اللي ممكن تحتاجها في مكان واحد</h1>
      <p class="tool-hero-desc">ابحث وحمّل فيديوهات وأغاني بأي جودة، ابحث عن صور من عدة مواقع دفعة واحدة، اقرأ مستند PDF/Word/Excel من رابط، أو أنشئ مستندك الخاص ونزّله فورًا.</p>
      <div class="tool-hero-actions">
        <a class="btn primary" href="#video">ابدأ بالفيديو</a>
        <a class="btn" href="#images">بحث الصور</a>
        <a class="btn" href="#docs">المستندات</a>
      </div>
    </div>
    <div class="tool-hero-side">
      <div class="tool-chip"><span>بحث وتحميل فيديو وأغاني بكل الجودات</span><b>01</b></div>
      <div class="tool-chip"><span>صور من عدة مصادر في بحث واحد</span><b>02</b></div>
      <div class="tool-chip"><span>PDF · Word · Excel · CSV — قراءة وإنشاء</span><b>03</b></div>
      <span class="meta-line" id="toolsEngine">جاري الفحص...</span>
    </div>
  </section>

  <!-- Videos -->
  <section class="surface section-gap" id="video">
    <div class="surface-head">
      <div>
        <h2 class="surface-title"><span class="tool-step">١</span>بحث وتحميل الفيديو والأغاني</h2>
        <p class="surface-sub">ابحث بالاسم (يوتيوب، ساوند كلاود وغيرها) أو الصق رابط مباشر، اختار الجودة ثم نزّل الملف.</p>
      </div>
    </div>
    <div class="form-row tool-actions">
      <div class="field" style="margin-bottom:0">
        <input id="tvQuery" placeholder="اكتب اسم الفيديو أو الأغنية..." onkeydown="if(event.key==='Enter'){event.preventDefault();tvSearch();}"/>
      </div>
      <button type="button" class="btn primary" id="tvSearchBtn" onclick="tvSearch()">بحث</button>
    </div>
    <p class="hint" style="margin:10px 0 0">يدعم يوتيوب · تيك توك · فيسبوك · إنستجرام · تويتر/X · ساوند كلاود · وأي رابط وسائط مباشر. لو موقع رفض الطلب من عنوان الخادم، ضع ملف كوكيز Netscape في <span class="mono">data/yt-cookies.txt</span>.</p>
    <p id="tvMsg" class="muted" style="margin:10px 0 0"></p>
    <div class="ctl-row">
      <label class="ctl"><span class="ctl-label">عدد النتائج</span>
        <select id="tvLimit">
          <option value="5">5 نتائج</option>
          <option value="8" selected>8 نتائج</option>
          <option value="12">12 نتيجة</option>
        </select>
      </label>
      <span class="hint" style="margin:0">النتائج مرتبة حسب صلة البحث — اضغط «تحميل» لاختيار الجودة.</span>
    </div>
    <div id="tvResults" class="tool-grid" style="margin-top:12px"></div>

    <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--line)">
      <div style="font-size:13.5px;font-weight:700;margin-bottom:8px">تحميل من رابط مباشر</div>
      <div class="form-row tool-actions">
        <div class="field" style="margin-bottom:0">
          <input id="tvUrl" class="ltr mono" dir="ltr" placeholder="https://www.youtube.com/watch?v=..."/>
        </div>
        <button type="button" class="btn" id="tvProbeBtn" onclick="tvProbe()">فحص الرابط</button>
      </div>
    </div>

    <div id="tvPick" class="hidden" style="margin-top:14px;border:1px solid var(--line);border-radius:14px;padding:14px">
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        <img id="tvThumb" alt="" style="width:150px;max-width:100%;border-radius:10px;object-fit:cover"/>
        <div style="flex:1;min-width:220px">
          <div id="tvTitle" style="font-weight:700;margin-bottom:6px"></div>
          <div id="tvMeta" class="muted" style="font-size:12px;margin-bottom:10px"></div>
          <div class="field" style="margin-bottom:10px">
            <label for="tvChoice">الجودة / الصيغة</label>
            <select id="tvChoice"></select>
          </div>
          <button type="button" class="primary" id="tvStartBtn" onclick="tvStart()">⤓ ابدأ التحميل</button>
          <span id="tvStartMsg" class="muted" style="margin-inline-start:10px"></span>
        </div>
      </div>
    </div>

    <div style="margin-top:16px">
      <div style="font-size:13.5px;font-weight:700;margin-bottom:8px">تحميلاتك</div>
      <div id="tvJobs"><div class="muted">لا توجد تحميلات بعد</div></div>
    </div>
  </section>

  <!-- Images -->
  <section class="surface section-gap" id="images">
    <div class="surface-head">
      <div>
        <h2 class="surface-title"><span class="tool-step">٢</span>بحث الصور</h2>
        <p class="surface-sub">ابحث في عدة مواقع صور مجانية دفعة واحدة (بدون مفاتيح).</p>
      </div>
    </div>
    <div class="form-row tool-actions">
      <div class="field" style="margin-bottom:0">
        <input id="imQuery" placeholder="مثال: قطة كيوت، جبل، سيارة..." onkeydown="if(event.key==='Enter'){event.preventDefault();imSearch();}"/>
      </div>
      <button type="button" class="btn primary" id="imBtn" onclick="imSearch()">بحث صور</button>
    </div>
    <p id="imMsg" class="muted" style="margin:10px 0 0"></p>
    <div class="ctl-row">
      <label class="ctl"><span class="ctl-label">عدد الصور</span>
        <select id="imCount">
          <option value="6">6</option>
          <option value="12" selected>12</option>
          <option value="18">18</option>
          <option value="24">24</option>
        </select>
      </label>
      <label class="safe-toggle" title="تشغيل/إيقاف فلترة الصور غير اللائقة">
        <input type="checkbox" id="imSafe" checked onchange="imSafeChanged()"/>
        <span class="safe-toggle-ui" aria-hidden="true"></span>
        <span>بحث آمن</span>
      </label>
      <span class="safe-warn hidden" id="imSafeWarn">⚠ الفلتر متوقف — النتائج قد تحتوي محتوى غير لائق</span>
      <span class="hint" id="imSrcCount" style="margin:0">المصادر: كل المصادر</span>
    </div>
    <div class="ctl-row" style="align-items:flex-start">
      <div class="ctl" style="flex:1;min-width:0">
        <span class="ctl-label">اختر مصادر محددة (حتى 6) أو اسيبها كلها</span>
        <div class="src-list" id="imSources">
          <button type="button" class="src-clear" id="imSrcClear" onclick="imClearSources()">كل المصادر</button>
${IMAGE_SOURCE_CHIPS_HTML}
        </div>
      </div>
    </div>
    <div id="imResults" class="img-grid" style="margin-top:12px"></div>
  </section>

  <!-- Documents -->
  <section class="surface section-gap" id="docs">
    <div class="surface-head">
      <div>
        <h2 class="surface-title"><span class="tool-step">٣</span>المستندات — اقرأ أو أنشئ</h2>
        <p class="surface-sub">اقرأ نص PDF/Word/Excel/CSV من رابط، أو أنشئ مستندك الخاص من نص جاهز ونزّله مباشرة.</p>
      </div>
    </div>

    <div class="form-row tool-actions">
      <div class="field" style="margin-bottom:0">
        <input id="docUrl" class="ltr mono" dir="ltr" placeholder="https://example.com/report.pdf"/>
      </div>
      <button type="button" class="btn" id="docReadBtn" onclick="docRead()">اقرأ المستند</button>
    </div>
    <p id="docReadMsg" class="muted" style="margin:10px 0 0"></p>
    <pre id="docText" class="hidden" style="white-space:pre-wrap;text-align:right;max-height:320px;overflow:auto;border:1px solid var(--line);border-radius:12px;padding:12px;font-size:13px;line-height:1.9"></pre>

    <div style="margin-top:20px;padding-top:16px;border-top:1px solid var(--line)">
      <div style="font-size:13.5px;font-weight:700;margin-bottom:8px">أنشئ مستندك</div>
      <div class="form-row">
        <div class="field" style="margin-bottom:0">
          <label for="docTitle">العنوان</label>
          <input id="docTitle" placeholder="تقرير المبيعات"/>
        </div>
        <div class="field" style="margin-bottom:0">
          <label for="docFormat">الصيغة</label>
          <select id="docFormat">
            <option value="docx">Word (DOCX) — أفضل للعربي</option>
            <option value="pdf">PDF</option>
            <option value="txt">نص TXT</option>
            <option value="md">Markdown</option>
            <option value="csv">CSV</option>
            <option value="json">JSON</option>
            <option value="html">HTML</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="docBody">المحتوى</label>
        <textarea id="docBody" rows="7" placeholder="# عنوان&#10;اكتب المحتوى هنا..."></textarea>
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap;align-items:center">
        <button type="button" class="primary" id="docMakeBtn" onclick="docMake()">⤓ أنشئ ونزّل المستند</button>
        <span id="docMakeMsg" class="muted"></span>
      </div>
    </div>
  </section>
  <!-- Image generation -->
  <section class="surface section-gap" id="gen">
    <div class="surface-head">
      <div>
        <h2 class="surface-title"><span class="tool-step">٤</span>توليد الصور بالذكاء الاصطناعي</h2>
        <p class="surface-sub">اكتب وصف الصورة بالعربي أو الإنجليزي، اختار المقاس والمحرّك، والصورة تظهر هنا وتنزّل على جهازك — من غير أي مفاتيح.</p>
      </div>
      <span class="meta-line">مجاني · بدون تسجيل</span>
    </div>
    <div class="field">
      <label for="genPrompt">وصف الصورة</label>
      <textarea id="genPrompt" rows="3" placeholder="مثال: قطة صغيرة تجلس على نافذة خشبية وقت الغروب، إضاءة دافئة، تفاصيل عالية"></textarea>
    </div>
    <div class="ctl-row">
      <label class="ctl"><span class="ctl-label">المقاس</span>
        <select id="genAspect">
          <option value="1:1" selected>مربع 1:1</option>
          <option value="16:9">عريض 16:9</option>
          <option value="9:16">طولي 9:16</option>
          <option value="4:3">4:3</option>
          <option value="3:4">3:4</option>
        </select>
      </label>
      <label class="ctl"><span class="ctl-label">المحرّك</span>
        <select id="genModel">
${IMAGE_GEN_MODEL_OPTIONS}
        </select>
      </label>
      <button type="button" class="btn primary" id="genBtn" onclick="genImage()">🎨 ولّد الصورة</button>
    </div>
    <div id="genSkeleton" class="gen-skeleton hidden" aria-hidden="true"></div>
    <p id="genMsg" class="muted" style="margin:10px 0 0"></p>
    <div id="genResult" class="hidden" style="margin-top:12px;display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start">
      <img id="genImg" alt="الصورة المولّدة" style="max-width:420px;width:100%;border-radius:12px;border:1px solid var(--line)"/>
      <div style="flex:1;min-width:200px">
        <div id="genProvider" class="hint"></div>
        <a id="genDownload" class="btn sm primary" download style="margin-top:10px">⤓ نزّل الصورة</a>
      </div>
    </div>
  </section>
</main>

<div class="toast-wrap" id="toasts" aria-live="polite"></div>

<style>
.tool-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.tool-card{border:1px solid var(--line);border-radius:12px;padding:10px;display:flex;gap:10px;align-items:flex-start;background:var(--card,rgba(255,255,255,.02))}
.tool-card img{width:120px;height:68px;object-fit:cover;border-radius:8px;background:#000;flex:0 0 auto}
.tool-card .tc-body{flex:1;min-width:0}
.tool-card .tc-title{font-size:12.5px;font-weight:700;line-height:1.6;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.tool-card .tc-meta{font-size:11px;color:var(--mut);margin:3px 0 7px}
.img-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.img-grid a{display:block;border:1px solid var(--line);border-radius:10px;overflow:hidden}
.img-grid img{width:100%;height:130px;object-fit:cover;display:block}
</style>

<script>
const $ = (id) => document.getElementById(id);
function toast(msg, kind){
  const wrap = $('toasts'); if(!wrap) return;
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || 'ok');
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}
function esc(s){
  return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
async function tApi(path, body){
  const res = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ...data };
}
function setMsg(id, text, isErr){
  const el = $(id); if(!el) return;
  el.textContent = text || '';
  el.style.color = isErr ? 'var(--err)' : '';
}

let pick = null;

async function tvSearch(){
  const q = ($('tvQuery').value || '').trim();
  if(!q){ setMsg('tvMsg', 'اكتب اسم الفيديو أولاً.', true); return; }
  const btn = $('tvSearchBtn'); btn.disabled = true;
  setMsg('tvMsg', 'جاري البحث...');
  try{
    const limitSel = $('tvLimit');
    const limit = limitSel ? Number(limitSel.value) || 8 : 8;
    const r = await tApi('/api/tools/video-search', { q: q, limit: limit });
    if(!r.ok){ setMsg('tvMsg', '⚠ ' + (r.error || 'فشل البحث'), true); $('tvResults').innerHTML = ''; return; }
    if(!r.items.length){ setMsg('tvMsg', 'مافيش نتائج، جرّب كلمات تانية.', true); $('tvResults').innerHTML = ''; return; }
    setMsg('tvMsg', r.count + ' نتيجة — اضغط تحميل على اللي يعجبك.');
    $('tvResults').innerHTML = r.items.map(function(item, i){
      return '<div class="tool-card">'
        + (item.thumbnail ? '<img src="' + esc(item.thumbnail) + '" alt="" loading="lazy" referrerpolicy="no-referrer"/>' : '')
        + '<div class="tc-body"><div class="tc-title">' + esc(item.title) + '</div>'
        + '<div class="tc-meta">' + esc([item.duration, item.channel].filter(Boolean).join(' • ') || 'بدون معلومات') + '</div>'
        + '<button type="button" class="btn sm primary" data-i="' + i + '" onclick="tvPick(this.dataset.i)">⤓ تحميل</button></div></div>';
    }).join('');
    window.__tvItems = r.items;
  }catch(e){ setMsg('tvMsg', '⚠ ' + e.message, true); }
  finally{ btn.disabled = false; }
}

async function tvPick(index){
  const item = (window.__tvItems || [])[Number(index)];
  if(!item || !item.url){ toast('الرابط غير متاح لهذا العنصر', 'err'); return; }
  $('tvUrl').value = item.url;
  await tvProbe(item.url, item.title);
}

async function tvProbe(url, title){
  const target = url || ($('tvUrl').value || '').trim();
  if(!target){ toast('الصق رابط أولاً', 'err'); return; }
  const btn = $('tvProbeBtn'); if(btn) btn.disabled = true;
  setMsg('tvMsg', 'جاري قراءة بيانات الرابط...');
  try{
    const r = await tApi('/api/tools/download/probe', { url: target });
    if(!r.ok){ setMsg('tvMsg', '⚠ ' + (r.error || 'فشل الفحص'), true); $('tvPick').classList.add('hidden'); return; }
    pick = r;
    $('tvPick').classList.remove('hidden');
    if($('tvThumb')){ if(r.thumbnail){ $('tvThumb').src = r.thumbnail; $('tvThumb').style.display=''; } else { $('tvThumb').removeAttribute('src'); $('tvThumb').style.display='none'; } }
    $('tvTitle').textContent = title || r.title || 'وسائط';
    $('tvMeta').textContent = [r.site, r.duration, r.uploader].filter(Boolean).join(' • ');
    const sel = $('tvChoice'); sel.innerHTML = '';
    const vg = document.createElement('optgroup'); vg.label = 'فيديو';
    (r.choices || []).forEach(function(c){ const o = document.createElement('option'); o.value = c.id; o.textContent = c.label; vg.appendChild(o); });
    sel.appendChild(vg);
    const ag = document.createElement('optgroup'); ag.label = 'صوت فقط';
    (r.audioChoices || []).forEach(function(c){ const o = document.createElement('option'); o.value = c.id; o.textContent = c.label; ag.appendChild(o); });
    sel.appendChild(ag);
    setMsg('tvMsg', 'اختار الجودة واضغط ابدأ التحميل.', false);
    document.getElementById('tvPick').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }catch(e){ setMsg('tvMsg', '⚠ ' + e.message, true); }
  finally{ if(btn) btn.disabled = false; }
}

async function tvStart(){
  if(!pick){ toast('افحص الرابط أولاً', 'err'); return; }
  const choiceId = $('tvChoice').value;
  const btn = $('tvStartBtn'); btn.disabled = true;
  try{
    const r = await tApi('/api/tools/download/start', { url: pick.url, choiceId: choiceId, title: $('tvTitle').textContent, thumbnail: pick.thumbnail });
    if(!r.ok) throw new Error(r.error || 'فشل بدء التحميل');
    setMsg('tvStartMsg', 'بدأ التحميل');
    toast('بدأ التحميل');
    tvStatus();
  }catch(e){ setMsg('tvStartMsg', '⚠ ' + e.message, true); }
  finally{ btn.disabled = false; }
}

function jobLabel(job){
  if(job.status === 'queued') return 'في الانتظار';
  if(job.status === 'running') return job.indeterminate ? 'جاري التحميل' : 'جاري التحميل ' + (job.percent || 0) + '%';
  if(job.status === 'done') return 'جاهز';
  if(job.status === 'cancelled') return 'ملغي';
  return 'فشل';
}
function renderJobs(jobs){
  const wrap = $('tvJobs');
  if(!wrap) return;
  if(!jobs.length){ wrap.innerHTML = '<div class="muted">لا توجد تحميلات بعد</div>'; return; }
  wrap.innerHTML = jobs.map(function(job){
    const pct = Math.max(0, Math.min(100, job.status === 'done' ? 100 : (job.percent || 0)));
    const meta = [jobLabel(job)];
    if(job.status === 'running'){ if(job.downloadedText) meta.push('اتنزّل ' + job.downloadedText); if(job.speed) meta.push(job.speed); if(job.eta) meta.push('ETA ' + job.eta); }
    if(job.sizeText) meta.push(job.sizeText);
    if(job.error) meta.push(job.error);
    const actions = [];
    if(job.fileReady) actions.push('<a class="btn sm primary" href="/api/tools/download/file?id=' + encodeURIComponent(job.id) + '">⤓ تحميل الملف</a>');
    if(job.browserLink || job.browserLinkId) actions.push('<a class="btn sm primary" href="' + esc(job.browserLinkId ? '/api/tools/download/remote-file?id=' + encodeURIComponent(job.browserLinkId) : job.browserLink) + '" target="_blank" rel="noopener">↗ نزّل في المتصفح</a>');
    if(job.status === 'running' || job.status === 'queued') actions.push('<button type="button" class="btn sm danger" data-id="' + job.id + '" onclick="tvCancel(this.dataset.id)">إلغاء</button>');
    return '<div style="border:1px solid var(--line);border-radius:12px;padding:11px;margin-bottom:9px">'
      + '<div style="display:flex;gap:10px;justify-content:space-between;flex-wrap:wrap;align-items:flex-start">'
      + '<div style="flex:1;min-width:170px"><div style="font-weight:600;font-size:12.5px">' + esc(job.title || job.url) + '</div>'
      + '<div class="muted" style="font-size:11px;margin-top:3px">' + esc(meta.filter(Boolean).join(' • ')) + '</div></div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap">' + actions.join('') + '</div></div>'
      + '<div class="bar-track" style="margin-top:8px"><div class="bar-fill' + ((job.indeterminate && job.status === 'running') ? ' indeterminate' : '') + '" style="' + ((job.indeterminate && job.status === 'running') ? '' : 'transform:scaleX(' + (pct / 100) + ')') + '"></div></div>'
      + '</div>';
  }).join('');
}

async function tvCancel(id){
  await tApi('/api/tools/download/cancel', { id: id });
  tvStatus();
}

async function tvStatus(){
  try{
    const res = await fetch('/api/tools/download/status');
    const s = await res.json();
    renderJobs(s.jobs || []);
    const engine = s.engine || {};
    if($('toolsEngine')) $('toolsEngine').textContent = engine.installed ? ('محرّك التحميل ' + (engine.version || '')) : 'محرّك التحميل غير مثبّت على الخادم';
    if((s.jobs || []).some(function(j){ return j.status === 'running' || j.status === 'queued'; })) setTimeout(tvStatus, 2500);
  }catch(e){}
}

function imSelectedSources(){
  const box = $('imSources');
  if(!box) return [];
  return Array.prototype.slice.call(box.querySelectorAll('input[type=checkbox]:checked')).map(function(el){ return el.value; }).slice(0, 6);
}
function imClearSources(){
  const box = $('imSources');
  if(box){
    box.querySelectorAll('input[type=checkbox]').forEach(function(el){ el.checked = false; el.disabled = false; });
  }
  imSyncSources();
}
function imSyncSources(){
  const picked = imSelectedSources();
  const label = $('imSrcCount');
  if(label) label.textContent = 'المصادر: ' + (picked.length ? picked.length + ' مختارة' : 'كل المصادر');
  const box = $('imSources');
  if(box){
    box.querySelectorAll('input[type=checkbox]').forEach(function(el){
      el.disabled = !el.checked && picked.length >= 6;
    });
  }
}
async function imSearch(){
  const q = ($('imQuery').value || '').trim();
  if(!q){ setMsg('imMsg', 'اكتب كلمة البحث.', true); return; }
  const btn = $('imBtn'); btn.disabled = true;
  const countSel = $('imCount');
  const count = countSel ? Number(countSel.value) || 12 : 12;
  const sources = imSelectedSources();
  setMsg('imMsg', 'جاري البحث' + (sources.length ? ' في ' + sources.length + ' مصدر...' : ' في عدة مواقع...'));
  try{
    const safeEl = $('imSafe');
    const safeSearch = safeEl ? safeEl.checked : true;
    const r = await tApi('/api/tools/image-search', { q: q, count: count, sources: sources, safeSearch: safeSearch });
    if(!r.ok){ setMsg('imMsg', '⚠ ' + (r.error || 'فشل البحث'), true); return; }
    if(!r.images.length){ setMsg('imMsg', 'مافيش صور، جرّب كلمة تانية.', true); $('imResults').innerHTML=''; return; }
    setMsg('imMsg', r.count + ' صورة من ' + (r.sources || []).length + ' مصدر' + (r.images.length < count ? ' (المتاح أقل من المطلوب)' : ''));
    $('imResults').innerHTML = r.images.map(function(img){
      return '<a href="' + esc(img.url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(img.title || img.source) + '">'
        + '<img src="' + esc(img.thumbnail || img.url) + '" alt="' + esc(img.title || '') + '" loading="lazy" referrerpolicy="no-referrer"/></a>';
    }).join('');
  }catch(e){ setMsg('imMsg', '⚠ ' + e.message, true); }
  finally{ btn.disabled = false; }
}

function imSafeChanged(){
  const el = $('imSafe');
  const warn = $('imSafeWarn');
  if(!el) return;
  if(warn) warn.classList.toggle('hidden', el.checked);
  try{ localStorage.setItem('yono_safe_search', el.checked ? '1' : '0'); }catch(e){}
}
async function genImage(){
  const prompt = ($('genPrompt').value || '').trim();
  if(prompt.length < 3){ setMsg('genMsg', 'اكتب وصفاً أطول للصورة أولاً.', true); return; }
  const btn = $('genBtn');
  btn.disabled = true;
  $('genResult').classList.add('hidden');
  $('genSkeleton').classList.remove('hidden');
  setMsg('genMsg', 'جاري توليد الصورة... قد ياخد من 10 إلى 40 ثانية.');
  try{
    const aspectSel = $('genAspect');
    const modelSel = $('genModel');
    const res = await fetch('/api/tools/image-gen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: prompt,
        aspect: aspectSel ? aspectSel.value : '1:1',
        model: modelSel ? modelSel.value : 'auto',
      }),
    });
    const type = res.headers.get('content-type') || '';
    if(type.indexOf('image/') !== 0){
      const data = await res.json().catch(function(){ return {}; });
      setMsg('genMsg', '⚠ ' + (data.error || 'فشل توليد الصورة'), true);
      return;
    }
    const blob = await res.blob();
    if(window.__genUrl) URL.revokeObjectURL(window.__genUrl);
    window.__genUrl = URL.createObjectURL(blob);
    $('genImg').src = window.__genUrl;
    const ext = blob.type.indexOf('jpeg') >= 0 ? 'jpg' : blob.type.indexOf('webp') >= 0 ? 'webp' : 'png';
    const dl = $('genDownload');
    dl.href = window.__genUrl;
    dl.download = 'ai-image-' + Date.now() + '.' + ext;
    const provider = decodeURIComponent(res.headers.get('x-image-provider') || '');
    $('genProvider').textContent = provider ? ('المحرّك: ' + provider) : '';
    $('genResult').classList.remove('hidden');
    setMsg('genMsg', 'تم توليد الصورة ✓');
  }catch(e){ setMsg('genMsg', '⚠ ' + e.message, true); }
  finally{ btn.disabled = false; $('genSkeleton').classList.add('hidden'); }
}
async function docRead(){
  const url = ($('docUrl').value || '').trim();
  if(!url){ setMsg('docReadMsg', 'الصق رابط المستند.', true); return; }
  const btn = $('docReadBtn'); btn.disabled = true;
  setMsg('docReadMsg', 'جاري تنزيل المستند وقراءة نصه...');
  try{
    const r = await tApi('/api/tools/read-document', { url: url });
    if(!r.ok){ setMsg('docReadMsg', '⚠ ' + (r.error || 'فشل'), true); $('docText').classList.add('hidden'); return; }
    setMsg('docReadMsg', r.format.toUpperCase() + ' • ' + r.chars + ' حرف' + (r.truncated ? ' (مقتطع)' : ''));
    $('docText').textContent = r.text;
    $('docText').classList.remove('hidden');
  }catch(e){ setMsg('docReadMsg', '⚠ ' + e.message, true); }
  finally{ btn.disabled = false; }
}

async function docMake(){
  const title = ($('docTitle').value || '').trim();
  const body = ($('docBody').value || '').trim();
  const format = $('docFormat').value;
  if(body.length < 2){ setMsg('docMakeMsg', 'اكتب محتوى المستند أولاً.', true); return; }
  const btn = $('docMakeBtn'); btn.disabled = true;
  setMsg('docMakeMsg', 'جاري إنشاء الملف...');
  try{
    const res = await fetch('/api/tools/document', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title, content: body, format: format }),
    });
    if(!res.ok){
      const err = await res.json().catch(function(){ return {}; });
      throw new Error(err.error || ('HTTP ' + res.status));
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    const match = /filename[*]=UTF-8''([^;]+)/i.exec(disposition);
    const name = match ? decodeURIComponent(match[1]) : ('document.' + format);
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(href); }, 4000);
    setMsg('docMakeMsg', 'تم إنشاء ' + name);
    toast('تم إنشاء الملف');
  }catch(e){ setMsg('docMakeMsg', '⚠ ' + e.message, true); }
  finally{ btn.disabled = false; }
}

${AMBIENT_EFFECTS_JS}
tvStatus();
initAmbientCanvas();
try {
  if(localStorage.getItem('yono_safe_search') === '0' && document.getElementById('imSafe')){
    document.getElementById('imSafe').checked = false;
    imSafeChanged();
  }
} catch(e) {}
</script>
</body>
</html>`;
}

export function renderNotFoundHtml() {
	return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="emerald">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>الصفحة غير موجودة — Yono</title>
${SHARED_HEAD_ASSETS}
<style>${PANEL_CSS}</style>
${PANEL_MOTION_JS}
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <a class="wordmark" href="/"><span class="wordmark-icon">Y</span><span>Yono</span></a>
    <nav class="topnav" aria-label="التنقل">
      <a href="/">البوابة العامة</a>
      <a href="/admin">لوحة الإدارة</a>
    </nav>
    <div class="top-cta"><a class="btn sm ghost" href="/">البوابة العامة</a></div>
  </div>
</header>
<div class="login-wrap auth-wrap">
  <div class="login-card" style="text-align:center">
    <div class="wordmark-icon" style="width:44px;height:44px;font-size:18px;margin:0 auto 16px">Y</div>
    <h1 class="login-title">الصفحة غير موجودة</h1>
    <div class="login-sub">الرابط الذي طلبته غير متاح في لوحة يونو. جرّب الصفحة الرئيسية أو لوحة الإدارة.</div>
    <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
      <a class="btn primary sm" href="/">العودة للبوابة العامة</a>
      <a class="btn ghost sm" href="/admin">لوحة الإدارة</a>
    </div>
  </div>
</div>
</body>
</html>`;
}

/* =====================================================================
 * MAINTENANCE
 * ===================================================================== */
export function renderMaintenanceHtml(msg) {
	return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="emerald">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>الموقع في وضع الصيانة — Yono</title>
${SHARED_HEAD_ASSETS}
<style>${PANEL_CSS}</style>
${PANEL_MOTION_JS}
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <a class="wordmark" href="/"><span class="wordmark-icon">Y</span><span>Yono</span></a>
    <nav class="topnav" aria-label="التنقل">
      <a href="/">البوابة العامة</a>
      <a href="/admin">لوحة الإدارة</a>
    </nav>
    <div class="top-cta"><a class="btn sm ghost" href="/admin">دخول الإدارة</a></div>
  </div>
</header>
<div class="login-wrap auth-wrap">
  <div class="login-card" style="text-align:center">
    <div class="wordmark-icon" style="width:44px;height:44px;font-size:18px;margin:0 auto 16px">Y</div>
    <h1 class="login-title">الموقع تحت الصيانة</h1>
    <div class="login-sub">يتم تحديث البوت وصيانته حالياً. يرجى المحاولة بعد قليل.</div>
    ${msg ? `<div class="err-banner" style="margin-top:12px">${esc(msg)}</div>` : ''}
    <div style="margin-top:20px">
      <a class="btn sm ghost" href="/admin">دخول الإدارة</a>
    </div>
  </div>
</div>
</body>
</html>`;
}
