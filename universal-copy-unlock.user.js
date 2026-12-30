// ==UserScript==
// @name         涓囪兘澶嶅埗瑙ｉ攣锛堝叏绔欙級
// @namespace    https://github.com/wodeshijiezhilv/userscripts
// @version      0.1.2
// @description  鎵€鏈夌綉绔欒В闄ょ姝㈤€変腑銆佺姝㈠鍒躲€佺姝㈠彸閿彍鍗曠瓑闄愬埗銆侫lt+Shift+C 寮€鍏筹紝Alt+Shift+X 寮哄姏妯″紡銆傛棤杩滅▼瑙勫垯銆佹棤鏁版嵁鏀堕泦銆?// @author       wodeshijiezhilv
// @match        *://*/*
// @exclude      *://localhost/*
// @exclude      *://127.0.0.1/*
// @run-at       document-start
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @updateURL    https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/universal-copy-unlock.user.js
// @downloadURL  https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/universal-copy-unlock.user.js
// @license      GPL-3.0-only
// ==/UserScript==

(function () {
  'use strict';

  let enabled = GM_getValue('enabled', true);
  let strong = GM_getValue('strong', false);
  const host = location.hostname;
  const isVideoSite = /(^|\.)(youtube\.com|bilibili\.com)$/.test(host);

  // ---------- CSS: force text selectable ----------
  function injectCss() {
    if (document.getElementById('muse-copy-unlock-css')) return;
    const style = document.createElement('style');
    style.id = 'muse-copy-unlock-css';
    style.textContent = enabled
      ? '*,*::before,*::after{-webkit-user-select:text!important;-moz-user-select:text!important;' +
        '-ms-user-select:text!important;user-select:text!important;-webkit-touch-callout:default!important}'
      : '';
    (document.head || document.documentElement).appendChild(style);
  }
  injectCss();
  document.addEventListener('DOMContentLoaded', injectCss);

  // ---------- block the site's anti-copy handlers ----------
  // Capture phase + stopPropagation: site handlers never run, browser default (select/copy/menu) proceeds.
  const baseEvents = ['copy', 'cut', 'selectstart', 'dragstart', 'beforecopy'];
  for (const type of baseEvents) {
    window.addEventListener(type, (e) => {
      if (enabled) e.stopPropagation();
    }, true);
  }

  window.addEventListener('contextmenu', (e) => {
    if (!enabled) return;
    // Keep custom player menus on video sites when nothing is selected.
    const hasSelection = window.getSelection && String(window.getSelection()).length > 0;
    if (isVideoSite && !hasSelection && !strong) return;
    const t = e.target;
    if (t && /^(VIDEO|CANVAS|INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') && !strong) return;
    e.stopPropagation();
  }, true);

  // Strong mode: also stop sites that block selection via mousedown / Ctrl+C keydown.
  window.addEventListener('mousedown', (e) => {
    if (!enabled || !strong) return;
    const t = e.target;
    if (t && t.closest && t.closest('a,button,input,textarea,select,video,canvas,[contenteditable="true"],[role="button"]')) return;
    e.stopPropagation();
  }, true);
  window.addEventListener('keydown', (e) => {
    if (!enabled || !strong) return;
    if ((e.ctrlKey || e.metaKey) && /^[cxa]$/i.test(e.key || '')) {
      const t = e.target;
      if (t && /^(INPUT|TEXTAREA)$/.test(t.tagName || '')) return;
      if (t && t.isContentEditable) return;
      e.stopPropagation();
    }
  }, true);

  // ---------- strip inline anti-copy attributes ----------
  const badAttrs = ['oncopy', 'oncut', 'oncontextmenu', 'onselectstart', 'ondragstart', 'onbeforecopy', 'onselect'];
  function cleanEl(el) {
    if (!el || el.nodeType !== 1) return;
    for (const a of badAttrs) if (el.hasAttribute && el.hasAttribute(a)) el.removeAttribute(a);
    if (el.style && (el.style.userSelect === 'none' || el.style.webkitUserSelect === 'none')) {
      el.style.userSelect = 'text';
      el.style.webkitUserSelect = 'text';
    }
  }
  function cleanTree(root) {
    if (!enabled || !root || root.nodeType !== 1) return;
    cleanEl(root);
    if (root.querySelectorAll) {
      root.querySelectorAll('[oncopy],[oncut],[oncontextmenu],[onselectstart],[ondragstart]').forEach(cleanEl);
    }
  }
  document.addEventListener('DOMContentLoaded', () => {
    cleanTree(document.body);
    try {
      document.oncopy = document.oncut = document.oncontextmenu = null;
      document.onselectstart = document.ondragstart = null;
    } catch (e) {}
    const mo = new MutationObserver((muts) => {
      if (!enabled) return;
      for (const m of muts) {
        if (m.type === 'attributes') cleanEl(m.target);
        for (const n of m.addedNodes || []) cleanTree(n);
      }
    });
    mo.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true, attributeFilter: badAttrs.concat(['style']),
    });
  });

  // ---------- toggles ----------
  function toast(text) {
    const t = document.createElement('div');
    t.textContent = text;
    t.style.cssText = 'position:fixed;left:50%;bottom:32px;transform:translateX(-50%);z-index:2147483647;' +
      'background:rgba(15,15,15,.92);color:#fff;padding:8px 16px;border-radius:10px;font-size:13px;' +
      'font-family:system-ui,"Microsoft YaHei",sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.4);pointer-events:none';
    (document.body || document.documentElement).appendChild(t);
    setTimeout(() => t.remove(), 2200);
  }
  function setEnabled(v) {
    enabled = v;
    GM_setValue('enabled', v);
    const s = document.getElementById('muse-copy-unlock-css');
    if (s) s.remove();
    injectCss();
    toast('涓囪兘澶嶅埗瑙ｉ攣锛? + (v ? '宸插紑鍚? : '宸插叧闂紙鍒锋柊椤甸潰瀹屽叏鎭㈠鍘熸牱锛?));
  }
  function setStrong(v) {
    strong = v;
    GM_setValue('strong', v);
    toast('涓囪兘澶嶅埗瑙ｉ攣寮哄姏妯″紡锛? + (v ? '宸插紑鍚? : '宸插叧闂?));
  }
  window.addEventListener('keydown', (e) => {
    if (!e.altKey || !e.shiftKey) return;
    if (/^c$/i.test(e.key || '')) { e.preventDefault(); setEnabled(!enabled); }
    if (/^x$/i.test(e.key || '')) { e.preventDefault(); setStrong(!strong); }
  }, true);
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('涓囪兘澶嶅埗瑙ｉ攣锛氬紑鍏?(Alt+Shift+C)', () => setEnabled(!enabled));
    GM_registerMenuCommand('涓囪兘澶嶅埗瑙ｉ攣锛氬己鍔涙ā寮忓紑鍏?(Alt+Shift+X)', () => setStrong(!strong));
  }
})();

