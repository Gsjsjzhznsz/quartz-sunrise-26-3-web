// Quartz Sunrise 26.3 Web — 账号管理系统（离线账号 + 微软正版 MSA + 第三方外置登录 Yggdrasil / authlib-injector）

const STORAGE_ACCOUNTS = 'sr_accounts_v1';
const STORAGE_ACTIVE = 'sr_active_account_id';
const STORAGE_PROXY = 'sr_auth_cors_proxy';

const DEFAULT_MSA_CLIENT_ID = '00000000402b5328'; // Minecraft 公共 OAuth Client ID
// 内置免 Key、支持 POST/JSON/Form 的 Bare v3 跨源中继（已实测支持微软 OAuth 与 Yggdrasil 外置登录）
const DEFAULT_AUTH_PROXIES = [
  { kind: 'bare', base: 'https://bare-server.fly.dev', label: 'Bare v3 (fly.dev)' },
];

// 纯 JS MD5（用于按原版 Minecraft 规则生成 OfflinePlayer:<name> v3 UUID）
function md5Bytes(inputStr) {
  const bytes = new TextEncoder().encode(inputStr);
  const len = bytes.length;
  const words = new Int32Array((((len + 8) >> 6) + 1) << 4);
  for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i % 4) << 3);
  words[len >> 2] |= 0x80 << ((len % 4) << 3);
  words[words.length - 2] = len << 3;
  words[words.length - 1] = len >>> 29;
  const K = new Int32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0;
  const S = [
    7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
    5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
    4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
    6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21,
  ];
  let a0 = 0x67452301 | 0, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476 | 0;
  for (let i = 0; i < words.length; i += 16) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let j = 0; j < 64; j++) {
      let F, g;
      if (j < 16) { F = (B & C) | (~B & D); g = j; }
      else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) % 16; }
      else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * j) % 16; }
      F = (F + A + K[j] + words[i + g]) | 0;
      A = D; D = C; C = B;
      B = (B + ((F << S[j]) | (F >>> (32 - S[j])))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, a0, true); dv.setInt32(4, b0, true); dv.setInt32(8, c0, true); dv.setInt32(12, d0, true);
  return out;
}

export function offlineUuidForName(name) {
  const b = md5Bytes(`OfflinePlayer:${name}`);
  b[6] = (b[6] & 0x0f) | 0x30; // version 3
  b[8] = (b[8] & 0x3f) | 0x80; // variant RFC 4122
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizeUuid(raw) {
  const clean = String(raw || '').trim().replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(clean)) return null;
  return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
}

function randomId() {
  return 'acc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function randomClientToken() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => x.toString(16).padStart(2, '0')).join('');
}

function parseJwtExp(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(b64));
    return typeof json.exp === 'number' ? json.exp * 1000 : null;
  } catch { return null; }
}

function pixelAvatarDataUrl(seedStr, type) {
  const h = md5Bytes(seedStr || 'Steve');
  const bg = type === 'msa' ? '#2563eb' : (type === 'yggdrasil' ? '#7c3aed' : '#475569');
  const skin = `rgb(${180 + (h[0] % 55)},${130 + (h[1] % 50)},${95 + (h[2] % 45)})`;
  const hair = `rgb(${40 + (h[3] % 90)},${30 + (h[4] % 75)},${25 + (h[5] % 70)})`;
  const eye = type === 'msa' ? '#38bdf8' : (type === 'yggdrasil' ? '#c084fc' : '#1e293b');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" shape-rendering="crispEdges">
    <rect width="8" height="8" fill="${skin}"/>
    <rect width="8" height="2" fill="${hair}"/>
    <rect y="2" width="1" height="1" fill="${hair}"/>
    <rect x="7" y="2" width="1" height="1" fill="${hair}"/>
    <rect x="1" y="4" width="1" height="1" fill="#fff"/><rect x="2" y="4" width="1" height="1" fill="${eye}"/>
    <rect x="5" y="4" width="1" height="1" fill="${eye}"/><rect x="6" y="4" width="1" height="1" fill="#fff"/>
    <rect x="3" y="5" width="2" height="1" fill="rgba(0,0,0,0.18)"/>
    <rect x="2" y="6" width="4" height="1" fill="${hair}" opacity="0.7"/>
    <rect x="0" y="7" width="8" height="1" fill="${bg}" opacity="0.35"/>
  </svg>`;
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
}

function loadAccounts() {
  try {
    const raw = localStorage.getItem(STORAGE_ACCOUNTS);
    const list = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list) && list.length > 0) return list;
  } catch {}
  const def = [{
    id: 'acc_default_offline',
    type: 'offline',
    name: 'Player',
    uuid: offlineUuidForName('Player'),
    createdAt: Date.now(),
  }];
  saveAccounts(def);
  try { localStorage.setItem(STORAGE_ACTIVE, def[0].id); } catch {}
  return def;
}

function saveAccounts(list) {
  try { localStorage.setItem(STORAGE_ACCOUNTS, JSON.stringify(list)); } catch {}
}

export function getActiveAccount() {
  const list = loadAccounts();
  let activeId = null;
  try { activeId = localStorage.getItem(STORAGE_ACTIVE); } catch {}
  return list.find((a) => a.id === activeId) || list[0] || null;
}

function setActiveAccountId(id) {
  try { localStorage.setItem(STORAGE_ACTIVE, id); } catch {}
}

function getCorsProxyBase() {
  try { return (localStorage.getItem(STORAGE_PROXY) || '').trim(); } catch { return ''; }
}

function setCorsProxyBase(val) {
  try { localStorage.setItem(STORAGE_PROXY, String(val || '').trim()); } catch {}
}

function buildProxyTarget(entry, url) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (/\/v3\/?$/i.test(trimmed)) {
      return { kind: 'bare', base: trimmed.replace(/\/v3\/?$/i, ''), label: trimmed };
    }
    return { kind: 'prefix', url: trimmed + encodeURIComponent(url), label: trimmed };
  }
  if (entry.kind === 'bare') return { kind: 'bare', base: entry.base.replace(/\/+$/, ''), label: entry.label || entry.base };
  return { kind: 'prefix', url: entry.base + encodeURIComponent(url), label: entry.label || entry.base };
}

function isProxyErrorBody(status, text, json) {
  if (status === 401 || status === 403 || status === 429 || status >= 500) {
    const low = String(text || '').toLowerCase();
    if (low.includes('api key') || low.includes('corsproxy') || low.includes('corsfix') || low.includes('rate_limited')) return true;
    if (!json && /^\s*<(!doctype|html)/i.test(text || '')) return true;
  }
  return false;
}

// 智能请求：支持 Bare v3（免 Key、完整支持 POST/GET/自定义请求头）、用户自定义反代与直连自动回退
async function smartFetchJson(url, opts = {}, { preferProxy = false } = {}) {
  const customProxy = getCorsProxyBase();
  const proxyEntries = customProxy ? [customProxy, ...DEFAULT_AUTH_PROXIES] : DEFAULT_AUTH_PROXIES;
  const proxyTargets = proxyEntries.map((p) => buildProxyTarget(p, url));
  const directTarget = { kind: 'direct', url, label: '直连' };
  const targets = preferProxy ? [...proxyTargets, directTarget] : [directTarget, ...proxyTargets];

  let lastErr = null;
  for (const t of targets) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 16000);
    try {
      let resp;
      let status;
      if (t.kind === 'bare') {
        const parsed = new URL(url);
        const origHeaders = {};
        if (opts.headers) {
          for (const [k, v] of Object.entries(opts.headers)) origHeaders[k] = v;
        }
        const bareHeaders = {
          Host: parsed.host,
          Accept: 'application/json',
          'User-Agent': 'QuartzSunrise/26.3',
          ...origHeaders,
        };
        const method = (opts.method || 'GET').toUpperCase();
        const bareFetchOpts = {
          method,
          mode: 'cors',
          signal: ac.signal,
          headers: {
            'x-bare-url': url,
            'x-bare-headers': JSON.stringify(bareHeaders),
          },
        };
        if (opts.body !== undefined && method !== 'GET' && method !== 'HEAD') {
          bareFetchOpts.body = opts.body;
        }
        resp = await fetch(`${t.base}/v3/`, bareFetchOpts);
        const bareStatusHeader = resp.headers.get('x-bare-status');
        status = bareStatusHeader ? parseInt(bareStatusHeader, 10) : resp.status;
      } else {
        resp = await fetch(t.url, { ...opts, mode: 'cors', signal: ac.signal });
        status = resp.status;
      }
      clearTimeout(timer);
      const text = await resp.text();
      let json = null;
      try { json = text ? JSON.parse(text) : {}; } catch {}
      // 若命中代理本身的限流/鉴权/HTML 报错页面，自动切换下一个节点
      if (t.kind !== 'direct' && isProxyErrorBody(status, text, json)) {
        lastErr = new Error(`代理 ${t.label} 返回异常状态 ${status}`);
        continue;
      }
      const ok = status >= 200 && status < 300;
      return { ok, status, json, text, via: t.label };
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
    }
  }
  throw lastErr || new Error('网络请求失败（浏览器 CORS 拦截或代理不可用，可在下方填入自定义反代地址或改用会话导入）');
}

function typeMeta(type) {
  if (type === 'msa') return { label: '微软正版', short: '微软', cls: 'ok' };
  if (type === 'yggdrasil') return { label: '外置登录', short: '外置', cls: 'purple' };
  return { label: '离线账号', short: '离线', cls: 'dim' };
}

function toast(msg) {
  if (window.SRShell && typeof window.SRShell.toast === 'function') window.SRShell.toast(msg);
  else console.log('[账号]', msg);
}

// ---------------------------------------------------------------- UI 渲染与交互
let _msaPollTimer = null;

function stopMsaPoll() {
  if (_msaPollTimer) { clearInterval(_msaPollTimer); _msaPollTimer = null; }
}

function updateGlobalBadges() {
  const acc = getActiveAccount();
  if (!acc) return;
  const meta = typeMeta(acc.type);
  const navBadge = document.getElementById('nav-account-badge');
  if (navBadge) navBadge.textContent = meta.short;
  const homeBadge = document.getElementById('home-account-badge');
  if (homeBadge) {
    homeBadge.textContent = `👤 ${acc.name}（${meta.label}）`;
    homeBadge.className = `qz-badge ${meta.cls}`;
  }
}

function renderAccountList() {
  const listEl = document.getElementById('acc-list');
  if (!listEl) return;
  const list = loadAccounts();
  const active = getActiveAccount();
  listEl.innerHTML = '';

  for (const acc of list) {
    const isActive = active && active.id === acc.id;
    const meta = typeMeta(acc.type);
    const card = document.createElement('div');
    card.className = `qz-acc-item${isActive ? ' active' : ''}`;

    const avatar = document.createElement('img');
    avatar.className = 'qz-acc-avatar';
    avatar.alt = acc.name;
    avatar.src = pixelAvatarDataUrl(acc.name + acc.uuid, acc.type);

    const info = document.createElement('div');
    info.className = 'qz-acc-info';

    const top = document.createElement('div');
    top.className = 'qz-acc-top';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'qz-acc-name';
    nameSpan.textContent = acc.name;
    const badge = document.createElement('span');
    badge.className = `qz-badge ${meta.cls}`;
    badge.textContent = meta.label;
    top.append(nameSpan, badge);
    if (isActive) {
      const cur = document.createElement('span');
      cur.className = 'qz-badge info';
      cur.textContent = '当前使用';
      top.append(cur);
    }

    const sub = document.createElement('div');
    sub.className = 'qz-acc-sub';
    const shortUuid = acc.uuid ? `${acc.uuid.slice(0, 8)}…${acc.uuid.slice(-6)}` : '无 UUID';
    const extra = [];
    extra.push(`UUID: ${shortUuid}`);
    if (acc.type === 'yggdrasil' && acc.apiUrl) {
      try { extra.push(new URL(acc.apiUrl).host); } catch { extra.push(acc.apiUrl); }
    }
    if ((acc.type === 'msa' || acc.type === 'yggdrasil') && acc.accessToken) {
      const exp = acc.expiresAt || parseJwtExp(acc.accessToken);
      if (exp) {
        const leftMin = Math.round((exp - Date.now()) / 60000);
        extra.push(leftMin > 0 ? `令牌剩余 ${leftMin > 120 ? `${Math.round(leftMin / 60)}h` : `${leftMin}m`}` : '令牌已过期');
      } else {
        extra.push('令牌已保存');
      }
    }
    sub.textContent = extra.join(' · ');
    info.append(top, sub);

    const actions = document.createElement('div');
    actions.className = 'qz-acc-actions';

    if (!isActive) {
      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'qz-btn primary sm';
      useBtn.textContent = '切换使用';
      useBtn.addEventListener('click', () => {
        setActiveAccountId(acc.id);
        renderAccountList();
        updateGlobalBadges();
        toast(`已切换账号：${acc.name}（重启引擎后生效）`);
      });
      actions.append(useBtn);
    }

    if (acc.type === 'yggdrasil' && acc.apiUrl && acc.accessToken) {
      if (Array.isArray(acc.profiles) && acc.profiles.length > 1) {
        const swBtn = document.createElement('button');
        swBtn.type = 'button';
        swBtn.className = 'qz-btn sm';
        swBtn.textContent = `切换角色 (${acc.profiles.length})`;
        swBtn.addEventListener('click', () => toggleInlineProfilePicker(card, acc));
        actions.append(swBtn);
      }
      const refBtn = document.createElement('button');
      refBtn.type = 'button';
      refBtn.className = 'qz-btn sm';
      refBtn.textContent = '刷新令牌';
      refBtn.addEventListener('click', () => refreshYggdrasilAccount(acc.id, refBtn));
      actions.append(refBtn);
    }

    if (acc.type !== 'offline' && acc.accessToken) {
      const expBtn = document.createElement('button');
      expBtn.type = 'button';
      expBtn.className = 'qz-btn sm';
      expBtn.textContent = '导出会话';
      expBtn.addEventListener('click', async () => {
        const payload = JSON.stringify({
          name: acc.name,
          uuid: acc.uuid,
          access_token: acc.accessToken,
          user_type: acc.type === 'yggdrasil' ? 'yggdrasil' : 'msa',
          ...(acc.xuid ? { xuid: acc.xuid } : {}),
          ...(acc.apiUrl ? { auth_server: acc.apiUrl } : {}),
        }, null, 2);
        try {
          await navigator.clipboard.writeText(payload);
          toast('已复制 session.json 到剪贴板（请勿泄露给他人）');
        } catch {
          prompt('请手动复制 session.json：', payload);
        }
      });
      actions.append(expBtn);
    }

    if (list.length > 1) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'qz-btn danger sm';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => {
        const next = loadAccounts().filter((x) => x.id !== acc.id);
        saveAccounts(next);
        if (isActive && next[0]) setActiveAccountId(next[0].id);
        renderAccountList();
        updateGlobalBadges();
        toast(`已移除账号 ${acc.name}`);
      });
      actions.append(delBtn);
    }

    card.append(avatar, info, actions);
    listEl.append(card);
  }
}

function upsertAccount(acc) {
  const list = loadAccounts();
  const idx = list.findIndex((x) => x.type === acc.type && x.uuid === acc.uuid && (x.apiUrl || '') === (acc.apiUrl || ''));
  if (idx >= 0) {
    acc.id = list[idx].id;
    list[idx] = { ...list[idx], ...acc, updatedAt: Date.now() };
  } else {
    acc.id = acc.id || randomId();
    acc.createdAt = Date.now();
    list.unshift(acc);
  }
  saveAccounts(list);
  setActiveAccountId(acc.id);
  renderAccountList();
  updateGlobalBadges();
}

// ── 1. 离线账号添加
function bindOfflineForm() {
  const btn = document.getElementById('acc-offline-add');
  const nameInput = document.getElementById('acc-offline-name');
  const uuidInput = document.getElementById('acc-offline-uuid');
  if (!btn || !nameInput) return;

  btn.addEventListener('click', () => {
    const name = nameInput.value.trim();
    if (!name || name.length > 16) {
      toast('玩家昵称长度需为 1–16 个字符');
      return;
    }
    let uuid = offlineUuidForName(name);
    if (uuidInput && uuidInput.value.trim()) {
      const parsed = normalizeUuid(uuidInput.value.trim());
      if (!parsed) {
        toast('自定义 UUID 格式无效（需 32 位十六进制）');
        return;
      }
      uuid = parsed;
    }
    upsertAccount({ type: 'offline', name, uuid });
    nameInput.value = '';
    if (uuidInput) uuidInput.value = '';
    toast(`离线账号 ${name} 已添加并设为当前账号`);
  });
}

// ── 2. 微软正版登录（设备码 + 会话导入）
function bindMicrosoftForms() {
  const startBtn = document.getElementById('acc-msa-start');
  const statusEl = document.getElementById('acc-msa-status');
  const codeBox = document.getElementById('acc-msa-codebox');
  const codeVal = document.getElementById('acc-msa-code');
  const openBtn = document.getElementById('acc-msa-open');
  const clientIdInput = document.getElementById('acc-msa-client-id');
  const importBtn = document.getElementById('acc-msa-import-btn');
  const importText = document.getElementById('acc-msa-import-json');

  if (startBtn) {
    startBtn.addEventListener('click', async () => {
      stopMsaPoll();
      const cid = (clientIdInput?.value || '').trim() || DEFAULT_MSA_CLIENT_ID;
      startBtn.disabled = true;
      if (statusEl) statusEl.textContent = '正在向 Microsoft 请求登录设备码…';
      // 默认 00000000402b5328 为 Live Connect 客户端，必须走 login.live.com（RpsTicket 用 t=）；
      // 若用户填入自定义 Azure AD UUID Client ID，则走 login.microsoftonline.com（RpsTicket 用 d=）。
      const isAzureUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cid);
      const deviceCodeUrl = isAzureUuid
        ? 'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode'
        : 'https://login.live.com/oauth20_connect.srf';
      const tokenUrl = isAzureUuid
        ? 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token'
        : 'https://login.live.com/oauth20_token.srf';
      try {
        const params = isAzureUuid
          ? { client_id: cid, scope: 'XboxLive.signin offline_access' }
          : { client_id: cid, scope: 'service::user.auth.xboxlive.com::MBI_SSL', response_type: 'device_code' };
        const body = new URLSearchParams(params).toString();
        const r = await smartFetchJson(
          deviceCodeUrl,
          { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body },
          { preferProxy: true },
        );
        if (!r.ok || !r.json || !r.json.user_code || !r.json.device_code) {
          throw new Error(r.json?.error_description || r.json?.error || `HTTP ${r.status}`);
        }
        const { user_code, device_code, verification_uri, interval = 5, expires_in = 900 } = r.json;
        const verifyUrl = verification_uri || 'https://www.microsoft.com/link';
        if (codeBox) codeBox.style.display = 'flex';
        if (codeVal) codeVal.textContent = user_code;
        if (openBtn) {
          openBtn.onclick = async () => {
            try { await navigator.clipboard.writeText(user_code); toast(`已复制设备码 ${user_code}`); } catch {}
            window.open(verifyUrl, '_blank', 'noopener');
          };
        }
        if (statusEl) statusEl.textContent = `请在打开的微软页面输入设备码 ${user_code} 完成授权，等待确认中…`;

        const deadline = Date.now() + expires_in * 1000;
        const pollMs = Math.max(4000, interval * 1000);
        _msaPollTimer = setInterval(async () => {
          if (Date.now() > deadline) {
            stopMsaPoll();
            if (statusEl) statusEl.textContent = '设备码已过期，请重新获取。';
            startBtn.disabled = false;
            return;
          }
          try {
            const tr = await smartFetchJson(
              tokenUrl,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                  grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                  client_id: cid,
                  device_code,
                }).toString(),
              },
              { preferProxy: true },
            );
            if (tr.json?.error === 'authorization_pending' || tr.json?.error === 'slow_down') return;
            stopMsaPoll();
            if (!tr.ok || !tr.json?.access_token) {
              throw new Error(tr.json?.error_description || tr.json?.error || `Token HTTP ${tr.status}`);
            }
            if (statusEl) statusEl.textContent = '微软授权成功，正在换取 Xbox Live & Minecraft 令牌…';
            const acc = await exchangeMsaToMinecraft(tr.json.access_token, tr.json.refresh_token, isAzureUuid);
            upsertAccount(acc);
            if (codeBox) codeBox.style.display = 'none';
            if (statusEl) statusEl.textContent = `✓ 正版账号 ${acc.name} 登录成功！`;
            toast(`微软正版账号 ${acc.name} 已登录`);
            startBtn.disabled = false;
          } catch (pollErr) {
            stopMsaPoll();
            if (statusEl) statusEl.textContent = `登录失败：${pollErr?.message || pollErr}`;
            startBtn.disabled = false;
          }
        }, pollMs);
      } catch (e) {
        if (statusEl) statusEl.textContent = `获取设备码失败：${e?.message || e}（可在下方配置自定义反代，或直接使用「导入正版会话」）`;
        startBtn.disabled = false;
      }
    });
  }

  if (importBtn && importText) {
    importBtn.addEventListener('click', () => {
      const raw = importText.value.trim();
      if (!raw) { toast('请先粘贴 session.json 内容'); return; }
      try {
        const j = JSON.parse(raw);
        const name = String(j.name || j.username || '').trim();
        const uuid = normalizeUuid(j.uuid || j.id);
        const accessToken = String(j.access_token || j.accessToken || '').trim();
        if (!name || name.length > 16) throw new Error('缺少有效玩家名 (name)');
        if (!uuid) throw new Error('缺少有效 UUID (uuid)');
        if (!accessToken) throw new Error('缺少访问令牌 (access_token)');
        const isYgg = j.user_type === 'yggdrasil' || !!j.auth_server;
        upsertAccount({
          type: isYgg ? 'yggdrasil' : 'msa',
          name,
          uuid,
          accessToken,
          xuid: j.xuid ? String(j.xuid) : undefined,
          apiUrl: j.auth_server ? String(j.auth_server).replace(/\/+$/, '') : undefined,
          expiresAt: parseJwtExp(accessToken) || undefined,
        });
        importText.value = '';
        toast(`已导入${isYgg ? '外置' : '微软正版'}账号：${name}`);
      } catch (e) {
        toast(`导入失败：${e?.message || e}`);
      }
    });
  }
}

async function exchangeMsaToMinecraft(msaAccessToken, msaRefreshToken, isAzureUuid = false) {
  // 1) Xbox Live（login.live.com 令牌前缀为 t=，Azure AD v2 令牌前缀为 d=）
  const rpsPrefix = isAzureUuid ? 'd=' : 't=';
  const xbl = await smartFetchJson(
    'https://user.auth.xboxlive.com/user/authenticate',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `${rpsPrefix}${msaAccessToken}` },
        RelyingParty: 'http://auth.xboxlive.com',
        TokenType: 'JWT',
      }),
    },
    { preferProxy: true },
  );
  if (!xbl.ok || !xbl.json?.Token) throw new Error(`Xbox Live 认证失败 (HTTP ${xbl.status})`);
  const uhs = xbl.json.DisplayClaims?.xui?.[0]?.uhs;
  if (!uhs) throw new Error('Xbox Live 未返回 UHS');

  // 2) XSTS
  const xsts = await smartFetchJson(
    'https://xsts.auth.xboxlive.com/xsts/authorize',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.json.Token] },
        RelyingParty: 'rp://api.minecraftservices.com/',
        TokenType: 'JWT',
      }),
    },
    { preferProxy: true },
  );
  if (!xsts.ok || !xsts.json?.Token) throw new Error(`XSTS 授权失败 (HTTP ${xsts.status})`);
  const xuid = xsts.json.DisplayClaims?.xui?.[0]?.xid;

  // 3) Minecraft Services Token
  const mc = await smartFetchJson(
    'https://api.minecraftservices.com/authentication/login_with_xbox',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identityToken: `XBL3.0 x=${uhs};${xsts.json.Token}` }),
    },
    { preferProxy: true },
  );
  if (!mc.ok || !mc.json?.access_token) throw new Error(`Minecraft 令牌换取失败 (HTTP ${mc.status})`);

  // 4) Minecraft Profile
  const prof = await smartFetchJson(
    'https://api.minecraftservices.com/minecraft/profile',
    { method: 'GET', headers: { Authorization: `Bearer ${mc.json.access_token}` } },
    { preferProxy: true },
  );
  if (!prof.ok || !prof.json?.id || !prof.json?.name) {
    throw new Error('该微软账号未拥有 Minecraft Java 版档案或拉取档案失败');
  }
  return {
    type: 'msa',
    name: prof.json.name,
    uuid: normalizeUuid(prof.json.id),
    accessToken: mc.json.access_token,
    refreshToken: msaRefreshToken || undefined,
    xuid: xuid || undefined,
    expiresAt: Date.now() + (Number(mc.json.expires_in) || 86400) * 1000,
  };
}

// ── 3. 第三方外置登录（Yggdrasil / authlib-injector，支持 LittleSkin 等）
function normalizeYggApi(raw) {
  let u = String(raw || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

function bindYggdrasilForm() {
  const apiInput = document.getElementById('acc-ygg-api');
  const userInput = document.getElementById('acc-ygg-user');
  const passInput = document.getElementById('acc-ygg-pass');
  const loginBtn = document.getElementById('acc-ygg-login');
  const statusEl = document.getElementById('acc-ygg-status');
  const pickerEl = document.getElementById('acc-ygg-profiles');

  document.querySelectorAll('[data-ygg-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (apiInput) apiInput.value = btn.dataset.yggPreset;
    });
  });

  if (!loginBtn || !apiInput || !userInput || !passInput) return;

  loginBtn.addEventListener('click', async () => {
    const apiUrl = normalizeYggApi(apiInput.value);
    const username = userInput.value.trim();
    const password = passInput.value;
    if (!apiUrl) { toast('请填写外置登录 Yggdrasil API 地址'); return; }
    if (!username || !password) { toast('请填写邮箱/账号和密码'); return; }

    loginBtn.disabled = true;
    if (pickerEl) { pickerEl.innerHTML = ''; pickerEl.style.display = 'none'; }
    if (statusEl) statusEl.textContent = '正在连接外置登录服务器验证…';

    try {
      const clientToken = randomClientToken();
      const r = await smartFetchJson(`${apiUrl}/authserver/authenticate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agent: { name: 'Minecraft', version: 1 },
          username,
          password,
          clientToken,
          requestUser: true,
        }),
      });
      if (!r.ok || !r.json?.accessToken) {
        throw new Error(r.json?.errorMessage || r.json?.error || `HTTP ${r.status}`);
      }
      const { accessToken, selectedProfile, availableProfiles = [] } = r.json;
      const profiles = availableProfiles.length > 0 ? availableProfiles : (selectedProfile ? [selectedProfile] : []);
      if (profiles.length === 0) throw new Error('该账号下暂无角色，请先在皮肤站创建角色');

      const finishProfile = async (prof) => {
        let finalToken = accessToken;
        // 若用户选择了非默认角色，调用 /authserver/refresh 绑定角色
        if (!selectedProfile || selectedProfile.id !== prof.id) {
          const rf = await smartFetchJson(`${apiUrl}/authserver/refresh`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ accessToken, clientToken, selectedProfile: { id: prof.id, name: prof.name } }),
          });
          if (rf.ok && rf.json?.accessToken) finalToken = rf.json.accessToken;
        }
        upsertAccount({
          type: 'yggdrasil',
          name: prof.name,
          uuid: normalizeUuid(prof.id),
          accessToken: finalToken,
          clientToken,
          apiUrl,
          profiles: profiles.map((x) => ({ id: x.id, name: x.name })),
        });
        passInput.value = '';
        if (pickerEl) { pickerEl.innerHTML = ''; pickerEl.style.display = 'none'; }
        if (statusEl) statusEl.textContent = `✓ 外置账号 ${prof.name} 登录成功（经由 ${r.via}，共 ${profiles.length} 个可用角色）！`;
        toast(`外置账号 ${prof.name} 已登录`);
      };

      if (profiles.length === 1) {
        await finishProfile(profiles[0]);
      } else if (pickerEl) {
        if (statusEl) statusEl.textContent = `验证成功，检测到 ${profiles.length} 个角色，请选择要登录的角色：`;
        pickerEl.style.display = 'flex';
        pickerEl.className = 'qz-acc-profile-grid';
        for (const prof of profiles) {
          const isDef = selectedProfile && selectedProfile.id === prof.id;
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'qz-acc-prof-btn';
          const img = document.createElement('img');
          img.className = 'qz-acc-avatar';
          img.style.width = '28px'; img.style.height = '28px';
          img.src = pixelAvatarDataUrl(prof.name + prof.id, 'yggdrasil');
          const sp = document.createElement('span');
          sp.textContent = isDef ? `${prof.name}（默认）` : prof.name;
          b.append(img, sp);
          b.addEventListener('click', async () => {
            pickerEl.querySelectorAll('button').forEach((x) => { x.disabled = true; });
            try { await finishProfile(prof); } catch (e) {
              toast(`切换角色失败：${e?.message || e}`);
              pickerEl.querySelectorAll('button').forEach((x) => { x.disabled = false; });
            }
          });
          pickerEl.append(b);
        }
      }
    } catch (e) {
      if (statusEl) statusEl.textContent = `登录失败：${e?.message || e}`;
    } finally {
      loginBtn.disabled = false;
    }
  });
}


function toggleInlineProfilePicker(card, acc) {
  const existing = card.querySelector('.qz-acc-inline-picker');
  if (existing) { existing.remove(); return; }
  const box = document.createElement('div');
  box.className = 'qz-acc-inline-picker';
  for (const prof of acc.profiles || []) {
    const u = normalizeUuid(prof.id);
    const isCur = u === acc.uuid;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = isCur ? 'qz-chip active' : 'qz-chip';
    b.textContent = isCur ? `✓ ${prof.name}` : prof.name;
    b.disabled = isCur;
    b.addEventListener('click', async () => {
      b.disabled = true;
      b.textContent = `切换 ${prof.name}…`;
      try {
        const clientToken = acc.clientToken || randomClientToken();
        const rf = await smartFetchJson(`${acc.apiUrl}/authserver/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accessToken: acc.accessToken, clientToken, selectedProfile: { id: prof.id, name: prof.name } }),
        });
        if (!rf.ok || !rf.json?.accessToken) throw new Error(rf.json?.errorMessage || `HTTP ${rf.status}`);
        const list = loadAccounts();
        const item = list.find((x) => x.id === acc.id);
        if (item) {
          item.name = prof.name;
          item.uuid = u;
          item.accessToken = rf.json.accessToken;
          item.updatedAt = Date.now();
          saveAccounts(list);
          setActiveAccountId(item.id);
        }
        renderAccountList();
        updateGlobalBadges();
        toast(`已切换外置角色为：${prof.name}`);
      } catch (e) {
        toast(`切换角色失败（请先点刷新令牌或重新登录）：${e?.message || e}`);
        b.disabled = false;
        b.textContent = prof.name;
      }
    });
    box.append(b);
  }
  card.append(box);
}

async function refreshYggdrasilAccount(id, btn) {
  const list = loadAccounts();
  const acc = list.find((x) => x.id === id);
  if (!acc || !acc.apiUrl || !acc.accessToken) return;
  if (btn) btn.disabled = true;
  try {
    const r = await smartFetchJson(`${acc.apiUrl}/authserver/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accessToken: acc.accessToken,
        clientToken: acc.clientToken || randomClientToken(),
      }),
    });
    if (!r.ok || !r.json?.accessToken) throw new Error(r.json?.errorMessage || `HTTP ${r.status}`);
    acc.accessToken = r.json.accessToken;
    if (r.json.selectedProfile?.name) acc.name = r.json.selectedProfile.name;
    acc.updatedAt = Date.now();
    saveAccounts(list);
    renderAccountList();
    updateGlobalBadges();
    toast(`已刷新 ${acc.name} 的外置登录令牌`);
  } catch (e) {
    toast(`刷新令牌失败：${e?.message || e}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindTabsAndProxy() {
  document.querySelectorAll('[data-acc-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.accTab;
      document.querySelectorAll('[data-acc-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.qz-acc-pane').forEach((p) => p.classList.toggle('active', p.id === `acc-pane-${t}`));
    });
  });

  const proxyInput = document.getElementById('acc-cors-proxy');
  const proxySave = document.getElementById('acc-cors-proxy-save');
  if (proxyInput) proxyInput.value = getCorsProxyBase();
  if (proxySave && proxyInput) {
    proxySave.addEventListener('click', () => {
      setCorsProxyBase(proxyInput.value);
      toast(proxyInput.value.trim() ? '已保存自定义认证 CORS 代理' : '已恢复默认认证代理池');
    });
  }
}

function initAccounts() {
  renderAccountList();
  updateGlobalBadges();
  bindTabsAndProxy();
  bindOfflineForm();
  bindMicrosoftForms();
  bindYggdrasilForm();
}

window.SRAccounts = {
  getActiveAccount,
  offlineUuidForName,
  refreshUI: () => { renderAccountList(); updateGlobalBadges(); },
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initAccounts);
else initAccounts();
