// ==UserScript==
// @name         YouTube 妞嶅叆骞垮憡璺宠繃锛圠LM 鐗堬級
// @namespace    https://github.com/Warma10032/VideoAdGuard-inspired
// @version      0.5.1
// @description  鎵撳紑瑙嗛鑷姩鍒嗘瀽锛氳鍙?YouTube / B绔欏瓧骞曪紝鐢ㄥぇ璇█妯″瀷锛堥粯璁ゆ櫤璋?GLM-4.5-Flash 鍏嶈垂妯″瀷锛夎瘑鍒棰戝唴妞嶅叆/鍙ｆ挱骞垮憡骞惰嚜鍔ㄨ烦杩囥€傛敮鎸佸渚涘簲鍟嗘晠闅滆浆绉?/ 杞锛孉PI Key 鍙繚瀛樺湪鏈湴鑴氭湰鐚瓨鍌ㄤ腑銆?// @author       wodeshijiezhilv
// @match        https://www.youtube.com/watch*
// @match        https://www.bilibili.com/video/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      open.bigmodel.cn
// @connect      www.youtube.com
// @connect      api.bilibili.com
// @connect      *.hdslb.com
// @connect      sponsor.ajay.app
// @connect      *
// @updateURL    https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/youtube-adguard-llm.user.js
// @downloadURL  https://raw.githubusercontent.com/wodeshijiezhilv/userscripts/main/youtube-adguard-llm.user.js
// @license      GPL-3.0-only
// ==/UserScript==

(function () {
  'use strict';

  const DEFAULTS = {
    apiKey: '',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5-flash',
    autoSkip: true,
    minConfidence: 0.6,
  };

  const cfg = {
    get apiKey() { return GM_getValue('apiKey', DEFAULTS.apiKey); },
    get baseUrl() { return (GM_getValue('baseUrl', DEFAULTS.baseUrl) || '').replace(/\/+$/, ''); },
    get model() { return GM_getValue('model', DEFAULTS.model); },
    get autoSkip() { return GM_getValue('autoSkip', DEFAULTS.autoSkip); },
    get minConfidence() { return GM_getValue('minConfidence', DEFAULTS.minConfidence); },
    // 'failover' = 鎸夐『搴忎紭鍏堢敤绗竴涓紝鎶ラ敊鎵嶅垏锛?roundrobin' = 姣忎釜瑙嗛杞崲璧峰渚涘簲鍟?    get providerMode() { return GM_getValue('providerMode', 'failover'); },
  };

  // ---------- multi-provider config ----------
  function newProviderId() {
    return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function normalizeProvider(p, i) {
    p = p || {};
    return {
      id: String(p.id || ('legacy' + i)),
      name: String(p.name || ('渚涘簲鍟?' + (i + 1))),
      baseUrl: String(p.baseUrl || '').replace(/\/+$/, ''),
      model: String(p.model || ''),
      apiKey: String(p.apiKey || ''),
      enabled: p.enabled !== false,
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
    // Migrate the pre-v0.5 single-provider settings.
    return [normalizeProvider({
      id: 'legacy0', name: '鏅鸿氨', baseUrl: cfg.baseUrl, model: cfg.model, apiKey: cfg.apiKey, enabled: true,
    }, 0)];
  }
  function saveProviders(list) {
    const clean = list.map(normalizeProvider);
    GM_setValue('providers', JSON.stringify(clean));
    // Keep legacy keys in sync so rolling back to v0.4 keeps working.
    const first = clean.find((x) => x.enabled && x.apiKey) || clean[0];
    if (first) {
      GM_setValue('apiKey', first.apiKey);
      GM_setValue('baseUrl', first.baseUrl || DEFAULTS.baseUrl);
      GM_setValue('model', first.model || DEFAULTS.model);
    }
    return clean;
  }
  function getEnabledProviders() {
    return getProviders().filter((x) => x.enabled && x.apiKey && x.baseUrl && x.model);
  }
  function providerLabel(p) { return p.name + '锛? + p.model + '锛?; }

  // Cooldowns: a failed provider is skipped for a while instead of being
  // retried on every video (429 especially). Saving settings clears them.
  function getCooldowns() {
    try { return JSON.parse(GM_getValue('providerCooldowns', '{}')) || {}; } catch (e) { return {}; }
  }
  function setCooldown(id, ms, error) {
    const all = getCooldowns();
    all[id] = { until: Date.now() + ms, error: String(error || '') };
    GM_setValue('providerCooldowns', JSON.stringify(all));
  }
  function clearCooldowns() { GM_setValue('providerCooldowns', '{}'); }

  const isBili = location.hostname.includes('bilibili.com');
  let currentVideoId = null;  // cache key: YouTube video id, or bili:<BV>:p<N>
  let segments = [];          // [{start,end,confidence,brand,reason,disabled}]
  let analyzing = false;
  let pendingAnalyze = null;  // force flag queued while an analysis is already running
  let capturedPot = null;     // PoToken captured from the player's own timedtext request
  let capturedBili = null;    // {cid, subtitles, loginMid} from Bilibili player's own wbi/v2 response
  let toastTimer = null;
  let lastTranscript = null;  // {key, cues, title} reused by Markdown export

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
    const m = Math.floor(s / 60), sec = s % 60;
    return m + ':' + String(sec).padStart(2, '0');
  };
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

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url: opts.url,
        headers: opts.headers || {},
        data: opts.data,
        timeout: opts.timeout || 120000,
        anonymous: false,
        onload: (r) => resolve(r),
        onerror: (e) => reject(new Error('缃戠粶璇锋眰澶辫触')),
        ontimeout: () => reject(new Error('璇锋眰瓒呮椂')),
      });
    });
  }

  // ---------- UI ----------
  function ensureUi() {
    if (document.getElementById('ytadguard-bar')) return;
    if (!document.body) return;
    const bar = document.createElement('div');
    bar.id = 'ytadguard-bar';
    bar.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:99999;display:flex;gap:6px;align-items:center;' +
      'background:rgba(15,15,15,.88);color:#fff;padding:6px 10px;border-radius:10px;font-size:13px;' +
      'font-family:system-ui,"Microsoft YaHei",sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.4)';
    bar.innerHTML =
      '<span id="ytadguard-status">妞嶅叆骞垮憡妫€娴嬶細绛夊緟涓?/span>' +
      '<button id="ytadguard-retry" title="娓呴櫎缂撳瓨骞堕噸鏂板垎鏋? style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer">閲嶆柊鍒嗘瀽</button>' +
      '<button id="ytadguard-edit" title="鎵嬪姩璋冩暣骞垮憡璧锋鏃堕棿" style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer;display:none">缂栬緫鏃堕棿</button>' +
      '<button id="ytadguard-export" title="鎶婂瓧骞曞鍑烘垚 Markdown 绗旇锛堝鍒跺埌鍓创鏉垮苟涓嬭浇 .md锛? style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer">瀵煎嚭绗旇</button>' +
      '<button id="ytadguard-settings" title="璁剧疆 API Key / 妯″瀷" style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer">璁剧疆</button>';
    document.body.appendChild(bar);
    document.getElementById('ytadguard-settings').onclick = openSettings;
    document.getElementById('ytadguard-edit').onclick = openEditor;
    document.getElementById('ytadguard-export').onclick = exportMarkdown;
    document.getElementById('ytadguard-retry').onclick = () => {
      if (currentVideoId) GM_setValue('cache_' + currentVideoId, '');
      segments = [];
      drawMarkers();
      analyze(true);
    };
  }
  function setStatus(text) {
    ensureUi();
    const el = document.getElementById('ytadguard-status');
    if (el) el.textContent = text;
  }
  function toast(text, undoFn) {
    ensureUi();
    let t = document.getElementById('ytadguard-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'ytadguard-toast';
      t.style.cssText = 'position:fixed;left:16px;bottom:64px;z-index:99999;background:rgba(15,15,15,.92);color:#fff;' +
        'padding:8px 12px;border-radius:10px;font-size:13px;font-family:system-ui,"Microsoft YaHei",sans-serif;' +
        'box-shadow:0 2px 12px rgba(0,0,0,.4);display:flex;gap:10px;align-items:center';
      document.body.appendChild(t);
    }
    t.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = text;
    t.appendChild(span);
    if (undoFn) {
      const b = document.createElement('button');
      b.textContent = '鎾ら攢';
      b.style.cssText = 'background:#f5c518;color:#000;border:0;border-radius:6px;padding:3px 10px;cursor:pointer;font-weight:600';
      b.onclick = () => { undoFn(); t.style.display = 'none'; };
      t.appendChild(b);
    }
    t.style.display = 'flex';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.display = 'none'; }, 6000);
  }

  const PROVIDER_PRESETS = [
    { name: '鏅鸿氨', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5-flash' },
    { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
    { name: '纭呭熀娴佸姩', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-8B' },
    { name: '閫氫箟鍗冮棶', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-flash' },
    { name: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '' },
    { name: '鑷畾涔?, baseUrl: '', model: '' },
  ];
  function escAttr(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

  function openSettings() {
    ensureUi();
    let p = document.getElementById('ytadguard-panel');
    if (p) { p.remove(); return; }
    p = document.createElement('div');
    p.id = 'ytadguard-panel';
    p.style.cssText = 'position:fixed;left:16px;bottom:64px;z-index:100000;width:430px;max-width:calc(100vw - 32px);' +
      'max-height:calc(100vh - 96px);overflow-y:auto;background:#1b1b1b;color:#eee;' +
      'border:1px solid #444;border-radius:12px;padding:14px;font-size:13px;font-family:system-ui,"Microsoft YaHei",sans-serif;' +
      'box-shadow:0 4px 24px rgba(0,0,0,.5)';
    const inputStyle = 'width:100%;box-sizing:border-box;background:#111;color:#fff;border:1px solid #444;border-radius:6px;padding:6px';
    const labelStyle = 'display:block;margin:8px 0 3px;color:#bbb';
    const btnStyle = 'background:#333;color:#fff;border:0;border-radius:6px;padding:5px 9px;cursor:pointer';

    let providers = getProviders();
    let mode = cfg.providerMode;
    let autoSkipState = cfg.autoSkip;

    function providerCard(prov, idx) {
      return '<div class="ytad-provider" data-id="' + escAttr(prov.id) + '" style="border:1px solid #3a3a3a;border-radius:10px;padding:10px;margin-top:10px;background:#161616">' +
        '<div style="display:flex;gap:6px;align-items:center">' +
        '<strong style="flex:1">渚涘簲鍟?' + (idx + 1) + (idx === 0 ? '锛堜紭鍏堬級' : '') + '</strong>' +
        '<button class="ytad-p-up" style="' + btnStyle + '" title="涓婄Щ锛堟彁楂樹紭鍏堢骇锛?>鈫?/button>' +
        '<button class="ytad-p-down" style="' + btnStyle + '" title="涓嬬Щ">鈫?/button>' +
        '<button class="ytad-p-test" style="' + btnStyle + '">娴嬭瘯</button>' +
        '<button class="ytad-p-del" style="' + btnStyle + ';color:#ff8a80">鍒犻櫎</button></div>' +
        '<label style="' + labelStyle + '">鍚嶇О</label>' +
        '<input class="ytad-p-name" value="' + escAttr(prov.name) + '" style="' + inputStyle + '">' +
        '<label style="' + labelStyle + '">鎺ュ彛鍦板潃 Base URL锛圤penAI 鍏煎锛?/label>' +
        '<input class="ytad-p-base" value="' + escAttr(prov.baseUrl) + '" style="' + inputStyle + '">' +
        '<label style="' + labelStyle + '">妯″瀷鍚?/label>' +
        '<input class="ytad-p-model" value="' + escAttr(prov.model) + '" style="' + inputStyle + '">' +
        '<label style="' + labelStyle + '">API Key锛堝彧淇濆瓨鍦ㄦ湰鍦帮紝涓嶈鍙戠粰浠讳綍浜猴級</label>' +
        '<input class="ytad-p-key" type="password" value="' + escAttr(prov.apiKey) + '" style="' + inputStyle + '">' +
        '<label style="display:flex;gap:6px;align-items:center;margin-top:9px">' +
        '<input class="ytad-p-enabled" type="checkbox"' + (prov.enabled ? ' checked' : '') + '> 鍚敤杩欎釜渚涘簲鍟?/label>' +
        '<div class="ytad-p-result" style="color:#9ccc65;margin-top:6px;line-height:1.5"></div></div>';
    }

    function render() {
      p.innerHTML =
        '<div style="font-weight:700;font-size:14px">妞嶅叆骞垮憡璺宠繃锛圷ouTube + B绔欙級路 璁剧疆</div>' +
        '<div style="margin-top:10px;color:#bbb">杞垏鏂瑰紡</div>' +
        '<label style="display:flex;gap:6px;align-items:flex-start;margin-top:6px;line-height:1.5">' +
        '<input type="radio" name="ytad-mode" value="failover"' + (mode !== 'roundrobin' ? ' checked' : '') + ' style="margin-top:3px">' +
        '<span><strong>鏁呴殰杞Щ锛堟帹鑽愶級</strong>锛氫竴鐩寸敤鎺掔涓€鐨勪緵搴斿晢锛涜Е鍙?429 鎴栨姤閿欐椂锛屽綋鍓嶈棰戠珛鍒诲垏鍒颁笅涓€涓紝澶辫触鐨勮繘鍏ュ喎鍗淬€?/span></label>' +
        '<label style="display:flex;gap:6px;align-items:flex-start;margin-top:6px;line-height:1.5">' +
        '<input type="radio" name="ytad-mode" value="roundrobin"' + (mode === 'roundrobin' ? ' checked' : '') + ' style="margin-top:3px">' +
        '<span><strong>杞</strong>锛氭瘡涓棰戣疆鎹㈣捣濮嬩緵搴斿晢锛圓鈫払鈫扖鈫扐锛夛紝鎶婂厤璐归搴︽憡寮€锛涙姤閿欏悓鏍风珛鍒诲垏鎹€?/span></label>' +
        '<div id="ytad-providers">' + providers.map(providerCard).join('') + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
        '<select id="ytad-preset" style="flex:1;background:#111;color:#fff;border:1px solid #444;border-radius:6px;padding:7px">' +
        PROVIDER_PRESETS.map((x, i) => '<option value="' + i + '">' + escAttr(x.name) + '</option>').join('') + '</select>' +
        '<button id="ytad-add" style="' + btnStyle + ';padding:7px 12px">锛?娣诲姞渚涘簲鍟?/button></div>' +
        '<label style="display:flex;gap:6px;align-items:center;margin-top:12px">' +
        '<input id="ytad-auto" type="checkbox"' + (autoSkipState ? ' checked' : '') + '> 鑷姩璺宠繃锛堝叧鎺夊垯鍙彁绀猴級</label>' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
        '<button id="ytad-save" style="flex:1;background:#f5c518;color:#000;border:0;border-radius:6px;padding:7px;cursor:pointer;font-weight:700">淇濆瓨骞跺垎鏋愬綋鍓嶈棰?/button>' +
        '<button id="ytad-close" style="' + btnStyle + ';padding:7px 12px">鍏抽棴</button></div>' +
        '<div style="color:#888;margin-top:8px;line-height:1.5">椤哄簭灏辨槸浼樺厛绾с€?29 榛樿鍐峰嵈 15 鍒嗛挓锛堟帴鍙ｇ粰浜?Retry-After 鍒欐寜瀹冩潵锛夛紝' +
        '401/403/妯″瀷涓嶅瓨鍦ㄥ喎鍗?1 灏忔椂锛涗繚瀛樿缃細娓呴櫎鍏ㄩ儴鍐峰嵈銆傝剼鏈尗浜戠澶囦唤浼氬甫涓婅繖浜涢厤缃紙鍚?Key 鏄庢枃锛夛紝澶囦唤鍒浼犮€?/div>';

      p.querySelectorAll('.ytad-provider').forEach((card, idx) => {
        card.querySelector('.ytad-p-del').onclick = () => {
          collect();
          if (providers.length <= 1) { toast('鑷冲皯淇濈暀涓€涓緵搴斿晢'); return; }
          providers.splice(idx, 1); render();
        };
        card.querySelector('.ytad-p-up').onclick = () => {
          collect(); if (idx === 0) return;
          const t = providers[idx - 1]; providers[idx - 1] = providers[idx]; providers[idx] = t; render();
        };
        card.querySelector('.ytad-p-down').onclick = () => {
          collect(); if (idx >= providers.length - 1) return;
          const t = providers[idx + 1]; providers[idx + 1] = providers[idx]; providers[idx] = t; render();
        };
        card.querySelector('.ytad-p-test').onclick = async (ev) => {
          collect();
          const prov = providers[idx];
          const out = card.querySelector('.ytad-p-result');
          if (!prov.apiKey || !prov.baseUrl || !prov.model) { out.style.color = '#ff8a80'; out.textContent = '鍏堟妸鍦板潃銆佹ā鍨嬪拰 Key 濉叏鍐嶆祴璇?; return; }
          ev.target.disabled = true; out.style.color = '#bbb'; out.textContent = '娴嬭瘯涓€?;
          const t0 = Date.now();
          try {
            await callProviderChat(prov, [{ role: 'user', content: '鍙洖澶?OK' }], 16);
            out.style.color = '#9ccc65';
            out.textContent = '鉁?鍙敤锛岃€楁椂 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 绉?;
          } catch (e) {
            out.style.color = '#ff8a80';
            out.textContent = '鉁?' + (e && e.message ? e.message : e);
          } finally { ev.target.disabled = false; }
        };
      });
      document.getElementById('ytad-add').onclick = () => {
        collect();
        const preset = PROVIDER_PRESETS[Number(document.getElementById('ytad-preset').value)] || PROVIDER_PRESETS[0];
        providers.push({ id: newProviderId(), name: preset.name, baseUrl: preset.baseUrl, model: preset.model, apiKey: '', enabled: true });
        render();
        p.scrollTop = p.scrollHeight;
      };
      document.getElementById('ytad-close').onclick = () => p.remove();
      document.getElementById('ytad-save').onclick = () => {
        collect();
        saveProviders(providers);
        GM_setValue('providerMode', mode);
        GM_setValue('autoSkip', autoSkipState);
        clearCooldowns();
        p.remove();
        toast('璁剧疆宸蹭繚瀛橈紙' + getEnabledProviders().length + ' 涓彲鐢ㄤ緵搴斿晢锛?);
        analyze(true);
      };
    }
    function collect() {
      const chosen = p.querySelector('input[name="ytad-mode"]:checked');
      if (chosen) mode = chosen.value;
      const autoEl = document.getElementById('ytad-auto');
      if (autoEl) autoSkipState = autoEl.checked;
      const cards = p.querySelectorAll('.ytad-provider');
      if (!cards.length) return;
      providers = Array.from(cards).map((card) => ({
        id: card.getAttribute('data-id') || newProviderId(),
        name: card.querySelector('.ytad-p-name').value.trim() || '鏈懡鍚嶄緵搴斿晢',
        baseUrl: card.querySelector('.ytad-p-base').value.trim().replace(/\/+$/, ''),
        model: card.querySelector('.ytad-p-model').value.trim(),
        apiKey: card.querySelector('.ytad-p-key').value.trim(),
        enabled: card.querySelector('.ytad-p-enabled').checked,
      }));
    }
    document.body.appendChild(p);
    render();
  }
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('妞嶅叆骞垮憡璺宠繃锛氳缃?, openSettings);
    GM_registerMenuCommand('妞嶅叆骞垮憡璺宠繃锛氶噸鏂板垎鏋愬綋鍓嶈棰?, () => {
      if (currentVideoId) GM_setValue('cache_' + currentVideoId, '');
      analyze(true);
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
    const btn = document.getElementById('ytadguard-edit');
    if (btn) btn.style.display = segments.length ? '' : 'none';
    if (segments.length) {
      setStatus('妞嶅叆骞垮憡妫€娴嬶細' + segments.length + ' 娈?' +
        segments.map((s) => fmt(s.start) + '鈥? + fmt(s.end)).join('銆?));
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
    if (!todo.length) { toast('娌℃湁寰呮彁浜ょ殑鐗囨锛堝凡鎻愪氦杩囩殑涓嶄細閲嶅鎻愪氦锛?); return; }
    const desc = todo.map((s) => fmt(s.start) + '鈥? + fmt(s.end)).join('銆?);
    if (!confirm('鎶婅繖 ' + todo.length + ' 娈碉紙' + desc + '锛夋彁浜ゅ埌 SponsorBlock锛焅n璇风‘璁や綘宸茬湅杩囥€佹椂闂村熀鏈棤璇€?)) return;
    const video = getVideoEl();
    try {
      const r = await gmRequest({
        method: 'POST',
        url: 'https://sponsor.ajay.app/api/skipSegments',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({
          videoID: currentVideoId,
          userID: sbUserId(),
          userAgent: 'youtube-adguard-llm/0.3.0',
          videoDuration: video && video.duration ? video.duration : undefined,
          segments: todo.map((s) => ({ segment: [s.start, s.end], category: 'sponsor', actionType: 'skip' })),
        }),
        timeout: 30000,
      });
      if (r.status === 200) {
        todo.forEach((s) => { s.submitted = true; });
        saveCache();
        toast('宸叉彁浜ゅ埌 SponsorBlock锛岃阿璋綘鏇垮叾浠栬浼楁爣娉?);
        openEditor(true);
      } else if (r.status === 409) {
        todo.forEach((s) => { s.submitted = true; });
        saveCache();
        toast('SponsorBlock 涓婂凡鏈夌浉鍚岀墖娈碉紝涓嶇敤閲嶅鎻愪氦');
        openEditor(true);
      } else {
        toast('鎻愪氦澶辫触 HTTP ' + r.status + '锛? + String(r.responseText || '').slice(0, 120));
      }
    } catch (e) {
      toast('鎻愪氦澶辫触锛? + (e && e.message ? e.message : e));
    }
  }
  function openEditor(forceReopen) {
    ensureUi();
    let p = document.getElementById('ytadguard-editor');
    if (p && !forceReopen) { p.remove(); return; }
    if (p) p.remove();
    if (!segments.length) { toast('褰撳墠瑙嗛杩樻病鏈夎瘑鍒埌骞垮憡娈?); return; }
    p = document.createElement('div');
    p.id = 'ytadguard-editor';
    p.style.cssText = 'position:fixed;left:16px;bottom:64px;z-index:100000;width:380px;max-height:70vh;overflow:auto;' +
      'background:#1b1b1b;color:#eee;border:1px solid #444;border-radius:12px;padding:14px;font-size:13px;' +
      'font-family:system-ui,"Microsoft YaHei",sans-serif;box-shadow:0 4px 24px rgba(0,0,0,.5)';
    const inputStyle = 'width:64px;background:#111;color:#fff;border:1px solid #444;border-radius:6px;padding:5px;text-align:center';
    const btnStyle = 'background:#333;color:#fff;border:0;border-radius:6px;padding:5px 8px;cursor:pointer';
    let html = '<div style="font-weight:700;font-size:14px;margin-bottom:4px">鎵嬪姩璋冩暣骞垮憡鏃堕棿</div>' +
      '<div style="color:#999;line-height:1.5;margin-bottom:8px">鏃堕棿鏍煎紡 鍒?绉掞紙濡?5:41锛夛紝涔熷彲浠ョ洿鎺ュ～绉掓暟銆傜偣銆岄瑙堛€嶈烦鍒拌鐐瑰墠 2 绉掓牳瀵癸紝棰勮鏃惰繖涓€娈典笉浼氳嚜鍔ㄨ烦銆?/div>';
    segments.forEach((s, i) => {
      html += '<div style="border-top:1px solid #333;padding:8px 0">' +
        '<div style="color:#bbb;margin-bottom:5px">绗?' + (i + 1) + ' 娈? +
        (s.brand ? '锛? + s.brand.replace(/</g, '&lt;') + '锛? : '') +
        (s.submitted ? ' <span style="color:#7ac74f">宸叉彁浜?SponsorBlock</span>' : '') + '</div>' +
        '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
        '<input id="ytad-start-' + i + '" value="' + fmt(s.start) + '" style="' + inputStyle + '">' +
        '<span>鈥?/span>' +
        '<input id="ytad-end-' + i + '" value="' + fmt(s.end) + '" style="' + inputStyle + '">' +
        '<button data-preview="' + i + '" style="' + btnStyle + '">棰勮寮€澶?/button>' +
        '<button data-preview-end="' + i + '" style="' + btnStyle + '">棰勮缁撳熬</button>' +
        '<button data-del="' + i + '" style="' + btnStyle + ';color:#ff8a8a">鍒犻櫎</button>' +
        '</div></div>';
    });
    html += '<div style="display:flex;gap:8px;margin-top:12px">' +
      '<button id="ytad-edit-save" style="flex:1;background:#f5c518;color:#000;border:0;border-radius:6px;padding:7px;cursor:pointer;font-weight:700">淇濆瓨淇敼</button>' +
      '<button id="ytad-edit-close" style="' + btnStyle + ';padding:7px 12px">鍏抽棴</button></div>';
    if (!isBili) {
      html += '<button id="ytad-sb-submit" style="width:100%;margin-top:8px;background:#2e7d32;color:#fff;border:0;' +
        'border-radius:6px;padding:7px;cursor:pointer;font-weight:700">纭鏃犺锛屾彁浜ゅ埌 SponsorBlock</button>' +
        '<div style="color:#888;margin-top:6px;line-height:1.5">鎻愪氦鍓嶈鍏堜繚瀛樹慨鏀瑰苟澶ц嚧鏍稿銆係ponsorBlock 涓嶅厑璁稿叏鑷姩鎻愪氦锛屾墍浠ヨ繖閲屼繚鐣欎綘鐐硅繖涓€涓嬬‘璁ゃ€?/div>';
    }
    p.innerHTML = html;
    document.body.appendChild(p);
    document.getElementById('ytad-edit-close').onclick = () => p.remove();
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
    document.getElementById('ytad-edit-save').onclick = () => {
      const video = getVideoEl();
      const dur = video && video.duration ? video.duration : Infinity;
      for (let i = 0; i < segments.length; i++) {
        const st = parseTime(document.getElementById('ytad-start-' + i).value);
        const en = parseTime(document.getElementById('ytad-end-' + i).value);
        if (st === null || en === null || en - st < 1 || st < 0 || en > dur + 1) {
          toast('绗?' + (i + 1) + ' 娈垫椂闂翠笉鍚堟硶锛屾鏌ヤ竴涓嬫牸寮忓拰鍏堝悗椤哄簭');
          return;
        }
        if (segments[i].start !== st || segments[i].end !== en) segments[i].submitted = false;
        segments[i].start = st;
        segments[i].end = en;
        segments[i].disabled = false;
        segments[i].notified = false;
      }
      segments.sort((a, b) => a.start - b.start);
      saveCache(); drawMarkers(); refreshStatus();
      toast('宸蹭繚瀛橈紝鏍囪鍜岃嚜鍔ㄨ烦杩囧凡鎸夋柊鏃堕棿鐢熸晥');
      openEditor(true);
    };
    const sb = document.getElementById('ytad-sb-submit');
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
      '- 鏉ユ簮锛歔' + (isBili ? 'B绔? : 'YouTube') + '](' + location.href.split('&t=')[0] + ')\n' +
      '- 瀵煎嚭鏃ユ湡锛? + dateStr + '\n';
    if (segments.length) {
      md += '- 妞嶅叆骞垮憡娈碉紙宸茶嚜鍔ㄨ烦杩囷級锛? +
        segments.map((sg) => fmt(sg.start) + '鈥? + fmt(sg.end) + (sg.brand ? '锛? + sg.brand + '锛? : '')).join('銆?) + '\n';
    }
    md += '\n## 绗旇\n\n- [ ] \n\n## 瀛楀箷鍏ㄦ枃\n\n';
    // Merge cues into ~30s paragraphs with clickable timestamps.
    let paraStart = null, buf = [];
    const flush = () => {
      if (paraStart === null || !buf.length) return;
      const inAd = segments.some((sg) => paraStart >= sg.start && paraStart < sg.end);
      md += '[' + fmt(paraStart) + '](' + timeLink(paraStart) + ') ' +
        (inAd ? '~~' + buf.join(' ') + '~~锛堟鍏ュ箍鍛婏級' : buf.join(' ')) + '\n\n';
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
    if (!key) { toast('娌¤瘑鍒埌褰撳墠瑙嗛'); return; }
    try {
      toast('姝ｅ湪鎷夊瓧骞曠敓鎴愮瑪璁扳€?);
      let cues, title;
      if (lastTranscript && lastTranscript.key === key) {
        cues = lastTranscript.cues; title = lastTranscript.title;
      } else {
        const tr = isBili ? await getBiliTranscript() : await getTranscript(key);
        if (tr.error) { toast('瀵煎嚭澶辫触锛? + tr.error); return; }
        cues = tr.cues;
        title = tr.title || document.title.replace(/ - YouTube$/, '').replace(/_鍝斿摡鍝斿摡_bilibili$/, '');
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
      toast(copied ? '绗旇宸插鍒跺埌鍓创鏉匡紝骞朵笅杞戒簡 .md 鏂囦欢' : '绗旇宸蹭笅杞戒负 .md 鏂囦欢锛堝壀璐存澘澶嶅埗澶辫触锛?);
    } catch (e) {
      toast('瀵煎嚭澶辫触锛? + (e && e.message ? e.message : e));
    }
  }

  // ---------- captions ----------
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
      if (t.kind === 'asr') s += 3; // prefer uploaded captions over auto
      return s;
    };
    return tracks.slice().sort((a, b) => score(a) - score(b))[0];
  }

  async function fetchCaptions(track) {
    let url = track.baseUrl;
    url += (url.includes('?') ? '&' : '?') + 'fmt=json3';
    if (capturedPot && !url.includes('pot=')) url += '&pot=' + encodeURIComponent(capturedPot);
    const r = await gmRequest({ url, timeout: 30000 });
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

  async function enableCaptionsAndWait(track) {
    // Turning CC on makes the player request timedtext with a PoToken, which we capture.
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
    for (let i = 0; i < 20 && !capturedPot; i++) await sleep(250);
    await sleep(300);
    if (btn && !wasOn && btn.getAttribute('aria-pressed') === 'true') btn.click(); // restore off
  }

  async function getTranscript(videoId) {
    // Player response may not be ready immediately after navigation.
    let tracks = [];
    for (let i = 0; i < 20; i++) {
      tracks = getCaptionTracks(videoId);
      if (tracks.length) break;
      await sleep(500);
    }
    if (!tracks.length) return { error: '杩欎釜瑙嗛娌℃湁瀛楀箷杞ㄩ亾锛屾棤娉曠敤瀛楀箷璇嗗埆锛堢儳褰曞瓧骞曚笉绠楋級' };
    const track = pickTrack(tracks);
    let cues = await fetchCaptions(track);
    if (!cues) {
      await enableCaptionsAndWait(track);
      cues = await fetchCaptions(track);
    }
    if (!cues) return { error: '瀛楀箷鎷夊彇涓虹┖锛圷ouTube 鐨?PoToken 闄愬埗锛夛紝鐐广€岄噸鏂板垎鏋愩€嶅啀璇曚竴娆? };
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

  async function biliMetaViaApi(meta) {
    if (meta.cid) return meta;
    const r = await gmRequest({
      url: 'https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(meta.bvid),
      timeout: 30000,
    });
    const j = JSON.parse(r.responseText);
    const d = j && j.data;
    if (!d) throw new Error('B绔欒棰戜俊鎭帴鍙ｆ棤杩斿洖');
    const pages = d.pages || [];
    const page = pages[meta.p - 1] || pages[0] || {};
    meta.aid = d.aid;
    meta.cid = page.cid || d.cid;
    meta.title = meta.title || d.title || '';
    meta.duration = meta.duration || page.duration || d.duration || 0;
    return meta;
  }

  async function getBiliTranscript() {
    let meta = biliMeta();
    if (!meta) return { error: '娌¤瘑鍒埌 BV 鍙? };
    // Wait briefly for page state / player's own subtitle request.
    for (let i = 0; i < 16 && !meta.cid; i++) { await sleep(500); meta = biliMeta() || meta; }
    try { meta = await biliMetaViaApi(meta); } catch (e) {
      if (!meta.cid) return { error: '鎷夸笉鍒拌棰?cid锛? + e.message };
    }

    // Prefer the subtitle list captured from the player's own signed request.
    let subs = null, loginMid = null;
    for (let i = 0; i < 12; i++) {
      if (capturedBili && String(capturedBili.cid) === String(meta.cid)) {
        subs = capturedBili.subtitles;
        loginMid = capturedBili.loginMid;
        break;
      }
      await sleep(500);
    }
    let fallbackFailed = false;
    if (!subs) {
      // Fallback: ask the API directly from the page (carries login cookie).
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
    if (!subs || !subs.length) {
      if (loginMid === 0) return { error: 'B绔欐湭鐧诲綍锛屽瓧骞曟帴鍙ｄ笉缁欏瓧骞曪紝鍏堢櫥褰旴绔欏啀鍒锋柊' };
      if (fallbackFailed) return { error: '娌℃嬁鍒板瓧骞曞垪琛紙娌℃埅鍒版挱鏀惧櫒璇锋眰銆佺洿杩炴帴鍙ｄ篃娌¤繑鍥烇級锛屽埛鏂颁竴娆″啀璇曪紝杩樹笉琛屽氨鎴浘鍙戞垜' };
      return { error: '杩欎釜瑙嗛娌℃湁瀛楀箷杞ㄩ亾锛圲P涓绘病浼犮€丅绔橝I瀛楀箷涔熸病鐢熸垚锛夛紝鏃犳硶鐢ㄥ瓧骞曡瘑鍒? };
    }

    const pickScore = (s) => {
      const lan = (s.lan || '').toLowerCase();
      if (lan === 'zh' || lan === 'zh-cn' || lan === 'zh-hans') return 0;      // uploaded Chinese
      if (lan.startsWith('zh')) return 1;
      if (lan === 'ai-zh') return 2;                                            // Bilibili AI Chinese
      if (lan.includes('zh')) return 3;
      return 4;
    };
    const sub = subs.filter((s) => s.subtitle_url).sort((a, b) => pickScore(a) - pickScore(b))[0];
    if (!sub) return { error: '瀛楀箷鍒楄〃閲屾病鏈夊彲鐢ㄥ湴鍧€锛堝彲鑳芥湭鐧诲綍锛? };

    let subUrl = sub.subtitle_url;
    if (subUrl.startsWith('//')) subUrl = 'https:' + subUrl;
    const r = await gmRequest({ url: subUrl, timeout: 30000 });
    let body;
    try { body = JSON.parse(r.responseText).body; } catch (e) { body = null; }
    if (!body || !body.length) return { error: 'B绔欏瓧骞曞唴瀹规媺鍙栦负绌猴紝鐐广€岄噸鏂板垎鏋愩€嶅啀璇? };
    const cues = body
      .map((c) => ({ start: Number(c.from) || 0, end: Number(c.to) || 0, text: String(c.content || '').trim() }))
      .filter((c) => c.text);
    if (!cues.length) return { error: 'B绔欏瓧骞曞唴瀹逛负绌? };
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

  // ---------- LLM (multi-provider: failover / round-robin + cooldown) ----------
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
    // config errors won't fix themselves; transient ones may
    e.kind = (status === 401 || status === 403 || status === 404 || status === 400) ? 'config' : 'transient';
    return e;
  }
  function cooldownMsFor(e) {
    if (e.status === 429) return e.retryAfterSec ? e.retryAfterSec * 1000 : 15 * 60 * 1000;
    if (e.kind === 'config') return 60 * 60 * 1000;
    if (e.status >= 500) return 5 * 60 * 1000;
    return 2 * 60 * 1000; // network / timeout / empty / bad JSON
  }

  async function callProviderChat(prov, messages, maxTokens) {
    const body = { model: prov.model, messages, temperature: 0.1, max_tokens: maxTokens || 4096 };
    if (/^glm-/i.test(prov.model)) body.thinking = { type: 'disabled' };
    let r;
    try {
      r = await gmRequest({
        method: 'POST',
        url: prov.baseUrl + '/chat/completions',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + prov.apiKey },
        data: JSON.stringify(body),
        timeout: 180000,
      });
    } catch (e) {
      throw providerError(providerLabel(prov) + ' ' + (e && e.message ? e.message : '缃戠粶璇锋眰澶辫触'), 0, 0);
    }
    if (r.status < 200 || r.status >= 300) {
      let msg = 'HTTP ' + r.status;
      try {
        const j = JSON.parse(r.responseText);
        if (j.error && j.error.message) msg += '锛? + j.error.message;
        else if (j.message) msg += '锛? + j.message;
      } catch (e) { /* keep status only */ }
      throw providerError(providerLabel(prov) + ' ' + msg, r.status, parseRetryAfter(r.responseHeaders));
    }
    let data;
    try { data = JSON.parse(r.responseText); } catch (e) {
      throw providerError(providerLabel(prov) + ' 杩斿洖鐨勪笉鏄?JSON', 0, 0);
    }
    const content = data.choices && data.choices[0] && data.choices[0].message &&
      data.choices[0].message.content;
    if (!content) throw providerError(providerLabel(prov) + ' 杩斿洖涓虹┖', 0, 0);
    return content;
  }

  // state: { startIndex, currentIndex, bypassCooldown, usedNames:Set }
  // currentIndex sticks to the last provider that succeeded, so later chunks
  // of the same video don't re-hit a provider that just failed.
  async function askLlm(lines, title, durationSec, state) {
    const prompt =
      '浣犳槸涓€涓棰戝箍鍛婄墖娈垫娴嬪櫒銆備笅闈㈡槸' + (isBili ? 'B绔? : 'YouTube') + '瑙嗛銆? + title + '銆嬬殑瀛楀箷锛屾瘡琛屽紑澶?[绉掓暟s] 鏄琛屽紑濮嬫椂闂达紝瑙嗛鎬绘椂闀跨害 ' +
      Math.floor(durationSec) + ' 绉掋€俓n' +
      '璇锋壘鍑哄叾涓€屾鍏ュ箍鍛?/ 鍙ｆ挱鎺ㄥ箍銆嶇墖娈碉細鍗氫富涓烘煇涓搧鐗屻€佷骇鍝併€佹湇鍔°€佹父鎴忋€佽绋嬨€乂PN銆侀摼鎺ユ垨浼樻儬鐮佸仛鎺ㄥ箍锛屼笌瑙嗛姝ｅ父鍐呭鏃犲叧鎴栨槑鏄炬彃鍏ョ殑閮ㄥ垎銆俓n' +
      '涓嶈鎶婃甯稿唴瀹硅鍒や负骞垮憡锛氭甯歌瘎娴嬨€佹暀绋嬮噷浣跨敤浜у搧銆佸墽鎯?鐭ヨ瘑鍐呭鏈韩銆佸崥涓绘彁鑷繁棰戦亾鎴栨眰璁㈤槄锛岄兘涓嶇畻妞嶅叆骞垮憡銆俓n' +
      '鐗囨 start 鍙栨帹骞胯瘽鏈紑濮嬬殑绉掓暟锛堝寘鎷€屾劅璋㈡煇鏌愯禐鍔┿€嶃€屾帴涓嬫潵浠嬬粛銆嶈繖绫昏繃娓″彞锛夛紝end 鍙栨帹骞跨粨鏉熴€佸洖鍒版甯稿唴瀹瑰墠鐨勭鏁般€傚畞鍙竟鐣屼繚瀹堬紝涔熶笉瑕佹妸姝ｅ父鍐呭澶ф鍒掕繘鍘汇€俓n' +
      '鍙緭鍑?JSON锛屼笉瑕佽В閲婏紝涓嶈浠ｇ爜鍧楋細{"segments":[{"start":鏁板瓧,"end":鏁板瓧,"confidence":0鍒?,"brand":"鍝佺墝鎴栦骇鍝佸悕","reason":"涓€鍙ヨ瘽鐞嗙敱"}]}銆傛病鏈夋鍏ュ箍鍛婂氨杈撳嚭 {"segments":[]}銆俓n\n瀛楀箷锛歕n' +
      lines.join('\n');
    const messages = [
      { role: 'system', content: '浣犲彧杈撳嚭 JSON銆? },
      { role: 'user', content: prompt },
    ];

    const enabled = getEnabledProviders();
    if (!enabled.length) throw new Error('娌℃湁鍙敤鐨勪緵搴斿晢锛屽厛鐐广€岃缃€嶅～ API Key');
    const from = (state && state.currentIndex != null) ? state.currentIndex
      : ((state && state.startIndex) || 0);
    let order = enabled.map((_, i) => enabled[(from + i) % enabled.length]);
    const cooldowns = getCooldowns();
    const now = Date.now();
    if (!(state && state.bypassCooldown)) {
      const ready = order.filter((prov) => !(cooldowns[prov.id] && cooldowns[prov.id].until > now));
      if (!ready.length) {
        const earliest = Math.min.apply(null, order.map((prov) => cooldowns[prov.id].until));
        const mins = Math.max(1, Math.ceil((earliest - now) / 60000));
        throw new Error('鎵€鏈変緵搴斿晢閮藉湪鍐峰嵈涓紙澶氬崐鏄檺娴侊級锛岀害 ' + mins + ' 鍒嗛挓鍚庢仮澶嶏紱鐐广€岄噸鏂板垎鏋愩€嶅彲寮哄埗閲嶈瘯');
      }
      order = ready;
    }
    // Single provider + transient failure: one quiet retry before giving up.
    const attempts = order.length === 1 ? [order[0], order[0]] : order;

    const failures = [];
    for (let i = 0; i < attempts.length; i++) {
      const prov = attempts[i];
      if (i > 0) setStatus('妞嶅叆骞垮憡妫€娴嬶細' + failures[failures.length - 1] + '锛屽垏鎹㈠埌 ' + providerLabel(prov) + '鈥?);
      try {
        const content = await callProviderChat(prov, messages, 4096);
        const m = content.match(/\{[\s\S]*\}/);
        if (!m) throw providerError(providerLabel(prov) + ' 娌℃湁鎸?JSON 杩斿洖', 0, 0);
        const parsed = JSON.parse(m[0]);
        if (state) {
          state.currentIndex = enabled.indexOf(prov);
          state.usedNames.add(prov.name);
        }
        return Array.isArray(parsed.segments) ? parsed.segments : [];
      } catch (e) {
        failures.push(e && e.message ? e.message : String(e));
        const isRetryOfSame = attempts.length > 1 && attempts[0] === attempts[1] && i === 0;
        if (e.kind === 'config' && isRetryOfSame) break; // wrong key/model won't heal in 1.5s
        if (!isRetryOfSame) setCooldown(prov.id, cooldownMsFor(e), failures[failures.length - 1]);
        if (isRetryOfSame) await new Promise((res) => setTimeout(res, 1500));
      }
    }
    throw new Error('鍏ㄩ儴渚涘簲鍟嗗け璐ワ細' + failures.join('锛?));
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
    // merge overlaps
    const merged = [];
    for (const s of out) {
      const last = merged[merged.length - 1];
      if (last && s.start <= last.end + 2) {
        last.end = Math.max(last.end, s.end);
        last.confidence = Math.max(last.confidence, s.confidence);
      } else merged.push(s);
    }
    return merged;
  }

  // ---------- markers + skipping ----------
  function drawMarkers() {
    document.querySelectorAll('.ytadguard-marker').forEach((e) => e.remove());
    const video = getVideoEl();
    const bar = document.querySelector('.ytp-progress-list') || document.querySelector('.ytp-progress-bar-container') ||
      document.querySelector('.bpx-player-progress-wrap') || document.querySelector('.bpx-player-progress') ||
      document.querySelector('.bilibili-player-video-progress');
    if (!video || !bar || !video.duration || !segments.length) return;
    if (getComputedStyle(bar).position === 'static') bar.style.position = 'relative';
    for (const s of segments) {
      const d = document.createElement('div');
      d.className = 'ytadguard-marker';
      d.title = '妞嶅叆骞垮憡 ' + fmt(s.start) + '鈥? + fmt(s.end) + (s.brand ? '锛? + s.brand + '锛? : '');
      d.style.cssText = 'position:absolute;top:0;height:100%;background:rgba(245,197,24,.85);z-index:40;pointer-events:none;' +
        'left:' + (s.start / video.duration * 100) + '%;width:' + Math.max(0.4, (s.end - s.start) / video.duration * 100) + '%';
      bar.appendChild(d);
    }
  }

  setInterval(() => {
    const video = getVideoEl();
    if (!video || !segments.length || video.paused) return;
    const player = getPlayer();
    if (player && player.classList.contains('ad-showing')) return; // YouTube's own ad, not ours
    const t = video.currentTime;
    for (const s of segments) {
      if (s.disabled) continue;
      if (t >= s.start && t < s.end - 0.5) {
        if (cfg.autoSkip) {
          video.currentTime = s.end + 0.1;
          toast('宸茶烦杩囨鍏ュ箍鍛?' + fmt(s.start) + '鈥? + fmt(s.end) + (s.brand ? '锛? + s.brand + '锛? : ''), () => {
            s.disabled = true;
            video.currentTime = s.start;
          });
        } else if (!s.notified) {
          s.notified = true;
          toast('妞嶅叆骞垮憡 ' + fmt(s.start) + '鈥? + fmt(s.end) + (s.brand ? '锛? + s.brand + '锛? : ''), null);
        }
        break;
      }
    }
  }, 400);

  // ---------- main flow ----------
  async function analyze(force) {
    const videoId = currentKey();
    if (!videoId) return;
    if (analyzing) { pendingAnalyze = !!force || !!pendingAnalyze; return; }
    currentVideoId = videoId;
    ensureUi();

    if (!force) {
      try {
        const cached = GM_getValue('cache_' + videoId, '');
        if (cached) {
          const c = JSON.parse(cached);
          if (Date.now() - c.ts < 30 * 24 * 3600 * 1000) {
            segments = c.segments;
            setStatus(segments.length
              ? '妞嶅叆骞垮憡妫€娴嬶細宸叉爣璁?' + segments.length + ' 娈碉紙缂撳瓨锛?
              : '妞嶅叆骞垮憡妫€娴嬶細鏈彂鐜帮紙缂撳瓨锛?);
            setTimeout(drawMarkers, 1500);
            refreshStatus();
            return;
          }
        }
      } catch (e) {}
    }

    if (!getEnabledProviders().length) {
      setStatus('妞嶅叆骞垮憡妫€娴嬶細鍏堢偣銆岃缃€嶅～ API Key');
      return;
    }

    analyzing = true;
    segments = [];
    drawMarkers();
    try {
      setStatus('妞嶅叆骞垮憡妫€娴嬶細鎷夊彇瀛楀箷涓€?);
      const tr = isBili ? await getBiliTranscript() : await getTranscript(videoId);
      if (currentKey() !== videoId) return; // navigated away
      if (tr.error) { setStatus('妞嶅叆骞垮憡妫€娴嬶細' + tr.error); return; }

      const video = getVideoEl();
      const durationSec = (video && video.duration) || tr.duration || tr.cues[tr.cues.length - 1].end;
      const title = tr.title || document.title.replace(/ - YouTube$/, '').replace(/_鍝斿摡鍝斿摡_bilibili$/, '');
      lastTranscript = { key: videoId, cues: tr.cues, title };
      const lines = bucketize(tr.cues);

      // chunk long transcripts (~18k chars each)
      const chunks = [];
      let cur = [], curLen = 0;
      for (const line of lines) {
        if (curLen + line.length > 18000 && cur.length) { chunks.push(cur); cur = []; curLen = 0; }
        cur.push(line); curLen += line.length + 1;
      }
      if (cur.length) chunks.push(cur);

      // Pick this video's starting provider. Round-robin advances once per
      // uncached video (not per chunk, not on cache hits).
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
        setStatus('妞嶅叆骞垮憡妫€娴嬶細AI 鍒嗘瀽涓? + (chunks.length > 1 ? '锛? + (i + 1) + '/' + chunks.length + '锛? : '') +
          (cur ? ' 路 ' + providerLabel(cur) : '') + '锛屽厤璐规ā鍨嬪彲鑳借绛夊崄鍑犵鈥?);
        raw = raw.concat(await askLlm(chunks[i], title, durationSec, llmState));
        if (currentKey() !== videoId) return;
      }
      const usedSuffix = llmState.usedNames.size ? '锛? + Array.from(llmState.usedNames).join(' 鈫?') + '锛? : '';

      segments = cleanSegments(raw, durationSec);
      GM_setValue('cache_' + videoId, JSON.stringify({ ts: Date.now(), segments }));
      if (segments.length) {
        setStatus('妞嶅叆骞垮憡妫€娴嬶細鍙戠幇 ' + segments.length + ' 娈?' +
          segments.map((s) => fmt(s.start) + '鈥? + fmt(s.end)).join('銆?) + usedSuffix);
        toast('鍙戠幇 ' + segments.length + ' 娈垫鍏ュ箍鍛婏細' +
          segments.map((s) => fmt(s.start) + '鈥? + fmt(s.end)).join('銆?));
      } else {
        setStatus('妞嶅叆骞垮憡妫€娴嬶細AI 鏈彂鐜版鍏ュ箍鍛? + usedSuffix);
      }
      drawMarkers();
      refreshStatus();
    } catch (e) {
      setStatus('妞嶅叆骞垮憡妫€娴嬪け璐ワ細' + (e && e.message ? e.message : e));
    } finally {
      analyzing = false;
      // Navigated (or re-analyze clicked) while this run was in flight: run the queued one.
      if (pendingAnalyze !== null) {
        const forceQueued = pendingAnalyze;
        pendingAnalyze = null;
        if (currentKey() !== videoId || forceQueued) analyze(forceQueued);
      }
    }
  }

  // SPA navigation watcher
  let lastSeenId = null;
  setInterval(() => {
    const id = currentKey();
    if (id && id !== lastSeenId) {
      lastSeenId = id;
      capturedPot = null;
      capturedBili = null;
      segments = [];
      setTimeout(() => analyze(false), 1200);
    }
    if (id) ensureUi();
  }, 800);
  document.addEventListener('yt-navigate-finish', () => {
    const id = currentKey();
    if (id && id !== lastSeenId) {
      lastSeenId = id;
      capturedPot = null;
      capturedBili = null;
      segments = [];
      setTimeout(() => analyze(false), 1200);
    }
  });
})();

