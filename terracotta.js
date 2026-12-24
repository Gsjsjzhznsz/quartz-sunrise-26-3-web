// Quartz Sunrise 26.3 Web — 陶瓦联机（Terracotta / EasyTier + Scaffolding）桥接配置与房间状态面板

const STORAGE_TC_URL = 'sr_tc_bridge_url_v1';
const STORAGE_TC_TOKEN = 'sr_tc_bridge_token_v1';

function toast(msg) {
  if (window.SRShell && typeof window.SRShell.toast === 'function') window.SRShell.toast(msg);
  else console.log('[陶瓦联机]', msg);
}

function getSavedConfig() {
  try {
    return {
      url: (localStorage.getItem(STORAGE_TC_URL) || '').trim(),
      token: (localStorage.getItem(STORAGE_TC_TOKEN) || '').trim(),
    };
  } catch { return { url: '', token: '' }; }
}

function wsToHealthUrl(wsUrl) {
  try {
    const u = new URL(wsUrl);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/health';
    u.search = '';
    return u.toString();
  } catch { return ''; }
}

function appendTcLog(line) {
  const pre = document.getElementById('tc-log-box');
  if (!pre) return;
  const now = new Date().toTimeString().slice(0, 8);
  pre.textContent += `[${now}] ${line}\n`;
  if (pre.textContent.length > 16000) pre.textContent = pre.textContent.slice(-12000);
  pre.scrollTop = pre.scrollHeight;
}

function renderTcStatus(st) {
  const badge = document.getElementById('tc-status-badge');
  const navBadge = document.getElementById('nav-tc-badge');
  const codeEl = document.getElementById('tc-room-code');
  const copyCodeBtn = document.getElementById('tc-copy-code-btn');
  const directEl = document.getElementById('tc-direct-addr');
  const guestsEl = document.getElementById('tc-guests-count');
  const noteEl = document.getElementById('tc-status-note');
  const closeBtn = document.getElementById('tc-close-host-btn');

  const s = st || window.__SR_TC_STATUS || { state: 'idle', code: '', port: 0, directAddr: '', terracotta: false, note: '', guests: 0 };

  if (badge) {
    if (s.state === 'open') { badge.className = 'qz-badge ok'; badge.textContent = s.terracotta ? '陶瓦房间运行中' : (s.localOnly ? '浏览器本机局域网运行中' : '直连隧道运行中'); }
    else if (s.state === 'opening') { badge.className = 'qz-badge info'; badge.textContent = '正在申请陶瓦房间…'; }
    else if (s.state === 'error') { badge.className = 'qz-badge danger'; badge.textContent = '连接失败'; }
    else { badge.className = 'qz-badge dim'; badge.textContent = '未开房'; }
  }
  if (navBadge) {
    navBadge.textContent = s.state === 'open' ? `${s.guests || 0}人` : '桥接';
  }
  if (codeEl) {
    codeEl.textContent = s.code || (s.state === 'open' ? '（直连模式，未检测到 terracotta-server）' : '尚未生成（进入单人世界后点「对局域网开放」）');
  }
  if (copyCodeBtn) copyCodeBtn.disabled = !s.code;
  if (directEl) directEl.textContent = s.directAddr ? `直连地址：${s.directAddr}` : '';
  if (guestsEl) guestsEl.textContent = String(s.guests || 0);
  if (noteEl) noteEl.textContent = s.note || '';
  if (closeBtn) closeBtn.disabled = s.state !== 'open' && s.state !== 'opening';
}

function initTerracottaUI() {
  const urlInput = document.getElementById('tc-bridge-url');
  const tokenInput = document.getElementById('tc-bridge-token');
  const saveBtn = document.getElementById('tc-save-btn');
  const testBtn = document.getElementById('tc-test-btn');
  const testResult = document.getElementById('tc-test-result');
  const copyCodeBtn = document.getElementById('tc-copy-code-btn');
  const closeBtn = document.getElementById('tc-close-host-btn');
  const copyDeployBtn = document.getElementById('tc-copy-deploy-btn');

  const saved = getSavedConfig();
  if (urlInput) urlInput.value = saved.url;
  if (tokenInput) tokenInput.value = saved.token;

  const normalizeWsUrl = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      if (!u.pathname || u.pathname === '/') u.pathname = '/ws';
      return u.toString();
    } catch { return s; }
  };

  const saveConfig = () => {
    let url = (urlInput?.value || '').trim();
    const token = (tokenInput?.value || '').trim();
    if (url && !/^wss?:\/\//i.test(url)) {
      toast('桥接地址必须以 wss:// 或 ws:// 开头（例如 wss://your-domain/ws）');
      return false;
    }
    if (url) {
      url = normalizeWsUrl(url);
      if (urlInput) urlInput.value = url;
    }
    try {
      localStorage.setItem(STORAGE_TC_URL, url);
      localStorage.setItem(STORAGE_TC_TOKEN, token);
    } catch {}
    window.SRTerracottaNet?.setConfig?.(url, token);
    toast(url ? '已保存陶瓦桥接地址' : '已清空桥接地址');
    return true;
  };

  saveBtn?.addEventListener('click', () => saveConfig());

  testBtn?.addEventListener('click', async () => {
    if (!saveConfig()) return;
    const url = (urlInput?.value || '').trim();
    if (!url) { if (testResult) testResult.textContent = '请先填入桥接 WebSocket 地址'; return; }
    const healthUrl = wsToHealthUrl(url);
    if (!healthUrl) { if (testResult) testResult.textContent = '地址格式无效'; return; }
    testBtn.disabled = true;
    if (testResult) testResult.textContent = `正在探测 ${healthUrl}…`;
    try {
      const resp = await fetch(healthUrl, { mode: 'cors' });
      const data = await resp.json();
      if (resp.ok && data && data.ok) {
        const tcText = data.terracottaAvailable
          ? `已就绪（检测到 ${data.terracottaBin}，支持生成标准陶瓦联机码）`
          : '已连通（未检测到 terracotta-server，将使用直连 TCP 隧道模式）';
        if (testResult) testResult.textContent = `✓ ${tcText}`;
        toast('陶瓦桥接服务连通正常');
      } else {
        if (testResult) testResult.textContent = `返回异常：HTTP ${resp.status}`;
      }
    } catch (e) {
      if (testResult) testResult.textContent = `连接失败：${String((e && e.message) || e)}（请确认服务已启动且使用 https/wss）`;
    } finally {
      testBtn.disabled = false;
    }
  });

  copyCodeBtn?.addEventListener('click', async () => {
    const code = (window.__SR_TC_STATUS && window.__SR_TC_STATUS.code) || '';
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast(`已复制陶瓦联机码：${code}`);
    } catch { toast('复制失败，请手动选中联机码'); }
  });

  closeBtn?.addEventListener('click', () => {
    window.SRTerracottaNet?.closeHost?.();
    toast('已发送关闭陶瓦房间指令');
  });

  copyDeployBtn?.addEventListener('click', async () => {
    const cmd = 'git clone --branch wasm-port --depth 1 https://github.com/Gsjsjzhznsz/quartz-sunrise-26-3-web.git && cd quartz-sunrise-26-3-web/tools/terracotta-bridge && npm install && npm start';
    try {
      await navigator.clipboard.writeText(cmd);
      toast('已复制一键部署命令');
    } catch { toast('复制失败'); }
  });

  window.addEventListener('sr-terracotta-event', (ev) => {
    const d = ev.detail;
    if (!d) return;
    if (d.type === 'terracotta-status') renderTcStatus(d);
    else if (d.type === 'terracotta-log') appendTcLog(d.line);
  });

  renderTcStatus();
}

window.SRTerracottaUI = { refreshUI: () => renderTcStatus() };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initTerracottaUI);
else initTerracottaUI();
