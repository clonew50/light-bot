/**
 * panelMotion.js — shared motion runtime for every panel page
 * ----------------------------------------------------------
 * One IntersectionObserver drives the scroll reveals, one rAF-throttled
 * scroll handler drives the progress bar + header state + hero parallax,
 * and everything is skipped entirely for prefers-reduced-motion or on
 * devices with very little memory/CPU (html.lite-motion).
 *
 * The CSS lives in panelStyles.js (POLISH & MOTION LAYER) so a page that
 * never loads this script simply shows the static layout — no hidden
 * content, no flash of invisible cards.
 */
export const PANEL_MOTION_JS = `<script>(function(){
  var html = document.documentElement;
  var reduce = false;
  try { reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) {}
  var lowEnd = false;
  try {
    var mem = navigator.deviceMemory || 8;
    var cores = navigator.hardwareConcurrency || 8;
    lowEnd = mem <= 2 || cores <= 4;
  } catch (e) {}
  if (lowEnd) html.classList.add('lite-motion');
  if (reduce) { html.setAttribute('data-motion', 'off'); return; }
  html.setAttribute('data-motion', 'ready');

  var REVEAL_SELECTOR = [
    '.hero-split > .surface',
    '.kpi-strip > .kpi',
    '.cmd-card',
    '.tool-card',
    '.code-tile',
    '.bug-art-card',
    '.bug-item',
    '.showcase-grid > *',
    '.steps-ordered > li',
    '.section-gap',
    '.tools-hero'
  ].join(',');

  function onReady(fn){
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  /* ---------- scroll reveals ---------- */
  function initReveals(){
    var nodes = Array.prototype.slice.call(document.querySelectorAll(REVEAL_SELECTOR));
    if (!nodes.length) return;
    nodes.forEach(function(el, i){
      var kind = i % 7 === 0 ? 'zoom' : (i % 5 === 0 ? 'left' : 'up');
      el.setAttribute('data-anim', kind);
      var d = (i % 6) * 45;
      if (d) el.style.transitionDelay = d + 'ms';
      else el.style.transitionDelay = '';
    });
    if (!('IntersectionObserver' in window)) {
      nodes.forEach(function(el){ el.classList.add('in'); });
      return;
    }
    var io = new IntersectionObserver(function(entries){
      for (var i = 0; i < entries.length; i++) {
        if (!entries[i].isIntersecting) continue;
        entries[i].target.classList.add('in');
        io.unobserve(entries[i].target);
      }
    }, { rootMargin: '0px 0px -6% 0px', threshold: 0.06 });
    nodes.forEach(function(el){ io.observe(el); });
    /* anything already on screen appears on the next frame, without waiting for scroll */
    requestAnimationFrame(function(){
      nodes.forEach(function(el){
        var r = el.getBoundingClientRect();
        if (r.top < window.innerHeight && r.bottom > 0) el.classList.add('in');
      });
    });
  }

  /* ---------- scroll progress, header state, hero parallax ---------- */
  function initScrollChrome(){
    var bar = document.createElement('div');
    bar.className = 'scroll-progress';
    bar.setAttribute('aria-hidden', 'true');
    document.body.appendChild(bar);
    var topbar = document.querySelector('.topbar') || document.querySelector('.admin-topbar');
    var heroImg = document.querySelector('.hero-banner-img');
    var ticking = false;
    function paint(){
      ticking = false;
      var doc = document.documentElement;
      var max = (doc.scrollHeight - window.innerHeight) || 1;
      var ratio = Math.min(1, Math.max(0, (window.pageYOffset || doc.scrollTop || 0) / max));
      bar.style.transform = 'scaleX(' + ratio.toFixed(4) + ')';
      if (topbar) topbar.classList.toggle('scrolled', (window.pageYOffset || 0) > 8);
      if (heroImg && !lowEnd) {
        var shift = Math.min(18, (window.pageYOffset || 0) * 0.06);
        heroImg.style.transform = 'translate3d(0,' + shift.toFixed(1) + 'px,0)';
      }
    }
    function onScroll(){
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(paint);
    }
    paint();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
  }

  /* ---------- pointer ripple on buttons ---------- */
  function initRipples(){
    if (lowEnd) return;
    var RIPPLE_TARGETS = '.btn, .cat-btn, .seg-btn, .theme-swatch, .switch-track';
    document.addEventListener('pointerdown', function(ev){
      var host = ev.target && ev.target.closest ? ev.target.closest(RIPPLE_TARGETS) : null;
      if (!host) return;
      var rect = host.getBoundingClientRect();
      var size = Math.max(rect.width, rect.height) * 1.15;
      var span = document.createElement('span');
      span.className = 'ripple';
      span.style.width = span.style.height = size + 'px';
      span.style.left = (ev.clientX - rect.left - size / 2) + 'px';
      span.style.top = (ev.clientY - rect.top - size / 2) + 'px';
      host.appendChild(span);
      setTimeout(function(){ span.remove(); }, 620);
    }, { passive: true });
  }

  /* ---------- image loading shimmer ---------- */
  function initImageSkeletons(){
    function decorate(img){
      if (!img || img.getAttribute('data-skel') === '1') return;
      img.setAttribute('data-skel', '1');
      if (img.complete && img.naturalWidth) return;
      img.classList.add('img-skel');
      function done(){ img.classList.remove('img-skel'); }
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
    }
    document.querySelectorAll('img').forEach(decorate);
    if (!('MutationObserver' in window)) return;
    var mo = new MutationObserver(function(records){
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
          var node = added[j];
          if (!node || node.nodeType !== 1) continue;
          if (node.tagName === 'IMG') decorate(node);
          else if (node.querySelectorAll) node.querySelectorAll('img').forEach(decorate);
        }
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }

  /* ---------- current section in the nav ---------- */
  function initNavState(){
    var path = location.pathname.replace(/\\/$/, '') || '/';
    document.querySelectorAll('.topnav a').forEach(function(a){
      var href = a.getAttribute('href') || '';
      if (href === path) a.classList.add('active');
    });
  }

  onReady(function(){
    initReveals();
    initScrollChrome();
    initRipples();
    initImageSkeletons();
    initNavState();
  });
})();</script>`;
