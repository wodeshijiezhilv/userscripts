// ==UserScript==
// @name         YouTube 植入广告跳过（LLM 版）
// @namespace    https://github.com/Warma10032/VideoAdGuard-inspired
// @version      0.6.2
// @description  打开视频自动分析：读取 YouTube / B站字幕，用大语言模型识别视频内植入/口播广告并自动跳过。支持多供应商故障转移 / 轮询、模型列表拉取、思考模型兼容与可折叠极简悬浮条，API Key 仅保存在本地。
// @author       wodeshijiezhilv
// @match        https://www.youtube.com/watch*
// @match        https://www.bilibili.com/video/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      open.bigmodel.cn
// @connect      integrate.api.nvidia.com
// @connect      www.youtube.com
// @connect      api.bilibili.com
// @connect      *.hdslb.com
// @connect      sponsor.ajay.app
// @connect      bsb.prts.cc
// @connect      bsb.mugendaimewtype.com
// @connect      *
// @updateURL    https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/youtube-adguard-llm.user.js
// @downloadURL  https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/youtube-adguard-llm.user.js
// @license      GPL-3.0-only
// ==/UserScript==

(function () {
  'use strict';

  const SCRIPT_VERSION = '0.6.2';
  const DEFAULTS = {
    apiKey: '',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5-flash',
    autoSkip: true,
    minConfidence: 0.6,
    providerMode: 'failover',
    barCollapsed: false,
    barPosition: 'bottom-left', // bottom-left | bottom-right | top-right
    barAutoFade: true,
  };

  const cfg = {
    get apiKey() { return GM_getValue('apiKey', DEFAULTS.apiKey); },
    get baseUrl() { return (GM_getValue('baseUrl', DEFAULTS.baseUrl) || '').replace(/\/+$/, ''); },
    get model() { return GM_getValue('model', DEFAULTS.model); },
    get autoSkip() { return GM_getValue('autoSkip', DEFAULTS.autoSkip); },
    get minConfidence() {
      const v = Number(GM_getValue('minConfidence', DEFAULTS.minConfidence));
      return Number.isFinite(v) ? Math.min(0.95, Math.max(0.3, v)) : DEFAULTS.minConfidence;
    },
    get providerMode() { return GM_getValue('providerMode', DEFAULTS.providerMode); },
    get barCollapsed() { return Boolean(GM_getValue('barCollapsed', DEFAULTS.barCollapsed)); },
    get barPosition() { return GM_getValue('barPosition', DEFAULTS.barPosition); },
    get barAutoFade() { return GM_getValue('barAutoFade', DEFAULTS.barAutoFade) !== false; },
  };

  // ---------- multi-provider config ----------
  function isLocalUrl(url) {
    return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.|10\.|\[::1\])/i.test(String(url || '').trim());
  }
  function newProviderId() {
    return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function normalizeProvider(p, i) {
    p = p || {};
    return {
      id: String(p.id || ('legacy' + i)),
      name: String(p.name || ('供应商 ' + (i + 1))),
      baseUrl: String(p.baseUrl || '').trim().replace(/\/+$/, ''),
      model: String(p.model || '').trim(),
      apiKey: String(p.apiKey || '').trim(),
      enabled: p.enabled !== false,
      noThink: p.noThink !== false,
    };
  }
  function getProviders() {
    try {
      const raw = GM_getValue('providers', '');
      if (raw) {
        const list = JSON.parse(raw);
        if (Array.isArray(list) && list.length) return list.map(normalizeProvider);
      }
    } catch (e) { /* fall through to legacy migration */ }
    return [normalizeProvider({
      id: 'legacy0', name: '智谱', baseUrl: cfg.baseUrl, model: cfg.model, apiKey: cfg.apiKey, enabled: true, noThink: true,
    }, 0)];
  }
  function saveProviders(list) {
    const clean = list.map(normalizeProvider);
    GM_setValue('providers', JSON.stringify(clean));
    const first = clean.find((x) => x.enabled && (x.apiKey || isLocalUrl(x.baseUrl))) || clean[0];
    if (first) {
      GM_setValue('apiKey', first.apiKey);
      GM_setValue('baseUrl', first.baseUrl || DEFAULTS.baseUrl);
      GM_setValue('model', first.model || DEFAULTS.model);
    }
    return clean;
  }
  function isProviderReady(p) {
    return Boolean(p && p.enabled && p.baseUrl && p.model && (p.apiKey || isLocalUrl(p.baseUrl)));
  }
  function getEnabledProviders() {
    return getProviders().filter(isProviderReady);
  }
  function providerLabel(p) { return p.name + '（' + p.model + '）'; }

  // Cooldowns
  function getCooldowns() {
    try { return JSON.parse(GM_getValue('providerCooldowns', '{}')) || {}; } catch (e) { return {}; }
  }
  function setCooldown(id, ms, error) {
    const all = getCooldowns();
    all[id] = { until: Date.now() + ms, error: String(error || '') };
    GM_setValue('providerCooldowns', JSON.stringify(all));
  }
  function clearProviderCooldown(id) {
    const all = getCooldowns();
    if (all[id]) {
      delete all[id];
      GM_setValue('providerCooldowns', JSON.stringify(all));
    }
  }
  function clearCooldowns() { GM_setValue('providerCooldowns', '{}'); }

  const isBili = location.hostname.includes('bilibili.com');
  let currentVideoId = null;
  let segments = [];
  let analyzing = false;
  let activeRunId = 0;
  let activeAbort = null;
  let capturedPot = null;
  let capturedBili = null;
  let toastTimer = null;
  let lastTranscript = null;
  let statusFullText = '等待中';
  const fetchedModelsCache = Object.create(null);

  // ---------- abort helper ----------
  function makeAbortSignal() {
    const sig = {
      aborted: false,
      _cbs: [],
      onAbort(fn) {
        if (this.aborted) { try { fn(); } catch (e) {} return; }
        this._cbs.push(fn);
      },
      abort() {
        if (this.aborted) return;
        this.aborted = true;
        this._cbs.splice(0).forEach((fn) => { try { fn(); } catch (e) {} });
      },
    };
    return sig;
  }
  function cancelActiveRun() {
    activeRunId++;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    analyzing = false;
  }

  // ---------- capture tokens/subtitle lists from the player's own requests ----------
  function noteUrl(u) {
    try {
      const url = new URL(u, location.origin);
      if (url.pathname.includes('/api/timedtext')) {
        const pot = url.searchParams.get('pot');
        if (pot) capturedPot = pot;
      }
      return url;
    } catch (e) { return null; }
  }
  function noteBiliPlayerResponse(url, json) {
    try {
      if (!url || !url.pathname.includes('/x/player/wbi/v2')) return;
      const data = json && json.data;
      if (!data) return;
      capturedBili = {
        cid: url.searchParams.get('cid') || '',
        subtitles: (data.subtitle && data.subtitle.subtitles) || [],
        loginMid: data.login_mid || 0,
      };
    } catch (e) { /* ignore */ }
  }
  try {
    const w = unsafeWindow;
    const origFetch = w.fetch;
    w.fetch = function (...args) {
      let url = null;
      try { url = noteUrl(typeof args[0] === 'string' ? args[0] : args[0] && args[0].url); } catch (e) {}
      const p = origFetch.apply(this, args);
      if (url && url.pathname.includes('/x/player/wbi/v2')) {
        p.then((r) => r.clone().json()).then((j) => noteBiliPlayerResponse(url, j)).catch(() => {});
      }
      return p;
    };
    const origOpen = w.XMLHttpRequest.prototype.open;
    w.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      let parsed = null;
      try { parsed = noteUrl(url); } catch (e) {}
      if (parsed && parsed.pathname.includes('/x/player/wbi/v2')) {
        this.addEventListener('load', () => {
          try { noteBiliPlayerResponse(parsed, JSON.parse(this.responseText)); } catch (e) {}
        });
      }
      return origOpen.call(this, method, url, ...rest);
    };
  } catch (e) { /* interception is best-effort */ }

  // ---------- small helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (s) => {
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
    return m + ':' + String(sec).padStart(2, '0');
  };
  function escHtml(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escAttr(v) {
    return escHtml(v).replace(/"/g, '&quot;');
  }
  function currentKey() {
    try {
      const u = new URL(location.href);
      if (isBili) {
        const m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
        if (!m) return null;
        const p = parseInt(u.searchParams.get('p') || '1', 10) || 1;
        return 'bili:' + m[1] + ':p' + p;
      }
      return u.searchParams.get('v');
    } catch (e) { return null; }
  }
  function getVideoEl() { return document.querySelector('video.html5-main-video') || document.querySelector('video'); }
  function getPlayer() { return document.getElementById('movie_player'); }

  function gmRequest(opts, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const err = new Error('已取消');
        err.aborted = true;
        reject(err);
        return;
      }
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        fn(val);
      };
      const req = GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url: opts.url,
        headers: opts.headers || {},
        data: opts.data,
        timeout: opts.timeout || 120000,
        anonymous: false,
        onload: (r) => done(resolve, r),
        onerror: () => done(reject, new Error('网络请求失败')),
        ontimeout: () => done(reject, new Error('请求超时')),
      });
      if (signal) {
        signal.onAbort(() => {
          try { if (req && typeof req.abort === 'function') req.abort(); } catch (e) {}
          const err = new Error('已取消');
          err.aborted = true;
          done(reject, err);
        });
      }
    });
  }

  // ---------- Styles & UI ----------
  function ensureStyles() {
    if (document.getElementById('ytadguard-style')) return;
    const style = document.createElement('style');
    style.id = 'ytadguard-style';
    style.textContent = `
      #ytadguard-bar, #ytadguard-toast, .ytad-modal {
        font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        box-sizing: border-box;
      }
      #ytadguard-bar *, #ytadguard-toast *, .ytad-modal * { box-sizing: border-box; }
      #ytadguard-bar {
        position: fixed;
        z-index: 99999;
        display: flex;
        align-items: center;
        gap: 6px;
        background: rgba(18, 18, 18, 0.90);
        backdrop-filter: blur(8px);
        color: #f1f1f1;
        padding: 5px 8px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        box-shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
        transition: opacity .2s ease, transform .2s ease;
        max-width: calc(100vw - 32px);
      }
      #ytadguard-bar.ytad-pos-bottom-left { left: 16px; bottom: 16px; }
      #ytadguard-bar.ytad-pos-bottom-right { right: 16px; bottom: 16px; }
      #ytadguard-bar.ytad-pos-top-right { right: 16px; top: 72px; }
      #ytadguard-bar.ytad-autofade { opacity: 0.52; }
      #ytadguard-bar.ytad-autofade:hover, #ytadguard-bar.ytad-busy { opacity: 1; }
      #ytadguard-bar.ytad-fs-hidden { display: none !important; }
      #ytadguard-bar.ytad-collapsed .ytad-bar-body { display: none; }
      #ytadguard-bar.ytad-collapsed { padding: 5px 9px; }
      .ytad-bar-toggle {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        background: transparent;
        color: #f5c518;
        border: 0;
        cursor: pointer;
        padding: 2px 4px;
        font-size: 13px;
        font-weight: 700;
        border-radius: 999px;
        white-space: nowrap;
      }
      .ytad-bar-toggle:hover { background: rgba(255, 255, 255, 0.1); }
      .ytad-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: #f5c518;
        color: #111;
        font-size: 11px;
        font-weight: 700;
      }
      .ytad-badge.ytad-badge-empty { display: none; }
      .ytad-bar-body {
        display: flex;
        align-items: center;
        gap: 5px;
        min-width: 0;
      }
      #ytadguard-status {
        max-width: 340px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: #e5e5e5;
        cursor: default;
        padding: 0 4px;
      }
      #ytadguard-status.ytad-clickable { cursor: pointer; color: #ffe082; }
      #ytadguard-status.ytad-clickable:hover { text-decoration: underline; }
      .ytad-btn {
        background: rgba(255, 255, 255, 0.10);
        color: #f1f1f1;
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 6px;
        padding: 4px 8px;
        cursor: pointer;
        font-size: 12px;
        line-height: 1.3;
        white-space: nowrap;
        transition: background .15s, border-color .15s;
      }
      .ytad-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.19); }
      .ytad-btn:disabled { opacity: 0.45; cursor: not-allowed; }
      .ytad-btn-pill { border-radius: 999px; padding: 3px 9px; }
      .ytad-btn-primary {
        background: #f5c518;
        color: #111;
        border-color: #f5c518;
        font-weight: 700;
      }
      .ytad-btn-primary:hover:not(:disabled) { background: #ffd23f; }
      .ytad-btn-green {
        background: #2e7d32;
        color: #fff;
        border-color: #2e7d32;
        font-weight: 600;
      }
      .ytad-btn-green:hover:not(:disabled) { background: #388e3c; }
      .ytad-btn-danger { color: #ff8a80; }
      .ytad-btn-on { background: rgba(245, 197, 24, 0.18); color: #f5c518; border-color: rgba(245, 197, 24, 0.4); }
      #ytadguard-toast {
        position: fixed;
        z-index: 100001;
        background: rgba(18, 18, 18, 0.94);
        backdrop-filter: blur(8px);
        color: #fff;
        padding: 9px 13px;
        border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
        display: none;
        gap: 10px;
        align-items: center;
        max-width: min(460px, calc(100vw - 32px));
      }
      #ytadguard-toast.ytad-pos-bottom-left { left: 16px; bottom: 64px; }
      #ytadguard-toast.ytad-pos-bottom-right { right: 16px; bottom: 64px; }
      #ytadguard-toast.ytad-pos-top-right { right: 16px; top: 120px; }
      .ytad-modal {
        position: fixed;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        z-index: 100002;
        width: 500px;
        max-width: calc(100vw - 24px);
        max-height: calc(100vh - 48px);
        display: flex;
        flex-direction: column;
        background: #181818;
        color: #eee;
        border: 1px solid #383838;
        border-radius: 14px;
        box-shadow: 0 12px 40px rgba(0, 0, 0, 0.65);
        overflow: hidden;
      }
      .ytad-modal-head {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 12px 16px;
        background: #202020;
        border-bottom: 1px solid #303030;
        flex-shrink: 0;
      }
      .ytad-modal-title { font-weight: 700; font-size: 14px; flex: 1; }
      .ytad-modal-body {
        padding: 14px 16px;
        overflow-y: auto;
        flex: 1;
      }
      .ytad-modal-foot {
        display: flex;
        gap: 8px;
        align-items: center;
        padding: 11px 16px;
        background: #202020;
        border-top: 1px solid #303030;
        flex-shrink: 0;
      }
      .ytad-section-title {
        font-size: 12px;
        font-weight: 700;
        color: #aaa;
        margin: 12px 0 6px;
        letter-spacing: 0.3px;
      }
      .ytad-section-title:first-child { margin-top: 0; }
      .ytad-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .ytad-box {
        background: #121212;
        border: 1px solid #2e2e2e;
        border-radius: 10px;
        padding: 10px 12px;
      }
      .ytad-input, .ytad-select {
        width: 100%;
        background: #101010;
        color: #fff;
        border: 1px solid #3d3d3d;
        border-radius: 6px;
        padding: 6px 8px;
        font-size: 13px;
        outline: none;
      }
      .ytad-input:focus, .ytad-select:focus { border-color: #f5c518; }
      .ytad-label { display: block; margin: 8px 0 4px; color: #bbb; font-size: 12px; }
      .ytad-card {
        border: 1px solid #333;
        border-radius: 10px;
        margin-top: 8px;
        background: #141414;
        overflow: hidden;
      }
      .ytad-card.ytad-card-disabled { opacity: 0.62; }
      .ytad-card-head {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 9px 10px;
        background: #1c1c1c;
        cursor: pointer;
        user-select: none;
      }
      .ytad-card-head:hover { background: #222; }
      .ytad-card-meta { flex: 1; min-width: 0; }
      .ytad-card-name {
        font-weight: 600;
        color: #fff;
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .ytad-card-sub {
        font-size: 11px;
        color: #999;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        margin-top: 2px;
      }
      .ytad-tag {
        display: inline-block;
        font-size: 11px;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(245, 197, 24, 0.16);
        color: #f5c518;
        font-weight: 600;
      }
      .ytad-tag-cool {
        background: rgba(255, 138, 128, 0.18);
        color: #ff8a80;
      }
      .ytad-card-result {
        padding: 0 10px 8px;
        font-size: 12px;
        line-height: 1.45;
        background: #1c1c1c;
        word-break: break-word;
      }
      .ytad-card-result:empty { display: none; }
      .ytad-card-body {
        padding: 8px 10px 10px;
        border-top: 1px solid #2b2b2b;
      }
      .ytad-card.ytad-card-collapsed .ytad-card-body { display: none; }
      .ytad-model-picker {
        margin-top: 6px;
        background: #0d0d0d;
        border: 1px solid #3a3a3a;
        border-radius: 8px;
        padding: 6px;
      }
      .ytad-model-list {
        max-height: 150px;
        overflow-y: auto;
        margin-top: 6px;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      .ytad-model-item {
        text-align: left;
        background: transparent;
        color: #ddd;
        border: 0;
        border-radius: 5px;
        padding: 5px 7px;
        font-size: 12px;
        cursor: pointer;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      }
      .ytad-model-item:hover { background: #262626; color: #f5c518; }
      .ytad-hint { color: #888; font-size: 12px; line-height: 1.5; }
      .ytad-seg-row {
        border: 1px solid #2d2d2d;
        background: #131313;
        border-radius: 9px;
        padding: 9px 10px;
        margin-bottom: 8px;
      }
      .ytad-seg-row.ytad-seg-off { opacity: 0.55; }
      .ytad-time-input {
        width: 68px;
        text-align: center;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function applyBarLayout() {
    const bar = document.getElementById('ytadguard-bar');
    const toastEl = document.getElementById('ytadguard-toast');
    const posClass = 'ytad-pos-' + cfg.barPosition;
    if (bar) {
      bar.classList.remove('ytad-pos-bottom-left', 'ytad-pos-bottom-right', 'ytad-pos-top-right');
      bar.classList.add(posClass);
      bar.classList.toggle('ytad-collapsed', cfg.barCollapsed);
      bar.classList.toggle('ytad-autofade', cfg.barAutoFade);
      bar.classList.toggle('ytad-fs-hidden', Boolean(document.fullscreenElement));
    }
    if (toastEl) {
      toastEl.classList.remove('ytad-pos-bottom-left', 'ytad-pos-bottom-right', 'ytad-pos-top-right');
      toastEl.classList.add(posClass);
    }
  }

  function updateAutoSkipBtn() {
    const btn = document.getElementById('ytadguard-autoskip-btn');
    if (!btn) return;
    const on = cfg.autoSkip;
    btn.textContent = on ? '自动跳:开' : '自动跳:关';
    btn.classList.toggle('ytad-btn-on', on);
    btn.title = on ? '当前：遇到植入广告自动跳过（点击切换为仅提示）' : '当前：仅弹窗提示不自动跳（点击开启自动跳过）';
  }

  function updateBadge() {
    const badge = document.getElementById('ytadguard-badge');
    if (!badge) return;
    const activeCount = segments.filter((s) => !s.disabled).length;
    badge.textContent = activeCount > 0 ? String(activeCount) : '';
    badge.classList.toggle('ytad-badge-empty', activeCount === 0);
  }

  function ensureUi() {
    if (!document.body) return;
    ensureStyles();
    if (document.getElementById('ytadguard-bar')) {
      applyBarLayout();
      return;
    }
    const bar = document.createElement('div');
    bar.id = 'ytadguard-bar';
    bar.innerHTML =
      '<button id="ytadguard-toggle" class="ytad-bar-toggle" title="折叠 / 展开广告检测条">' +
      '<span>🛡</span><span id="ytadguard-badge" class="ytad-badge ytad-badge-empty"></span></button>' +
      '<div class="ytad-bar-body">' +
      '<span id="ytadguard-status" title="等待中">等待中</span>' +
      '<button id="ytadguard-autoskip-btn" class="ytad-btn ytad-btn-pill"></button>' +
      '<button id="ytadguard-retry" class="ytad-btn ytad-btn-pill" title="清除当前视频缓存并重新分析">重测</button>' +
      '<button id="ytadguard-edit" class="ytad-btn ytad-btn-pill" title="查看 / 手动调整或新增广告时间段">片段</button>' +
      '<button id="ytadguard-export" class="ytad-btn ytad-btn-pill" title="将字幕导出为 Markdown 笔记（复制并下载 .md）">笔记</button>' +
      '<button id="ytadguard-settings" class="ytad-btn ytad-btn-pill" title="设置供应商、模型与偏好">设置</button>' +
      '</div>';
    document.body.appendChild(bar);
    applyBarLayout();
    updateAutoSkipBtn();
    updateBadge();

    document.getElementById('ytadguard-toggle').onclick = () => {
      GM_setValue('barCollapsed', !cfg.barCollapsed);
      applyBarLayout();
    };
    document.getElementById('ytadguard-status').onclick = () => {
      if (segments.length) openEditor();
    };
    document.getElementById('ytadguard-autoskip-btn').onclick = () => {
      const next = !cfg.autoSkip;
      GM_setValue('autoSkip', next);
      updateAutoSkipBtn();
      toast(next ? '已开启自动跳过' : '已切换为仅提示（可手动点跳过）');
    };
    document.getElementById('ytadguard-settings').onclick = openSettings;
    document.getElementById('ytadguard-edit').onclick = () => openEditor(false);
    document.getElementById('ytadguard-export').onclick = exportMarkdown;
    document.getElementById('ytadguard-retry').onclick = () => {
      if (currentVideoId) GM_setValue('cache_' + currentVideoId, '');
      segments = [];
      drawMarkers();
      updateBadge();
      analyze(true);
    };
  }

  document.addEventListener('fullscreenchange', applyBarLayout);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const modal = document.querySelector('.ytad-modal');
    if (modal) modal.remove();
  });

  function setStatus(text, busy) {
    ensureUi();
    statusFullText = String(text || '');
    const bar = document.getElementById('ytadguard-bar');
    const el = document.getElementById('ytadguard-status');
    if (bar) bar.classList.toggle('ytad-busy', Boolean(busy));
    if (el) {
      el.textContent = statusFullText;
      el.title = statusFullText;
      el.classList.toggle('ytad-clickable', segments.length > 0);
    }
  }

  function toast(text, actionLabel, actionFn, durationMs) {
    ensureUi();
    // Backwards-compatible signature: toast(text, undoFn)
    if (typeof actionLabel === 'function') {
      actionFn = actionLabel;
      actionLabel = '撤销';
    }
    let t = document.getElementById('ytadguard-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'ytadguard-toast';
      document.body.appendChild(t);
      applyBarLayout();
    }
    t.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = text;
    t.appendChild(span);
    if (actionFn) {
      const b = document.createElement('button');
      b.className = 'ytad-btn ytad-btn-primary';
      b.textContent = actionLabel || '撤销';
      b.onclick = () => { actionFn(); t.style.display = 'none'; };
      t.appendChild(b);
    }
    t.style.display = 'flex';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.display = 'none'; }, durationMs || 6000);
  }

  // ---------- Settings Modal ----------
  const PROVIDER_PRESETS = [
    { name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5-flash', noThink: true },
    { name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'qwen/qwen3-next-80b-a3b-instruct', noThink: true },
    { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', noThink: true },
    { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-8B', noThink: true },
    { name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-flash', noThink: true },
    { name: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', noThink: true },
    { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '', noThink: true },
    { name: 'Gemini (OpenAI兼容)', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', noThink: true },
    { name: 'Ollama (本地)', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', noThink: true },
    { name: '自定义', baseUrl: '', model: '', noThink: true },
  ];

  async function fetchProviderModels(prov) {
    if (!prov.baseUrl) throw new Error('请先填写 Base URL');
    const headers = {};
    if (prov.apiKey) headers.Authorization = 'Bearer ' + prov.apiKey;
    const r = await gmRequest({
      method: 'GET',
      url: prov.baseUrl.replace(/\/+$/, '') + '/models',
      headers,
      timeout: 20000,
    });
    if (r.status < 200 || r.status >= 300) {
      let detail = 'HTTP ' + r.status;
      try {
        const j = JSON.parse(r.responseText);
        if (j.error && j.error.message) detail += '：' + j.error.message;
        else if (j.message) detail += '：' + j.message;
      } catch (e) {}
      throw new Error(detail);
    }
    let j;
    try { j = JSON.parse(r.responseText); } catch (e) { throw new Error('接口返回的不是 JSON'); }
    const arr = Array.isArray(j.data) ? j.data : (Array.isArray(j.models) ? j.models : []);
    const ids = arr
      .map((x) => (typeof x === 'string' ? x : (x && (x.id || x.name))))
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
    if (!ids.length) throw new Error('未返回任何可用模型');
    fetchedModelsCache[prov.baseUrl] = ids;
    return ids;
  }

  function clearAllVideoCaches() {
    let count = 0;
    try {
      if (typeof GM_listValues === 'function') {
        const keys = GM_listValues() || [];
        keys.forEach((k) => {
          if (k.startsWith('cache_')) {
            if (typeof GM_deleteValue === 'function') GM_deleteValue(k);
            else GM_setValue(k, '');
            count++;
          }
        });
      }
    } catch (e) {}
    return count;
  }

  function openSettings() {
    ensureUi();
    const existing = document.getElementById('ytadguard-panel');
    if (existing) { existing.remove(); return; }
    const editor = document.getElementById('ytadguard-editor');
    if (editor) editor.remove();

    const p = document.createElement('div');
    p.id = 'ytadguard-panel';
    p.className = 'ytad-modal';

    let providers = getProviders();
    let mode = cfg.providerMode;
    let autoSkipState = cfg.autoSkip;
    let minConfState = cfg.minConfidence;
    let barPosState = cfg.barPosition;
    let barFadeState = cfg.barAutoFade;
    // Expand first incomplete provider, or none if all look configured
    const expandedIds = new Set();
    const firstEmpty = providers.find((x) => !x.model || (!x.apiKey && !isLocalUrl(x.baseUrl)));
    if (firstEmpty) expandedIds.add(firstEmpty.id);
    const testResults = Object.create(null); // id -> { color, text }

    function formatCooldownTag(id) {
      const cd = getCooldowns()[id];
      if (!cd || cd.until <= Date.now()) return '';
      const mins = Math.max(1, Math.ceil((cd.until - Date.now()) / 60000));
      return '<span class="ytad-tag ytad-tag-cool" title="' + escAttr(cd.error || '冷却中') + '">冷却 ' + mins + 'm</span>';
    }

    function providerCard(prov, idx) {
      const expanded = expandedIds.has(prov.id);
      const cdTag = formatCooldownTag(prov.id);
      const res = testResults[prov.id];
      return (
        '<div class="ytad-card' + (expanded ? '' : ' ytad-card-collapsed') + (prov.enabled ? '' : ' ytad-card-disabled') +
        '" data-id="' + escAttr(prov.id) + '">' +
        '<div class="ytad-card-head">' +
        '<input class="ytad-p-enabled" type="checkbox"' + (prov.enabled ? ' checked' : '') + ' title="启用/停用此供应商" style="margin:0;cursor:pointer">' +
        '<div class="ytad-card-meta">' +
        '<div class="ytad-card-name">' +
        '<span>' + escHtml(prov.name || '未命名') + '</span>' +
        (idx === 0 ? '<span class="ytad-tag">优先</span>' : '') +
        cdTag +
        '</div>' +
        '<div class="ytad-card-sub">' + escHtml(prov.model || '未填模型') + ' · ' + escHtml(prov.baseUrl || '未填地址') + '</div>' +
        '</div>' +
        '<button class="ytad-btn ytad-p-test" title="测试连通性与输出">测试</button>' +
        '<button class="ytad-btn ytad-p-up" title="上移"' + (idx === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button class="ytad-btn ytad-p-down" title="下移"' + (idx === providers.length - 1 ? ' disabled' : '') + '>↓</button>' +
        '<button class="ytad-btn ytad-p-toggle" title="展开/收起配置">' + (expanded ? '▴' : '▾') + '</button>' +
        '</div>' +
        '<div class="ytad-card-result" style="color:' + (res ? res.color : '#9ccc65') + '">' + (res ? escHtml(res.text) : '') + '</div>' +
        '<div class="ytad-card-body">' +
        '<label class="ytad-label" style="margin-top:2px">名称</label>' +
        '<input class="ytad-input ytad-p-name" value="' + escAttr(prov.name) + '">' +
        '<label class="ytad-label">接口地址 Base URL（OpenAI 兼容）</label>' +
        '<input class="ytad-input ytad-p-base" value="' + escAttr(prov.baseUrl) + '" placeholder="https://.../v1">' +
        '<label class="ytad-label">模型名</label>' +
        '<div style="display:flex;gap:6px">' +
        '<input class="ytad-input ytad-p-model" value="' + escAttr(prov.model) + '" placeholder="例如 glm-4.5-flash" style="flex:1">' +
        '<button class="ytad-btn ytad-p-fetch-models" title="请求 /models 拉取可用模型列表">拉取模型</button>' +
        '</div>' +
        '<div class="ytad-p-model-picker-slot"></div>' +
        '<label class="ytad-label">API Key（本地 Ollama 可留空；仅保存在本地）</label>' +
        '<div style="display:flex;gap:6px;align-items:center">' +
        '<input class="ytad-input ytad-p-key" type="password" value="' + escAttr(prov.apiKey) + '" style="flex:1">' +
        '<button class="ytad-btn ytad-p-eye" title="显示/隐藏 Key">👁</button>' +
        '<span class="ytad-p-keylen ytad-hint" style="white-space:nowrap">' + (prov.apiKey ? prov.apiKey.length + ' 字符' : '') + '</span>' +
        '</div>' +
        '<label style="display:flex;gap:6px;align-items:center;margin-top:9px;cursor:pointer">' +
        '<input class="ytad-p-nothink" type="checkbox"' + (prov.noThink !== false ? ' checked' : '') + '>' +
        '<span>尝试关闭思考模式（推荐：更快，且防止 Qwen/GLM 等模型正文返回为空）</span></label>' +
        '<div style="display:flex;gap:6px;justify-content:flex-end;margin-top:10px">' +
        (cdTag ? '<button class="ytad-btn ytad-p-clear-cd">解除冷却</button>' : '') +
        '<button class="ytad-btn ytad-p-clone">复制</button>' +
        '<button class="ytad-btn ytad-btn-danger ytad-p-del">删除</button>' +
        '</div>' +
        '</div></div>'
      );
    }

    function collect() {
      const chosen = p.querySelector('input[name="ytad-mode"]:checked');
      if (chosen) mode = chosen.value;
      const autoEl = p.querySelector('#ytad-auto');
      if (autoEl) autoSkipState = autoEl.checked;
      const confEl = p.querySelector('#ytad-conf');
      if (confEl) minConfState = Number(confEl.value) || DEFAULTS.minConfidence;
      const posEl = p.querySelector('#ytad-pos');
      if (posEl) barPosState = posEl.value;
      const fadeEl = p.querySelector('#ytad-fade');
      if (fadeEl) barFadeState = fadeEl.checked;

      const cards = p.querySelectorAll('.ytad-card');
      if (!cards.length) return;
      providers = Array.from(cards).map((card) => ({
        id: card.getAttribute('data-id') || newProviderId(),
        name: card.querySelector('.ytad-p-name').value.trim() || '未命名供应商',
        baseUrl: card.querySelector('.ytad-p-base').value.trim().replace(/\/+$/, ''),
        model: card.querySelector('.ytad-p-model').value.trim(),
        apiKey: card.querySelector('.ytad-p-key').value.trim(),
        enabled: card.querySelector('.ytad-p-enabled').checked,
        noThink: card.querySelector('.ytad-p-nothink').checked,
      }));
    }

    function persistSettings(runAfter) {
      collect();
      saveProviders(providers);
      GM_setValue('providerMode', mode);
      GM_setValue('autoSkip', autoSkipState);
      GM_setValue('minConfidence', minConfState);
      GM_setValue('barPosition', barPosState);
      GM_setValue('barAutoFade', barFadeState);
      clearCooldowns();
      applyBarLayout();
      updateAutoSkipBtn();
      p.remove();
      toast('设置已保存（' + getEnabledProviders().length + ' 个可用供应商）');
      if (runAfter) analyze(true);
    }

    function renderModelPicker(slot, modelInput, models) {
      slot.innerHTML =
        '<div class="ytad-model-picker">' +
        '<div style="display:flex;gap:6px;align-items:center">' +
        '<input class="ytad-input ytad-mp-filter" placeholder="输入关键词筛选（共 ' + models.length + ' 个模型）" style="padding:4px 7px;font-size:12px">' +
        '<button class="ytad-btn ytad-mp-close">收起</button></div>' +
        '<div class="ytad-model-list"></div></div>';
      const filterInput = slot.querySelector('.ytad-mp-filter');
      const listEl = slot.querySelector('.ytad-model-list');
      slot.querySelector('.ytad-mp-close').onclick = () => { slot.innerHTML = ''; };

      const drawList = () => {
        const q = filterInput.value.trim().toLowerCase();
        const filtered = q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
        const shown = filtered.slice(0, 80);
        if (!shown.length) {
          listEl.innerHTML = '<div class="ytad-hint" style="padding:6px">没有匹配的模型</div>';
          return;
        }
        listEl.innerHTML = shown.map((m) =>
          '<button type="button" class="ytad-model-item" data-m="' + escAttr(m) + '">' + escHtml(m) + '</button>'
        ).join('') + (filtered.length > 80 ? '<div class="ytad-hint" style="padding:4px 7px">仅展示前 80 项，请输入关键词缩小范围</div>' : '');
        listEl.querySelectorAll('.ytad-model-item').forEach((btn) => {
          btn.onclick = () => {
            modelInput.value = btn.getAttribute('data-m');
            modelInput.dispatchEvent(new Event('input'));
            slot.innerHTML = '';
          };
        });
      };
      filterInput.oninput = drawList;
      drawList();
      filterInput.focus();
    }

    function render() {
      const scrollTop = p.querySelector('.ytad-modal-body') ? p.querySelector('.ytad-modal-body').scrollTop : 0;
      p.innerHTML =
        '<div class="ytad-modal-head">' +
        '<div class="ytad-modal-title">植入广告跳过 · 设置 <span class="ytad-hint">v' + SCRIPT_VERSION + '</span></div>' +
        '<button id="ytad-io" class="ytad-btn" title="导出或导入 JSON 配置">导入/导出</button>' +
        '<button id="ytad-clear-cache" class="ytad-btn" title="清空所有视频的分析缓存">清缓存</button>' +
        '<button id="ytad-x" class="ytad-btn" title="关闭 (Esc)">✕</button>' +
        '</div>' +
        '<div class="ytad-modal-body">' +
        '<div class="ytad-section-title">供应商列表（按顺序优先，点击卡片标题展开编辑）</div>' +
        '<div id="ytad-providers">' + providers.map(providerCard).join('') + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:10px">' +
        '<select id="ytad-preset" class="ytad-select" style="flex:1">' +
        PROVIDER_PRESETS.map((x, i) => '<option value="' + i + '">' + escHtml(x.name) + (x.model ? '（' + escHtml(x.model) + '）' : '') + '</option>').join('') +
        '</select>' +
        '<button id="ytad-add" class="ytad-btn" style="padding:6px 12px">＋ 添加供应商</button>' +
        '</div>' +

        '<div class="ytad-section-title">调度与识别策略</div>' +
        '<div class="ytad-box">' +
        '<label style="display:flex;gap:6px;align-items:flex-start;line-height:1.45;cursor:pointer">' +
        '<input type="radio" name="ytad-mode" value="failover"' + (mode !== 'roundrobin' ? ' checked' : '') + ' style="margin-top:3px">' +
        '<span><strong>故障转移（推荐）</strong>：固定用排第一的节点；遇到 429 或报错立即切到下一个并冷却失败节点。</span></label>' +
        '<label style="display:flex;gap:6px;align-items:flex-start;line-height:1.45;margin-top:6px;cursor:pointer">' +
        '<input type="radio" name="ytad-mode" value="roundrobin"' + (mode === 'roundrobin' ? ' checked' : '') + ' style="margin-top:3px">' +
        '<span><strong>轮询</strong>：每个未缓存视频轮换起始供应商，把免费额度摊开。</span></label>' +
        '<div style="display:flex;align-items:center;gap:10px;margin-top:10px;padding-top:8px;border-top:1px solid #262626">' +
        '<span style="color:#bbb;white-space:nowrap">最低置信度：<strong id="ytad-conf-val">' + minConfState.toFixed(2) + '</strong></span>' +
        '<input id="ytad-conf" type="range" min="0.30" max="0.95" step="0.05" value="' + minConfState.toFixed(2) + '" style="flex:1">' +
        '</div>' +
        '<div class="ytad-hint" style="margin-top:4px">调高更保守（少误跳），调低更激进（少漏判），默认 0.60。</div>' +
        '</div>' +

        '<div class="ytad-section-title">交互与悬浮条</div>' +
        '<div class="ytad-box">' +
        '<div class="ytad-grid-2">' +
        '<label style="display:flex;gap:6px;align-items:center;cursor:pointer">' +
        '<input id="ytad-auto" type="checkbox"' + (autoSkipState ? ' checked' : '') + '> 自动跳过广告</label>' +
        '<label style="display:flex;gap:6px;align-items:center;cursor:pointer">' +
        '<input id="ytad-fade" type="checkbox"' + (barFadeState ? ' checked' : '') + '> 闲置半透明</label>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:8px;margin-top:8px">' +
        '<span style="color:#bbb;white-space:nowrap">悬浮条位置</span>' +
        '<select id="ytad-pos" class="ytad-select" style="flex:1">' +
        '<option value="bottom-left"' + (barPosState === 'bottom-left' ? ' selected' : '') + '>左下角</option>' +
        '<option value="bottom-right"' + (barPosState === 'bottom-right' ? ' selected' : '') + '>右下角</option>' +
        '<option value="top-right"' + (barPosState === 'top-right' ? ' selected' : '') + '>右上角</option>' +
        '</select></div>' +
        '</div>' +

        '<div class="ytad-hint" style="margin-top:10px">' +
        '429 默认冷却 15 分钟（有 Retry-After 按其生效），401/403/404 冷却 1 小时；保存设置或测试通过会自动解除冷却。' +
        '</div>' +
        '</div>' +
        '<div class="ytad-modal-foot">' +
        '<button id="ytad-save-run" class="ytad-btn ytad-btn-primary" style="flex:1;padding:7px">保存并重新分析当前视频</button>' +
        '<button id="ytad-save-only" class="ytad-btn" style="padding:7px 12px">仅保存</button>' +
        '<button id="ytad-close" class="ytad-btn" style="padding:7px 12px">关闭</button>' +
        '</div>';

      const bodyEl = p.querySelector('.ytad-modal-body');
      bodyEl.scrollTop = scrollTop;

      p.querySelector('#ytad-conf').oninput = (ev) => {
        p.querySelector('#ytad-conf-val').textContent = Number(ev.target.value).toFixed(2);
      };

      p.querySelectorAll('.ytad-card').forEach((card, idx) => {
        const id = card.getAttribute('data-id');
        const head = card.querySelector('.ytad-card-head');
        const toggleCard = () => {
          collect();
          if (expandedIds.has(id)) expandedIds.delete(id);
          else expandedIds.add(id);
          render();
        };
        head.onclick = (ev) => {
          if (ev.target.closest('button, input')) return;
          toggleCard();
        };
        card.querySelector('.ytad-p-toggle').onclick = toggleCard;
        card.querySelector('.ytad-p-enabled').onchange = () => { collect(); render(); };

        card.querySelector('.ytad-p-up').onclick = () => {
          collect(); if (idx === 0) return;
          const t = providers[idx - 1]; providers[idx - 1] = providers[idx]; providers[idx] = t; render();
        };
        card.querySelector('.ytad-p-down').onclick = () => {
          collect(); if (idx >= providers.length - 1) return;
          const t = providers[idx + 1]; providers[idx + 1] = providers[idx]; providers[idx] = t; render();
        };
        card.querySelector('.ytad-p-del').onclick = () => {
          collect();
          if (providers.length <= 1) { toast('至少保留一个供应商'); return; }
          providers.splice(idx, 1); expandedIds.delete(id); render();
        };
        card.querySelector('.ytad-p-clone').onclick = () => {
          collect();
          const copy = Object.assign({}, providers[idx], { id: newProviderId(), name: providers[idx].name + ' 副本' });
          providers.splice(idx + 1, 0, copy);
          expandedIds.add(copy.id);
          render();
        };
        const clearCdBtn = card.querySelector('.ytad-p-clear-cd');
        if (clearCdBtn) {
          clearCdBtn.onclick = () => { collect(); clearProviderCooldown(id); render(); };
        }

        const keyInput = card.querySelector('.ytad-p-key');
        const keyLen = card.querySelector('.ytad-p-keylen');
        card.querySelector('.ytad-p-eye').onclick = () => { keyInput.type = keyInput.type === 'password' ? 'text' : 'password'; };
        keyInput.oninput = () => { const v = keyInput.value.trim(); keyLen.textContent = v ? v.length + ' 字符' : ''; };

        const nameInput = card.querySelector('.ytad-p-name');
        const baseInput = card.querySelector('.ytad-p-base');
        const modelInput = card.querySelector('.ytad-p-model');
        const subEl = card.querySelector('.ytad-card-sub');
        const syncSub = () => {
          subEl.textContent = (modelInput.value.trim() || '未填模型') + ' · ' + (baseInput.value.trim() || '未填地址');
        };
        baseInput.oninput = syncSub;
        modelInput.oninput = syncSub;
        nameInput.oninput = () => {
          const span = card.querySelector('.ytad-card-name span');
          if (span) span.textContent = nameInput.value.trim() || '未命名';
        };

        card.querySelector('.ytad-p-fetch-models').onclick = async (ev) => {
          collect();
          const prov = providers[idx];
          const slot = card.querySelector('.ytad-p-model-picker-slot');
          const out = card.querySelector('.ytad-card-result');
          if (!prov.baseUrl) {
            out.style.color = '#ff8a80'; out.textContent = '✗ 先填写 Base URL 再拉取模型'; return;
          }
          ev.target.disabled = true;
          ev.target.textContent = '拉取中…';
          try {
            const models = await fetchProviderModels(prov);
            renderModelPicker(slot, modelInput, models);
            out.style.color = '#9ccc65';
            out.textContent = '✓ 已拉取 ' + models.length + ' 个模型，在下方筛选点击即可填入';
            testResults[id] = { color: '#9ccc65', text: out.textContent };
          } catch (e) {
            out.style.color = '#ff8a80';
            out.textContent = '✗ 拉取模型失败：' + (e && e.message ? e.message : e);
            testResults[id] = { color: '#ff8a80', text: out.textContent };
          } finally {
            ev.target.disabled = false;
            ev.target.textContent = '拉取模型';
          }
        };

        card.querySelector('.ytad-p-test').onclick = async (ev) => {
          collect();
          const prov = providers[idx];
          const out = card.querySelector('.ytad-card-result');
          if (!prov.baseUrl || !prov.model || (!prov.apiKey && !isLocalUrl(prov.baseUrl))) {
            out.style.color = '#ff8a80';
            out.textContent = '✗ 先把地址、模型和 Key 填全再测试（本地 Ollama 可不填 Key）';
            testResults[id] = { color: '#ff8a80', text: out.textContent };
            return;
          }
          ev.target.disabled = true;
          out.style.color = '#bbb';
          out.textContent = '测试中…';
          const t0 = Date.now();
          try {
            const res = await callProviderChat(
              prov,
              [{ role: 'user', content: '只回复 OK 两个字母，不要解释。' }],
              { maxTokens: 512, isTest: true }
            );
            clearProviderCooldown(id);
            const sec = ((Date.now() - t0) / 1000).toFixed(1);
            const snippet = res.content.replace(/\s+/g, ' ').slice(0, 30);
            const thinkNote = res.hadThinking ? '（含思考过程，已自动兼容）' : '';
            const msg = '✓ 可用 · ' + sec + 's · 回复：“' + snippet + '”' + thinkNote;
            out.style.color = '#9ccc65';
            out.textContent = msg;
            testResults[id] = { color: '#9ccc65', text: msg };
          } catch (e) {
            const msg = '✗ ' + (e && e.message ? e.message : e);
            out.style.color = '#ff8a80';
            out.textContent = msg;
            testResults[id] = { color: '#ff8a80', text: msg };
          } finally {
            ev.target.disabled = false;
          }
        };
      });

      p.querySelector('#ytad-add').onclick = () => {
        collect();
        const preset = PROVIDER_PRESETS[Number(p.querySelector('#ytad-preset').value)] || PROVIDER_PRESETS[0];
        const np = {
          id: newProviderId(),
          name: preset.name,
          baseUrl: preset.baseUrl,
          model: preset.model,
          apiKey: '',
          enabled: true,
          noThink: preset.noThink !== false,
        };
        providers.push(np);
        expandedIds.add(np.id);
        render();
        const b = p.querySelector('.ytad-modal-body');
        b.scrollTop = b.scrollHeight;
      };

      p.querySelector('#ytad-clear-cache').onclick = () => {
        const n = clearAllVideoCaches();
        toast(n > 0 ? '已清空 ' + n + ' 条视频分析缓存' : '当前没有缓存记录');
      };

      p.querySelector('#ytad-io').onclick = () => {
        collect();
        const payload = JSON.stringify({
          version: SCRIPT_VERSION,
          providerMode: mode,
          autoSkip: autoSkipState,
          minConfidence: minConfState,
          barPosition: barPosState,
          barAutoFade: barFadeState,
          providers,
        }, null, 2);
        const input = prompt(
          '下方是当前配置 JSON（含 API Key 明文，注意保密）。\n' +
          '• 直接点「确定」不修改将不做导入；\n' +
          '• 粘贴新的配置 JSON 后点「确定」即可覆盖导入；\n' +
          '• 也可先全选复制备份。',
          payload
        );
        if (!input || input.trim() === payload.trim()) return;
        try {
          const parsed = JSON.parse(input);
          if (!Array.isArray(parsed.providers) || !parsed.providers.length) {
            throw new Error('缺少有效的 providers 数组');
          }
          providers = parsed.providers.map(normalizeProvider);
          if (parsed.providerMode) mode = parsed.providerMode;
          if (typeof parsed.autoSkip === 'boolean') autoSkipState = parsed.autoSkip;
          if (typeof parsed.minConfidence === 'number') minConfState = parsed.minConfidence;
          if (parsed.barPosition) barPosState = parsed.barPosition;
          if (typeof parsed.barAutoFade === 'boolean') barFadeState = parsed.barAutoFade;
          render();
          toast('配置已导入到面板，点下方「保存」生效');
        } catch (e) {
          toast('导入失败：' + (e && e.message ? e.message : e));
        }
      };

      p.querySelector('#ytad-x').onclick = () => p.remove();
      p.querySelector('#ytad-close').onclick = () => p.remove();
      p.querySelector('#ytad-save-only').onclick = () => persistSettings(false);
      p.querySelector('#ytad-save-run').onclick = () => persistSettings(true);
    }

    document.body.appendChild(p);
    render();
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('植入广告跳过：设置', openSettings);
    GM_registerMenuCommand('植入广告跳过：重新分析当前视频', () => {
      if (currentVideoId) GM_setValue('cache_' + currentVideoId, '');
      analyze(true);
    });
    GM_registerMenuCommand('植入广告跳过：折叠/展开悬浮条', () => {
      GM_setValue('barCollapsed', !cfg.barCollapsed);
      applyBarLayout();
    });
  }

  // ---------- manual edit + SponsorBlock submit (human-confirmed only) ----------
  function parseTime(str) {
    str = String(str || '').trim();
    if (!str) return null;
    if (/^\d+(\.\d+)?$/.test(str)) return parseFloat(str);
    const parts = str.split(':').map((x) => parseFloat(x));
    if (parts.some((x) => isNaN(x))) return null;
    return parts.reduce((acc, x) => acc * 60 + x, 0);
  }
  function saveCache() {
    if (currentVideoId) GM_setValue('cache_' + currentVideoId, JSON.stringify({ ts: Date.now(), segments }));
  }
  function refreshStatus() {
    updateBadge();
    if (segments.length) {
      const active = segments.filter((s) => !s.disabled);
      setStatus(
        '发现 ' + segments.length + ' 段' +
        (active.length !== segments.length ? '（启用 ' + active.length + '）' : '') + '：' +
        segments.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、')
      );
    } else if (!analyzing && currentVideoId) {
      setStatus('未发现植入广告');
    }
  }
  function sbUserId() {
    let id = GM_getValue('sbUserId', '');
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = Math.random() * 16 | 0;
            return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
          }));
      GM_setValue('sbUserId', id);
    }
    return id;
  }
  async function submitToSponsorBlock() {
    const todo = segments.filter((s) => !s.disabled && !s.submitted);
    if (!todo.length) { toast('没有待提交的片段（已提交或已禁用的不会重复提交）'); return; }
    const desc = todo.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、');
    const libName = isBili ? 'BilibiliSponsorBlock（小电视空降助手）' : 'SponsorBlock';
    if (!confirm('把这 ' + todo.length + ' 段（' + desc + '）提交到 ' + libName + '？\n请确认你已看过、时间基本无误。')) return;
    const video = getVideoEl();
    let submitVideoId = currentVideoId;
    let submitCid;
    if (isBili) {
      let meta = biliMeta();
      try { meta = await biliMetaViaApi(meta); } catch (e) { /* handled below */ }
      if (!meta || !meta.cid) { toast('拿不到 cid，无法提交到 B站社区库'); return; }
      submitVideoId = meta.bvid;
      submitCid = meta.cid;
    }
    try {
      const submitOpts = {
        method: 'POST',
        path: '/api/skipSegments',
        url: 'https://sponsor.ajay.app/api/skipSegments',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          videoID: submitVideoId,
          cid: submitCid,
          userID: sbUserId(),
          userAgent: 'youtube-adguard-llm/' + SCRIPT_VERSION,
          videoDuration: video && video.duration ? video.duration : undefined,
          segments: todo.map((s) => ({ segment: [s.start, s.end], category: 'sponsor', actionType: 'skip' })),
        }),
        timeout: 30000,
      };
      const r = isBili ? await bsbRequest(submitOpts) : await gmRequest(submitOpts);
      if (r.status === 200) {
        todo.forEach((s) => { s.submitted = true; });
        saveCache();
        toast('已提交到 ' + libName + '，谢谢你替其他观众标注');
        openEditor(true);
      } else if (r.status === 409) {
        todo.forEach((s) => { s.submitted = true; });
        saveCache();
        toast(libName + ' 上已有相同片段，不用重复提交');
        openEditor(true);
      } else {
        toast('提交失败 HTTP ' + r.status + '：' + String(r.responseText || '').slice(0, 120));
      }
    } catch (e) {
      toast('提交失败：' + (e && e.message ? e.message : e));
    }
  }

  function openEditor(forceReopen) {
    ensureUi();
    const settingsPanel = document.getElementById('ytadguard-panel');
    if (settingsPanel) settingsPanel.remove();
    let p = document.getElementById('ytadguard-editor');
    if (p && !forceReopen) { p.remove(); return; }
    if (p) p.remove();

    p = document.createElement('div');
    p.id = 'ytadguard-editor';
    p.className = 'ytad-modal';
    p.style.width = '460px';

    let rowsHtml = '';
    if (!segments.length) {
      rowsHtml = '<div class="ytad-box ytad-hint" style="text-align:center;padding:18px 12px">当前视频还没有广告片段，可点击下方「＋ 添加片段」手动标记。</div>';
    } else {
      segments.forEach((s, i) => {
        const confPct = s.confidence != null ? Math.round(Number(s.confidence) * 100) + '%' : '';
        rowsHtml +=
          '<div class="ytad-seg-row' + (s.disabled ? ' ytad-seg-off' : '') + '">' +
          '<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">' +
          '<input type="checkbox" class="ytad-seg-en" data-i="' + i + '"' + (s.disabled ? '' : ' checked') + ' title="启用/暂停跳过此段" style="margin:0;cursor:pointer">' +
          '<strong style="flex:1">第 ' + (i + 1) + ' 段' +
          (s.brand ? ' · ' + escHtml(s.brand) : '') + '</strong>' +
          (confPct ? '<span class="ytad-tag">' + confPct + '</span>' : '') +
          (s.submitted ? '<span class="ytad-tag" style="background:rgba(122,199,79,.2);color:#9ccc65">已提交</span>' : '') +
          '</div>' +
          (s.reason ? '<div class="ytad-hint" style="margin-bottom:6px">' + escHtml(s.reason) + '</div>' : '') +
          '<div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap">' +
          '<input id="ytad-start-' + i + '" class="ytad-input ytad-time-input" value="' + fmt(s.start) + '">' +
          '<button class="ytad-btn" data-now-start="' + i + '" title="填入当前播放时间">当前</button>' +
          '<span>–</span>' +
          '<input id="ytad-end-' + i + '" class="ytad-input ytad-time-input" value="' + fmt(s.end) + '">' +
          '<button class="ytad-btn" data-now-end="' + i + '" title="填入当前播放时间">当前</button>' +
          '<button class="ytad-btn" data-preview="' + i + '">预览头</button>' +
          '<button class="ytad-btn" data-preview-end="' + i + '">预览尾</button>' +
          '<button class="ytad-btn ytad-btn-danger" data-del="' + i + '">删</button>' +
          '</div></div>';
      });
    }

    p.innerHTML =
      '<div class="ytad-modal-head">' +
      '<div class="ytad-modal-title">广告时间段管理（' + segments.length + ' 段）</div>' +
      '<button id="ytad-seg-add" class="ytad-btn">＋ 添加片段</button>' +
      '<button id="ytad-edit-x" class="ytad-btn" title="关闭 (Esc)">✕</button>' +
      '</div>' +
      '<div class="ytad-modal-body">' +
      '<div class="ytad-hint" style="margin-bottom:8px">支持 分:秒（如 5:41）或纯秒数。「预览」会跳到目标点前 2 秒并临时暂停自动跳过，保存后恢复生效。</div>' +
      rowsHtml +
      (segments.length
        ? '<button id="ytad-sb-submit" class="ytad-btn ytad-btn-green" style="width:100%;margin-top:6px;padding:7px">确认无误，提交到 ' + (isBili ? 'B站社区库（小电视空降助手）' : 'SponsorBlock') + '</button>' +
          '<div class="ytad-hint" style="margin-top:5px">提交前请先保存修改并核对起止时间，避免误标影响其他观众。</div>'
        : '') +
      '</div>' +
      '<div class="ytad-modal-foot">' +
      '<button id="ytad-edit-save" class="ytad-btn ytad-btn-primary" style="flex:1;padding:7px">保存修改</button>' +
      '<button id="ytad-edit-close" class="ytad-btn" style="padding:7px 12px">关闭</button>' +
      '</div>';

    document.body.appendChild(p);
    p.querySelector('#ytad-edit-x').onclick = () => p.remove();
    p.querySelector('#ytad-edit-close').onclick = () => p.remove();

    p.querySelector('#ytad-seg-add').onclick = () => {
      const v = getVideoEl();
      const nowT = v ? Math.floor(v.currentTime) : 0;
      const dur = v && v.duration ? v.duration : nowT + 60;
      const st = Math.min(nowT, Math.max(0, dur - 5));
      const en = Math.min(dur, st + 30);
      segments.push({ start: st, end: en, confidence: 1, brand: '手动添加', reason: '', disabled: false });
      segments.sort((a, b) => a.start - b.start);
      saveCache(); drawMarkers(); refreshStatus(); openEditor(true);
    };

    p.querySelectorAll('[data-now-start]').forEach((b) => {
      b.onclick = () => {
        const v = getVideoEl(); if (!v) return;
        const inp = p.querySelector('#ytad-start-' + b.getAttribute('data-now-start'));
        if (inp) inp.value = fmt(v.currentTime);
      };
    });
    p.querySelectorAll('[data-now-end]').forEach((b) => {
      b.onclick = () => {
        const v = getVideoEl(); if (!v) return;
        const inp = p.querySelector('#ytad-end-' + b.getAttribute('data-now-end'));
        if (inp) inp.value = fmt(v.currentTime);
      };
    });
    p.querySelectorAll('[data-preview]').forEach((b) => {
      b.onclick = () => {
        const s = segments[Number(b.getAttribute('data-preview'))];
        const v = getVideoEl();
        if (v && s) { s.disabled = true; v.currentTime = Math.max(0, s.start - 2); v.play(); }
      };
    });
    p.querySelectorAll('[data-preview-end]').forEach((b) => {
      b.onclick = () => {
        const s = segments[Number(b.getAttribute('data-preview-end'))];
        const v = getVideoEl();
        if (v && s) { s.disabled = true; v.currentTime = Math.max(0, s.end - 2); v.play(); }
      };
    });
    p.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = () => {
        segments.splice(Number(b.getAttribute('data-del')), 1);
        saveCache(); drawMarkers(); refreshStatus(); openEditor(true);
      };
    });
    p.querySelector('#ytad-edit-save').onclick = () => {
      const video = getVideoEl();
      const dur = video && video.duration ? video.duration : Infinity;
      for (let i = 0; i < segments.length; i++) {
        const st = parseTime(p.querySelector('#ytad-start-' + i).value);
        const en = parseTime(p.querySelector('#ytad-end-' + i).value);
        const enBox = p.querySelector('.ytad-seg-en[data-i="' + i + '"]');
        if (st === null || en === null || en - st < 1 || st < 0 || en > dur + 1) {
          toast('第 ' + (i + 1) + ' 段时间不合法，请检查格式和先后顺序');
          return;
        }
        if (segments[i].start !== st || segments[i].end !== en) segments[i].submitted = false;
        segments[i].start = st;
        segments[i].end = en;
        segments[i].disabled = enBox ? !enBox.checked : false;
        segments[i].notified = false;
      }
      segments.sort((a, b) => a.start - b.start);
      saveCache(); drawMarkers(); refreshStatus();
      toast('已保存，进度条标记和自动跳过已按新时间生效');
      openEditor(true);
    };
    const sb = p.querySelector('#ytad-sb-submit');
    if (sb) sb.onclick = submitToSponsorBlock;
  }

  // ---------- subtitle -> Markdown notes export ----------
  function timeLink(sec) {
    const t = Math.floor(sec);
    if (isBili) {
      const u = new URL(location.href);
      u.searchParams.set('t', t);
      return u.toString();
    }
    return 'https://www.youtube.com/watch?v=' + currentVideoId + '&t=' + t + 's';
  }
  function buildMarkdown(cues, title) {
    const today = new Date();
    const dateStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') +
      '-' + String(today.getDate()).padStart(2, '0');
    let md = '# ' + title + '\n\n' +
      '- 来源：[' + (isBili ? 'B站' : 'YouTube') + '](' + location.href.split('&t=')[0] + ')\n' +
      '- 导出日期：' + dateStr + '\n';
    if (segments.length) {
      md += '- 植入广告段：' +
        segments.map((sg) => fmt(sg.start) + '–' + fmt(sg.end) + (sg.brand ? '（' + sg.brand + '）' : '')).join('、') + '\n';
    }
    md += '\n## 笔记\n\n- [ ] \n\n## 字幕全文\n\n';
    let paraStart = null, buf = [];
    const flush = () => {
      if (paraStart === null || !buf.length) return;
      const inAd = segments.some((sg) => !sg.disabled && paraStart >= sg.start && paraStart < sg.end);
      md += '[' + fmt(paraStart) + '](' + timeLink(paraStart) + ') ' +
        (inAd ? '~~' + buf.join(' ') + '~~（植入广告）' : buf.join(' ')) + '\n\n';
      buf = [];
    };
    for (const c of cues) {
      if (paraStart === null || c.start - paraStart >= 30) { flush(); paraStart = c.start; }
      buf.push(c.text);
    }
    flush();
    return md;
  }
  async function exportMarkdown() {
    const key = currentKey();
    if (!key) { toast('没识别到当前视频'); return; }
    try {
      toast('正在拉字幕生成笔记…');
      let cues, title;
      if (lastTranscript && lastTranscript.key === key) {
        cues = lastTranscript.cues; title = lastTranscript.title;
      } else {
        const tr = isBili ? await getBiliTranscript() : await getTranscript(key);
        if (tr.error) { toast('导出失败：' + tr.error); return; }
        cues = tr.cues;
        title = tr.title || document.title.replace(/ - YouTube$/, '').replace(/_哔哩哔哩_bilibili$/, '');
        lastTranscript = { key, cues, title };
      }
      const md = buildMarkdown(cues, title);
      let copied = false;
      try { GM_setClipboard(md, 'text'); copied = true; } catch (e) {}
      if (!copied) {
        try { await navigator.clipboard.writeText(md); copied = true; } catch (e) {}
      }
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) + '.md';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast(copied ? '笔记已复制到剪贴板，并下载了 .md 文件' : '笔记已下载为 .md 文件（剪贴板复制失败）');
    } catch (e) {
      toast('导出失败：' + (e && e.message ? e.message : e));
    }
  }

  // ---------- captions (YouTube) ----------
  function getCaptionTracks(videoId) {
    const candidates = [];
    try {
      const player = getPlayer();
      if (player && player.getPlayerResponse) candidates.push(player.getPlayerResponse());
    } catch (e) {}
    try { candidates.push(unsafeWindow.ytInitialPlayerResponse); } catch (e) {}
    for (const pr of candidates) {
      if (!pr) continue;
      const vid = pr.videoDetails && pr.videoDetails.videoId;
      if (vid && videoId && vid !== videoId) continue;
      const tracks = pr.captions && pr.captions.playerCaptionsTracklistRenderer &&
        pr.captions.playerCaptionsTracklistRenderer.captionTracks;
      if (tracks && tracks.length) return tracks;
    }
    return [];
  }

  function pickTrack(tracks) {
    const pref = ['zh-hans', 'zh-cn', 'zh', 'zh-hant', 'zh-tw', 'zh-hk', 'en'];
    const score = (t) => {
      const lang = (t.languageCode || '').toLowerCase();
      let s = 100;
      pref.forEach((p, i) => { if (lang === p || lang.startsWith(p)) s = Math.min(s, i * 10); });
      if (t.kind === 'asr') s += 3;
      return s;
    };
    return tracks.slice().sort((a, b) => score(a) - score(b))[0];
  }

  async function fetchCaptions(track, signal) {
    let url = track.baseUrl;
    url += (url.includes('?') ? '&' : '?') + 'fmt=json3';
    if (capturedPot && !url.includes('pot=')) url += '&pot=' + encodeURIComponent(capturedPot);
    const r = await gmRequest({ url, timeout: 30000 }, signal);
    if (!r.responseText || r.responseText.trim().length < 10) return null;
    let data;
    try { data = JSON.parse(r.responseText); } catch (e) { return null; }
    const cues = [];
    for (const ev of data.events || []) {
      if (!ev.segs) continue;
      const text = ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      cues.push({
        start: (ev.tStartMs || 0) / 1000,
        end: ((ev.tStartMs || 0) + (ev.dDurationMs || 0)) / 1000,
        text,
      });
    }
    return cues.length ? cues : null;
  }

  async function enableCaptionsAndWait(track, signal) {
    const btn = document.querySelector('.ytp-subtitles-button');
    const wasOn = btn && btn.getAttribute('aria-pressed') === 'true';
    try {
      const player = getPlayer();
      if (player && player.loadModule) player.loadModule('captions');
      if (player && player.setOption) {
        player.setOption('captions', 'track', { languageCode: track.languageCode });
      }
    } catch (e) {}
    if (btn && !wasOn) btn.click();
    for (let i = 0; i < 20 && !capturedPot && !(signal && signal.aborted); i++) await sleep(250);
    await sleep(300);
    if (btn && !wasOn && btn.getAttribute('aria-pressed') === 'true') btn.click();
  }

  async function getTranscript(videoId, signal) {
    let tracks = [];
    for (let i = 0; i < 20 && !(signal && signal.aborted); i++) {
      tracks = getCaptionTracks(videoId);
      if (tracks.length) break;
      await sleep(500);
    }
    if (signal && signal.aborted) return { aborted: true };
    if (!tracks.length) return { error: '没有字幕轨道（烧录字幕不算）' };
    const track = pickTrack(tracks);
    let cues = await fetchCaptions(track, signal);
    if (!cues && !(signal && signal.aborted)) {
      await enableCaptionsAndWait(track, signal);
      cues = await fetchCaptions(track, signal);
    }
    if (!cues) return { error: '字幕拉取为空（PoToken 限制），点「重测」再试' };
    return { cues, lang: track.languageCode, kind: track.kind || 'manual' };
  }

  // ---------- Bilibili captions ----------
  function biliMeta() {
    const key = currentKey();
    if (!key) return null;
    const bvid = key.split(':')[1];
    const p = parseInt(key.split(':p')[1] || '1', 10) || 1;
    let vd = null;
    try {
      const s = unsafeWindow.__INITIAL_STATE__;
      if (s && s.videoData && s.videoData.bvid === bvid) vd = s.videoData;
    } catch (e) {}
    if (!vd) return { bvid, p, aid: null, cid: null, title: '', duration: 0 };
    const pages = vd.pages || [];
    const page = pages[p - 1] || pages[0] || {};
    return {
      bvid, p,
      aid: vd.aid || null,
      cid: page.cid || vd.cid || null,
      title: (pages.length > 1 && page.part ? vd.title + ' - ' + page.part : vd.title) || '',
      duration: page.duration || vd.duration || 0,
    };
  }

  async function biliMetaViaApi(meta, signal) {
    if (meta.cid) return meta;
    const r = await gmRequest({
      url: 'https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(meta.bvid),
      timeout: 30000,
    }, signal);
    const j = JSON.parse(r.responseText);
    const d = j && j.data;
    if (!d) throw new Error('B站视频信息接口无返回');
    const pages = d.pages || [];
    const page = pages[meta.p - 1] || pages[0] || {};
    meta.aid = d.aid;
    meta.cid = page.cid || d.cid;
    meta.title = meta.title || d.title || '';
    meta.duration = meta.duration || page.duration || d.duration || 0;
    return meta;
  }

  async function getBiliTranscript(signal) {
    let meta = biliMeta();
    if (!meta) return { error: '没识别到 BV 号' };
    for (let i = 0; i < 16 && !meta.cid && !(signal && signal.aborted); i++) {
      await sleep(500);
      meta = biliMeta() || meta;
    }
    try { meta = await biliMetaViaApi(meta, signal); } catch (e) {
      if (e && e.aborted) return { aborted: true };
      if (!meta.cid) return { error: '拿不到视频 cid：' + e.message };
    }

    let subs = null, loginMid = null;
    for (let i = 0; i < 12 && !(signal && signal.aborted); i++) {
      if (capturedBili && String(capturedBili.cid) === String(meta.cid)) {
        subs = capturedBili.subtitles;
        loginMid = capturedBili.loginMid;
        break;
      }
      await sleep(500);
    }
    let fallbackFailed = false;
    if (!subs && !(signal && signal.aborted)) {
      try {
        const url = 'https://api.bilibili.com/x/player/wbi/v2?bvid=' + encodeURIComponent(meta.bvid) +
          '&cid=' + encodeURIComponent(meta.cid) + (meta.aid ? '&aid=' + encodeURIComponent(meta.aid) : '');
        const resp = await unsafeWindow.fetch(url, { credentials: 'include' });
        const j = await resp.json();
        const data = j && j.data;
        if (data) {
          subs = (data.subtitle && data.subtitle.subtitles) || [];
          loginMid = data.login_mid || 0;
        } else fallbackFailed = true;
      } catch (e) { fallbackFailed = true; }
    }
    if (signal && signal.aborted) return { aborted: true };
    if (!subs || !subs.length) {
      if (loginMid === 0) return { error: 'B站未登录，请先登录 B站再刷新' };
      if (fallbackFailed) return { error: '未拿到字幕列表，刷新页面后重试' };
      return { error: '没有字幕轨道（无外挂/AI字幕）' };
    }

    const pickScore = (s) => {
      const lan = (s.lan || '').toLowerCase();
      if (lan === 'zh' || lan === 'zh-cn' || lan === 'zh-hans') return 0;
      if (lan.startsWith('zh')) return 1;
      if (lan === 'ai-zh') return 2;
      if (lan.includes('zh')) return 3;
      return 4;
    };
    const sub = subs.filter((s) => s.subtitle_url).sort((a, b) => pickScore(a) - pickScore(b))[0];
    if (!sub) return { error: '字幕列表里没有可用地址' };

    let subUrl = sub.subtitle_url;
    if (subUrl.startsWith('//')) subUrl = 'https:' + subUrl;
    const r = await gmRequest({ url: subUrl, timeout: 30000 }, signal);
    let body;
    try { body = JSON.parse(r.responseText).body; } catch (e) { body = null; }
    if (!body || !body.length) return { error: 'B站字幕内容拉取为空，点「重测」再试' };
    const cues = body
      .map((c) => ({ start: Number(c.from) || 0, end: Number(c.to) || 0, text: String(c.content || '').trim() }))
      .filter((c) => c.text);
    if (!cues.length) return { error: 'B站字幕内容为空' };
    return { cues, lang: sub.lan, title: meta.title, duration: meta.duration };
  }

  // Merge cues into ~8s buckets: "[123s] text"
  function bucketize(cues) {
    const lines = [];
    let bucketStart = null, buf = [];
    const flush = () => {
      if (bucketStart !== null && buf.length) lines.push('[' + Math.floor(bucketStart) + 's] ' + buf.join(' '));
      buf = [];
    };
    for (const c of cues) {
      if (bucketStart === null || c.start - bucketStart >= 8) {
        flush();
        bucketStart = c.start;
      }
      buf.push(c.text);
    }
    flush();
    return lines;
  }

  // Chunk with overlap (~6 lines ≈ 48s) so boundary ads aren't cut in half.
  function chunkLines(lines, maxChars) {
    const chunks = [];
    let cur = [], curLen = 0;
    for (const line of lines) {
      if (curLen + line.length > maxChars && cur.length) {
        chunks.push(cur);
        const overlap = cur.slice(-6);
        cur = overlap.slice();
        curLen = cur.reduce((acc, s) => acc + s.length + 1, 0);
      }
      cur.push(line);
      curLen += line.length + 1;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  // ---------- LLM (thinking-model compatible + multi-provider + cooldown) ----------
  function parseRetryAfter(headers) {
    const m = String(headers || '').match(/retry-after:\s*([^\r\n]+)/i);
    if (!m) return 0;
    const v = m[1].trim();
    if (/^\d+$/.test(v)) return Number(v);
    const t = Date.parse(v);
    return isNaN(t) ? 0 : Math.max(0, Math.round((t - Date.now()) / 1000));
  }
  function providerError(message, status, retryAfterSec) {
    const e = new Error(message);
    e.status = status || 0;
    e.retryAfterSec = retryAfterSec || 0;
    e.kind = (status === 401 || status === 403 || status === 404 || status === 400) ? 'config' : 'transient';
    return e;
  }
  function cooldownMsFor(e) {
    if (e.status === 429) return e.retryAfterSec ? e.retryAfterSec * 1000 : 15 * 60 * 1000;
    if (e.kind === 'config') return 60 * 60 * 1000;
    if (e.status >= 500) return 5 * 60 * 1000;
    return 2 * 60 * 1000;
  }

  function applyNoThinkParams(body, prov) {
    if (prov.noThink === false) return false;
    const url = (prov.baseUrl || '').toLowerCase();
    const model = (prov.model || '').toLowerCase();
    if (/^glm-/.test(model) || url.includes('bigmodel.cn')) {
      body.thinking = { type: 'disabled' };
      return true;
    }
    if (url.includes('integrate.api.nvidia.com')) {
      body.chat_template_kwargs = { enable_thinking: false };
      return true;
    }
    if (url.includes('dashscope.aliyuncs.com') || url.includes('siliconflow.cn')) {
      body.enable_thinking = false;
      return true;
    }
    if (/qwen|deepseek|r1|thinking|reasoning/.test(model)) {
      body.chat_template_kwargs = { enable_thinking: false };
      return true;
    }
    return false;
  }

  function stripThinkTags(text) {
    return String(text || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/<think>[\s\S]*$/gi, '')
      .trim();
  }

  function extractSegmentsJson(text) {
    const cleaned = stripThinkTags(text)
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/i, '')
      .trim();
    try {
      const direct = JSON.parse(cleaned);
      if (direct && typeof direct === 'object') return direct;
    } catch (e) {}

    // Scan balanced JSON object candidates and prefer one with a "segments" array.
    let fallback = null;
    for (let i = 0; i < cleaned.length; i++) {
      if (cleaned[i] !== '{') continue;
      let depth = 0, inStr = false, esc = false;
      for (let j = i; j < cleaned.length; j++) {
        const ch = cleaned[j];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              try {
                const obj = JSON.parse(cleaned.slice(i, j + 1));
                if (obj && Array.isArray(obj.segments)) return obj;
                if (!fallback && obj && typeof obj === 'object') fallback = obj;
              } catch (e) {}
              break;
            }
          }
        }
      }
    }
    return fallback;
  }

  async function callProviderChat(prov, messages, opts) {
    opts = opts || {};
    const maxTokens = opts.maxTokens || 4096;
    const signal = opts.signal;

    const sendOnce = async (withNoThink) => {
      const body = { model: prov.model, messages, temperature: 0.1, max_tokens: maxTokens };
      const addedExtra = withNoThink ? applyNoThinkParams(body, prov) : false;
      const headers = { 'Content-Type': 'application/json' };
      if (prov.apiKey) headers.Authorization = 'Bearer ' + prov.apiKey;
      let r;
      try {
        r = await gmRequest({
          method: 'POST',
          url: prov.baseUrl + '/chat/completions',
          headers,
          data: JSON.stringify(body),
          timeout: opts.isTest ? 45000 : 180000,
        }, signal);
      } catch (e) {
        if (e && e.aborted) throw e;
        throw providerError(providerLabel(prov) + ' ' + (e && e.message ? e.message : '网络请求失败'), 0, 0);
      }
      return { r, addedExtra };
    };

    let { r, addedExtra } = await sendOnce(true);
    // If gateway rejects extra thinking-disable fields with 400/422, retry once with pure OpenAI payload.
    if (addedExtra && (r.status === 400 || r.status === 422)) {
      ({ r } = await sendOnce(false));
    }

    if (r.status < 200 || r.status >= 300) {
      let msg = 'HTTP ' + r.status;
      try {
        const j = JSON.parse(r.responseText);
        if (j.error && j.error.message) msg += '：' + j.error.message;
        else if (j.detail) msg += '：' + (typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail));
        else if (j.message) msg += '：' + j.message;
      } catch (e) {
        const raw = String(r.responseText || '').trim().slice(0, 120);
        if (raw) msg += '：' + raw;
      }
      throw providerError(providerLabel(prov) + ' ' + msg, r.status, parseRetryAfter(r.responseHeaders));
    }

    let data;
    try { data = JSON.parse(r.responseText); } catch (e) {
      throw providerError(providerLabel(prov) + ' 返回的不是 JSON：' + String(r.responseText || '').slice(0, 100), 0, 0);
    }

    const choice = data.choices && data.choices[0];
    const msg = choice && choice.message;
    const finishReason = choice && choice.finish_reason;
    let rawContent = '';
    if (msg) {
      if (typeof msg.content === 'string') rawContent = msg.content;
      else if (Array.isArray(msg.content)) {
        rawContent = msg.content.map((part) => (typeof part === 'string' ? part : (part && part.text) || '')).join('');
      }
    }
    const reasoning = msg ? String(msg.reasoning_content || msg.reasoning || '') : '';
    const hadThinking = Boolean(reasoning || /<think>/i.test(rawContent));
    const cleaned = stripThinkTags(rawContent);

    if (!cleaned) {
      if (reasoning) {
        const hint = finishReason === 'length'
          ? '思考过程耗尽了输出 token（finish_reason=length），正文为空；建议换非思考模型或开启关闭思考'
          : '只返回了思考过程（reasoning_content），未输出正文';
        throw providerError(providerLabel(prov) + ' ' + hint, 0, 0);
      }
      const snippet = String(r.responseText || '').replace(/\s+/g, ' ').slice(0, 140);
      throw providerError(
        providerLabel(prov) + ' 返回为空（finish_reason=' + (finishReason || 'unknown') + '）：' + snippet,
        0, 0
      );
    }
    return { content: cleaned, rawContent, hadThinking, finishReason };
  }

  async function askLlm(lines, title, durationSec, state, signal) {
    const prompt =
      '你是一个视频广告片段检测器。下面是' + (isBili ? 'B站' : 'YouTube') + '视频《' + title + '》的字幕，每行开头 [秒数s] 是该行开始时间，视频总时长约 ' +
      Math.floor(durationSec) + ' 秒。\n' +
      '请找出其中「植入广告 / 口播推广」片段：博主为某个品牌、产品、服务、游戏、课程、VPN、链接或优惠码做推广，与视频正常内容无关或明显插入的部分。\n' +
      '不要把正常内容误判为广告：正常评测、教程里使用产品、剧情/知识内容本身、博主提自己频道或求订阅，都不算植入广告。\n' +
      '片段 start 取推广话术开始的秒数（包括「感谢某某赞助」「接下来介绍」这类过渡句），end 取推广结束、回到正常内容前的秒数。宁可边界保守，也不要把正常内容大段划进去。\n' +
      '只输出 JSON，不要解释，不要代码块：{"segments":[{"start":数字,"end":数字,"confidence":0到1,"brand":"品牌或产品名","reason":"一句话理由"}]}。没有植入广告就输出 {"segments":[]}。\n\n字幕：\n' +
      lines.join('\n');
    const messages = [
      { role: 'system', content: '你只输出严格合法的 JSON，不要输出任何额外文字。' },
      { role: 'user', content: prompt },
    ];

    const enabled = getEnabledProviders();
    if (!enabled.length) throw new Error('没有可用的供应商，先点「设置」填 API Key');
    const from = (state && state.currentIndex != null) ? state.currentIndex : ((state && state.startIndex) || 0);
    let order = enabled.map((_, i) => enabled[(from + i) % enabled.length]);
    const cooldowns = getCooldowns();
    const now = Date.now();
    if (!(state && state.bypassCooldown)) {
      const ready = order.filter((prov) => !(cooldowns[prov.id] && cooldowns[prov.id].until > now));
      if (!ready.length) {
        const earliest = Math.min.apply(null, order.map((prov) => cooldowns[prov.id].until));
        const mins = Math.max(1, Math.ceil((earliest - now) / 60000));
        throw new Error('所有供应商均在冷却中，约 ' + mins + ' 分钟后恢复；点「重测」可强制重试');
      }
      order = ready;
    }
    const attempts = order.length === 1 ? [order[0], order[0]] : order;

    const failures = [];
    for (let i = 0; i < attempts.length; i++) {
      if (signal && signal.aborted) {
        const err = new Error('已取消');
        err.aborted = true;
        throw err;
      }
      const prov = attempts[i];
      if (i > 0) setStatus('切换节点 → ' + providerLabel(prov) + '…', true);
      try {
        const res = await callProviderChat(prov, messages, { maxTokens: 4096, signal });
        const parsed = extractSegmentsJson(res.content);
        if (!parsed || !Array.isArray(parsed.segments)) {
          throw providerError(providerLabel(prov) + ' 未按 JSON 格式返回：' + res.content.slice(0, 80), 0, 0);
        }
        if (state) {
          state.currentIndex = enabled.indexOf(prov);
          state.usedNames.add(prov.name);
        }
        return parsed.segments;
      } catch (e) {
        if (e && e.aborted) throw e;
        failures.push(e && e.message ? e.message : String(e));
        const isRetryOfSame = attempts.length > 1 && attempts[0] === attempts[1] && i === 0;
        if (e.kind === 'config' && isRetryOfSame) break;
        if (!isRetryOfSame) setCooldown(prov.id, cooldownMsFor(e), failures[failures.length - 1]);
        if (isRetryOfSame) await sleep(1500);
      }
    }
    throw new Error('全部供应商失败：' + failures.join('；'));
  }

  function cleanSegments(raw, durationSec) {
    const out = raw
      .map((s) => ({
        start: Math.max(0, Number(s.start) || 0),
        end: Math.min(durationSec || Infinity, Number(s.end) || 0),
        confidence: Number(s.confidence == null ? 0.8 : s.confidence),
        brand: String(s.brand || ''),
        reason: String(s.reason || ''),
        disabled: false,
      }))
      .filter((s) => s.end - s.start >= 5 && s.confidence >= cfg.minConfidence)
      .sort((a, b) => a.start - b.start);
    const merged = [];
    for (const s of out) {
      const last = merged[merged.length - 1];
      if (last && s.start <= last.end + 2) {
        last.end = Math.max(last.end, s.end);
        last.confidence = Math.max(last.confidence, s.confidence);
        if (!last.brand && s.brand) last.brand = s.brand;
        if (!last.reason && s.reason) last.reason = s.reason;
      } else merged.push(s);
    }
    return merged;
  }

  // ---------- markers + skipping ----------
  function findProgressBar() {
    return document.querySelector('.ytp-progress-list') ||
      document.querySelector('.ytp-progress-bar-container') ||
      document.querySelector('.bpx-player-progress-wrap') ||
      document.querySelector('.bpx-player-progress') ||
      document.querySelector('.bilibili-player-video-progress');
  }

  function drawMarkers() {
    document.querySelectorAll('.ytadguard-marker').forEach((e) => e.remove());
    const video = getVideoEl();
    const bar = findProgressBar();
    if (!video || !bar || !video.duration || !segments.length) return;
    if (getComputedStyle(bar).position === 'static') bar.style.position = 'relative';
    for (const s of segments) {
      if (s.disabled) continue;
      const d = document.createElement('div');
      d.className = 'ytadguard-marker';
      d.title = '植入广告 ' + fmt(s.start) + '–' + fmt(s.end) + (s.brand ? '（' + s.brand + '）' : '');
      d.style.cssText = 'position:absolute;top:0;height:100%;background:rgba(245,197,24,.85);z-index:40;pointer-events:none;' +
        'left:' + (s.start / video.duration * 100) + '%;width:' + Math.max(0.4, (s.end - s.start) / video.duration * 100) + '%';
      bar.appendChild(d);
    }
  }

  setInterval(() => {
    const video = getVideoEl();
    if (!video || !segments.length) return;
    // Redraw markers if player DOM re-rendered them away
    if (segments.some((s) => !s.disabled) && !document.querySelector('.ytadguard-marker') && video.duration) {
      drawMarkers();
    }
    if (video.paused) return;
    const player = getPlayer();
    if (player && player.classList.contains('ad-showing')) return;
    const t = video.currentTime;
    for (const s of segments) {
      if (s.disabled) continue;
      if (t >= s.start && t < s.end - 0.5) {
        const label = fmt(s.start) + '–' + fmt(s.end) + (s.brand ? '（' + s.brand + '）' : '');
        if (cfg.autoSkip) {
          video.currentTime = s.end + 0.1;
          toast('已跳过植入广告 ' + label, '撤销', () => {
            s.disabled = true;
            drawMarkers();
            updateBadge();
            video.currentTime = s.start;
          });
        } else if (!s.notified) {
          s.notified = true;
          toast('植入广告 ' + label, '立即跳过', () => {
            video.currentTime = s.end + 0.1;
          }, 8000);
        }
        break;
      }
    }
  }, 400);

  // ---------- main flow ----------
  // Old www.bsbsb.top is retired (nginx 404); current community servers:
  const BSB_SERVERS = ['https://bsb.prts.cc', 'https://bsb.mugendaimewtype.com'];
  async function bsbRequest(opts, signal) {
    let lastErr = null;
    for (const base of BSB_SERVERS) {
      try {
        const r = await gmRequest(Object.assign({}, opts, { url: base + opts.path }), signal);
        if (r.status === 404 && /<html/i.test(r.responseText || '')) continue; // dead server page
        return r;
      } catch (e) {
        if (e && e.aborted) throw e;
        lastErr = e;
      }
    }
    if (lastErr) throw lastErr;
    return { status: 404, responseText: '' };
  }

  // BilibiliSponsorBlock （小电视空降助手） community segments; 404 = none yet.
  async function fetchBiliCommunity(signal) {
    let meta = biliMeta();
    if (!meta) return null;
    try { meta = await biliMetaViaApi(meta, signal); } catch (e) { if (!meta.cid) return null; }
    if (!meta.cid) return null;
    const r = await bsbRequest({
      path: '/api/skipSegments?videoID=' + encodeURIComponent(meta.bvid) +
        '&cid=' + encodeURIComponent(meta.cid),
      timeout: 15000,
    }, signal);
    if (r.status === 404) return [];
    if (r.status !== 200) return null;
    let list;
    try { list = JSON.parse(r.responseText); } catch (e) { return null; }
    if (!Array.isArray(list)) return null;
    return list
      .filter((x) => x && Array.isArray(x.segment) && x.category === 'sponsor' &&
        (!x.actionType || x.actionType === 'skip') && !(x.votes < 0))
      .map((x) => ({
        start: Number(x.segment[0]) || 0,
        end: Number(x.segment[1]) || 0,
        confidence: 1,
        brand: '社区标注',
        reason: '来自 BilibiliSponsorBlock 社区库',
        disabled: false,
        submitted: true,
      }))
      .filter((x) => x.end > x.start)
      .sort((a, b) => a.start - b.start);
  }

  async function analyze(force) {
    const videoId = currentKey();
    if (!videoId) return;
    if (analyzing && !force && currentVideoId === videoId) return;

    cancelActiveRun();
    const myRunId = activeRunId;
    const signal = makeAbortSignal();
    activeAbort = signal;

    currentVideoId = videoId;
    ensureUi();

    if (!force) {
      try {
        const cached = GM_getValue('cache_' + videoId, '');
        if (cached) {
          const c = JSON.parse(cached);
          if (Date.now() - c.ts < 30 * 24 * 3600 * 1000) {
            segments = Array.isArray(c.segments) ? c.segments : [];
            setStatus(segments.length
              ? '已标记 ' + segments.length + ' 段（缓存）'
              : '未发现植入广告（缓存）');
            updateBadge();
            setTimeout(drawMarkers, 1200);
            refreshStatus();
            return;
          }
        }
      } catch (e) {}
    }

    if (isBili && !force) {
      try {
        setStatus('查询 B站社区标注中…', true);
        const community = await fetchBiliCommunity(signal);
        if (myRunId !== activeRunId || currentKey() !== videoId) return;
        if (community && community.length) {
          segments = community;
          GM_setValue('cache_' + videoId, JSON.stringify({ ts: Date.now(), segments }));
          setStatus('社区标注 ' + segments.length + ' 段：' +
            segments.map((x) => fmt(x.start) + '–' + fmt(x.end)).join('、'));
          drawMarkers();
          updateBadge();
          return;
        }
      } catch (e) {
        if (e && e.aborted) return;
        // community lookup is best-effort; fall through to LLM
      }
    }

    if (!getEnabledProviders().length) {
      setStatus('先点「设置」配置供应商');
      return;
    }

    analyzing = true;
    segments = [];
    drawMarkers();
    updateBadge();

    try {
      setStatus('拉取字幕中…', true);
      const tr = isBili ? await getBiliTranscript(signal) : await getTranscript(videoId, signal);
      if (myRunId !== activeRunId || currentKey() !== videoId || tr.aborted) return;
      if (tr.error) { setStatus(tr.error); return; }

      const video = getVideoEl();
      const durationSec = (video && video.duration) || tr.duration || tr.cues[tr.cues.length - 1].end;
      const title = tr.title || document.title.replace(/ - YouTube$/, '').replace(/_哔哩哔哩_bilibili$/, '');
      lastTranscript = { key: videoId, cues: tr.cues, title };
      const lines = bucketize(tr.cues);
      const chunks = chunkLines(lines, 18000);

      const enabledCount = getEnabledProviders().length;
      let startIndex = 0;
      if (cfg.providerMode === 'roundrobin' && enabledCount > 1) {
        startIndex = (Number(GM_getValue('roundRobinIndex', 0)) || 0) % enabledCount;
        GM_setValue('roundRobinIndex', startIndex + 1);
      }
      const llmState = { startIndex, currentIndex: null, bypassCooldown: !!force, usedNames: new Set() };

      let raw = [];
      for (let i = 0; i < chunks.length; i++) {
        const provs = getEnabledProviders();
        const cur = provs[llmState.currentIndex != null ? llmState.currentIndex : startIndex];
        setStatus(
          'AI 分析中' + (chunks.length > 1 ? ' (' + (i + 1) + '/' + chunks.length + ')' : '') +
          (cur ? ' · ' + cur.name : '') + '…',
          true
        );
        raw = raw.concat(await askLlm(chunks[i], title, durationSec, llmState, signal));
        if (myRunId !== activeRunId || currentKey() !== videoId) return;
      }
      const usedSuffix = llmState.usedNames.size ? '（' + Array.from(llmState.usedNames).join(' → ') + '）' : '';

      segments = cleanSegments(raw, durationSec);
      GM_setValue('cache_' + videoId, JSON.stringify({ ts: Date.now(), segments }));
      if (segments.length) {
        setStatus('发现 ' + segments.length + ' 段：' +
          segments.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、') + usedSuffix);
        toast('发现 ' + segments.length + ' 段植入广告：' +
          segments.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、'));
      } else {
        setStatus('未发现植入广告' + usedSuffix);
      }
      drawMarkers();
      updateBadge();
    } catch (e) {
      if ((e && e.aborted) || myRunId !== activeRunId) return;
      setStatus('检测失败：' + (e && e.message ? e.message : e));
    } finally {
      if (myRunId === activeRunId) {
        analyzing = false;
        activeAbort = null;
      }
    }
  }

  // ---------- SPA navigation watcher ----------
  let lastSeenId = null;
  function onPossibleNav() {
    const id = currentKey();
    if (id && id !== lastSeenId) {
      lastSeenId = id;
      cancelActiveRun();
      capturedPot = null;
      capturedBili = null;
      segments = [];
      drawMarkers();
      updateBadge();
      setStatus('等待视频加载…');
      setTimeout(() => {
        if (currentKey() === id) analyze(false);
      }, 1000);
    }
    if (id) ensureUi();
  }
  setInterval(onPossibleNav, 800);
  document.addEventListener('yt-navigate-finish', onPossibleNav);
  window.addEventListener('popstate', onPossibleNav);
})();