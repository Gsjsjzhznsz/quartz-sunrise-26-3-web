// ============================================================================
// market.js — Quartz 风格下载中心（Sunrise Web 壳层）
// 聚合三大 Rust MC 模组源 + Modrinth 资源包 / 光影包：
//   - Sunrise (.smod): sunrise-aot-mods + 本地镜像 + sunrise-org v2
//   - Horizon (.hmod): horizon-rust.github.io/horizon-mods/index.json
//   - NCLR (.hmod WASM): nclauncher.top / NCLR-ModRegistry root.json -> catalog
//   - Modrinth: 资源包 (resourcepack) + 光影包 (shader)
// 支持嵌入 Home 下载中心页与游戏内浮层双模式、收藏、SHA 校验与镜像代理链。
// ============================================================================
'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const MRD = 'https://api.modrinth.com/v2';

  const SUN_UPSTREAM_PRIMARY = 'https://sunrise-org.github.io/sunrise-mods/v2/index.json';
  const SUN_AOT_URLS = [
    'https://cdn.jsdelivr.net/gh/Gsjsjzhznsz/sunrise-aot-mods@main/registry/index.json',
    'https://raw.githubusercontent.com/Gsjsjzhznsz/sunrise-aot-mods/main/registry/index.json',
    'market/registry/index.json',
  ];
  const WASM_AOT_INDEX_URLS = [
    'https://cdn.jsdelivr.net/gh/Gsjsjzhznsz/sunrise-aot-mods@main/wasm-aot-index.json',
    'https://raw.githubusercontent.com/Gsjsjzhznsz/sunrise-aot-mods/main/wasm-aot-index.json',
  ];
  const WIRE_V2_INDEX_URLS = [
    new URL('./market/wire-v2-index.json', window.location.href).href,
    'https://cdn.jsdelivr.net/gh/Gsjsjzhznsz/quartz-sunrise-26-3-web@gh-pages/market/wire-v2-index.json',
  ];
  const HORIZON_REG_URLS = [
    'https://horizon-rust.github.io/horizon-mods/index.json',
    'https://cdn.jsdelivr.net/gh/horizon-rust/horizon-mods@main/index.json',
    'https://raw.githubusercontent.com/horizon-rust/horizon-mods/main/index.json',
  ];
  const NCLR_PRIMARY_ROOT = 'https://nclauncher.top/api/v1/registry/root.json';
  const NCLR_LOCAL_MIRROR = new URL('./market/nclr-catalog.json', window.location.href).href;

  const VENDORED_SMODS = {
    mcwtrpdoors: {
      '1.1.6': 'market/smods/mcwtrpdoors-1.1.6.smod',
      '1.1.9': 'market/smods/mcwtrpdoors-1.1.9.smod',
      '1.2.0': 'market/smods/mcwtrpdoors-1.2.0.smod',
    },
    jrftl: { '0.1.1': 'market/smods/jrftl-0.1.1.smod' },
  };
  const VENDORED_HMODS = {
    equivalent: 'market/hmods/equivalent.hmod',
  };

  // ── 扩充版 CORS 代理与 GitHub 镜像节点池（支持并发真实测速与自动优选）──
  const CORS_NODES = [
    { id: 'corsproxy_io',   name: 'corsproxy.io',      kind: 'cors', jsonOnly: false, build: (u) => 'https://corsproxy.io/?url=' + encodeURIComponent(u) },
    { id: 'allorigins',     name: 'allorigins.win',    kind: 'cors', jsonOnly: false, build: (u) => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u) },
    { id: 'codetabs',       name: 'codetabs.com',      kind: 'cors', jsonOnly: false, build: (u) => 'https://api.codetabs.com/v1/proxy/?quest=' + encodeURIComponent(u) },
    { id: 'cors_lol',       name: 'cors.lol',          kind: 'cors', jsonOnly: false, build: (u) => 'https://api.cors.lol/?url=' + encodeURIComponent(u) },
    { id: 'cors_x2u',       name: 'cors.x2u.in',       kind: 'cors', jsonOnly: false, build: (u) => 'https://cors.x2u.in/' + u },
    { id: 'cors_eu',        name: 'cors.eu.org',       kind: 'cors', jsonOnly: false, build: (u) => 'https://cors.eu.org/' + u },
    { id: 'corsproxy_org',  name: 'corsproxy.org',     kind: 'cors', jsonOnly: false, build: (u) => 'https://corsproxy.org/?url=' + encodeURIComponent(u) },
    { id: 'cors_workers',   name: 'cors.workers.dev',  kind: 'cors', jsonOnly: false, build: (u) => 'https://test.cors.workers.dev/?' + u },
    { id: 'thingproxy',     name: 'thingproxy (JSON)', kind: 'cors', jsonOnly: true,  build: (u) => 'https://thingproxy.freeboard.io/fetch/' + u },
  ];

  const GH_MIRROR_NODES = [
    { id: 'gh_proxy_com',   name: 'gh-proxy.com',      kind: 'gh',   jsonOnly: false, build: (u) => 'https://gh-proxy.com/' + u },
    { id: 'ghfast_top',     name: 'ghfast.top',        kind: 'gh',   jsonOnly: false, build: (u) => 'https://ghfast.top/' + u },
    { id: 'gh_proxy_org',   name: 'gh-proxy.org',      kind: 'gh',   jsonOnly: false, build: (u) => 'https://gh-proxy.org/' + u },
    { id: 'ghproxy_net',    name: 'ghproxy.net',       kind: 'gh',   jsonOnly: false, build: (u) => 'https://ghproxy.net/' + u },
    { id: 'akams_cn',       name: 'github.akams.cn',   kind: 'gh',   jsonOnly: false, build: (u) => 'https://github.akams.cn/' + u },
    { id: 'homeboyc_cn',    name: 'ghproxy.homeboyc',  kind: 'gh',   jsonOnly: false, build: (u) => 'https://ghproxy.homeboyc.cn/' + u },
    { id: 'gh_llkk',        name: 'gh.llkk.cc',        kind: 'gh',   jsonOnly: false, build: (u) => 'https://gh.llkk.cc/' + u },
    { id: 'geekertao',      name: 'ghfile.geekertao',  kind: 'gh',   jsonOnly: false, build: (u) => 'https://ghfile.geekertao.top/' + u },
  ];

  const ALL_PROXY_NODES = [...CORS_NODES, ...GH_MIRROR_NODES];
  const NODE_BENCH_KEY = 'sr_market_node_bench_v1';
  const NODE_PIN_KEY = 'sr_market_node_pin_v1';
  const NODE_BENCH_TTL = 15 * 60 * 1000;
  const CORS_PROBE_TARGET = 'https://horizon-rust.github.io/horizon-mods/index.json';
  const GH_PROBE_TARGET = 'https://raw.githubusercontent.com/Gsjsjzhznsz/sunrise-aot-mods/main/wasm-aot-index.json';

  const nodeState = {};
  for (const n of ALL_PROXY_NODES) nodeState[n.id] = { status: 'idle', rtt: null };
  let nodeBenchRunning = false;
  let nodeBenchLastTs = 0;
  let nodeDrawerOpen = false;
  let pinnedNodes = { cors: '', gh: '' };

  function loadNodeBenchCache() {
    try {
      const pinRaw = JSON.parse(localStorage.getItem(NODE_PIN_KEY) || '{}');
      if (pinRaw && typeof pinRaw === 'object') {
        pinnedNodes.cors = String(pinRaw.cors || '');
        pinnedNodes.gh = String(pinRaw.gh || '');
      }
      const raw = JSON.parse(localStorage.getItem(NODE_BENCH_KEY) || 'null');
      if (raw && raw.ts && (Date.now() - raw.ts) < NODE_BENCH_TTL && raw.stats) {
        nodeBenchLastTs = raw.ts;
        for (const n of ALL_PROXY_NODES) {
          if (raw.stats[n.id]) nodeState[n.id] = raw.stats[n.id];
        }
        return true;
      }
    } catch {}
    return false;
  }
  function saveNodeBenchCache() {
    try {
      nodeBenchLastTs = Date.now();
      localStorage.setItem(NODE_BENCH_KEY, JSON.stringify({ ts: nodeBenchLastTs, stats: nodeState }));
    } catch {}
  }
  function savePinnedNodes() {
    try { localStorage.setItem(NODE_PIN_KEY, JSON.stringify(pinnedNodes)); } catch {}
  }
  loadNodeBenchCache();

  function sortNodesBySpeed(list, pinId) {
    return list.slice().sort((a, b) => {
      if (pinId && a.id === pinId) return -1;
      if (pinId && b.id === pinId) return 1;
      const sa = nodeState[a.id] || { status: 'idle', rtt: null };
      const sb = nodeState[b.id] || { status: 'idle', rtt: null };
      const aOk = sa.status === 'ok' && sa.rtt != null;
      const bOk = sb.status === 'ok' && sb.rtt != null;
      if (aOk !== bOk) return aOk ? -1 : 1;
      if (aOk && bOk) return sa.rtt - sb.rtt;
      const aFail = sa.status === 'fail';
      const bFail = sb.status === 'fail';
      if (aFail !== bFail) return aFail ? 1 : -1;
      return 0;
    });
  }

  function getSortedCorsNodes(forBinary = false) {
    const base = forBinary ? CORS_NODES.filter((n) => !n.jsonOnly) : CORS_NODES;
    return sortNodesBySpeed(base, pinnedNodes.cors);
  }
  function getSortedGhMirrors() {
    return sortNodesBySpeed(GH_MIRROR_NODES, pinnedNodes.gh);
  }

  function buildSunUpstreamUrls() {
    return [SUN_UPSTREAM_PRIMARY, ...getSortedCorsNodes(false).slice(0, 5).map((n) => n.build(SUN_UPSTREAM_PRIMARY))];
  }
  function buildNclrRootUrls() {
    return [NCLR_PRIMARY_ROOT, ...getSortedCorsNodes(false).slice(0, 6).map((n) => n.build(NCLR_PRIMARY_ROOT))];
  }

  function mirrorsFor(u) {
    try {
      const parsed = new URL(u, location.href);
      if (parsed.origin === location.origin) return [];
      const h = parsed.hostname;
      const isGh = /(^|\.)github\.com$/.test(h) || /(^|\.)githubusercontent\.com$/.test(h) || /(^|\.)github\.io$/.test(h);
      const list = isGh
        ? [...getSortedGhMirrors(), ...getSortedCorsNodes(true).slice(0, 4)]
        : getSortedCorsNodes(true);
      return list.map((n) => {
        const st = nodeState[n.id];
        const rttTag = st && st.status === 'ok' && st.rtt != null ? ` ${st.rtt}ms` : '';
        return { u: n.build(parsed.href), via: `${n.name}${rttTag}` };
      });
    } catch {
      return getSortedCorsNodes(true).map((n) => ({ u: n.build(u), via: n.name }));
    }
  }

  async function probeProxyNode(node, timeoutMs = 4200) {
    const target = node.kind === 'gh' ? GH_PROBE_TARGET : CORS_PROBE_TARGET;
    const url = node.build(target);
    const t0 = performance.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
      clearTimeout(timer);
      if (!res.ok) return { status: 'fail', rtt: null };
      const txt = await res.text();
      if (!txt || txt.trim()[0] !== '{') return { status: 'fail', rtt: null };
      return { status: 'ok', rtt: Math.max(1, Math.round(performance.now() - t0)) };
    } catch {
      clearTimeout(timer);
      return { status: 'fail', rtt: null };
    }
  }

  async function benchmarkMarketNodes(force = false) {
    if (nodeBenchRunning) return;
    if (!force && nodeBenchLastTs && (Date.now() - nodeBenchLastTs) < NODE_BENCH_TTL) {
      renderNodeBar();
      return;
    }
    nodeBenchRunning = true;
    for (const n of ALL_PROXY_NODES) nodeState[n.id] = { status: 'testing', rtt: null };
    renderNodeBar();

    let cursor = 0;
    const CONCURRENCY = 6;
    const worker = async () => {
      while (cursor < ALL_PROXY_NODES.length) {
        const node = ALL_PROXY_NODES[cursor++];
        nodeState[node.id] = await probeProxyNode(node, 4200);
        renderNodeBar();
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ALL_PROXY_NODES.length) }, worker));
    nodeBenchRunning = false;
    saveNodeBenchCache();
    renderNodeBar();
  }

  function renderNodeBar() {
    const bar = rootEl?.querySelector('#mk-node-summary');
    const btn = rootEl?.querySelector('#mk-node-bench');
    const drawer = rootEl?.querySelector('#mk-node-drawer');
    if (btn) {
      btn.disabled = nodeBenchRunning;
      btn.textContent = nodeBenchRunning ? '测速中…' : '测速优选';
    }
    const corsSorted = getSortedCorsNodes(false);
    const ghSorted = getSortedGhMirrors();
    const bestCors = corsSorted.find((n) => nodeState[n.id]?.status === 'ok');
    const bestGh = ghSorted.find((n) => nodeState[n.id]?.status === 'ok');
    const okTotal = ALL_PROXY_NODES.filter((n) => nodeState[n.id]?.status === 'ok').length;
    if (bar) {
      if (nodeBenchRunning) {
        bar.innerHTML = `<span class="qz-badge info">节点测速中… (${okTotal}/${ALL_PROXY_NODES.length} 已连通)</span>`;
      } else if (okTotal > 0) {
        const cTxt = bestCors ? `${esc(bestCors.name)} (${nodeState[bestCors.id].rtt}ms)` : '直连';
        const gTxt = bestGh ? `${esc(bestGh.name)} (${nodeState[bestGh.id].rtt}ms)` : '直连';
        bar.innerHTML = `<span class="qz-badge ok">CORS 最优: ${cTxt}</span> <span class="qz-badge info">GH 镜像: ${gTxt}</span> <span class="qz-muted">${okTotal}/${ALL_PROXY_NODES.length} 可用</span>`;
      } else {
        bar.innerHTML = `<span class="qz-badge dim">共 ${ALL_PROXY_NODES.length} 个加速节点（点击右侧测速优选）</span>`;
      }
    }
    if (drawer) {
      drawer.style.display = nodeDrawerOpen ? 'block' : 'none';
      if (nodeDrawerOpen) {
        const renderGroup = (title, list, kind) => {
          const pinId = pinnedNodes[kind];
          const rows = sortNodesBySpeed(list, pinId).map((n) => {
            const st = nodeState[n.id] || { status: 'idle', rtt: null };
            const isPin = pinId === n.id;
            const badge = st.status === 'ok'
              ? `<span class="qz-badge ok">${st.rtt}ms</span>`
              : (st.status === 'testing'
                ? `<span class="qz-badge info">测速中</span>`
                : (st.status === 'fail' ? `<span class="qz-badge dim">超时</span>` : `<span class="qz-badge dim">待测</span>`));
            return `<button class="qz-node-item${isPin ? ' active' : ''}" data-mk-pin-kind="${kind}" data-mk-pin-id="${n.id}" type="button">
              <span class="qz-node-name">${esc(n.name)}${isPin ? ' ★' : ''}</span>
              ${badge}
            </button>`;
          }).join('');
          return `<div class="mk-node-group">
            <div class="mk-node-group-head">
              <span>${title}</span>
              ${pinId ? `<button class="qz-btn sm" data-mk-unpin="${kind}" type="button">恢复自动优选</button>` : `<span class="qz-muted">点击节点可手动锁定</span>`}
            </div>
            <div class="qz-node-grid">${rows}</div>
          </div>`;
        };
        drawer.innerHTML =
          renderGroup(`通用 CORS 代理（${CORS_NODES.length} 节点）`, CORS_NODES, 'cors') +
          renderGroup(`GitHub 文件加速镜像（${GH_MIRROR_NODES.length} 节点）`, GH_MIRROR_NODES, 'gh');
        drawer.querySelectorAll('[data-mk-pin-id]').forEach((el) => {
          el.addEventListener('click', () => {
            const k = el.dataset.mkPinKind;
            const id = el.dataset.mkPinId;
            pinnedNodes[k] = pinnedNodes[k] === id ? '' : id;
            savePinnedNodes();
            renderNodeBar();
            toast(pinnedNodes[k] ? `已锁定优先节点：${id}` : '已恢复自动测速优选');
          });
        });
        drawer.querySelectorAll('[data-mk-unpin]').forEach((el) => {
          el.addEventListener('click', () => {
            pinnedNodes[el.dataset.mkUnpin] = '';
            savePinnedNodes();
            renderNodeBar();
          });
        });
      }
    }
  }

  const FAV_KEY = 'sr_market_favorites_v1';
  function loadFavs() {
    try { return JSON.parse(localStorage.getItem(FAV_KEY) || '[]'); } catch { return []; }
  }
  function saveFavs(list) {
    try { localStorage.setItem(FAV_KEY, JSON.stringify(list)); } catch {}
  }

  let favs = loadFavs();
  let activeTab = 'mods';         // mods | resourcepacks | shaderpacks | favorites
  let modPlatform = 'all';        // all | sunrise | horizon | nclr
  let modFilter = 'all';          // all | installable
  let searchQuery = '';
  let sortMode = 'downloads';
  let mcVerFilter = 'all';
  let detailItem = null;
  let hideHalfPacks = false;
  let pageTranslated = false;
  let pageTranslating = false;
  const translatedUids = new Set();
  const translatingUids = new Set();
  let lastShellIsModal = false;

  const T = (k, vars) => (globalThis.SRI18n && typeof globalThis.SRI18n.t === 'function')
    ? globalThis.SRI18n.t(k, vars)
    : k;

  const detectHalfPack = (item) => (globalThis.SRI18n && typeof globalThis.SRI18n.detectHalfPack === 'function')
    ? globalThis.SRI18n.detectHalfPack(item)
    : null;

  function getItemDisplayText(item) {
    const I = globalThis.SRI18n;
    const isTr = translatedUids.has(item.uid) && I;
    if (!isTr) return { title: item.title, desc: item.description || T('mk.no_desc'), translated: false };
    const trTitle = I.getCachedTranslation(item.title) || item.title;
    const trDesc = item.description ? (I.getCachedTranslation(item.description) || item.description) : T('mk.no_desc');
    return { title: trTitle, desc: trDesc, translated: true };
  }

  async function toggleTranslateItem(item) {
    const I = globalThis.SRI18n;
    if (!I || typeof I.translateText !== 'function') return;
    if (translatedUids.has(item.uid)) {
      translatedUids.delete(item.uid);
      renderBody();
      return;
    }
    if (translatingUids.has(item.uid)) return;
    translatingUids.add(item.uid);
    renderBody();
    try {
      const [tTitle, tDesc] = await Promise.all([
        I.translateText(item.title),
        item.description ? I.translateText(item.description) : Promise.resolve(''),
      ]);
      if (tTitle || tDesc) {
        translatedUids.add(item.uid);
      } else {
        toast(T('tr.failed'));
      }
    } finally {
      translatingUids.delete(item.uid);
      renderBody();
    }
  }

  async function toggleTranslatePage() {
    const I = globalThis.SRI18n;
    if (!I || typeof I.translateText !== 'function' || pageTranslating) return;
    const items = detailItem ? [detailItem] : getFilteredItems().slice(0, 40);
    if (!items.length) return;
    if (pageTranslated) {
      for (const it of items) translatedUids.delete(it.uid);
      pageTranslated = false;
      updatePageTrBtn();
      renderBody();
      return;
    }
    pageTranslating = true;
    let done = 0;
    const total = items.length;
    updatePageTrBtn(done, total);
    const queue = items.slice();
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const it = queue.shift();
        if (!it) break;
        try {
          const [tTitle, tDesc] = await Promise.all([
            I.translateText(it.title),
            it.description ? I.translateText(it.description) : Promise.resolve(''),
          ]);
          if (tTitle || tDesc) translatedUids.add(it.uid);
        } catch {}
        done++;
        updatePageTrBtn(done, total);
      }
    });
    await Promise.all(workers);
    pageTranslating = false;
    pageTranslated = true;
    updatePageTrBtn();
    renderBody();
  }

  function updatePageTrBtn(done, total) {
    const btn = rootEl && rootEl.querySelector('#mk-tr-page');
    if (!btn) return;
    if (pageTranslating) {
      btn.disabled = true;
      btn.textContent = T('tr.page_busy', { done: done || 0, total: total || 0 });
    } else {
      btn.disabled = false;
      btn.textContent = pageTranslated ? T('tr.page_orig') : T('tr.page_btn');
      btn.classList.toggle('active', pageTranslated);
    }
  }

  function jumpToAlternative(alt) {
    if (!alt) return;
    detailItem = null;
    activeTab = 'mods';
    modPlatform = alt.source || 'all';
    searchQuery = alt.id || '';
    const searchEl = rootEl && rootEl.querySelector('#mk-search');
    if (searchEl) searchEl.value = searchQuery;
    rootEl?.querySelectorAll('[data-mk-plat]').forEach((x) => {
      x.classList.toggle('active', x.dataset.mkPlat === modPlatform);
    });
    const list = getFilteredItems();
    const exact = list.find((x) => x.id.toLowerCase() === String(alt.id).toLowerCase());
    if (exact) openDetail(exact);
    else renderBody();
  }
  let rootEl = null;
  let overlayEl = null;
  let mounted = false;

  const cache = {
    sunrise: { loaded: false, loading: false, items: [] },
    horizon: { loaded: false, loading: false, items: [] },
    nclr: { loaded: false, loading: false, items: [] },
    resourcepacks: { loaded: false, items: [], queryKey: '' },
    shaderpacks: { loaded: false, items: [], queryKey: '' },
  };
  let installedModFiles = [];
  let installedModIds = {};
  let installedPacks = [];
  let installedShaders = [];

  // COEP: require-corp 下跨源 <img> 必须带 crossorigin="anonymous" 才能凭 CORS 放行；
  // 若目标站未返回 CORS 头（如部分第三方图床/nclauncher.top），自动切换代理重试一次，仍失败则平滑降级。
  window.__mkImgErr = (img) => {
    if (!img) return;
    const orig = img.dataset.origSrc || img.getAttribute('src') || '';
    const step = Number(img.dataset.errStep || 0);
    if (/^https?:\/\//.test(orig)) {
      const proxies = getSortedCorsNodes(true);
      if (step < Math.min(2, proxies.length)) {
        img.dataset.errStep = String(step + 1);
        img.dataset.origSrc = orig;
        img.src = proxies[step].build(orig);
        return;
      }
    }
    img.onerror = null;
    img.style.display = 'none';
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }
  function toast(msg) {
    try { window.SRShell?.toast?.(String(msg)); } catch {}
  }
  function setStatus(msg) {
    const el = rootEl?.querySelector('#mk-status');
    if (el) el.textContent = msg;
  }
  function setProg(pct) {
    const bar = rootEl?.querySelector('#mk-prog');
    if (!bar) return;
    bar.style.display = pct == null ? 'none' : 'block';
    if (pct != null) bar.firstElementChild.style.width = Math.min(100, Math.max(0, pct)) + '%';
  }

  async function fetchJsonTry(urls, timeoutMs = 14000) {
    for (const u of urls) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const res = await fetch(u, { signal: ctl.signal });
        clearTimeout(t);
        if (!res.ok) continue;
        const json = await res.json();
        return { url: u, json };
      } catch {
        clearTimeout(t);
      }
    }
    return null;
  }

  async function fetchBinProgress(url, onProg, timeoutMs = 120000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctl.signal });
      if (!res.ok) { clearTimeout(t); return null; }
      const total = Number(res.headers.get('Content-Length')) || 0;
      const reader = res.body.getReader();
      const chunks = [];
      let got = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          chunks.push(value);
          got += value.length;
          if (onProg) onProg(got, total);
        }
      }
      clearTimeout(t);
      const out = new Uint8Array(got);
      let pos = 0;
      for (const c of chunks) { out.set(c, pos); pos += c.length; }
      return out;
    } catch {
      clearTimeout(t);
      return null;
    }
  }

  async function fetchBinChain(urls, onProg) {
    const chain = [];
    for (const u of urls) {
      if (!u) continue;
      chain.push({ u, via: '' });
      for (const m of mirrorsFor(u)) chain.push(m);
    }
    for (const item of chain) {
      if (item.via) setStatus(`直连受限，改走${item.via}通道下载中…`);
      const buf = await fetchBinProgress(item.u, onProg, item.via ? 300000 : 120000);
      if (buf && buf.byteLength > 0) return buf;
    }
    return null;
  }

  async function shaHex(buf, algo) {
    const h = await crypto.subtle.digest(algo, buf);
    return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function decodeBase64Url(str) {
    const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  // ── 刷新已装状态 ──
  async function refreshInstalled() {
    const F = globalThis.SRFiles;
    if (!F) return;
    try {
      installedModFiles = (await F.list(F.dirs.mods)).sort();
      installedPacks = (await F.list(F.dirs.packs)).sort();
      installedShaders = (await F.list(F.dirs.shaders)).sort();
      installedModIds = {};
      const listBytes = await F.read(F.dirs.modsList);
      if (listBytes) {
        new TextDecoder().decode(listBytes).split('\n').forEach((l) => {
          const m = /^mod\.([A-Za-z0-9_\-.]+):(true|false)\s*$/.exec(l.trim());
          if (m) installedModIds[m[1].toLowerCase()] = m[2] === 'true';
        });
      }
    } catch {}
  }

  function isModInstalled(id) {
    const low = String(id || '').toLowerCase();
    if (installedModIds[low] === true) return true;
    return installedModFiles.some((f) => f.replace(/\.(smod|hmod)$/i, '').toLowerCase() === low);
  }

  // ── 解析 Sunrise v2 / v1 注册表 ──
  function parseSunriseRegistry(json, baseUrl, fromAot = false) {
    const list = Array.isArray(json?.projects) ? json.projects : (Array.isArray(json?.mods) ? json.mods : []);
    return list.map((p) => {
      const id = p.mod || p.id || p.slug || '';
      const slug = p.slug || id;
      const rels = Array.isArray(p.releases) ? p.releases : (Array.isArray(p.versions) ? p.versions : []);
      const versions = rels.map((r) => {
        const f = r.file || r;
        const ver = r.version || r.version_number || 'latest';
        const vendored = VENDORED_SMODS[id]?.[ver] || VENDORED_SMODS[slug]?.[ver];
        const urls = [];
        if (vendored) urls.push(vendored);
        if (f.url) urls.push(f.url);
        return {
          version: ver,
          filename: f.filename || f.name || `${id}-${ver}.smod`,
          urls,
          size: Number(f.size) || 0,
          sha256: f.sha256 || '',
          date: r.published_at || r.published || r.date || '',
          gameVersions: r.game_versions || ['26.3'],
        };
      }).filter((v) => v.urls.length > 0);
      const rawKind = p.kind || 'mod';
      const cats = Array.isArray(p.categories) ? p.categories : [];
      const isAot = Boolean(p.delivery === 'builtin' || p.aot_builtin || p.builtin || cats.includes('aot-ok'));
      const iconPath = p.icon || (p.page ? `pages/${p.page}/icon.png` : '');
      const icon = iconPath ? (iconPath.startsWith('http') ? iconPath : baseUrl + iconPath.replace(/^\.?\//, '')) : '';
      return {
        uid: `sunrise:${id}`,
        id,
        slug,
        source: 'sunrise',
        sourceLabel: fromAot && isAot ? 'Sunrise · AOT' : 'Sunrise',
        format: isAot ? 'AOT 内置' : (rawKind === 'native-mod' ? '.smod 原生' : '.smod 内容'),
        installable: isAot || versions.length > 0,
        isAot,
        rawKind,
        title: p.name || p.title || id,
        description: p.summary || p.description || '',
        author: Array.isArray(p.authors) ? p.authors.join(', ') : (p.author || ''),
        icon,
        downloads: Number(p.downloads) || 0,
        categories: cats,
        versions,
        kind: 'mod',
      };
    }).filter((x) => x.id);
  }

  function overlaySunriseRegistries(upstreamItems, aotItems) {
    const map = new Map();
    const keyOf = (x) => String(x.id || x.slug || '').toLowerCase();
    for (const item of upstreamItems) map.set(keyOf(item), item);
    for (const aot of aotItems) {
      const k = keyOf(aot);
      const prev = map.get(k);
      if (!prev) {
        map.set(k, aot);
        continue;
      }
      // 将 sunrise-aot-mods 叠加到官方 Sunrise 源之上：保留上游图标/下载量/版本，叠加 AOT 内置状态与镜像
      const verMap = new Map();
      for (const v of prev.versions || []) verMap.set(v.version, { ...v, urls: [...v.urls] });
      for (const v of aot.versions || []) {
        const ex = verMap.get(v.version);
        if (ex) {
          for (const u of v.urls) if (!ex.urls.includes(u)) ex.urls.unshift(u);
        } else {
          verMap.set(v.version, v);
        }
      }
      const mergedVersions = Array.from(verMap.values());
      const mergedCats = Array.from(new Set([...(aot.categories || []), ...(prev.categories || [])]));
      const isAot = prev.isAot || aot.isAot;
      map.set(k, {
        ...prev,
        id: aot.id || prev.id,
        isAot,
        sourceLabel: isAot ? 'Sunrise · AOT' : prev.sourceLabel,
        format: isAot ? 'AOT 内置' : (aot.format || prev.format),
        installable: isAot || mergedVersions.length > 0,
        description: prev.description || aot.description,
        icon: prev.icon || aot.icon,
        downloads: Math.max(prev.downloads || 0, aot.downloads || 0),
        categories: mergedCats,
        versions: mergedVersions,
      });
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.isAot !== b.isAot) return a.isAot ? -1 : 1;
      if (a.installable !== b.installable) return a.installable ? -1 : 1;
      return (b.downloads || 0) - (a.downloads || 0);
    });
  }

  // ── 解析 Sunrise Wire ABI v2 全量原生 WASM (.smod) 索引（market/wire-v2-index.json）──
  function parseWireV2Index(json) {
    const arr = json && Array.isArray(json.mods) ? json.mods : [];
    const out = [];
    for (const m of arr) {
      if (!m || !m.download_url) continue;
      const modId = m.id || m.slug;
      const slug = m.slug || modId;
      const ver = m.version || 'latest';
      const filename = m.asset || `${slug}-${ver}-wirev2.smod`;
      const sizeKb = Number(m.size) > 0 ? `${(Number(m.size) / 1024).toFixed(0)} KB` : '';
      out.push({
        uid: `sunrise:${modId}`,
        id: modId,
        slug,
        site: 'sunrise',
        source: 'sunrise',
        sourceLabel: 'Wire v2 全量原生',
        format: '.smod Wire v2',
        installable: true,
        isAot: false,
        isWasmAot: true,
        isWireV2: true,
        rawKind: 'wasm',
        title: m.name || slug,
        description: m.description || `Sunrise Wire ABI v2 全量原生模组（1,033 宿主接口 · ${sizeKb}）`,
        author: 'quartz-sunrise-26-3-web',
        icon: '',
        downloads: 0,
        categories: ['Wire v2 原生', 'WASM'],
        versions: [{
          version: `${ver} (Wire v2)`,
          filename,
          urls: [m.download_url],
          size: Number(m.size) || 0,
          sha256: m.sha256 || '',
          date: json.generated_at || '',
          gameVersions: ['26.3'],
        }],
        kind: 'mod',
      });
    }
    return out;
  }

  function overlayWireV2Items(baseItems, wireItems) {
    if (!wireItems.length) return baseItems;
    const byKey = new Map();
    const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const list = baseItems.map((it) => ({ ...it, versions: [...(it.versions || [])] }));
    for (const it of list) {
      if (it.id) byKey.set(norm(it.id), it);
      if (it.slug) byKey.set(norm(it.slug), it);
    }
    for (const w of wireItems) {
      const hit = byKey.get(norm(w.id)) || byKey.get(norm(w.slug));
      if (hit) {
        const wVer = w.versions[0];
        const exists = hit.versions.some((v) => v.urls && v.urls.includes(wVer.urls[0]));
        if (!exists) hit.versions.unshift(wVer);
        hit.installable = true;
        hit.isWasmAot = true;
        hit.isWireV2 = true;
        hit.rawKind = 'wasm';
        hit.format = '.smod Wire v2';
        hit.sourceLabel = 'Wire v2 全量原生';
        hit.categories = Array.from(new Set(['Wire v2 原生', ...(hit.categories || [])]));
      } else {
        list.push(w);
        byKey.set(norm(w.id), w);
      }
    }
    return list.sort((a, b) => {
      if (!!a.isWireV2 !== !!b.isWireV2) return a.isWireV2 ? -1 : 1;
      if (!!a.isWasmAot !== !!b.isWasmAot) return a.isWasmAot ? -1 : 1;
      if (!!a.isAot !== !!b.isAot) return a.isAot ? -1 : 1;
      if (!!a.installable !== !!b.installable) return a.installable ? -1 : 1;
      return (b.downloads || 0) - (a.downloads || 0);
    });
  }

  // ── 解析 sunrise-aot-mods 最新预编译 WASM (.hmod) 索引（wasm-aot-index.json）──
  function parseWasmAotIndex(json) {
    const modsObj = json && json.mods && typeof json.mods === 'object' ? json.mods : null;
    if (!modsObj) return [];
    const out = [];
    for (const [slug, m] of Object.entries(modsObj)) {
      if (!m || !m.download_url) continue;
      const modId = m.mod_id || slug;
      const site = (m.site || 'horizon').toLowerCase() === 'sunrise' ? 'sunrise' : 'horizon';
      const ver = m.version || 'latest';
      const filename = m.asset_name || `${slug}-${ver}.hmod`;
      const wasmKb = Number(m.wasm_size) > 0 ? `${(Number(m.wasm_size) / 1024).toFixed(0)} KB WASM` : '数据包/无原生代码';
      out.push({
        uid: `${site}:${modId}`,
        id: modId,
        slug,
        site,
        source: site,
        sourceLabel: site === 'sunrise' ? 'Sunrise · WASM AOT' : 'Horizon · WASM AOT',
        format: '.hmod WASM',
        installable: true,
        isAot: false,
        isWasmAot: true,
        rawKind: 'wasm',
        title: m.name || slug,
        description: `已验证预编译 WASM 模组（${wasmKb} · 引擎 ${m.engine_commit || json.engine_commit || '26.3'}）`,
        author: 'sunrise-aot-mods',
        icon: '',
        downloads: 0,
        categories: ['WASM AOT'],
        versions: [{
          version: `${ver} (WASM AOT)`,
          filename,
          urls: [m.download_url],
          size: Number(m.size) || 0,
          sha256: m.sha256 || '',
          date: m.built_at || json.updated_at || '',
          gameVersions: ['26.3'],
        }],
        kind: 'mod',
      });
    }
    return out;
  }

  function overlayWasmAotItems(baseItems, wasmItems) {
    if (!wasmItems.length) return baseItems;
    const byKey = new Map();
    const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const list = baseItems.map((it) => ({ ...it, versions: [...(it.versions || [])] }));
    for (const it of list) {
      if (it.id) byKey.set(norm(it.id), it);
      if (it.slug) byKey.set(norm(it.slug), it);
    }
    for (const w of wasmItems) {
      const hit = byKey.get(norm(w.id)) || byKey.get(norm(w.slug));
      if (hit) {
        const wVer = w.versions[0];
        const exists = hit.versions.some((v) => v.urls && v.urls.includes(wVer.urls[0]));
        if (!exists) hit.versions.unshift(wVer);
        hit.installable = true;
        hit.isWasmAot = true;
        hit.rawKind = 'wasm';
        hit.format = '.hmod WASM';
        hit.sourceLabel = hit.source === 'sunrise' ? 'Sunrise · WASM AOT' : 'Horizon · WASM AOT';
        hit.categories = Array.from(new Set(['WASM AOT', ...(hit.categories || [])]));
      } else {
        list.push(w);
        byKey.set(norm(w.id), w);
      }
    }
    return list.sort((a, b) => {
      if (!!a.isWireV2 !== !!b.isWireV2) return a.isWireV2 ? -1 : 1;
      if (!!a.isWasmAot !== !!b.isWasmAot) return a.isWasmAot ? -1 : 1;
      if (!!a.isAot !== !!b.isAot) return a.isAot ? -1 : 1;
      if (!!a.installable !== !!b.installable) return a.installable ? -1 : 1;
      return (b.downloads || 0) - (a.downloads || 0);
    });
  }

  // ── 解析 Horizon (.hmod) 注册表 ──
  function parseHorizonRegistry(json, baseUrl) {
    const list = Array.isArray(json?.mods) ? json.mods : (Array.isArray(json?.projects) ? json.projects : (Array.isArray(json) ? json : []));
    return list.map((p) => {
      const id = p.id || p.slug || '';
      const rawKind = (p.kind || p.type || 'mod').toLowerCase();
      if (rawKind !== 'mod' && rawKind !== 'native-mod' && rawKind !== 'wasm') return null;
      const rels = Array.isArray(p.versions) ? p.versions : (Array.isArray(p.releases) ? p.releases : []);
      const versions = rels.map((r) => {
        const f = r.file || r;
        const ver = r.version || r.version_number || 'latest';
        const url = f.url || r.download_url || r.url || '';
        return {
          version: ver,
          filename: f.filename || f.name || `${id}-${ver}.hmod`,
          urls: url ? [url] : [],
          size: Number(f.size) || 0,
          sha256: f.sha256 || '',
          date: r.published_at || r.date || '',
          gameVersions: r.game_versions || ['26.3'],
        };
      }).filter((v) => v.urls.length > 0);
      const icon = p.icon_url || (p.icon ? (p.icon.startsWith('http') ? p.icon : baseUrl + p.icon.replace(/^\.?\//, '')) : '');
      return {
        uid: `horizon:${id}`,
        id,
        source: 'horizon',
        sourceLabel: 'Horizon',
        format: rawKind === 'native-mod' ? '.hmod 原生' : '.hmod WASM',
        installable: versions.length > 0,
        isAot: false,
        rawKind,
        title: p.name || p.title || id,
        description: p.summary || p.description || '',
        author: Array.isArray(p.authors) ? p.authors.join(', ') : (p.author || ''),
        icon,
        downloads: Number(p.downloads) || 0,
        categories: Array.isArray(p.categories) ? p.categories : [],
        versions,
        kind: 'mod',
      };
    }).filter((x) => x && x.id);
  }

  // ── 解析 NCLR (.hmod WASM) 注册表（支持直连 + CORS 代理回退，兼容对象/数组 root.json）──
  function extractNclrPayload(rootJson) {
    if (!rootJson) return null;
    if (typeof rootJson.payload === 'string') return rootJson.payload;
    if (Array.isArray(rootJson)) {
      const hit = rootJson.find((pair) => Array.isArray(pair) && pair[0] === 'payload' && typeof pair[1] === 'string');
      if (hit) return hit[1];
    }
    return null;
  }

  function unwrapProxyUrl(u) {
    try {
      const parsed = new URL(u);
      const q = parsed.searchParams.get('quest') || parsed.searchParams.get('url');
      if (q && /^https?:\/\//.test(q)) return q;
    } catch {}
    return u;
  }

  async function loadNclrRegistry() {
    if (cache.nclr.loaded || cache.nclr.loading) return;
    cache.nclr.loading = true;
    try {
      const pickMods = (json) => {
        if (!json || !json.mods) return [];
        return Array.isArray(json.mods)
          ? json.mods
          : (typeof json.mods === 'object' ? Object.values(json.mods) : []);
      };

      let rawMods = [];
      try {
        const rootRes = await fetchJsonTry(buildNclrRootUrls(), 7000);
        const rawPayload = extractNclrPayload(rootRes?.json);
        if (rootRes && rawPayload) {
          const payload = JSON.parse(decodeBase64Url(rawPayload));
          const realRootUrl = unwrapProxyUrl(rootRes.url);
          const base = realRootUrl.replace(/root\.json.*$/, '');
          const catPath = payload?.catalogJson?.path || payload?.catalog_json?.path || 'catalog.json';
          const catUrl = catPath.startsWith('http') ? catPath : base + catPath.replace(/^\.?\//, '');
          const catRes = await fetchJsonTry([catUrl, ...getSortedCorsNodes(false).slice(0, 6).map((n) => n.build(catUrl))], 9000);
          rawMods = pickMods(catRes?.json);
        }
      } catch {}

      if (!rawMods.length) {
        const localRes = await fetchJsonTry([NCLR_LOCAL_MIRROR], 8000);
        rawMods = pickMods(localRes?.json);
      }
      if (!rawMods.length) return;
      cache.nclr.items = rawMods
        .filter((p) => p && (!p.status || p.status === 'published'))
        .map((p) => {
          const modId = p.internalId || p.slug || p.id;
          const versions = (p.versions || [])
            .filter((v) => !v.revoked && v.file && v.file.url)
            .map((v) => ({
              version: v.version || 'latest',
              filename: v.file.name || `${modId}-${v.version}.hmod`,
              urls: [v.file.url, ...(Array.isArray(v.file.mirrors) ? v.file.mirrors : [])],
              size: Number(v.file.size) || 0,
              sha256: v.file.sha256 || '',
              date: v.publishedAt || v.published_at || '',
              gameVersions: v.gameVersions || v.game_versions || ['26.3'],
            }));
          return {
            uid: `nclr:${modId}`,
            id: modId,
            source: 'nclr',
            sourceLabel: 'NCLR',
            format: '.hmod WASM',
            installable: versions.length > 0,
            isAot: false,
            rawKind: p.modType || p.mod_type || 'mod',
            title: p.name || modId,
            description: p.summary || p.description || '',
            author: Array.isArray(p.authors) ? p.authors.join(', ') : (p.author || ''),
            icon: p.iconUrl || p.icon_url || '',
            downloads: Number(p.downloads) || 0,
            categories: Array.isArray(p.categories) ? p.categories : [],
            versions,
            kind: 'mod',
          };
        });
      cache.nclr.loaded = true;
    } catch (err) {
      console.warn('[market] NCLR 源加载失败:', err);
    } finally {
      cache.nclr.loading = false;
    }
  }

  async function loadAllModRegistries(force = false) {
    if (force) {
      cache.sunrise.loaded = false;
      cache.horizon.loaded = false;
      cache.nclr.loaded = false;
    }
    setStatus('正在同步 Sunrise / Horizon / WASM AOT / NCLR 模组源…');
    let wasmAotItems = [];
    let wireV2Items = [];
    await Promise.all([
      (async () => {
        const w2 = await fetchJsonTry(WIRE_V2_INDEX_URLS, 10000);
        if (w2 && w2.json) wireV2Items = parseWireV2Index(w2.json);
      })(),
      (async () => {
        const wr = await fetchJsonTry(WASM_AOT_INDEX_URLS, 14000);
        if (wr && wr.json) wasmAotItems = parseWasmAotIndex(wr.json);
      })(),
      (async () => {
        if (cache.sunrise.loaded) return;
        const [upRes, aotRes] = await Promise.all([
          fetchJsonTry(buildSunUpstreamUrls(), 14000),
          fetchJsonTry(SUN_AOT_URLS, 14000),
        ]);
        const upItems = upRes ? parseSunriseRegistry(upRes.json, 'https://sunrise-org.github.io/sunrise-mods/', false) : [];
        const aotItems = aotRes ? parseSunriseRegistry(aotRes.json, aotRes.url.replace(/index\.json.*$/, ''), true) : [];
        if (upItems.length || aotItems.length) {
          cache.sunrise.items = overlaySunriseRegistries(upItems, aotItems);
          cache.sunrise.loaded = true;
        }
      })(),
      (async () => {
        if (cache.horizon.loaded) return;
        const r = await fetchJsonTry(HORIZON_REG_URLS, 14000);
        if (r) {
          const base = r.url.replace(/index\.json.*$/, '');
          cache.horizon.items = parseHorizonRegistry(r.json, base);
          cache.horizon.loaded = true;
        }
      })(),
      loadNclrRegistry(),
    ]);
    if (wasmAotItems.length) {
      const sunWasm = wasmAotItems.filter((x) => x.site === 'sunrise');
      const hznWasm = wasmAotItems.filter((x) => x.site !== 'sunrise');
      if (sunWasm.length) {
        cache.sunrise.items = overlayWasmAotItems(cache.sunrise.items, sunWasm);
        cache.sunrise.loaded = true;
      }
      if (hznWasm.length) {
        cache.horizon.items = overlayWasmAotItems(cache.horizon.items, hznWasm);
        cache.horizon.loaded = true;
      }
    }
    if (wireV2Items.length) {
      cache.sunrise.items = overlayWireV2Items(cache.sunrise.items, wireV2Items);
      cache.sunrise.loaded = true;
    }
    const total = cache.sunrise.items.length + cache.horizon.items.length + cache.nclr.items.length;
    setStatus(`已聚合 ${total} 个模组（含 ${wireV2Items.length} 个 Wire v2 全量原生 · ${wasmAotItems.length} 个 WASM AOT · Sunrise ${cache.sunrise.items.length} · Horizon ${cache.horizon.items.length} · NCLR ${cache.nclr.items.length}）`);
    renderBody();
  }

  // ── Modrinth 搜索（资源包 / 光影包） ──
  async function loadModrinth(kind, force = false) {
    const projectType = kind === 'shaderpacks' ? 'shader' : 'resourcepack';
    const key = `${kind}|${searchQuery}|${sortMode}|${mcVerFilter}`;
    const bucket = cache[kind];
    if (!force && bucket.loaded && bucket.queryKey === key) {
      renderBody();
      return;
    }
    setStatus(`正在从 Modrinth 检索${kind === 'shaderpacks' ? '光影包' : '资源包'}…`);
    const facets = [[`project_type:${projectType}`]];
    if (mcVerFilter !== 'all') facets.push([`versions:${mcVerFilter}`]);
    const params = new URLSearchParams({
      query: searchQuery.trim(),
      index: sortMode === 'updated' ? 'updated' : (sortMode === 'newest' ? 'newest' : (sortMode === 'relevance' ? 'relevance' : 'downloads')),
      limit: '24',
      facets: JSON.stringify(facets),
    });
    const res = await fetchJsonTry([`${MRD}/search?${params.toString()}`], 14000);
    if (!res || !Array.isArray(res.json?.hits)) {
      setStatus('Modrinth 暂时无法访问，请点击刷新重试');
      renderBody();
      return;
    }
    bucket.items = res.json.hits.map((h) => ({
      uid: `modrinth:${h.project_id}`,
      id: h.project_id,
      slug: h.slug,
      source: 'modrinth',
      sourceLabel: 'Modrinth',
      format: kind === 'shaderpacks' ? '光影 .zip' : '资源包 .zip',
      installable: true,
      title: h.title || h.slug,
      description: h.description || '',
      author: h.author || '',
      icon: h.icon_url || '',
      downloads: Number(h.downloads) || 0,
      categories: Array.isArray(h.display_categories) ? h.display_categories : [],
      gallery: Array.isArray(h.gallery) ? h.gallery : [],
      kind,
    }));
    bucket.loaded = true;
    bucket.queryKey = key;
    setStatus(`Modrinth 找到 ${res.json.total_hits ?? bucket.items.length} 个${kind === 'shaderpacks' ? '光影包' : '资源包'}`);
    renderBody();
  }

  // ── 安装逻辑 ──
  async function installModVersion(item, ver) {
    const F = globalThis.SRFiles;
    if (!F) { toast('文件系统尚未就绪'); return; }
    const hp = detectHalfPack(item);
    if (hp) {
      const altLine = hp.alternative ? T('hp.confirm_alt', { alt: hp.alternative.label }) : '';
      const ok = window.confirm(T('hp.confirm', { title: item.title, altLine }));
      if (!ok) return;
    }
    if (item.isAot && (!ver || !ver.urls?.length)) {
      await F.enable(item.id);
      await refreshInstalled();
      window.dispatchEvent(new CustomEvent('sr-files-changed'));
      toast(`已启用内置模组 ${item.title}（重启生效）`);
      renderBody();
      return;
    }
    if (!ver || !ver.urls?.length) { toast('该模组暂无可下载文件'); return; }
    const vendoredHmod = VENDORED_HMODS[String(item.id || '').toLowerCase()]
      || VENDORED_HMODS[String(ver.filename || '').replace(/\.hmod$/i, '').toLowerCase()];
    const downloadUrls = vendoredHmod
      ? [new URL('./' + vendoredHmod, window.location.href).href, ...(ver.urls || [])]
      : (ver.urls || []);
    setStatus(`正在下载 ${ver.filename}…`);
    setProg(5);
    const buf = await fetchBinChain(downloadUrls, (got, total) => {
      if (total > 0) setProg((got / total) * 100);
      setStatus(`正在下载 ${ver.filename}（${fmtBytes(got)}${total ? ' / ' + fmtBytes(total) : ''}）`);
    });
    setProg(null);
    if (!buf) {
      setStatus(`下载失败：${ver.filename}`);
      toast('下载失败，请稍后重试或改用本地导入');
      return;
    }
    if (ver.sha256) {
      const gotSha = await shaHex(buf, 'SHA-256');
      if (gotSha.toLowerCase() !== ver.sha256.toLowerCase()) {
        setStatus('SHA-256 校验失败，已中止安装');
        toast('文件校验未通过');
        return;
      }
    }
    const lower = ver.filename.toLowerCase();
    if (lower.endsWith('.hmod')) {
      const stem = ver.filename.replace(/\.hmod$/i, '');
      await F.install(F.dirs.mods + stem + '.hmod', buf);
    } else {
      const fname = lower.endsWith('.smod') ? ver.filename : `${item.id}-${ver.version}.smod`;
      await F.install(F.dirs.mods + fname, buf);
    }
    await F.enable(item.id);
    await refreshInstalled();
    window.dispatchEvent(new CustomEvent('sr-files-changed'));
    setStatus(`已安装 ${item.title} ${ver.version}（重启游戏生效）`);
    toast(`已安装 ${item.title}`);
    renderBody();
  }

  async function installModrinthVersion(item, ver) {
    const F = globalThis.SRFiles;
    if (!F) { toast('文件系统尚未就绪'); return; }
    const file = (ver.files || []).find((f) => f.primary) || (ver.files || [])[0];
    if (!file || !file.url) { toast('该版本没有可下载文件'); return; }
    setStatus(`正在下载 ${file.filename}…`);
    setProg(5);
    const buf = await fetchBinChain([file.url], (got, total) => {
      if (total > 0) setProg((got / total) * 100);
      setStatus(`正在下载 ${file.filename}（${fmtBytes(got)}${total ? ' / ' + fmtBytes(total) : ''}）`);
    });
    setProg(null);
    if (!buf) {
      setStatus(`下载失败：${file.filename}`);
      toast('下载失败，请稍后重试');
      return;
    }
    if (file.hashes?.sha512) {
      const h = await shaHex(buf, 'SHA-512');
      if (h !== file.hashes.sha512.toLowerCase()) { toast('SHA-512 校验失败'); return; }
    } else if (file.hashes?.sha1) {
      const h = await shaHex(buf, 'SHA-1');
      if (h !== file.hashes.sha1.toLowerCase()) { toast('SHA-1 校验失败'); return; }
    }
    const dir = item.kind === 'shaderpacks' ? F.dirs.shaders : F.dirs.packs;
    await F.install(dir + file.filename, buf);
    await refreshInstalled();
    window.dispatchEvent(new CustomEvent('sr-files-changed'));
    setStatus(`已安装 ${file.filename}`);
    toast(`已安装 ${file.filename}`);
    renderBody();
  }

  async function openDetail(item) {
    detailItem = { ...item, loadingVersions: item.source === 'modrinth' };
    renderBody();
    if (item.source === 'modrinth') {
      const r = await fetchJsonTry([`${MRD}/project/${encodeURIComponent(item.id)}/version`], 14000);
      if (detailItem && detailItem.uid === item.uid) {
        detailItem.loadingVersions = false;
        detailItem.mrVersions = Array.isArray(r?.json) ? r.json.slice(0, 20) : [];
        renderBody();
      }
    }
  }

  function isFav(uid) { return favs.some((f) => f.uid === uid); }
  function toggleFav(item) {
    if (isFav(item.uid)) {
      favs = favs.filter((f) => f.uid !== item.uid);
      toast('已取消收藏');
    } else {
      favs = [{ ...item, versions: (item.versions || []).slice(0, 3) }, ...favs];
      toast('已加入收藏');
    }
    saveFavs(favs);
    renderBody();
  }

  // ── 渲染 ──
  function getFilteredItems() {
    if (activeTab === 'favorites') return favs;
    if (activeTab === 'resourcepacks') return cache.resourcepacks.items;
    if (activeTab === 'shaderpacks') return cache.shaderpacks.items;

    let all = [];
    if (modPlatform === 'wirev2') {
      all = cache.sunrise.items.filter((x) => x.isWireV2);
    } else {
      if (modPlatform === 'all' || modPlatform === 'sunrise') all = all.concat(cache.sunrise.items);
      if (modPlatform === 'all' || modPlatform === 'horizon') all = all.concat(cache.horizon.items);
      if (modPlatform === 'all' || modPlatform === 'nclr') all = all.concat(cache.nclr.items);
    }

    const q = searchQuery.trim().toLowerCase();
    if (q) {
      all = all.filter((x) =>
        x.title.toLowerCase().includes(q) ||
        x.id.toLowerCase().includes(q) ||
        x.description.toLowerCase().includes(q) ||
        x.author.toLowerCase().includes(q));
    }
    if (modFilter === 'installable') {
      all = all.filter((x) => x.installable && x.rawKind !== 'native-mod');
    }
    if (hideHalfPacks) {
      all = all.filter((x) => !detectHalfPack(x));
    }
    if (sortMode === 'downloads') all.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
    else if (sortMode === 'name') all.sort((a, b) => a.title.localeCompare(b.title));
    return all;
  }

  function renderBody() {
    if (!rootEl) return;
    const body = rootEl.querySelector('#mk-body');
    const filterBar = rootEl.querySelector('#mk-filters');
    if (!body) return;

    // 同步顶部 Tab 高亮
    rootEl.querySelectorAll('[data-mk-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.mkTab === activeTab);
    });
    const favCount = rootEl.querySelector('#mk-fav-count');
    if (favCount) favCount.textContent = String(favs.length);

    if (detailItem) {
      if (filterBar) filterBar.style.display = 'none';
      renderDetail(body, detailItem);
      return;
    }

    if (filterBar) filterBar.style.display = 'flex';
    const platWrap = rootEl.querySelector('#mk-plat-wrap');
    const verWrap = rootEl.querySelector('#mk-ver-wrap');
    if (platWrap) platWrap.style.display = activeTab === 'mods' ? 'flex' : 'none';
    if (verWrap) verWrap.style.display = (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') ? 'inline-flex' : 'none';

    const items = getFilteredItems();
    if (!items.length) {
      body.className = 'mk-detail';
      body.innerHTML = `<div class="qz-muted" style="padding:28px;text-align:center">${
        activeTab === 'favorites' ? esc(T('mk.empty_fav')) : esc(T('mk.empty'))
      }</div>`;
      return;
    }

    body.className = 'mk-grid';
    body.innerHTML = items.slice(0, 80).map((it) => {
      const installed = it.kind === 'mod' && isModInstalled(it.id);
      const srcCls = it.source === 'nclr' ? 'purple' : (it.source === 'horizon' ? 'info' : (it.source === 'modrinth' ? 'ok' : 'warn'));
      const favActive = isFav(it.uid);
      const hp = it.kind === 'mod' ? detectHalfPack(it) : null;
      const disp = getItemDisplayText(it);
      const isTrLoading = translatingUids.has(it.uid);
      return `
        <article class="mk-card${hp ? ' mk-card-warn' : ''}" data-uid="${esc(it.uid)}">
          ${it.icon ? `<img class="mk-icon" src="${esc(it.icon)}" crossorigin="anonymous" referrerpolicy="no-referrer" loading="lazy" alt="" onerror="window.__mkImgErr(this)">` : `<div class="mk-icon"></div>`}
          <div class="mk-card-body">
            <div class="mk-card-title" title="${esc(it.title)}">${esc(disp.title)}</div>
            <div class="mk-card-desc">${esc(disp.desc)}</div>
            <div class="mk-card-meta">
              <span class="qz-badge ${srcCls}">${esc(it.sourceLabel)}</span>
              <span class="qz-badge dim">${esc(it.format)}</span>
              ${hp ? `<span class="qz-badge warn" title="${esc(T('hp.detail_body'))}">${esc(T('hp.badge'))}</span>` : ''}
              ${it.downloads ? `<span class="qz-muted">↓ ${fmtNum(it.downloads)}</span>` : ''}
              ${installed ? `<span class="qz-badge ok">${esc(T('mk.installed'))}</span>` : ''}
            </div>
            <div class="mk-card-actions">
              <button class="qz-btn sm primary" data-mk-open="${esc(it.uid)}" type="button">${esc(it.source === 'modrinth' ? T('mk.choose_ver') : (installed ? T('mk.manage_reinstall') : T('mk.view_install')))}</button>
              <button class="qz-btn sm" data-mk-fav="${esc(it.uid)}" type="button">${esc(favActive ? T('mk.faved') : T('mk.fav'))}</button>
              <button class="qz-btn sm${disp.translated ? ' active' : ''}" data-mk-tr="${esc(it.uid)}" type="button" ${isTrLoading ? 'disabled' : ''}>${esc(isTrLoading ? T('tr.loading') : (disp.translated ? T('tr.orig') : T('tr.btn')))}</button>
            </div>
          </div>
        </article>`;
    }).join('');

    const map = new Map(items.map((x) => [x.uid, x]));
    body.querySelectorAll('[data-mk-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = map.get(btn.dataset.mkOpen);
        if (it) openDetail(it);
      });
    });
    body.querySelectorAll('[data-mk-fav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = map.get(btn.dataset.mkFav);
        if (it) toggleFav(it);
      });
    });
    body.querySelectorAll('[data-mk-tr]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const it = map.get(btn.dataset.mkTr);
        if (it) toggleTranslateItem(it);
      });
    });
  }

  function renderDetail(body, item) {
    body.className = 'mk-detail';
    const hp = item.kind === 'mod' ? detectHalfPack(item) : null;
    const disp = getItemDisplayText(item);
    const isTrLoading = translatingUids.has(item.uid);
    let versHtml = '';
    if (item.source === 'modrinth') {
      if (item.loadingVersions) {
        versHtml = `<div class="qz-muted">${esc(T('mk.loading_vers'))}</div>`;
      } else if (!item.mrVersions?.length) {
        versHtml = `<div class="qz-muted">${esc(T('mk.no_vers'))}</div>`;
      } else {
        versHtml = item.mrVersions.map((v, idx) => {
          const f = (v.files || []).find((x) => x.primary) || (v.files || [])[0];
          return `
            <div class="mk-ver-row">
              <div>
                <div style="font-weight:700">${esc(v.name || v.version_number)}</div>
                <div class="qz-muted">MC ${(v.game_versions || []).slice(0, 4).join(', ')} · ${f ? fmtBytes(f.size) : ''}</div>
              </div>
              <button class="qz-btn sm primary" data-mr-inst="${idx}" type="button">${esc(T('mk.install'))}</button>
            </div>`;
        }).join('');
      }
    } else {
      const vers = item.versions || [];
      if (!vers.length && item.isAot) {
        versHtml = `
          <div class="mk-ver-row">
            <div><div style="font-weight:700">${esc(T('mk.aot_title'))}</div><div class="qz-muted">${esc(T('mk.aot_desc'))}</div></div>
            <button class="qz-btn sm primary" data-mod-inst="aot" type="button">${esc(T('mk.enable_aot'))}</button>
          </div>`;
      } else if (!vers.length) {
        versHtml = `<div class="qz-muted">${esc(T('mk.no_archive'))}</div>`;
      } else {
        versHtml = vers.map((v, idx) => `
          <div class="mk-ver-row">
            <div>
              <div style="font-weight:700">${esc(v.version)} · <span class="qz-muted">${esc(v.filename)}</span></div>
              <div class="qz-muted">${v.size ? fmtBytes(v.size) : ''} ${v.date ? '· ' + esc(v.date.slice(0, 10)) : ''}</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="qz-btn sm primary" data-mod-inst="${idx}" type="button">${esc(T('mk.dl_install'))}</button>
              ${v.urls && v.urls[0] ? `<a class="qz-btn sm" href="${esc(v.urls[0])}" target="_blank" rel="noopener">↗</a>` : ''}
            </div>
          </div>`).join('');
      }
    }

    const hpBanner = hp ? `
      <div class="mk-warn-banner">
        <div style="font-weight:700;color:#ffd27d">⚠ ${esc(T('hp.detail_title'))}</div>
        <div class="qz-muted" style="margin-top:4px;line-height:1.55">${esc(T('hp.detail_body'))}</div>
        ${hp.alternative ? `
          <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span style="font-size:12px;color:#b8f3c6">${esc(T('hp.alt_hint', { alt: hp.alternative.label }))}</span>
            <button class="qz-btn sm primary" id="mk-hp-alt" type="button">${esc(T('hp.alt_jump', { alt: hp.alternative.id }))}</button>
          </div>` : ''}
      </div>` : '';

    const galleryHtml = (item.gallery || []).length
      ? `<div class="mk-gallery">${item.gallery.slice(0, 6).map((u) => `<img src="${esc(typeof u === 'string' ? u : u.url)}" crossorigin="anonymous" referrerpolicy="no-referrer" loading="lazy" alt="" onerror="window.__mkImgErr(this)">`).join('')}</div>`
      : '';

    body.innerHTML = `
      <div><button class="qz-btn sm" id="mk-back" type="button">${esc(T('mk.back'))}</button></div>
      ${hpBanner}
      <div class="mk-detail-head">
        ${item.icon ? `<img class="mk-icon" style="width:64px;height:64px" src="${esc(item.icon)}" crossorigin="anonymous" referrerpolicy="no-referrer" alt="" onerror="window.__mkImgErr(this)">` : ''}
        <div style="flex:1;min-width:200px">
          <div style="font-size:18px;font-weight:800">${esc(disp.title)}</div>
          <div class="qz-muted">${esc(item.author ? T('mk.author') + item.author + ' · ' : '')}${esc(item.sourceLabel)} · ${esc(item.format)}</div>
          <p style="margin:6px 0 0;font-size:13px;color:var(--text-dim)">${esc(disp.desc)}</p>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:flex-start">
          <button class="qz-btn sm${disp.translated ? ' active' : ''}" id="mk-detail-tr" type="button" ${isTrLoading ? 'disabled' : ''}>${esc(isTrLoading ? T('tr.loading') : (disp.translated ? T('tr.orig') : T('tr.btn')))}</button>
          <button class="qz-btn sm" id="mk-detail-fav" type="button">${esc(isFav(item.uid) ? T('mk.faved') : T('mk.fav'))}</button>
        </div>
      </div>
      ${galleryHtml}
      <div style="font-weight:700;margin-top:4px">${esc(T('mk.avail_vers'))}</div>
      <div class="mk-ver-list">${versHtml}</div>`;

    body.querySelector('#mk-back')?.addEventListener('click', () => { detailItem = null; renderBody(); });
    body.querySelector('#mk-detail-fav')?.addEventListener('click', () => toggleFav(item));
    body.querySelector('#mk-detail-tr')?.addEventListener('click', () => toggleTranslateItem(item));
    if (hp && hp.alternative) {
      body.querySelector('#mk-hp-alt')?.addEventListener('click', () => jumpToAlternative(hp.alternative));
    }
    body.querySelectorAll('[data-mod-inst]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = btn.dataset.modInst;
        installModVersion(item, idx === 'aot' ? null : item.versions[Number(idx)]);
      });
    });
    body.querySelectorAll('[data-mr-inst]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = item.mrVersions?.[Number(btn.dataset.mrInst)];
        if (v) installModrinthVersion(item, v);
      });
    });
  }

  function buildShell(container, isModal) {
    lastShellIsModal = Boolean(isModal);
    container.innerHTML = `
      <div class="mk-shell">
        <div class="mk-top">
          <div class="qz-seg">
            <button class="qz-seg-btn${activeTab === 'mods' ? ' active' : ''}" data-mk-tab="mods" type="button">${esc(T('mk.tab_mods'))}</button>
            <button class="qz-seg-btn${activeTab === 'resourcepacks' ? ' active' : ''}" data-mk-tab="resourcepacks" type="button">${esc(T('mk.tab_packs'))}</button>
            <button class="qz-seg-btn${activeTab === 'shaderpacks' ? ' active' : ''}" data-mk-tab="shaderpacks" type="button">${esc(T('mk.tab_shaders'))}</button>
            <button class="qz-seg-btn${activeTab === 'favorites' ? ' active' : ''}" data-mk-tab="favorites" type="button">${esc(T('mk.tab_favs'))} (<span id="mk-fav-count">${favs.length}</span>)</button>
          </div>
          <div class="qz-bar-actions">
            <button class="qz-btn sm${pageTranslated ? ' active' : ''}" id="mk-tr-page" type="button">${esc(pageTranslated ? T('tr.page_orig') : T('tr.page_btn'))}</button>
            <button class="qz-btn sm" id="mk-refresh" type="button">${esc(T('mk.refresh'))}</button>
            ${isModal ? `<button class="qz-btn sm" id="mk-close" type="button">${esc(T('mk.close'))}</button>` : ''}
          </div>
        </div>

        <div class="mk-filters" id="mk-filters">
          <input class="mk-search" id="mk-search" type="search" placeholder="${esc(T('mk.search_ph'))}" value="${esc(searchQuery)}">
          <div class="qz-preset-row" id="mk-plat-wrap">
            <button class="qz-chip${modPlatform === 'all' ? ' active' : ''}" data-mk-plat="all" type="button">${esc(T('mk.plat_all'))}</button>
            <button class="qz-chip${modPlatform === 'wirev2' ? ' active' : ''}" data-mk-plat="wirev2" type="button">Wire v2 原生</button>
            <button class="qz-chip${modPlatform === 'sunrise' ? ' active' : ''}" data-mk-plat="sunrise" type="button">Sunrise .smod</button>
            <button class="qz-chip${modPlatform === 'horizon' ? ' active' : ''}" data-mk-plat="horizon" type="button">Horizon .hmod</button>
            <button class="qz-chip${modPlatform === 'nclr' ? ' active' : ''}" data-mk-plat="nclr" type="button">NCLR WASM</button>
            <button class="qz-chip${modFilter === 'installable' ? ' active' : ''}" id="mk-inst-only" type="button">${esc(T('mk.plat_inst'))}</button>
            <button class="qz-chip${hideHalfPacks ? ' active' : ''}" id="mk-hide-hp" type="button">${esc(T('mk.plat_safe'))}</button>
          </div>
          <span id="mk-ver-wrap" style="display:none;gap:6px;align-items:center">
            <select class="mk-select" id="mk-ver">
              <option value="all"${mcVerFilter === 'all' ? ' selected' : ''}>${esc(T('mk.ver_all'))}</option>
              <option value="1.21.4"${mcVerFilter === '1.21.4' ? ' selected' : ''}>1.21.4</option>
              <option value="1.21.1"${mcVerFilter === '1.21.1' ? ' selected' : ''}>1.21.1</option>
              <option value="1.20.4"${mcVerFilter === '1.20.4' ? ' selected' : ''}>1.20.4</option>
              <option value="1.20.1"${mcVerFilter === '1.20.1' ? ' selected' : ''}>1.20.1</option>
            </select>
          </span>
          <select class="mk-select" id="mk-sort">
            <option value="downloads"${sortMode === 'downloads' ? ' selected' : ''}>${esc(T('mk.sort_downloads'))}</option>
            <option value="relevance"${sortMode === 'relevance' ? ' selected' : ''}>${esc(T('mk.sort_relevance'))}</option>
            <option value="updated"${sortMode === 'updated' ? ' selected' : ''}>${esc(T('mk.sort_updated'))}</option>
            <option value="newest"${sortMode === 'newest' ? ' selected' : ''}>${esc(T('mk.sort_newest'))}</option>
            <option value="name"${sortMode === 'name' ? ' selected' : ''}>${esc(T('mk.sort_name'))}</option>
          </select>
        </div>

        <div class="mk-node-bar" id="mk-node-bar">
          <div class="mk-node-summary" id="mk-node-summary"></div>
          <div class="mk-node-actions">
            <button class="qz-btn sm" id="mk-node-bench" type="button">测速优选</button>
            <button class="qz-btn sm" id="mk-node-toggle" type="button">节点详情 ▾</button>
          </div>
        </div>
        <div class="mk-node-drawer" id="mk-node-drawer" style="display:none"></div>
        <div class="mk-status-bar">
          <span id="mk-status">${esc(T('mk.ready'))}</span>
        </div>
        <div class="mk-prog" id="mk-prog"><i></i></div>
        <div id="mk-body" class="mk-grid"></div>
      </div>`;

    rootEl = container;

    container.querySelectorAll('[data-mk-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        activeTab = b.dataset.mkTab;
        detailItem = null;
        if (activeTab === 'mods') loadAllModRegistries(false);
        else if (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') loadModrinth(activeTab, false);
        else renderBody();
      });
    });

    container.querySelectorAll('[data-mk-plat]').forEach((b) => {
      b.addEventListener('click', () => {
        modPlatform = b.dataset.mkPlat;
        container.querySelectorAll('[data-mk-plat]').forEach((x) => x.classList.toggle('active', x === b));
        renderBody();
      });
    });

    const instOnlyBtn = container.querySelector('#mk-inst-only');
    instOnlyBtn?.addEventListener('click', () => {
      modFilter = modFilter === 'all' ? 'installable' : 'all';
      instOnlyBtn.classList.toggle('active', modFilter === 'installable');
      renderBody();
    });

    const hideHpBtn = container.querySelector('#mk-hide-hp');
    hideHpBtn?.addEventListener('click', () => {
      hideHalfPacks = !hideHalfPacks;
      hideHpBtn.classList.toggle('active', hideHalfPacks);
      renderBody();
    });

    container.querySelector('#mk-tr-page')?.addEventListener('click', () => {
      toggleTranslatePage();
    });

    let searchTimer = 0;
    container.querySelector('#mk-search')?.addEventListener('input', (e) => {
      searchQuery = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') loadModrinth(activeTab, true);
        else renderBody();
      }, 240);
    });

    container.querySelector('#mk-sort')?.addEventListener('change', (e) => {
      sortMode = e.target.value;
      if (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') loadModrinth(activeTab, true);
      else renderBody();
    });

    container.querySelector('#mk-ver')?.addEventListener('change', (e) => {
      mcVerFilter = e.target.value;
      if (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') loadModrinth(activeTab, true);
    });

    container.querySelector('#mk-refresh')?.addEventListener('click', () => {
      refreshInstalled();
      if (activeTab === 'mods') loadAllModRegistries(true);
      else if (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') loadModrinth(activeTab, true);
      else renderBody();
    });

    container.querySelector('#mk-close')?.addEventListener('click', closeModal);
    container.querySelector('#mk-node-bench')?.addEventListener('click', () => benchmarkMarketNodes(true));
    container.querySelector('#mk-node-toggle')?.addEventListener('click', (e) => {
      nodeDrawerOpen = !nodeDrawerOpen;
      e.currentTarget.textContent = nodeDrawerOpen ? '收起节点 ▴' : '节点详情 ▾';
      renderNodeBar();
    });
    renderNodeBar();
    benchmarkMarketNodes(false);
  }

  function ensureOverlay() {
    if (overlayEl) return overlayEl;
    overlayEl = document.createElement('div');
    overlayEl.id = 'sr-market-overlay';
    overlayEl.addEventListener('click', (e) => { if (e.target === overlayEl) closeModal(); });
    document.body.appendChild(overlayEl);
    return overlayEl;
  }

  function mountEmbedded() {
    const host = $('qz-market-mount');
    if (!host) return;
    if (overlayEl) overlayEl.classList.remove('open');
    buildShell(host, false);
    mounted = true;
    refreshInstalled().then(() => {
      if (activeTab === 'mods') loadAllModRegistries(false);
      else if (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') loadModrinth(activeTab, false);
      else renderBody();
    });
  }

  function openModal() {
    const ov = ensureOverlay();
    buildShell(ov, true);
    ov.classList.add('open');
    refreshInstalled().then(() => {
      if (activeTab === 'mods') loadAllModRegistries(false);
      else if (activeTab === 'resourcepacks' || activeTab === 'shaderpacks') loadModrinth(activeTab, false);
      else renderBody();
    });
  }

  function closeModal() {
    if (overlayEl) overlayEl.classList.remove('open');
    if ($('qz-market-mount')) mountEmbedded();
  }

  // 绑定游戏内顶栏下载中心按钮
  $('marketBtn')?.addEventListener('click', openModal);

  window.addEventListener('sr-lang-change', () => {
    translatedUids.clear();
    pageTranslated = false;
    if (rootEl) {
      buildShell(rootEl, lastShellIsModal);
      renderBody();
    }
  });

  window.SRMarket = { mountEmbedded, openModal, closeModal, refreshInstalled };
})();
