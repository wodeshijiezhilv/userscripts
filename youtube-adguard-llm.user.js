// ==UserScript==
// @name         YouTube 植入广告跳过（LLM 版）
// @namespace    https://github.com/Warma10032/VideoAdGuard-inspired
// @version      0.5.4
// @description  打开视频自动分析：读取 YouTube / B站字幕，用大语言模型（默认智谱 GLM-4.5-Flash 免费模型）识别视频内植入/口播广告并自动跳过。支持多供应商故障转移 / 轮询，API Key 只保存在本地脚本猫存储中。
// @author       wodeshijiezhilv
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
    // 'failover' = 按顺序优先用第一个，报错才切；'roundrobin' = 每个视频轮换起始供应商
    get providerMode() { return GM_getValue('providerMode', 'failover'); },
  };

  // ---------- multi-provider config ----------
  function newProviderId() {
    return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function normalizeProvider(p, i) {
    p = p || {};
    return {
      id: String(p.id || ('legacy' + i)),
      name: String(p.name || ('供应商 ' + (i + 1))),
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
      id: 'legacy0', name: '智谱', baseUrl: cfg.baseUrl, model: cfg.model, apiKey: cfg.apiKey, enabled: true,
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
  function providerLabel(p) { return p.name + '（' + p.model + '）'; }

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
        onerror: (e) => reject(new Error('网络请求失败')),
        ontimeout: () => reject(new Error('请求超时')),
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
      '<span id="ytadguard-status">植入广告检测：等待中</span>' +
      '<button id="ytadguard-retry" title="清除缓存并重新分析" style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer">重新分析</button>' +
      '<button id="ytadguard-edit" title="手动调整广告起止时间" style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer;display:none">编辑时间</button>' +
      '<button id="ytadguard-export" title="把字幕导出成 Markdown 笔记（复制到剪贴板并下载 .md）" style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer">导出笔记</button>' +
      '<button id="ytadguard-settings" title="设置 API Key / 模型" style="background:#333;color:#fff;border:0;border-radius:6px;padding:3px 8px;cursor:pointer">设置</button>';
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
      b.textContent = '撤销';
      b.style.cssText = 'background:#f5c518;color:#000;border:0;border-radius:6px;padding:3px 10px;cursor:pointer;font-weight:600';
      b.onclick = () => { undoFn(); t.style.display = 'none'; };
      t.appendChild(b);
    }
    t.style.display = 'flex';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.display = 'none'; }, 6000);
  }

  const PROVIDER_PRESETS = [
    { name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5-flash' },
    { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
    { name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen3-8B' },
    { name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-flash' },
    { name: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
    { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: '' },
    { name: '自定义', baseUrl: '', model: '' },
  ];
  function escAttr(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

  function normalizeBaseUrl(v) {
    let u = String(v || '').trim().replace(/\/+$/, '');
    try { const parsed = new URL(u); if (parsed.pathname === '/' || parsed.pathname === '') u += '/v1'; } catch (e) { /* keep as typed */ }
    return u;
  }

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
        '<strong style="flex:1">供应商 ' + (idx + 1) + (idx === 0 ? '（优先）' : '') + '</strong>' +
        '<button class="ytad-p-up" style="' + btnStyle + '" title="上移（提高优先级）">↑</button>' +
        '<button class="ytad-p-down" style="' + btnStyle + '" title="下移">↓</button>' +
        '<button class="ytad-p-test" style="' + btnStyle + '">测试</button>' +
        '<button class="ytad-p-del" style="' + btnStyle + ';color:#ff8a80">删除</button></div>' +
        '<label style="' + labelStyle + '">名称</label>' +
        '<input class="ytad-p-name" value="' + escAttr(prov.name) + '" style="' + inputStyle + '">' +
        '<label style="' + labelStyle + '">接口地址 Base URL（OpenAI 兼容）</label>' +
        '<input class="ytad-p-base" value="' + escAttr(prov.baseUrl) + '" style="' + inputStyle + '">' +
        '<label style="' + labelStyle + '">模型名</label>' +
        '<input class="ytad-p-model" value="' + escAttr(prov.model) + '" style="' + inputStyle + '">' +
        '<label style="' + labelStyle + '">API Key（只保存在本地，不要发给任何人）</label>' +
        '<div style="display:flex;gap:6px;align-items:center">' +
        '<input class="ytad-p-key" type="password" value="' + escAttr(prov.apiKey) + '" style="' + inputStyle + ';flex:1">' +
        '<button class="ytad-p-eye" style="' + btnStyle + '" title="显示/隐藏 Key">👁</button>' +
        '<span class="ytad-p-keylen" style="color:#888;font-size:12px;white-space:nowrap">' + (prov.apiKey ? prov.apiKey.length + ' 字符' : '') + '</span></div>' +
        '<label style="display:flex;gap:6px;align-items:center;margin-top:9px">' +
        '<input class="ytad-p-enabled" type="checkbox"' + (prov.enabled ? ' checked' : '') + '> 启用这个供应商</label>' +
        '<div class="ytad-p-result" style="color:#9ccc65;margin-top:6px;line-height:1.5"></div></div>';
    }

    function render() {
      p.innerHTML =
        '<div style="font-weight:700;font-size:14px">植入广告跳过（YouTube + B站）· 设置</div>' +
        '<div style="margin-top:10px;color:#bbb">轮切方式</div>' +
        '<label style="display:flex;gap:6px;align-items:flex-start;margin-top:6px;line-height:1.5">' +
        '<input type="radio" name="ytad-mode" value="failover"' + (mode !== 'roundrobin' ? ' checked' : '') + ' style="margin-top:3px">' +
        '<span><strong>故障转移（推荐）</strong>：一直用排第一的供应商；触发 429 或报错时，当前视频立刻切到下一个，失败的进入冷却。</span></label>' +
        '<label style="display:flex;gap:6px;align-items:flex-start;margin-top:6px;line-height:1.5">' +
        '<input type="radio" name="ytad-mode" value="roundrobin"' + (mode === 'roundrobin' ? ' checked' : '') + ' style="margin-top:3px">' +
        '<span><strong>轮询</strong>：每个视频轮换起始供应商（A→B→C→A），把免费额度摊开；报错同样立刻切换。</span></label>' +
        '<div id="ytad-providers">' + providers.map(providerCard).join('') + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
        '<select id="ytad-preset" style="flex:1;background:#111;color:#fff;border:1px solid #444;border-radius:6px;padding:7px">' +
        PROVIDER_PRESETS.map((x, i) => '<option value="' + i + '">' + escAttr(x.name) + '</option>').join('') + '</select>' +
        '<button id="ytad-add" style="' + btnStyle + ';padding:7px 12px">＋ 添加供应商</button></div>' +
        '<label style="display:flex;gap:6px;align-items:center;margin-top:12px">' +
        '<input id="ytad-auto" type="checkbox"' + (autoSkipState ? ' checked' : '') + '> 自动跳过（关掉则只提示）</label>' +
        '<div style="display:flex;gap:8px;margin-top:12px">' +
        '<button id="ytad-save" style="flex:1;background:#f5c518;color:#000;border:0;border-radius:6px;padding:7px;cursor:pointer;font-weight:700">保存并分析当前视频</button>' +
        '<button id="ytad-close" style="' + btnStyle + ';padding:7px 12px">关闭</button></div>' +
        '<div style="color:#888;margin-top:8px;line-height:1.5">顺序就是优先级。429 默认冷却 15 分钟（接口给了 Retry-After 则按它来），' +
        '401/403/模型不存在冷却 1 小时；保存设置会清除全部冷却。脚本猫云端备份会带上这些配置（含 Key 明文），备份别外传。</div>';

      p.querySelectorAll('.ytad-provider').forEach((card, idx) => {
        card.querySelector('.ytad-p-del').onclick = () => {
          collect();
          if (providers.length <= 1) { toast('至少保留一个供应商'); return; }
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
        const keyInput = card.querySelector('.ytad-p-key');
        const keyLen = card.querySelector('.ytad-p-keylen');
        card.querySelector('.ytad-p-eye').onclick = () => { keyInput.type = keyInput.type === 'password' ? 'text' : 'password'; };
        keyInput.oninput = () => { const v = keyInput.value.trim(); keyLen.textContent = v ? v.length + ' 字符' : ''; };
        card.querySelector('.ytad-p-test').onclick = async (ev) => {
          collect();
          const prov = providers[idx];
          const out = card.querySelector('.ytad-p-result');
          if (!prov.apiKey || !prov.baseUrl || !prov.model) { out.style.color = '#ff8a80'; out.textContent = '先把地址、模型和 Key 填全再测试'; return; }
          ev.target.disabled = true; out.style.color = '#bbb'; out.textContent = '测试中…';
          const t0 = Date.now();
          try {
            await callProviderChat(prov, [{ role: 'user', content: '只回复 OK' }], 1024);
            out.style.color = '#9ccc65';
            out.textContent = '✓ 可用，耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒';
          } catch (e) {
            out.style.color = '#ff8a80';
            out.textContent = '✗ ' + (e && e.message ? e.message : e);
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
        toast('设置已保存（' + getEnabledProviders().length + ' 个可用供应商）');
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
        name: card.querySelector('.ytad-p-name').value.trim() || '未命名供应商',
        baseUrl: normalizeBaseUrl(card.querySelector('.ytad-p-base').value),
        model: card.querySelector('.ytad-p-model').value.trim(),
        apiKey: card.querySelector('.ytad-p-key').value.trim(),
        enabled: card.querySelector('.ytad-p-enabled').checked,
      }));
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
      setStatus('植入广告检测：' + segments.length + ' 段 ' +
        segments.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、'));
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
    if (!todo.length) { toast('没有待提交的片段（已提交过的不会重复提交）'); return; }
    const desc = todo.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、');
    if (!confirm('把这 ' + todo.length + ' 段（' + desc + '）提交到 SponsorBlock？\n请确认你已看过、时间基本无误。')) return;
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
        toast('已提交到 SponsorBlock，谢谢你替其他观众标注');
        openEditor(true);
      } else if (r.status === 409) {
        todo.forEach((s) => { s.submitted = true; });
        saveCache();
        toast('SponsorBlock 上已有相同片段，不用重复提交');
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
    let p = document.getElementById('ytadguard-editor');
    if (p && !forceReopen) { p.remove(); return; }
    if (p) p.remove();
    if (!segments.length) { toast('当前视频还没有识别到广告段'); return; }
    p = document.createElement('div');
    p.id = 'ytadguard-editor';
    p.style.cssText = 'position:fixed;left:16px;bottom:64px;z-index:100000;width:380px;max-height:70vh;overflow:auto;' +
      'background:#1b1b1b;color:#eee;border:1px solid #444;border-radius:12px;padding:14px;font-size:13px;' +
      'font-family:system-ui,"Microsoft YaHei",sans-serif;box-shadow:0 4px 24px rgba(0,0,0,.5)';
    const inputStyle = 'width:64px;background:#111;color:#fff;border:1px solid #444;border-radius:6px;padding:5px;text-align:center';
    const btnStyle = 'background:#333;color:#fff;border:0;border-radius:6px;padding:5px 8px;cursor:pointer';
    let html = '<div style="font-weight:700;font-size:14px;margin-bottom:4px">手动调整广告时间</div>' +
      '<div style="color:#999;line-height:1.5;margin-bottom:8px">时间格式 分:秒（如 5:41），也可以直接填秒数。点「预览」跳到该点前 2 秒核对，预览时这一段不会自动跳。</div>';
    segments.forEach((s, i) => {
      html += '<div style="border-top:1px solid #333;padding:8px 0">' +
        '<div style="color:#bbb;margin-bottom:5px">第 ' + (i + 1) + ' 段' +
        (s.brand ? '（' + s.brand.replace(/</g, '&lt;') + '）' : '') +
        (s.submitted ? ' <span style="color:#7ac74f">已提交 SponsorBlock</span>' : '') + '</div>' +
        '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">' +
        '<input id="ytad-start-' + i + '" value="' + fmt(s.start) + '" style="' + inputStyle + '">' +
        '<span>–</span>' +
        '<input id="ytad-end-' + i + '" value="' + fmt(s.end) + '" style="' + inputStyle + '">' +
        '<button data-preview="' + i + '" style="' + btnStyle + '">预览开头</button>' +
        '<button data-preview-end="' + i + '" style="' + btnStyle + '">预览结尾</button>' +
        '<button data-del="' + i + '" style="' + btnStyle + ';color:#ff8a8a">删除</button>' +
        '</div></div>';
    });
    html += '<div style="display:flex;gap:8px;margin-top:12px">' +
      '<button id="ytad-edit-save" style="flex:1;background:#f5c518;color:#000;border:0;border-radius:6px;padding:7px;cursor:pointer;font-weight:700">保存修改</button>' +
      '<button id="ytad-edit-close" style="' + btnStyle + ';padding:7px 12px">关闭</button></div>';
    if (!isBili) {
      html += '<button id="ytad-sb-submit" style="width:100%;margin-top:8px;background:#2e7d32;color:#fff;border:0;' +
        'border-radius:6px;padding:7px;cursor:pointer;font-weight:700">确认无误，提交到 SponsorBlock</button>' +
        '<div style="color:#888;margin-top:6px;line-height:1.5">提交前请先保存修改并大致核对。SponsorBlock 不允许全自动提交，所以这里保留你点这一下确认。</div>';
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
          toast('第 ' + (i + 1) + ' 段时间不合法，检查一下格式和先后顺序');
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
      toast('已保存，标记和自动跳过已按新时间生效');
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
      '- 来源：[' + (isBili ? 'B站' : 'YouTube') + '](' + location.href.split('&t=')[0] + ')\n' +
      '- 导出日期：' + dateStr + '\n';
    if (segments.length) {
      md += '- 植入广告段（已自动跳过）：' +
        segments.map((sg) => fmt(sg.start) + '–' + fmt(sg.end) + (sg.brand ? '（' + sg.brand + '）' : '')).join('、') + '\n';
    }
    md += '\n## 笔记\n\n- [ ] \n\n## 字幕全文\n\n';
    // Merge cues into ~30s paragraphs with clickable timestamps.
    let paraStart = null, buf = [];
    const flush = () => {
      if (paraStart === null || !buf.length) return;
      const inAd = segments.some((sg) => paraStart >= sg.start && paraStart < sg.end);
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
    if (!tracks.length) return { error: '这个视频没有字幕轨道，无法用字幕识别（烧录字幕不算）' };
    const track = pickTrack(tracks);
    let cues = await fetchCaptions(track);
    if (!cues) {
      await enableCaptionsAndWait(track);
      cues = await fetchCaptions(track);
    }
    if (!cues) return { error: '字幕拉取为空（YouTube 的 PoToken 限制），点「重新分析」再试一次' };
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
    if (!d) throw new Error('B站视频信息接口无返回');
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
    if (!meta) return { error: '没识别到 BV 号' };
    // Wait briefly for page state / player's own subtitle request.
    for (let i = 0; i < 16 && !meta.cid; i++) { await sleep(500); meta = biliMeta() || meta; }
    try { meta = await biliMetaViaApi(meta); } catch (e) {
      if (!meta.cid) return { error: '拿不到视频 cid：' + e.message };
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
      if (loginMid === 0) return { error: 'B站未登录，字幕接口不给字幕，先登录B站再刷新' };
      if (fallbackFailed) return { error: '没拿到字幕列表（没截到播放器请求、直连接口也没返回），刷新一次再试，还不行就截图发我' };
      return { error: '这个视频没有字幕轨道（UP主没传、B站AI字幕也没生成），无法用字幕识别' };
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
    if (!sub) return { error: '字幕列表里没有可用地址（可能未登录）' };

    let subUrl = sub.subtitle_url;
    if (subUrl.startsWith('//')) subUrl = 'https:' + subUrl;
    const r = await gmRequest({ url: subUrl, timeout: 30000 });
    let body;
    try { body = JSON.parse(r.responseText).body; } catch (e) { body = null; }
    if (!body || !body.length) return { error: 'B站字幕内容拉取为空，点「重新分析」再试' };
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
      throw providerError(providerLabel(prov) + ' ' + (e && e.message ? e.message : '网络请求失败'), 0, 0);
    }
    if (r.status < 200 || r.status >= 300) {
      let msg = 'HTTP ' + r.status;
      try {
        const j = JSON.parse(r.responseText);
        if (j.error && j.error.message) msg += '：' + j.error.message;
        else if (j.message) msg += '：' + j.message;
      } catch (e) { /* keep status only */ }
      throw providerError(providerLabel(prov) + ' ' + msg, r.status, parseRetryAfter(r.responseHeaders));
    }
    let data;
    try { data = JSON.parse(r.responseText); } catch (e) {
      throw providerError(providerLabel(prov) + ' 返回的不是 JSON', 0, 0);
    }
    const msg0 = data.choices && data.choices[0] && data.choices[0].message;
    const content = msg0 && msg0.content;
    if (!content) {
      const reasoning = msg0 && (msg0.reasoning_content || msg0.reasoning);
      throw providerError(providerLabel(prov) + (reasoning ? ' 只返回了思考内容（推理模型 max_tokens 不够或未输出正文）' : ' 返回为空'), 0, 0);
    }
    return content;
  }

  // state: { startIndex, currentIndex, bypassCooldown, usedNames:Set }
  // currentIndex sticks to the last provider that succeeded, so later chunks
  // of the same video don't re-hit a provider that just failed.
  async function askLlm(lines, title, durationSec, state) {
    const prompt =
      '你是一个视频广告片段检测器。下面是' + (isBili ? 'B站' : 'YouTube') + '视频《' + title + '》的字幕，每行开头 [秒数s] 是该行开始时间，视频总时长约 ' +
      Math.floor(durationSec) + ' 秒。\n' +
      '请找出其中「植入广告 / 口播推广」片段：博主为某个品牌、产品、服务、游戏、课程、VPN、链接或优惠码做推广，与视频正常内容无关或明显插入的部分。\n' +
      '不要把正常内容误判为广告：正常评测、教程里使用产品、剧情/知识内容本身、博主提自己频道或求订阅，都不算植入广告。\n' +
      '片段 start 取推广话术开始的秒数（包括「感谢某某赞助」「接下来介绍」这类过渡句），end 取推广结束、回到正常内容前的秒数。宁可边界保守，也不要把正常内容大段划进去。\n' +
      '只输出 JSON，不要解释，不要代码块：{"segments":[{"start":数字,"end":数字,"confidence":0到1,"brand":"品牌或产品名","reason":"一句话理由"}]}。没有植入广告就输出 {"segments":[]}。\n\n字幕：\n' +
      lines.join('\n');
    const messages = [
      { role: 'system', content: '你只输出 JSON。' },
      { role: 'user', content: prompt },
    ];

    const enabled = getEnabledProviders();
    if (!enabled.length) throw new Error('没有可用的供应商，先点「设置」填 API Key');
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
        throw new Error('所有供应商都在冷却中（多半是限流），约 ' + mins + ' 分钟后恢复；点「重新分析」可强制重试');
      }
      order = ready;
    }
    // Single provider + transient failure: one quiet retry before giving up.
    const attempts = order.length === 1 ? [order[0], order[0]] : order;

    const failures = [];
    for (let i = 0; i < attempts.length; i++) {
      const prov = attempts[i];
      if (i > 0) setStatus('植入广告检测：' + failures[failures.length - 1] + '，切换到 ' + providerLabel(prov) + '…');
      try {
        const content = await callProviderChat(prov, messages, 4096);
        const m = content.match(/\{[\s\S]*\}/);
        if (!m) throw providerError(providerLabel(prov) + ' 没有按 JSON 返回', 0, 0);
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
      d.title = '植入广告 ' + fmt(s.start) + '–' + fmt(s.end) + (s.brand ? '（' + s.brand + '）' : '');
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
          toast('已跳过植入广告 ' + fmt(s.start) + '–' + fmt(s.end) + (s.brand ? '（' + s.brand + '）' : ''), () => {
            s.disabled = true;
            video.currentTime = s.start;
          });
        } else if (!s.notified) {
          s.notified = true;
          toast('植入广告 ' + fmt(s.start) + '–' + fmt(s.end) + (s.brand ? '（' + s.brand + '）' : ''), null);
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
              ? '植入广告检测：已标记 ' + segments.length + ' 段（缓存）'
              : '植入广告检测：未发现（缓存）');
            setTimeout(drawMarkers, 1500);
            refreshStatus();
            return;
          }
        }
      } catch (e) {}
    }

    if (!getEnabledProviders().length) {
      setStatus('植入广告检测：先点「设置」填 API Key');
      return;
    }

    analyzing = true;
    segments = [];
    drawMarkers();
    try {
      setStatus('植入广告检测：拉取字幕中…');
      const tr = isBili ? await getBiliTranscript() : await getTranscript(videoId);
      if (currentKey() !== videoId) return; // navigated away
      if (tr.error) { setStatus('植入广告检测：' + tr.error); return; }

      const video = getVideoEl();
      const durationSec = (video && video.duration) || tr.duration || tr.cues[tr.cues.length - 1].end;
      const title = tr.title || document.title.replace(/ - YouTube$/, '').replace(/_哔哩哔哩_bilibili$/, '');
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
        setStatus('植入广告检测：AI 分析中' + (chunks.length > 1 ? '（' + (i + 1) + '/' + chunks.length + '）' : '') +
          (cur ? ' · ' + providerLabel(cur) : '') + '，免费模型可能要等十几秒…');
        raw = raw.concat(await askLlm(chunks[i], title, durationSec, llmState));
        if (currentKey() !== videoId) return;
      }
      const usedSuffix = llmState.usedNames.size ? '（' + Array.from(llmState.usedNames).join(' → ') + '）' : '';

      segments = cleanSegments(raw, durationSec);
      GM_setValue('cache_' + videoId, JSON.stringify({ ts: Date.now(), segments }));
      if (segments.length) {
        setStatus('植入广告检测：发现 ' + segments.length + ' 段 ' +
          segments.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、') + usedSuffix);
        toast('发现 ' + segments.length + ' 段植入广告：' +
          segments.map((s) => fmt(s.start) + '–' + fmt(s.end)).join('、'));
      } else {
        setStatus('植入广告检测：AI 未发现植入广告' + usedSuffix);
      }
      drawMarkers();
      refreshStatus();
    } catch (e) {
      setStatus('植入广告检测失败：' + (e && e.message ? e.message : e));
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
