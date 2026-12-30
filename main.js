// Sunrise Web JS 壳（全新代码，简体中文默认）。
// 架构（与 wasm-bindgen 0.2.129 新版 ESM 胶水对齐）：
//   - import map 把裸模块 "sr" 映射到 sr-host.js；
//   - 手动实例化：glue.getImports() 提供 wbg 导入，我们补 env.memory 与 sr；
//   - 胶水补丁（CI 内）已把 __wbindgen_start 从 finalize 中移出——
//     顺序=实例化 → 播种 VFS/env/args → 主栈保护帧 → __wbindgen_start → main；
//   - Worker 共享同一 SharedArrayBuffer + 同一 WebAssembly.Module。
'use strict';

// 完整的 wasm 调用栈（默认 10 帧不够定位引擎 panic）。
Error.stackTraceLimit = 100;

import { setSrContext, sr_now, sr_epoch, sr_write, sr_exit, sr_thread_spawn, sr_wasm_mods_count, sr_wasm_mods_notify_hook, sr_wasm_mods_compute_fov, sr_wasm_mods_has_hook, sr_wasm_mods_call_hook, sr_wasm_mods_hook_reply, sr_tcp_connect, sr_tcp_read, sr_tcp_write, sr_tcp_close, sr_lan_open, sr_lan_accept, sr_lan_close, sr_http_request, sr_http_read_more } from './sr-host.js?v=eeea723199fa4a16';
import { wasmModManager } from './sr-wasm-mods.js?v=650092e679116c22';
import { createNetSab } from './sr-net-ipc.js?v=13976601f75b26f8';
import { CrashGuardian } from './crash-guardian.js?v=7d5205c8677d0c84';
import * as glue from './out/sunrise_client.js?v=437885dfb02dd10e';

const IS_TOUCH = matchMedia('(pointer: coarse)').matches;

// ── 多节点 Wisp TCP 联机网络 Worker（早于引擎启动，供主页/设置测速优选与联机复用）──
const NET_CUSTOM_KEY = 'sr_wisp_custom_v1';
const NET_PINNED_KEY = 'sr_wisp_pinned_v1';
const netSab = createNetSab();
let netWorker = null;
let netStatusSnapshot = {
  running: false, activeUrl: '', pinnedUrl: '', customUrl: '',
  okCount: 0, totalCount: 20, bestRtt: null, bestName: '', nodes: [],
};
const netStatusListeners = new Set();

function initNetRelayWorker() {
  if (netWorker) return netWorker;
  try {
    const stamp = new URL(import.meta.url).searchParams.get('v') || '';
    const nwUrl = new URL('./net-worker.js' + (stamp ? `?v=${stamp}` : ''), import.meta.url).href;
    netWorker = new Worker(nwUrl, { type: 'module', name: 'sunrise-net-relay' });
    let savedCustom = '', savedPinned = '';
    try {
      savedCustom = localStorage.getItem(NET_CUSTOM_KEY) || '';
      savedPinned = localStorage.getItem(NET_PINNED_KEY) || '';
    } catch {}
    netWorker.onmessage = (e) => {
      const m = e.data;
      if (!m) return;
      if (m.type === 'net-status') {
        netStatusSnapshot = m;
        for (const fn of netStatusListeners) { try { fn(m); } catch {} }
      } else if (m.type === 'log') {
        try { if (typeof logLine === 'function') logLine(m.text); else console.log(m.text); } catch {}
      } else if (m.type === 'terracotta-status' || m.type === 'terracotta-log') {
        if (m.type === 'terracotta-status') window.__SR_TC_STATUS = m;
        try { window.dispatchEvent(new CustomEvent('sr-terracotta-event', { detail: m })); } catch {}
      }
    };
    netWorker.onerror = (e) => {
      console.warn('[壳·联机] net-worker 异常:', e && e.message);
    };
    let savedTcUrl = '', savedTcToken = '', savedCorsProxy = '';
    try {
      savedTcUrl = localStorage.getItem('sr_tc_bridge_url_v1') || '';
      savedTcToken = localStorage.getItem('sr_tc_bridge_token_v1') || '';
      savedCorsProxy = localStorage.getItem('sr_auth_cors_proxy') || '';
    } catch {}
    netWorker.postMessage({
      type: 'init',
      netSab,
      customUrl: savedCustom,
      pinnedUrl: savedPinned,
      tcBridgeUrl: savedTcUrl,
      tcBridgeToken: savedTcToken,
      customCorsProxy: savedCorsProxy,
      autoBench: true,
    });
    window.SRTerracottaNet = {
      setConfig(url, token) {
        try { localStorage.setItem('sr_tc_bridge_url_v1', String(url || '').trim()); localStorage.setItem('sr_tc_bridge_token_v1', String(token || '').trim()); } catch {}
        netWorker?.postMessage({ type: 'set-terracotta-bridge', url: String(url || '').trim(), token: String(token || '').trim() });
      },
      closeHost() { netWorker?.postMessage({ type: 'lan-close' }); },
    };
  } catch (e) {
    console.warn('[壳·联机] 无法启动 net-worker:', e);
  }
  return netWorker;
}

window.SRNetRelay = {
  getStatus: () => netStatusSnapshot,
  onStatus: (fn) => {
    if (typeof fn !== 'function') return () => {};
    netStatusListeners.add(fn);
    try { fn(netStatusSnapshot); } catch {}
    return () => netStatusListeners.delete(fn);
  },
  benchmark: () => {
    const w = initNetRelayWorker();
    if (w) w.postMessage({ type: 'benchmark' });
  },
  setPinned: (url) => {
    const val = String(url || '').trim();
    try {
      if (val) localStorage.setItem(NET_PINNED_KEY, val);
      else localStorage.removeItem(NET_PINNED_KEY);
    } catch {}
    const w = initNetRelayWorker();
    if (w) w.postMessage({ type: 'set-pinned', url: val });
  },
  setCustom: (url) => {
    const val = String(url || '').trim();
    try {
      if (val) { localStorage.setItem(NET_CUSTOM_KEY, val); localStorage.setItem(NET_PINNED_KEY, val); }
      else { localStorage.removeItem(NET_CUSTOM_KEY); }
    } catch {}
    const w = initNetRelayWorker();
    if (w) w.postMessage({ type: 'set-custom', url: val });
  },
};
initNetRelayWorker();


const bootEl = document.getElementById('boot');
const pbar = document.getElementById('pbar');
const pmsg = document.getElementById('pmsg');
const retryBtn = document.getElementById('retryBtn');
const hud = document.getElementById('hud');
const logEl = document.getElementById('log');
const fpsTag = document.getElementById('fpsTag');
const memTag = document.getElementById('memTag');

// ── 安全模式标志（一次性：临时禁用第三方 .hmod/.smod 与光影包，助小白一键脱困）──
const SR_SAFE_MODE = (() => {
  try {
    const q = new URLSearchParams(location.search).get('safemode') === '1';
    const ss = sessionStorage.getItem('sr_safe_mode') === '1';
    if (ss) sessionStorage.removeItem('sr_safe_mode');
    return q || ss;
  } catch { return false; }
})();

let crashGuardian = null;
async function disableModInStorage(modId) {
  if (!modId) return false;
  try {
    if (typeof writeModDisable === 'function') {
      await writeModDisable(modId);
      return true;
    }
    return false;
  } catch { return false; }
}

function getCrashGuardian() {
  if (!crashGuardian) {
    crashGuardian = new CrashGuardian({
      getMemory: () => memory,
      getMaxPages: () => memoryMaxPages,
      getLogText: () => (logEl && logEl.textContent) || '',
      getGpuSummary: () => (typeof gpuDiagSummary === 'function' ? gpuDiagSummary() : 'n/a'),
      isTouch: typeof IS_TOUCH !== 'undefined' ? IS_TOUCH : false,
      disableMod: disableModInStorage,
      wipeAll: () => (typeof window.SRWipeAllData === 'function' ? window.SRWipeAllData() : location.reload()),
      onOpenLog: () => {
        if (logEl) {
          logEl.style.display = 'block';
          logEl.scrollTop = logEl.scrollHeight;
        }
      },
    });
    window.SRCrashGuardian = crashGuardian;
  }
  return crashGuardian;
}
if (SR_SAFE_MODE) {
  window.addEventListener('DOMContentLoaded', () => getCrashGuardian().showSafeModeBanner(), { once: true });
  if (document.readyState !== 'loading') getCrashGuardian().showSafeModeBanner();
}

function setProgress(pct, msg, isErr = false) {
  pbar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  pmsg.textContent = msg;
  pmsg.className = 'msg' + (isErr ? ' err' : '');
  console.log(`[壳] ${msg}`);
}

// ── 智能崩溃识别与诊断系统（7 大故障分类 + 根因提取 + 快捷恢复）──
function diagnoseCrash(err) {
  const rawMsg = String((err && err.message) || err || '未知错误');
  const rawStack = String((err && err.stack) || '');
  const recentLines = (logEl && logEl.textContent ? logEl.textContent.split('\n').slice(-80) : []);
  const recentText = recentLines.join('\n');
  const combined = rawMsg + '\n' + rawStack + '\n' + recentText;

  // 提取最近一条 Rust panic 行
  let panicLine = '';
  for (let i = recentLines.length - 1; i >= 0; i--) {
    if (/panicked at|thread '.*' panicked/i.test(recentLines[i])) {
      panicLine = recentLines[i].trim();
      if (recentLines[i + 1] && !recentLines[i + 1].startsWith('[')) {
        panicLine += ' — ' + recentLines[i + 1].trim();
      }
      break;
    }
  }

  let code = 'UNKNOWN';
  let title = '运行异常中断';
  let cause = rawMsg.split('\n')[0].slice(0, 220);
  let advice = '请点击下方「复制诊断报告」查看详细日志，或尝试重试 / 重置本地数据。';
  let actions = { webgl2: false, lowMem: false, singleCore: false };

  if (/cross-origin|crossOriginIsolated|SharedArrayBuffer|COOP|COEP/i.test(combined)) {
    code = 'COI_DISABLED';
    title = '跨源隔离环境未就绪（SharedArrayBuffer 被禁用）';
    cause = '浏览器未启用 COOP/COEP 跨源隔离头，WASM 多线程共享内存无法创建。';
    advice = '请强制刷新页面；若仍报错，请点击「重置所有数据」重新注册 Service Worker，或改用新版 Chrome/Safari。';
  } else if (/out of memory|insufficient|memory allocation|allocation.*failed|无法创建共享内存|RangeError.*Memory|memory\.grow/i.test(combined)) {
    code = 'WASM_OOM';
    title = 'WASM 堆内存不足（OOM）';
    const curMb = memory ? ((memory.buffer.byteLength / 1048576) | 0) : 0;
    const maxMb = ((memoryMaxPages * 65536) / 1048576) | 0;
    cause = `内存分配超出当前设备或堆上限（当前 ${curMb} MB / 上限 ${maxMb} MB）。`;
    advice = '建议点击「1024 MB 省内存重试」，或关闭其他标签页、降低视距后再启动。';
    actions.lowMem = true;
  } else if (/WebGPU|GPUDevice|device lost|BrowserWebGpu|requestDevice|requestAdapter|wgpu.*error|surface.*lost|max_texture_array_layers/i.test(combined)) {
    code = 'WEBGPU_FAULT';
    title = 'WebGPU 图形后端异常 / 设备丢失';
    cause = panicLine || '当前浏览器或驱动的 WebGPU 管线触发了设备丢失或初始化失败。';
    advice = '建议直接点击「切换 WebGL2 兼容模式重启」，可彻底绕过 WebGPU 兼容性问题。';
    actions.webgl2 = true;
  } else if (/wasm-mods|mod load refused|dylink|poisoned|horizon-mod\.toml|sunrise-mod\.toml/i.test(combined)) {
    code = 'MOD_CONFLICT';
    title = '模组加载或兼容性冲突';
    cause = panicLine || rawMsg.split('\n')[0].slice(0, 200);
    advice = '请前往「模组与资源」关闭最近安装的 .hmod/.smod 模组后再启动，或点击重置数据。';
  } else if (/worker-exit|进程异常退出|生成请求已发|应答超时|楔死|deadlock|代码 134/i.test(combined)) {
    code = 'WORKER_ABORT';
    title = '后台引擎线程异常退出（Abort / 死锁保护）';
    cause = panicLine || rawMsg.split('\n')[0].slice(0, 200);
    advice = '多线程装载期发生异常或内存保护中止，建议先尝试「单核模式重试」或「切换 WebGL2 重启」。';
    actions.singleCore = true;
    actions.webgl2 = true;
  } else if (panicLine || /unreachable|RuntimeError/i.test(combined)) {
    code = 'RUST_PANIC';
    title = 'Rust 引擎内部 Panic / WASM Trap';
    cause = panicLine || rawMsg.split('\n')[0].slice(0, 220);
    advice = '引擎触发了内部断言或 trap。如在进入世界时发生，建议尝试「重置所有数据（含 VFS）」清除损坏的缓存/存档。';
    actions.singleCore = true;
  } else if (/Failed to fetch|NetworkError|HTTP 404|HTTP 5\d\d|DecompressionStream|boot\.tar\.gz/i.test(combined)) {
    code = 'NETWORK_ASSET';
    title = '引擎或资源文件下载/解压失败';
    cause = rawMsg.split('\n')[0].slice(0, 220);
    advice = '请检查网络连接或代理环境后重试；若缓存文件损坏，请点击「重置所有数据」清缓存重拉。';
  }

  let gfxPref = 'auto', memPref = 'auto';
  try {
    gfxPref = localStorage.getItem('sr_gfx_backend') || 'auto';
    memPref = localStorage.getItem('sr_wasm_mem_mode') || 'auto';
  } catch {}

  const report = [
    '=== Quartz Sunrise 26.3 Web 崩溃诊断报告 ===',
    `时间: ${new Date().toISOString()}`,
    `分类: [${code}] ${title}`,
    `原因: ${cause}`,
    `建议: ${advice}`,
    `环境: UA=${navigator.userAgent}`,
    `硬件: cores=${navigator.hardwareConcurrency || '?'} devMem=${navigator.deviceMemory || '?'}GB touch=${IS_TOUCH} coi=${!!window.crossOriginIsolated}`,
    `配置: gfxBackend=${gfxPref} wasmMemMode=${memPref} heap=${memory ? ((memory.buffer.byteLength / 1048576) | 0) : 0}/${((memoryMaxPages * 65536) / 1048576) | 0}MB`,
    `GPU 探针: ${typeof gpuDiagSummary === 'function' ? gpuDiagSummary() : 'n/a'}`,
    `原始错误: ${rawMsg}`,
    '--- 最近日志 (末 40 行) ---',
    ...recentLines.slice(-40),
  ].join('\n');

  return { code, title, cause, advice, actions, report };
}

function showRetry(err, singleCore = false) {
  const diag = getCrashGuardian().reportFatal(err, { singleCore });
  if (singleCore) diag.actions.singleCore = true;
  const summary = `[${diag.code}] ${diag.title}\n原因：${diag.cause}\n建议：${diag.advice}`;
  setProgress(100, summary, true);
  retryBtn.style.display = 'inline-flex';

  try {
    const parent = retryBtn && retryBtn.parentElement;
    if (!parent) return;
    let bar = document.getElementById('crashActionBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'crashActionBar';
      bar.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:10px;';
      parent.appendChild(bar);
    }
    bar.innerHTML = '';

    const addBtn = (label, onClick, primary = false, danger = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.cssText = 'padding:7px 13px;border-radius:8px;border:1px solid rgba(255,255,255,.22);font-size:12px;font-weight:600;cursor:pointer;'
        + (danger
          ? 'background:rgba(220,53,69,.85);color:#fff;border-color:rgba(255,120,130,.5);'
          : primary
            ? 'background:rgba(56,189,248,.9);color:#06121f;border-color:rgba(125,211,252,.8);'
            : 'background:rgba(255,255,255,.1);color:#f1f5f9;');
      b.addEventListener('click', onClick);
      bar.appendChild(b);
    };

    if (diag.actions.webgl2) {
      addBtn('切换 WebGL2 重启', () => {
        try { localStorage.setItem('sr_gfx_backend', 'webgl2'); } catch {}
        location.reload();
      }, true);
    }
    if (diag.actions.lowMem) {
      addBtn('1024 MB 省内存重试', () => {
        try { localStorage.setItem('sr_wasm_mem_mode', '1024'); } catch {}
        location.reload();
      }, true);
    }
    if (diag.actions.singleCore) {
      addBtn('单核模式重试', () => {
        const u = new URL(location.href);
        u.searchParams.set('workers', '1');
        location.href = u.toString();
      });
    }
    addBtn('复制完整诊断报告', async () => {
      try {
        await navigator.clipboard.writeText(diag.report);
        alert('完整崩溃诊断报告已复制到剪贴板。');
      } catch {
        prompt('请手动复制以下诊断报告：', diag.report);
      }
    });
    addBtn('重置所有数据（含 VFS）', async () => {
      if (window.confirm('确定清空全部 VFS、存档、模组与缓存并重新加载？')) {
        if (typeof window.SRWipeAllData === 'function') await window.SRWipeAllData();
        else location.reload();
      }
    }, false, true);
  } catch { /* 尽力而为 */ }
}
retryBtn.addEventListener('click', () => location.reload());

// GPU/WebGPU 运行时诊断探针（只读观测，不改变任何渲染调用行为）
const gpuDiag = {
  ctx: [], cfg: 'none', tex: 'none', acq: 0, sub: 0, err: [], lines: [],
};
try {
  const origGetCtx = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function(type, opts) {
    const res = origGetCtx.apply(this, arguments);
    if (this && this.id === 'canvas') {
      gpuDiag.ctx.push(`${type}:${res ? 'ok' : 'null'}`);
      if (gpuDiag.ctx.length > 6) gpuDiag.ctx.shift();
    }
    return res;
  };
  if (typeof GPUCanvasContext !== 'undefined' && GPUCanvasContext.prototype) {
    const origCfg = GPUCanvasContext.prototype.configure;
    GPUCanvasContext.prototype.configure = function(c) {
      try {
        gpuDiag.cfg = `${c?.format || '?'} alpha=${c?.alphaMode || 'default'} usage=${c?.usage ?? '?'} vf=${Array.isArray(c?.viewFormats) ? c.viewFormats.length : 0}`;
        return origCfg.apply(this, arguments);
      } catch (e) {
        gpuDiag.err.push('cfg:' + (e?.message || e));
        throw e;
      }
    };
    const origGetTex = GPUCanvasContext.prototype.getCurrentTexture;
    GPUCanvasContext.prototype.getCurrentTexture = function() {
      try {
        const t = origGetTex.apply(this, arguments);
        gpuDiag.acq++;
        if (t && (gpuDiag.acq === 1 || gpuDiag.acq % 120 === 0)) {
          gpuDiag.tex = `${t.width}x${t.height} ${t.format}`;
        }
        return t;
      } catch (e) {
        gpuDiag.err.push('acq:' + (e?.message || e));
        throw e;
      }
    };
  }
  if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype) {
    const origSub = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function() {
      gpuDiag.sub++;
      return origSub.apply(this, arguments);
    };
  }
  if (typeof GPUAdapter !== 'undefined' && GPUAdapter.prototype) {
    const origReqDev = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = function() {
      try {
        const info = this && this.info;
        if (info && !gpuDiag.adapterLogged) {
          gpuDiag.adapterLogged = true;
          const desc = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' / ');
          const fb = (this.isFallbackAdapter || info.isFallbackAdapter) ? ' [FALLBACK]' : '';
          gpuDiag.ctx.push(`adapter:${desc || 'unknown'}${fb}`);
        }
      } catch {}
      return origReqDev.apply(this, arguments).then((dev) => {
        try {
          dev.addEventListener('uncapturederror', (ev) => {
            if (gpuDiag.err.length < 8) gpuDiag.err.push('gpu:' + (ev?.error?.message || ev?.error || 'err'));
          });
        } catch {}
        return dev;
      });
    };
  }
  // wgpu-30.0.1 webgpu.rs:85 Error::from_js() only checks GPUValidationError & GPUOutOfMemoryError,
  // panicking ("Unexpected error") whenever Dawn/WebGPU returns a GPUInternalError (e.g. heavy shader packs).
  // Coerce GPUInternalError -> GPUValidationError so wgpu logs/handles it cleanly instead of panicking w0.
  if (typeof GPUDevice !== 'undefined' && GPUDevice.prototype) {
    const coerceGpuErr = (err) => {
      if (!err) return err;
      const isVal = typeof GPUValidationError !== 'undefined' && err instanceof GPUValidationError;
      const isOom = typeof GPUOutOfMemoryError !== 'undefined' && err instanceof GPUOutOfMemoryError;
      if (isVal || isOom) return err;
      const msg = (err && err.message) ? String(err.message) : String(err);
      if (gpuDiag.err.length < 8) gpuDiag.err.push('gpu-internal:' + msg);
      try {
        if (typeof GPUValidationError !== 'undefined') {
          return new GPUValidationError('[GPUInternalError] ' + msg);
        }
      } catch {}
      return null;
    };
    if (typeof GPUDevice.prototype.popErrorScope === 'function') {
      const origPop = GPUDevice.prototype.popErrorScope;
      GPUDevice.prototype.popErrorScope = function() {
        return origPop.apply(this, arguments).then(coerceGpuErr);
      };
    }
    const uncapDesc = Object.getOwnPropertyDescriptor(GPUDevice.prototype, 'onuncapturederror');
    if (uncapDesc && uncapDesc.configurable && uncapDesc.set) {
      Object.defineProperty(GPUDevice.prototype, 'onuncapturederror', {
        configurable: true,
        enumerable: uncapDesc.enumerable,
        get: uncapDesc.get,
        set(fn) {
          if (typeof fn !== 'function') return uncapDesc.set.call(this, fn);
          return uncapDesc.set.call(this, function(ev) {
            try {
              const raw = ev && ev.error;
              const coerced = coerceGpuErr(raw);
              if (coerced !== raw) {
                if (!coerced) return;
                if (typeof GPUUncapturedErrorEvent !== 'undefined') {
                  return fn.call(this, new GPUUncapturedErrorEvent('uncapturederror', { error: coerced }));
                }
              }
            } catch {}
            return fn.call(this, ev);
          });
        },
      });
    }
  }
} catch {}

function gpuDiagSummary() {
  const c = document.getElementById('canvas');
  const cvs = c ? `${c.width}x${c.height}(css:${c.clientWidth}x${c.clientHeight})` : 'none';
  const errStr = gpuDiag.err.length ? gpuDiag.err.slice(-3).join(' | ') : 'none';
  return `[gpu-diag] gpu=${!!navigator.gpu} ctx=[${gpuDiag.ctx.join(',')}] cvs=${cvs} acq=${gpuDiag.acq} sub=${gpuDiag.sub} tex=${gpuDiag.tex} cfg=(${gpuDiag.cfg}) err=${errStr}`;
}

const LOG_MAX_LINES = 1500;
const logBuffer = [];
let logPaused = false;
let logPendingFlush = [];
const logBarEl = document.getElementById('log-bar');
const logPauseBtn = document.getElementById('logPauseBtn');

function hasLogSelection() {
  try {
    const sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString()) return false;
    return logEl.contains(sel.anchorNode) || logEl.contains(sel.focusNode);
  } catch { return false; }
}

function appendLogDom(lines) {
  if (!lines.length) return;
  const atBottom = (logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight) < 48;
  const frag = document.createDocumentFragment();
  for (const line of lines) frag.appendChild(document.createTextNode(line + '\n'));
  logEl.appendChild(frag);
  while (logEl.childNodes.length > 800) logEl.removeChild(logEl.firstChild);
  if (atBottom && !logPaused) logEl.scrollTop = logEl.scrollHeight;
}

function flushLogPending() {
  if (!logPendingFlush.length) return;
  const batch = logPendingFlush;
  logPendingFlush = [];
  appendLogDom(batch);
}

function logLine(s) {
  const line = String(s ?? '');
  try { if (crashGuardian) crashGuardian.inspectLogLine(line); } catch {}
  if (/\[wasm-gpu\]|Sunrise renderer|WebGPU|device lost|FAILED|panic/i.test(line)) {
    if (gpuDiag.lines.length < 20) gpuDiag.lines.push(line.trim());
  }
  logBuffer.push(line);
  if (logBuffer.length > LOG_MAX_LINES) logBuffer.splice(0, logBuffer.length - LOG_MAX_LINES);
  if (logPaused || hasLogSelection()) {
    logPendingFlush.push(line);
    if (logPendingFlush.length > 600) logPendingFlush.splice(0, logPendingFlush.length - 600);
    return;
  }
  if (logPendingFlush.length) flushLogPending();
  appendLogDom([line]);
}

function setLogOpen(open) {
  logEl.style.display = open ? 'block' : 'none';
  if (logBarEl) logBarEl.style.display = open ? 'flex' : 'none';
  if (open) {
    flushLogPending();
    appendLogDom([gpuDiagSummary()]);
    if (gpuDiag.lines.length) appendLogDom(['[gpu-boot-lines]', ...gpuDiag.lines]);
    if (!logPaused) logEl.scrollTop = logEl.scrollHeight;
  }
}

async function copyTextReliable(text, btn) {
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch {}
  }
  if (btn) {
    const old = btn.textContent;
    btn.textContent = ok ? '✓ 已复制' : '复制失败';
    setTimeout(() => { btn.textContent = old; }, 1600);
  }
}

function buildLogDump(maxLines) {
  const slice = maxLines ? logBuffer.slice(-maxLines) : logBuffer;
  const memTxt = document.getElementById('memTag')?.textContent || '--';
  const fpsTxt = document.getElementById('fpsTag')?.textContent || '--';
  return [
    `=== Quartz Sunrise 26.3 Web 运行日志 (${new Date().toISOString()}) ===`,
    `状态: ${fpsTxt} | 内存: ${memTxt}`,
    gpuDiagSummary(),
    `--- 日志 (${slice.length}/${logBuffer.length} 行) ---`,
    ...slice,
  ].join('\n');
}

document.getElementById('logBtn')?.addEventListener('click', () => {
  setLogOpen(logEl.style.display !== 'block');
});
document.getElementById('logCloseBtn')?.addEventListener('click', () => setLogOpen(false));
document.getElementById('logCopyTailBtn')?.addEventListener('click', (e) => {
  copyTextReliable(buildLogDump(80), e.currentTarget);
});
document.getElementById('logCopyAllBtn')?.addEventListener('click', (e) => {
  copyTextReliable(buildLogDump(0), e.currentTarget);
});
logPauseBtn?.addEventListener('click', () => {
  logPaused = !logPaused;
  logPauseBtn.setAttribute('aria-pressed', String(logPaused));
  logPauseBtn.classList.toggle('toggled', logPaused);
  logPauseBtn.textContent = logPaused ? '▶ 继续滚动' : '⏸ 暂停滚动';
  if (!logPaused) {
    flushLogPending();
    logEl.scrollTop = logEl.scrollHeight;
  }
});
document.getElementById('logExportBtn')?.addEventListener('click', () => {
  const blob = new Blob([buildLogDump(0)], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sunrise-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

class ExitSignal extends Error {
  constructor(code) { super(`进程退出，代码 ${code}`); this.code = code; }
}

// ---------------------------------------------------------------- 内存与导入
// 链接参数固定 initial-memory=4294901760（65535 页 = 4GB-64KB，SR_R18G：让 wasm-ld 的 __heap_end 指到 4GB 边界，dlmalloc 捐赠 chunk 吃满 3.9GB——initial=max 4GB 预留下 grow 必败，堆上限曾因此缩到 480MB 触发资产装载必 OOM）与 max 4 GiB；共享内存导入须精确匹配。
// 注意：必须在页面 cross-origin isolated 之后才能创建共享内存（Pages 上由
// sw.js 注入隔离头 + cacheWorker() 刷新页面保证），因此延迟到 boot() 内创建。
let memory = null;
let memoryMaxPages = 32768;

// 从已解压的 .wasm 字节码 Import Section (id=2) 读取模块实际声明的共享内存页范围
// (minPages, maxPages)，确保后续动态分配严格满足 modMin <= initial <= maximum <= modMax。
function parseWasmMemoryLimits(bytes) {
  try {
    let off = 8;
    const readUleb = () => {
      let res = 0, shift = 0;
      while (off < bytes.length) {
        const b = bytes[off++];
        res |= (b & 0x7f) << shift;
        if (!(b & 0x80)) return res >>> 0;
        shift += 7;
      }
      return res >>> 0;
    };
    while (off < bytes.length) {
      const sid = bytes[off++];
      const size = readUleb();
      const end = off + size;
      if (sid === 2) {
        const count = readUleb();
        for (let i = 0; i < count && off < end; i++) {
          const ml = readUleb(); off += ml;
          const nl = readUleb(); off += nl;
          const kind = bytes[off++];
          if (kind === 0x02) {
            const flags = bytes[off++];
            const minP = readUleb();
            const maxP = (flags & 1) ? readUleb() : 65536;
            return { minPages: minP, maxPages: maxP };
          } else if (kind === 0x00) {
            readUleb();
          } else if (kind === 0x01) {
            off += 1;
            const f = bytes[off++]; readUleb(); if (f & 1) readUleb();
          } else if (kind === 0x03) {
            off += 2;
          } else if (kind === 0x04) {
            off += 1; readUleb();
          }
        }
        break;
      }
      off = end;
    }
  } catch (e) {
    console.warn('[壳] 解析 WASM 内存声明失败，使用保守默认:', e);
  }
  return { minPages: 8193, maxPages: 65536 };
}

// 动态自适应创建共享内存：
// 结合 WASM 模块实际声明的 [modMinPages, modMaxPages]、用户在高级设置中选择的上限、
// 设备类型（Safari / 触屏 / navigator.deviceMemory）生成渐进式档位链：
//   - 低配/Safari 默认从 512MB 起步，运行中按需 memory.grow 动态扩容至 2048MB；
//   - 桌面浏览器默认从 1024MB 起步，最高按需动态扩容至 4096MB；
//   - 若加载旧版固定 2048MB 引擎，自动收敛至精确页数无缝兼容。
function createSharedMemory(modMinPages = 8193, modMaxPages = 65536) {
  const isSafari = /Safari/i.test(navigator.userAgent) && !/Chrome|Chromium|Edg|CriOS|FxiOS/i.test(navigator.userAgent);
  const devMemGb = Number(navigator.deviceMemory) || 0;
  let pref = 'auto';
  try { pref = localStorage.getItem('sr_wasm_mem_mode') || 'auto'; } catch {}

  const clampPair = (initMb, maxMb) => {
    let maxP = Math.round((maxMb * 1048576) / 65536);
    let initP = Math.round((initMb * 1048576) / 65536);
    maxP = Math.max(modMinPages, Math.min(modMaxPages, maxP));
    initP = Math.max(modMinPages, Math.min(maxP, initP));
    return [initP, maxP];
  };

  const rawTargets = [];
  const prefMb = Number(pref);
  if (Number.isFinite(prefMb) && prefMb >= 512) {
    const initMb = prefMb >= 3072 ? 1024 : (prefMb >= 2048 ? 768 : 512);
    rawTargets.push([initMb, prefMb]);
  }
  if (IS_TOUCH || isSafari || (devMemGb > 0 && devMemGb <= 4)) {
    rawTargets.push([256, 2048], [256, 1536], [256, 1024], [256, 768], [256, 512]);
  } else {
    rawTargets.push([1024, 4096], [768, 3072], [512, 2048], [256, 1536], [256, 1024]);
  }

  const seen = new Set();
  const attempts = [];
  for (const [iMb, mMb] of rawTargets) {
    const pair = clampPair(iMb, mMb);
    const key = pair[0] + ':' + pair[1];
    if (!seen.has(key)) {
      seen.add(key);
      attempts.push(pair);
    }
  }
  const exactFloor = [modMinPages, modMinPages];
  if (!seen.has(exactFloor[0] + ':' + exactFloor[1])) attempts.push(exactFloor);

  const failures = [];
  for (let i = 0; i < attempts.length; i++) {
    const [initial, maximum] = attempts[i];
    try {
      const m = new WebAssembly.Memory({ initial, maximum, shared: true });
      memoryMaxPages = maximum;
      const initMb = ((initial * 65536) / 1048576) | 0;
      const maxMb = ((maximum * 65536) / 1048576) | 0;
      const msg = `[壳] 动态共享内存就绪：初始 ${initMb} MB / 上限 ${maxMb} MB（模式=${pref}，模块范围 ${((modMinPages * 65536) / 1048576) | 0}-${((modMaxPages * 65536) / 1048576) | 0} MB${i === 0 ? '' : '，已自动降级'}）`;
      console.log(msg);
      logLine(msg + '\n');
      return m;
    } catch (e) {
      const msg = String((e && e.message) || e);
      failures.push(`initial=${initial}/max=${maximum}: ${msg}`);
      console.warn(`[壳] 共享内存创建失败（initial=${initial} max=${maximum}）：${msg}` + (i + 1 < attempts.length ? '，尝试更小配置…' : ''));
      logLine(`[壳] 共享内存创建失败（initial=${initial} max=${maximum}）：${msg}\n`);
    }
  }
  const joined = failures.join(' | ');
  const nonIso = /cross|isolat|SharedArrayBuffer|COOP|COEP/i.test(joined);
  const analysis = nonIso
    ? '[分析] 页面未处于跨源隔离上下文（共享内存在非隔离页面被禁用）。请强制刷新页面；若反复出现，请清除本站数据（或换 Chrome）后重开。'
    : '[分析] 设备可用内存不足（所有动态档位均被拒绝）。请在「高级设置 → WASM 内存分配」选择 1024 MB 或关闭其他标签页后重试。';
  throw new Error(`无法创建共享内存\n[逐次失败] ${joined}\n${analysis}`);
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: false });

const workers = [];
// SR_R21C: worker/coordinator 的 URL 戳从 main.js 自身 ?v=6eee34e7134a1ef0 派生（index.html
// 引用 main.js?v=576784c1b9fa9ec2<全局戳>）——部署换全局戳即同步刷新，杜绝硬编码旧戳被
// Fastly 600s 缓存钉死（r20c/r21 探针曾因此跑旧 worker.js）。
const SELF_STAMP = (import.meta.url.match(/[?&]v=([0-9a-f]{16})/) || ['', ''])[1];
const workerUrl = new URL('./worker.js' + (SELF_STAMP ? `?v=${SELF_STAMP}` : ''), import.meta.url).href;
// 线程生成控制块：worker 内的嵌套 spawn（资源加载的并行步骤）经消息请求页面
// 创建 Worker，请求方在共享控制块上原子等待应答。布局：tid*2=请求位，tid*2+1=应答位。
// SharedArrayBuffer 只在跨源隔离页面可用，故在 boot() 内（共享内存创建成功后）再建。
// SR_WASM_PATCH：应答延迟到新 Worker 完成模块实例化/TLS/栈引导之后——初始化失败
// 应答 -1（请求方拿到 refusal，Rust 侧回收槽位并 inline 回退），而不是让 worker
// 静默死掉、槽位永远停在 RUNNING、所有 join 方无限等待。
let spawnCtrl = null;
const spawnPending = new Set();   // 等待初始化应答的 tid
const spawnWorkers = new Map();   // tid -> 为该请求创建的 Worker（超时可终止）
// 嵌套 spawn 仲裁器（coordinator.js）：补丁版 std 的主线程 futex/join 是自旋，
// 引擎加载收尾（join_world_rest 轮询+join）期间页面事件循环完全阻塞，spawn
// 请求发往页面会饿死。协调器不跑 wasm、永不被引擎阻塞；创建失败则退回页面
// 仲裁（旧行为）。
let spawnCoordinator = null;
const directRetries = new Map();  // tid -> 已补建次数（页面直建 Worker 初始化失败时重试预算）

function ackSpawn(tid, value) {
  const c = new Int32Array(spawnCtrl);
  if (!(tid >= 1) || tid * 2 + 1 >= c.length) return;
  Atomics.store(c, tid * 2 + 1, value);
  Atomics.notify(c, tid * 2 + 1); // 唤醒阻塞等待的请求方
}

function onSpawnRequest(tid) {
  const c = new Int32Array(spawnCtrl);
  if (!(tid >= 1) || tid * 2 + 1 >= c.length) return;
  spawnPending.add(tid);
  try {
    const r = spawnFn(tid); // 页面统一创建 Worker（与主线程直接 spawn 同一入口）
    if (r !== 0) throw new Error(`spawnFn 返回 ${r}`);
  } catch (err) {
    console.warn(`[壳] 嵌套 Worker 创建失败（tid=${tid}）：${err && err.message}`);
    spawnPending.delete(tid);
    spawnWorkers.delete(tid);
    ackSpawn(tid, -1);
  }
}

function onSpawnInitOk(tid) {
  if (!spawnPending.delete(tid)) return; // 迟到/重复应答：忽略
  spawnWorkers.delete(tid);
  ackSpawn(tid, 1);
}

function onSpawnInitFail(tid, message, w) {
  if (spawnPending.delete(tid)) {
    // 嵌套 spawn：请求方还在等应答 —— refusal + 引擎 inline 回退（不重试，
    // 否则迟到的线程体会在已回收的槽位上跑，双线程一槽）。
    spawnWorkers.delete(tid);
    console.warn(`[壳] 嵌套 Worker w${tid} 初始化失败：${message}`);
    ackSpawn(tid, -1);
    return;
  }
  // 页面直建（主线程直接 spawn）的 worker 初始化失败：引擎已把线程记为运行
  // 中，join 它的主线程在无任何超时地自旋 —— 不补救就是永久挂死（黑屏卡死）。
  // sr_tls_alloc_for 按 tid 取槽（纯函数，重复调用返回同一块），补建安全。
  const n = directRetries.get(tid) || 0;
  if (n >= 1) {
    logLine(`[壳] w${tid} 补建后仍初始化失败：${message}（引擎可能在 join 死线程，若卡死请回报此日志）`);
    return;
  }
  directRetries.set(tid, n + 1);
  console.warn(`[壳] w${tid} 初始化失败：${message} —— 补建一次（引擎不会重发直接 spawn 请求）`);
  logLine(`[壳] w${tid} 初始化失败：${message} —— 补建一次`);
  try { if (w) w.terminate(); } catch { /* 已退出 */ }
  spawnFn(tid);
}

function onSpawnCancel(tid) {
  // 请求方等待超时已走 inline 回退：终止迟到的 Worker，避免它在已回收的槽位上运行
  const w = spawnWorkers.get(tid);
  if (w) {
    spawnWorkers.delete(tid);
    spawnPending.delete(tid);
    try { w.terminate(); } catch { /* 已退出 */ }
  }
}

function makeSpawn(module) {
  return (tid) => {
    console.log(`[壳] +worker w${tid}`, (new Error().stack || '').split('\n').slice(1, 5).join(' <- '));
    if (spawnCoordinator) {
      try {
        spawnCoordinator.postMessage({ type: 'main-spawn', tid });
        return 0;
      } catch (e) {
        console.warn(`[壳] 协调器代建 w${tid} 失败，回退主线程直建：`, e);
      }
    }
    try {
      const ch = new MessageChannel(); // 该 worker 的嵌套 spawn 请求 → 协调器
      const w = new Worker(workerUrl, { type: 'module', name: `sunrise-w${tid}` });
      const transfers = [ch.port1];
      let netPort = null;
      if (netSab && netWorker) {
        const nch = new MessageChannel();
        netPort = nch.port1;
        transfers.push(nch.port1);
        try { netWorker.postMessage({ type: 'add-port', port: nch.port2 }, [nch.port2]); } catch {}
      }
      w.postMessage({ tid, module, memory, ctrl: spawnCtrl, spawnPort: ch.port1, netSab, netPort, modBundle: wasmModManager.getWorkerBundle() }, transfers);
      if (spawnCoordinator) {
        try { spawnCoordinator.postMessage({ type: 'wire', port: ch.port2 }, [ch.port2]); }
        catch { try { ch.port2.close(); } catch { /* 已关 */ } }
      }
      if (spawnPending.has(tid)) spawnWorkers.set(tid, w);
      w.onmessage = (e) => {
        const d = e.data;
        if (!d || typeof d !== 'object') return;
        if (d.type === 'log') logLine(d.text);
        else if (d.type === 'spawn-req') onSpawnRequest(d.tid);
        else if (d.type === 'spawn-init-ok') onSpawnInitOk(d.tid);
        else if (d.type === 'spawn-init-fail') onSpawnInitFail(d.tid, d.message, w);
        else if (d.type === 'spawn-cancel') onSpawnCancel(d.tid);
        else if (d.type === 'worker-crash') {
          logLine(`[壳][错误] worker w${d.tid} 运行崩溃：${d.message || 'trap'}\n${d.stack || ''}`);
          getCrashGuardian().reportFatal(new Error(`worker w${d.tid} 崩溃：${d.message || 'WASM trap'}`));
        }
        else if (d.type === 'worker-exit') {
          // SR_WASM_PATCH：worker abort/exit 不再无声——进程带着锁死亡会让其余
          // 线程全部冻结（第十五轮 rest 卡死机制）。打日志 + 失败横幅提示重启。
          const why = d.code === 134 ? '内存耗尽或 abort' : `code=${d.code}`;
          console.error(`[壳] worker w${d.tid} 进程退出（${why}）——其余线程可能冻结，提示重启`);
          logLine(`[壳][错误] worker w${d.tid} 进程退出（${why}）。这会带走它持有的锁，游戏无法继续；点“重试”重新启动。\n`);
          showRetry(new Error(`worker w${d.tid} 异常退出（${why}）`));
        }
      };
      w.onerror = (e) => logLine(`[worker ${tid} 错误] ${e.message}`);
      workers.push(w);
      return 0;
    } catch (err) {
      // Worker 创建失败必须以 refusal 告知引擎（wasm 导入里抛异常 = wasm trap，
      // 会炸掉游戏），让请求方 inline 回退。
      console.warn(`[壳] +worker w${tid} 创建失败：${err && err.message}`);
      logLine(`[壳] +worker w${tid} 创建失败：${err && err.message}`);
      return -1;
    }
  };
}

function hostWrite(fd, ptr, len) {
  // SAB 视图不能直接 decode —— 拷贝一份（panic 输出路径也会走到这里）。
  // 个别引擎路径会向 stdout 写大二进制（如资源转储）：截断，保日志可用。
  const raw = new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice();
  let s = dec.decode(raw);
  if (len > 4096) s = `${s.slice(0, 200)}…（二进制/超长写入已截断：${len} 字节 fd=${fd}）`;
  if (fd === 1) console.log(s.trimEnd()); else console.warn(s.trimEnd());
  // [w0] = 页面主线程实例（tid 0）；worker 里的输出由 worker.js 打 [wN]，
  // 两类标签不重叠，日志里的线程归属一目了然。
  logLine(`[w0] ${s}`);
  return len;
}

setSrContext({
  memory,
  write: hostWrite,
  exit: (code) => { throw new ExitSignal(code); },
  spawn: null, // 实例化后由 makeSpawn 注入（需要 module 引用）
});

// ---------------------------------------------------------------- 播种工具
function writeScratch(g, bytes) {
  const ptr = g.sr_seed_alloc(bytes.length);
  new Uint8Array(memory.buffer).set(bytes, ptr >>> 0);
  return ptr;
}

function seedStr(g, s) {
  const b = enc.encode(s);
  const p = writeScratch(g, b);
  return { p, n: b.length };
}

// boot 内容版本戳（= fetchBootTar URL 的 ?v=6eee34e7134a1ef0）。boot 更新（字形页/资产/清单变更）时它变化。
const BOOT_STAMP = '30795bf33db00bcf';

const ASSET_CACHE_NAME = 'horizon-assets-v1';

// 6 组已实测支持 HTTP/2 + CORS + CORP: cross-origin 的国内可达 CDN 节点
const CDN_HOSTS = [
  { name: 'OnMicrosoft', base: 'https://jsd.onmicrosoft.cn/gh' },
  { name: 'Quantil',     base: 'https://quantil.jsdelivr.net/gh' },
  { name: 'Fastly',      base: 'https://fastly.jsdelivr.net/gh' },
  { name: 'Gcore',       base: 'https://gcore.jsdelivr.net/gh' },
  { name: 'TestingCF',   base: 'https://testingcf.jsdelivr.net/gh' },
  { name: 'jsDelivr',    base: 'https://cdn.jsdelivr.net/gh' },
];
const GH_REPO_SLUG = 'Gsjsjzhznsz/quartz-sunrise-26-3-web';

let _rankedCdnPromise = null;
// 启动期并行 HEAD 竞速测速：2.5s 内自动按延迟排序所有健康 CDN 节点
function rankCdnHosts(probePath = `gh-pages/boot.tar.gz`) {
  if (_rankedCdnPromise) return _rankedCdnPromise;
  _rankedCdnPromise = (async () => {
    const results = await Promise.all(CDN_HOSTS.map(async (h) => {
      const url = `${h.base}/${GH_REPO_SLUG}@${probePath}`;
      const t0 = performance.now();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 2500);
      try {
        const r = await fetch(url, { method: 'HEAD', mode: 'cors', cache: 'no-store', signal: ac.signal });
        clearTimeout(timer);
        if (r.ok) return { ...h, rtt: Math.round(performance.now() - t0) };
      } catch {
        clearTimeout(timer);
      }
      return null;
    }));
    const ok = results.filter(Boolean).sort((a, b) => a.rtt - b.rtt);
    if (ok.length > 0) {
      logLine(`[壳·CDN] 测速完成：${ok.length}/${CDN_HOSTS.length} 节点可用，最快 ${ok.slice(0, 3).map(x => `${x.name}(${x.rtt}ms)`).join(' / ')}\n`);
      return ok;
    }
    return CDN_HOSTS.map((h) => ({ ...h, rtt: 9999 }));
  })();
  return _rankedCdnPromise;
}

function isLowMemDevice() {
  const isSafari = /Safari/i.test(navigator.userAgent) && !/Chrome|Chromium|Edg|CriOS|FxiOS/i.test(navigator.userAgent);
  const devMemGb = Number(navigator.deviceMemory) || 0;
  let pref = 'auto';
  try { pref = localStorage.getItem('sr_wasm_mem_mode') || 'auto'; } catch {}
  const prefMb = Number(pref);
  return IS_TOUCH || isSafari || (devMemGb > 0 && devMemGb <= 4) || (Number.isFinite(prefMb) && prefMb > 0 && prefMb <= 1024);
}

// 持久化缓存 + 国内 CDN 镜像自动回退 + 实时进度流
async function fetchAssetFast(relPath, versionStamp, { cdnUrls = [], label = '资源', onProgress = null } = {}) {
  const localUrl = new URL(`${relPath}?v=${versionStamp}`, import.meta.url).href;
  const isRemoteHost = location.hostname.endsWith('github.io');

  // 1) 优先命中 Cache API（按 ?v= 内容哈希精确匹配，二次打开 0 字节秒开）
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(ASSET_CACHE_NAME);
      const hit = await cache.match(localUrl);
      if (hit && hit.ok) {
        logLine(`[壳] ${label}命中本地缓存（0 B 网络下载）\n`);
        return { resp: hit, source: 'cache', localUrl };
      }
    } catch { /* 隐私模式等忽略 */ }
  }

  // 2) 线上环境优先尝试国内可达 CDN 镜像（超时或超限自动无缝回退 GitHub Pages 直连）
  let resp = null;
  let source = 'origin';
  const tryFetch = async (url, timeoutMs, opts = {}) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(url, { ...opts, signal: ac.signal });
      clearTimeout(timer);
      return r;
    } catch (e) {
      clearTimeout(timer);
      throw e;
    }
  };

  if (isRemoteHost && cdnUrls.length > 0) {
    for (const cdnUrl of cdnUrls) {
      try {
        const r = await tryFetch(cdnUrl, 7000, { mode: 'cors', cache: 'force-cache' });
        const cl = Number(r.headers.get('content-length') || 0);
        if (r.ok && (cl === 0 || cl > 1024)) {
          resp = r;
          source = 'cdn';
          logLine(`[壳] ${label}已接入 CDN 镜像加速\n`);
          break;
        }
      } catch { /* 回退下一源 */ }
    }
  }

  if (!resp) {
    resp = await fetch(localUrl, { cache: 'force-cache' });
    source = 'origin';
  }
  if (!resp.ok) return { resp, source, localUrl };

  // 异步写入持久化缓存并清理同路径旧版本，不阻塞主启动流
  if (typeof caches !== 'undefined') {
    try {
      const cloneForCache = resp.clone();
      const targetPath = new URL(localUrl).pathname;
      caches.open(ASSET_CACHE_NAME).then(async (cache) => {
        await cache.put(localUrl, cloneForCache);
        for (const req of await cache.keys()) {
          const u = new URL(req.url);
          if (u.pathname === targetPath && u.href !== localUrl) {
            await cache.delete(req);
          }
        }
      }).catch(() => {});
    } catch { /* 忽略配额限制 */ }
  }

  // 挂载实时下载进度（不增加内存拷贝）
  if (resp.body && typeof onProgress === 'function') {
    const total = Number(resp.headers.get('content-length') || 0);
    const t0 = performance.now();
    let loaded = 0;
    let lastTick = 0;
    const meter = new TransformStream({
      transform(chunk, controller) {
        loaded += chunk.byteLength;
        const now = performance.now();
        if (now - lastTick >= 180 || (total > 0 && loaded >= total)) {
          lastTick = now;
          const dt = Math.max(0.05, (now - t0) / 1000);
          onProgress({ loaded, total, mbps: (loaded / 1048576) / dt, source });
        }
        controller.enqueue(chunk);
      },
    });
    const tracked = new Response(resp.body.pipeThrough(meter), {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
    return { resp: tracked, source, localUrl };
  }

  return { resp, source, localUrl };
}

async function fetchBootTar() {
  try {
    const ranked = location.hostname.endsWith('github.io') ? await rankCdnHosts() : [];
    const cdnUrls = ranked.map((h) => `${h.base}/${GH_REPO_SLUG}@gh-pages/boot.tar.gz`);
    const { resp, source } = await fetchAssetFast('./boot.tar.gz', BOOT_STAMP, {
      cdnUrls,
      label: '基础资源包',
      onProgress: ({ loaded, total, mbps, source: src }) => {
        const tag = src === 'cdn' ? 'CDN' : '直连';
        const mb = (loaded / 1048576).toFixed(1);
        const tot = total > 0 ? `/${(total / 1048576).toFixed(1)}` : '';
        const pct = total > 0 ? Math.min(44, 24 + Math.round((loaded / total) * 20)) : 30;
        setProgress(pct, `下载基础资源（${tag} ${mb}${tot} MB · ${mbps.toFixed(1)} MB/s）…`);
      },
    });
    if (!resp || !resp.ok) return null;
    if (source === 'cache') setProgress(34, '基础资源已从本地缓存读取，解压中…');
    // 流式解压：不再先缓存整份 20MB 压缩包再 Blob 拷贝，降低峰值内存
    if (resp.body && typeof DecompressionStream !== 'undefined') {
      const buf = await new Response(resp.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      return new Uint8Array(buf);
    }
    const gz = new Uint8Array(await resp.arrayBuffer());
    const ds = new DecompressionStream('gzip');
    const buf = await new Response(new Blob([gz]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(buf);
  } catch (e) {
    console.warn('boot.tar.gz 获取失败（可能不存在，继续空 VFS 启动）', e);
    return null;
  }
}

const _openIdbConns = new Set();
function trackIdb(db) {
  _openIdbConns.add(db);
  db.onversionchange = () => { try { db.close(); } catch {} _openIdbConns.delete(db); };
  db.onclose = () => { _openIdbConns.delete(db); };
  return db;
}

let _cachedSaveDb = null;
function openIdb() {
  if (_cachedSaveDb) return Promise.resolve(_cachedSaveDb);
  return new Promise((resolve, reject) => {
    const rq = indexedDB.open('sunrise-web', 1);
    rq.onupgradeneeded = () => {
      if (!rq.result.objectStoreNames.contains('saves')) rq.result.createObjectStore('saves');
    };
    rq.onsuccess = () => {
      const db = trackIdb(rq.result);
      const prevClose = db.onclose;
      db.onclose = () => { _cachedSaveDb = null; if (prevClose) prevClose(); };
      _cachedSaveDb = db;
      resolve(db);
    };
    rq.onerror = () => reject(rq.error);
  });
}

async function loadSaveFromIdb() {
  try {
    const db = await openIdb();
    return await new Promise((resolve) => {
      const tx = db.transaction('saves', 'readonly');
      const rq = tx.objectStore('saves').get('vfs');
      rq.onsuccess = () => resolve(rq.result || null);
      rq.onerror = () => resolve(null);
    });
  } catch { return null; }
}

function ensureNonSharedBytes(bytes) {
  if (!bytes) return new Uint8Array(0);
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // SharedArrayBuffer 无法被 IndexedDB 结构化克隆（会直接抛 DataCloneError），必须拷贝到普通 ArrayBuffer
  if (typeof SharedArrayBuffer !== 'undefined' && u8.buffer instanceof SharedArrayBuffer) {
    const copy = new Uint8Array(u8.byteLength);
    copy.set(u8);
    return copy;
  }
  return u8;
}

async function saveToIdb(bytes) {
  if (globalThis.__SR_WIPING) return;
  const safeBytes = ensureNonSharedBytes(bytes);
  const db = await openIdb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('saves', 'readwrite');
    tx.objectStore('saves').put(safeBytes, 'vfs');
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 写入错误'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止（可能配额不足）'));
  });
}

// 解析 sr_vfs_dump（SRVD v1）为文件清单，恢复时逐文件 seed 回放。
function detectSrvdHeader(bytes, dv, total) {
  // 兼容两种 SRVD v1 头：标准 16 字节（含 4B count）与 12 字节（旧版 sr_vfs_dump 漏写 4B count）
  // 判定依据：首条记录的 [kind(0/1)][plen(1..4096)][path[0]==='/'] 出现在偏移 12 还是 16。
  const isEntryAt = (off) => {
    if (off + 6 > total) return false;
    const k = bytes[off];
    if (k !== 0 && k !== 1) return false;
    const plen = dv.getUint32(off + 1, true);
    return plen >= 1 && plen <= 4096 && off + 5 + plen <= total && bytes[off + 5] === 0x2f;
  };
  if (isEntryAt(16)) return { start: 16, count: dv.getUint32(12, true) };
  if (isEntryAt(12)) return { start: 12, count: 0x7fffffff };
  return { start: 16, count: total >= 16 ? dv.getUint32(12, true) : 0 };
}

function parseDump(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const total = Math.min(dv.getUint32(0, true), bytes.byteLength);
  const hdr = detectSrvdHeader(bytes, dv, total);
  let o = hdr.start;
  const count = hdr.count;
  const files = [];
  for (let i = 0; i < count && o + 14 <= total; i++) {
    const kind = bytes[o]; o += 1;
    const plen = dv.getUint32(o, true); o += 4;
    const path = dec.decode(bytes.subarray(o, o + plen)); o += plen;
    o += 8; // mtime
    o += 1; // writable
    let data = null;
    if (kind === 0) {
      const dlen = dv.getUint32(o, true); o += 4;
      data = bytes.slice(o, o + dlen); o += dlen;
    }
    files.push({ path, data });
  }
  // 自动清理旧版 sr_vfs_seed_file 遗留的「与文件同路径的假目录条目」，
  // 防止恢复时先种假目录导致新版 sr_vfs_seed_file 返回 -1 丢弃存档/配置。
  const filePaths = new Set();
  for (const f of files) { if (f.data !== null) filePaths.add(f.path); }
  const dedup = new Map();
  for (const f of files) {
    if (f.data === null && filePaths.has(f.path)) continue;
    dedup.set(f.path, f);
  }
  return Array.from(dedup.values());
}

// ---------------------------------------------------------------- SR 文件库
// 商店/本地导入装进引擎虚拟文件系统的持久层：
//   IndexedDB "sunrise-web-files" 每条路径存 { bytes, mtime } —— boot() 恢复
//   存档后用 sr_vfs_seed_file 逐条种回（种子函数自带建父目录，幂等可重入）。
//   另一份 SRVD 全量转储（"sunrise-web"/saves）是引擎自己写的，卸载/删除时
//   在 JS 侧做外科手术把它里的对应条目去掉，否则删除后重启会被转储又带回来。
// 引擎路径（对过源码）：cwd=/tmp/sunrise →
//   资源包 /tmp/sunrise/resourcepacks/<名字>.zip（或同目录下的文件夹包）
//   内容模组 /tmp/sunrise/sunrise-mods/<id>.smod + 启用列表
//   /tmp/sunrise/sunrise-mods.txt（mod.<id>:true）
const FILES_DB = 'sunrise-web-files';
const FILES_STORE = 'files';
const GAME_DIR = '/tmp/sunrise/';
const PACKS_DIR = '/tmp/sunrise/resourcepacks/';
const SHADERS_DIR = '/tmp/sunrise/shaderpacks/';
const MODS_DIR = '/tmp/sunrise/sunrise-mods/';
const MODS_LIST = '/tmp/sunrise/sunrise-mods.txt';
const BUILTIN_MOD_IDS = new Set(['advplus', 'appleskin', 'armorhud', 'auto_fishing', 'autologin', 'badwithernocookie', 'bebpm', 'better_inventory', 'betterdays', 'betterpingdisplay', 'betterthanmending', 'botania', 'bridgingmod', 'chatty', 'chunksmith_bridge', 'cloudglass', 'clumps', 'clutter', 'convenientnametags', 'cropsloverain', 'cutthrough', 'deepbore_quarry', 'disenchanting_table', 'enchantmentdescriptions', 'factory_blocks', 'fallingleaves', 'invisibleframes', 'ironchest', 'jei', 'letmeafk', 'locator_heads', 'mcaccel', 'mcwdoors', 'mcwfences', 'mcwpaths', 'morechathistory', 'motion_blur', 'overflowingbars', 'owo', 'pickupnotifier', 'playeranimator', 'preferredgamerules', 'respectmytrims', 'rightclickharvest', 'safespawn', 'securecrops', 'shulker_tooltip', 'smwyg', 'sootychimneys', 'statsplus', 'sunny_ultimine', 'sunnyf3', 'sunnymods', 'sunrise_inventory', 'sunrise_tweaks', 'sunrise_video_plus', 'supercam']);
async function detectArchiveModId(bytes, path = '') {
  try {
    const entries = await readZipEntries(bytes);
    const mf = entries.find((e) => e.name === 'sunrise-mod.toml' || e.name === 'horizon-mod.toml');
    if (mf) {
      const parsed = readTomlId(dec.decode(mf.data));
      if (parsed) return parsed.trim().toLowerCase();
    }
  } catch {}
  const base = String(path).split('/').pop().replace(/\.(?:hmod|smod)$/i, '');
  return base.replace(/[-_](?:v?\d+(?:\.\d+)*.*)$/i, '').trim().toLowerCase();
}
const OPTIONS_FILE = '/tmp/sunrise/options.txt';
const GRAPHICS_FILE = '/tmp/sunrise/sunrise-graphics.txt';
const EXTRAS_FILE = '/tmp/sunrise/sunrise-extras.txt';

function filesDb() {
  return new Promise((resolve, reject) => {
    const rq = indexedDB.open(FILES_DB, 1);
    rq.onupgradeneeded = () => {
      if (!rq.result.objectStoreNames.contains(FILES_STORE)) rq.result.createObjectStore(FILES_STORE);
    };
    rq.onsuccess = () => resolve(trackIdb(rq.result));
    rq.onerror = () => reject(rq.error);
  });
}
function filesTx(db, mode) { return db.transaction(FILES_STORE, mode).objectStore(FILES_STORE); }
function reqAsPromise(rq) {
  return new Promise((resolve, reject) => {
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => reject(rq.error);
  });
}
async function saveDump(bytes) {
  if (globalThis.__SR_WIPING) return;
  try {
    await saveToIdb(bytes);
  } catch (e) {
    console.warn('[壳] 转储写回失败', e);
    throw e;
  }
}
// SRVD v1:[u32 总长]["SRVD"][u32 版本][u32 条数]{ [u8 类][u32 路径长][路径]
// [u64 mtime][u8 可写][文件: u32 长度+字节] }（对过 pal_vfs.rs sr_vfs_dump）。
function parseDumpToFiles(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const total = Math.min(dv.getUint32(0, true), bytes.byteLength);
  const hdr = detectSrvdHeader(bytes, dv, total);
  let o = hdr.start;
  const count = hdr.count;
  const files = [];
  for (let i = 0; i < count && o + 14 <= total; i++) {
    const kind = bytes[o]; o += 1;
    const plen = dv.getUint32(o, true); o += 4;
    const path = dec.decode(bytes.subarray(o, o + plen)); o += plen;
    const mtime = Number(dv.getBigUint64(o, true)); o += 8;
    o += 1;
    let data = null;
    if (kind === 0) {
      const dlen = dv.getUint32(o, true); o += 4;
      data = bytes.slice(o, o + dlen); o += dlen;
    }
    files.push({ path, data, mtime });
  }
  const filePaths = new Set();
  for (const f of files) { if (f.data !== null) filePaths.add(f.path); }
  const dedup = new Map();
  for (const f of files) {
    if (f.data === null && filePaths.has(f.path)) continue;
    dedup.set(f.path, f);
  }
  return Array.from(dedup.values());
}
function buildDump(files) {
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const enc2 = new TextEncoder();
  let size = 16;
  for (const f of files) {
    const pb = enc2.encode(f.path);
    size += 1 + 4 + pb.length + 8 + 1 + (f.data ? 4 + f.data.length : 0);
  }
  const out = new Uint8Array(size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, size, true);
  out.set(enc2.encode('SRVD'), 4);
  dv.setUint32(8, 1, true);
  dv.setUint32(12, files.length, true);
  let o = 16;
  for (const f of files) {
    out[o] = f.data ? 0 : 1; o += 1;
    const pb = enc2.encode(f.path);
    dv.setUint32(o, pb.length, true); o += 4;
    out.set(pb, o); o += pb.length;
    dv.setBigUint64(o, BigInt(f.mtime || Date.now()), true); o += 8;
    out[o] = 1; o += 1;
    if (f.data) {
      dv.setUint32(o, f.data.length, true); o += 4;
      out.set(f.data, o); o += f.data.length;
    }
  }
  return out;
}
async function dumpAddFile(path, bytes) {
  const dump = await loadSaveFromIdb();
  const files = dump && dump.byteLength > 16 ? parseDumpToFiles(dump) : [];
  const rest = files.filter((f) => f.path !== path);
  rest.push({ path, data: bytes.slice(), mtime: Date.now() });
  await saveDump(buildDump(rest));
}
async function dumpRemovePaths(prefixes) {
  const dump = await loadSaveFromIdb();
  if (!dump || dump.byteLength <= 16) return;
  const files = parseDumpToFiles(dump);
  const hit = (p) => prefixes.some((pre) => p === pre || p.startsWith(pre));
  const rest = files.filter((f) => !hit(f.path));
  if (rest.length !== files.length) await saveDump(buildDump(rest));
}
async function seedStoredFiles(g, savedModsBytes = null, dedupState = null) {
  try {
    const db = await filesDb();
    const keys = await reqAsPromise(filesTx(db, 'readonly').getAllKeys());
    const seenIds = dedupState ? dedupState.seenIds : new Set();
    const autoEnableIds = dedupState ? dedupState.autoEnableIds : new Set();
    let seeded = 0, safeSkipped = 0, dupSkipped = 0;
    let modsListSeeded = false;
    // 先处理 Wire v2 模组包，再处理普通模组包，最后处理 MODS_LIST，以便 autoEnableIds 能合并进 sunrise-mods.txt
    const orderedKeys = [...keys].sort((a, b) => {
      const sa = String(a), sb = String(b);
      if (sa === MODS_LIST) return 1;
      if (sb === MODS_LIST) return -1;
      const wa = /wirev2\.smod$/i.test(sa) ? 0 : 1;
      const wb = /wirev2\.smod$/i.test(sb) ? 0 : 1;
      return wa - wb;
    });
    for (const k of orderedKeys) {
      const ks = String(k);
      if (SR_SAFE_MODE && (ks.includes('/sunrise-mods/') || ks.includes('/shaderpacks/') || ks === MODS_LIST || /\.(?:hmod|smod)$/i.test(ks))) {
        safeSkipped++;
        continue;
      }
      const rec = await reqAsPromise(filesTx(db, 'readonly').get(k));
      if (!rec || !rec.bytes) continue;
      let bytes = rec.bytes;
      if (ks.includes('/sunrise-mods/') && /\.(?:hmod|smod)$/i.test(ks)) {
        const modId = await detectArchiveModId(bytes, ks);
        if (modId && BUILTIN_MOD_IDS.has(modId)) {
          autoEnableIds.add(modId);
          dupSkipped++;
          logLine(`[壳] 外置模组 "${modId}" 与内置 AOT 模组重名，已跳过重复包并自动启用内置版`);
          continue;
        }
        if (modId && seenIds.has(modId)) {
          dupSkipped++;
          logLine(`[壳] 检测到重复外置模组 "${modId}"（${ks.split('/').pop()}），已跳过`);
          continue;
        }
        if (modId) seenIds.add(modId);
        const sanitized = await sanitizeModArchiveForEngine(bytes);
        if (sanitized) {
          bytes = sanitized;
          try { await srFilesInstall(ks, sanitized); } catch {}
          logLine(`[壳] 已自动清理外置模组 "${modId || ks.split('/').pop()}" 的 [native] 清单段以启用 Wire v2 桥接`);
        }
      }
      if (ks === MODS_LIST) {
        modsListSeeded = true;
        if ((savedModsBytes && savedModsBytes.byteLength) || autoEnableIds.size > 0) {
          const td = new TextDecoder();
          const map = new Map();
          for (const line of td.decode(bytes).split('\n')) {
            const l = line.trim();
            const i = l.indexOf(':');
            if (i > 0) map.set(l.slice(0, i), l.slice(i + 1));
          }
          if (savedModsBytes && savedModsBytes.byteLength) {
            for (const line of td.decode(savedModsBytes).split('\n')) {
              const l = line.trim();
              const i = l.indexOf(':');
              if (i > 0) map.set(l.slice(0, i), l.slice(i + 1));
            }
          }
          for (const id of seenIds) { if (!map.has('mod.' + id)) map.set('mod.' + id, 'true'); }
          for (const id of autoEnableIds) map.set('mod.' + id, 'true');
          const merged = Array.from(map.entries()).map(([kk, vv]) => `${kk}:${vv}`).join('\n') + '\n';
          bytes = new TextEncoder().encode(merged);
        }
      }
      const p = seedStr(g, ks);
      const d = writeScratch(g, bytes);
      g.sr_vfs_seed_file(p.p, p.n, d, bytes.length);
      g.sr_seed_free(d, bytes.length);
      g.sr_seed_free(p.p, p.n);
      seeded++;
    }
    if (!SR_SAFE_MODE && !modsListSeeded && (autoEnableIds.size > 0 || seenIds.size > 0)) {
      const td = new TextDecoder();
      const map = new Map();
      if (savedModsBytes && savedModsBytes.byteLength) {
        for (const line of td.decode(savedModsBytes).split('\n')) {
          const l = line.trim();
          const i = l.indexOf(':');
          if (i > 0) map.set(l.slice(0, i), l.slice(i + 1));
        }
      }
      for (const id of seenIds) { if (!map.has('mod.' + id)) map.set('mod.' + id, 'true'); }
      for (const id of autoEnableIds) map.set('mod.' + id, 'true');
      const merged = Array.from(map.entries()).map(([kk, vv]) => `${kk}:${vv}`).join('\n') + '\n';
      const bytes = new TextEncoder().encode(merged);
      const p = seedStr(g, MODS_LIST);
      const d = writeScratch(g, bytes);
      g.sr_vfs_seed_file(p.p, p.n, d, bytes.length);
      g.sr_seed_free(d, bytes.length);
      g.sr_seed_free(p.p, p.n);
      seeded++;
    }
    if (seeded) logLine(`[壳] 已装内容回种 ${seeded} 个文件（资源包/模组）`);
    if (safeSkipped) logLine(`[壳] 🛡️ 安全模式已跳过 ${safeSkipped} 个第三方模组/光影回种文件`);
    if (dupSkipped) logLine(`[壳] 已自动去重 ${dupSkipped} 个与内置/已装模组冲突的包`);
  } catch (e) { console.warn('[壳] 已装内容回种失败', e); }
}

// 商店/本地导入共用的文件安装口（挂到 globalThis，market.js / 引擎桩共用）。
function srFilesInstall(path, bytes) {
  path = String(path);
  return (async () => {
    // 先种进正在跑的虚拟文件系统（引擎每秒轮询 resourcepacks/，资源包装完
    // 在游戏 设置 → 资源包 里立即可见；模组启动时扫描，需重启生效）。
    if (wasmExports) {
      try {
        const p = seedStr(wasmExports, path);
        const d = writeScratch(wasmExports, bytes);
        wasmExports.sr_vfs_seed_file(p.p, p.n, d, bytes.length);
        wasmExports.sr_seed_free(d, bytes.length);
        wasmExports.sr_seed_free(p.p, p.n);
      } catch (e) { console.warn('[壳] 运行中种入失败（重启后生效）', e); }
    }
    // 再落库 + 转储补写（转储是引擎重启时的第一来源，不补写会被旧转储盖回）。
    const db = await filesDb();
    await reqAsPromise(filesTx(db, 'readwrite').put({ bytes: bytes.slice(), mtime: Date.now() }, path));
    await dumpAddFile(path, bytes);
    if (wasmExports) { try { await persistSave(wasmExports); } catch { /* 转储已在 dumpAddFile 里 */ } }
  })();
}
async function srFilesRemove(path) {
  const db = await filesDb();
  await reqAsPromise(filesTx(db, 'readwrite').delete(String(path)));
  await dumpRemovePaths([String(path)]);
}
// 文件夹包（tar 解出来的整棵树）卸载：按前缀清库 + 清转储。
async function srFilesRemovePrefix(prefix) {
  const db = await filesDb();
  const keys = await reqAsPromise(filesTx(db, 'readonly').getAllKeys());
  const tx = db.transaction(FILES_STORE, 'readwrite');
  const st = tx.objectStore(FILES_STORE);
  let n = 0;
  keys.forEach((k) => { const s = String(k); if (s === prefix || s.startsWith(prefix)) { st.delete(s); n++; } });
  await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
  await dumpRemovePaths([String(prefix)]);
  return n;
}
async function srFilesList(dir) {
  const db = await filesDb();
  const keys = await reqAsPromise(filesTx(db, 'readonly').getAllKeys());
  const pre = String(dir);
  return keys.map(String).filter((k) => k === pre.slice(0, -1) || k.startsWith(pre))
    .map((k) => k.startsWith(pre) ? k.slice(pre.length) : '').filter(Boolean);
}
async function srFilesRead(path) {
  const db = await filesDb();
  const rec = await reqAsPromise(filesTx(db, 'readonly').get(String(path)));
  return rec && rec.bytes ? rec.bytes : null;
}
// 模组启用列表（mod.<id>:true，与桌面启动器同款）：读-改-写。
async function writeModEnable(modid) {
  const cur = await srFilesRead(MODS_LIST);
  const text = cur ? new TextDecoder().decode(cur) : '';
  const key = `mod.${modid}`;
  const keep = text.split('\n').map((l) => l.trim()).filter((l) => l && l.split(':')[0] !== key);
  keep.push(`${key}:true`);
  const bytes = new TextEncoder().encode(keep.join('\n') + '\n');
  await srFilesInstall(MODS_LIST, bytes);
}
// 内容模组卸载时把启用行一并去掉。
async function writeModDisable(modid) {
  const cur = await srFilesRead(MODS_LIST);
  if (!cur) return;
  const key = `mod.${modid}`;
  const keep = new TextDecoder().decode(cur).split('\n')
    .map((l) => l.replace(/\r$/, '')).filter((l) => l && l.split(':')[0] !== key);
  await srFilesInstall(MODS_LIST, new TextEncoder().encode(keep.join('\n') + (keep.length ? '\n' : '')));
}
async function writeModState(modid, enabled) {
  const cur = await srFilesRead(MODS_LIST);
  const text = cur ? new TextDecoder().decode(cur) : '';
  const key = `mod.${modid}`;
  const keep = text.split('\n').map((l) => l.trim()).filter((l) => l && l.split(':')[0] !== key);
  keep.push(`${key}:${enabled ? 'true' : 'false'}`);
  await srFilesInstall(MODS_LIST, new TextEncoder().encode(keep.join('\n') + '\n'));
}
globalThis.SRFiles = {
  install: srFilesInstall,
  remove: srFilesRemove,
  removePrefix: srFilesRemovePrefix,
  list: srFilesList,
  read: srFilesRead,
  enable: writeModEnable,
  disable: writeModDisable,
  setModEnabled: writeModState,
  importFile: importLocalFile,
  retagHmodToSmod,
  readZipEntries,
  readTomlId,
  dirs: {
    game: GAME_DIR,
    packs: PACKS_DIR,
    shaders: SHADERS_DIR,
    mods: MODS_DIR,
    modsList: MODS_LIST,
    options: OPTIONS_FILE,
    graphics: GRAPHICS_FILE,
    extras: EXTRAS_FILE,
  },
};

async function loadDynamicWasmMods() {
  try {
    wasmModManager.setLogger((m) => logLine(m));
    const listBytes = await srFilesRead(MODS_LIST).catch(() => null);
    const enabledMap = new Map();
    if (listBytes) {
      const txt = new TextDecoder().decode(listBytes);
      for (const line of txt.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim().toLowerCase();
          if (k.startsWith('mod.')) enabledMap.set(k.slice(4), v !== 'false' && v !== '0' && v !== 'off');
        }
      }
    }
    const names = (await srFilesList(MODS_DIR).catch(() => [])).sort((a, b) => {
      const wa = /wirev2\.smod$/i.test(String(a)) ? 0 : 1;
      const wb = /wirev2\.smod$/i.test(String(b)) ? 0 : 1;
      return wa - wb;
    });
    const archives = [];
    const seenIds = new Set();
    for (const name of names) {
      if (!name || name.includes('/') || !/\.(hmod|smod)$/i.test(name)) continue;
      const bytes = await srFilesRead(MODS_DIR + name).catch(() => null);
      if (!bytes) continue;
      const id = (await detectArchiveModId(bytes, name)) || name.replace(/\.(hmod|smod)$/i, '').toLowerCase();
      if (BUILTIN_MOD_IDS.has(id) || seenIds.has(id)) {
        logLine(`[wasm-mods] 跳过重复/内置模组动态链接：${id}（${name}）`);
        continue;
      }
      seenIds.add(id);
      const enabled = enabledMap.has(id) ? enabledMap.get(id) : true;
      archives.push({ name, bytes, enabled });
    }
    const res = await wasmModManager.loadFromArchives(archives);
    if (spawnCoordinator) {
      try {
        spawnCoordinator.postMessage({ type: 'update-mod-bundle', modBundle: wasmModManager.getWorkerBundle() });
      } catch (e) {
        logLine('[wasm-mods] 同步 modBundle 到协调器失败：' + (e && e.message || e));
      }
    }
    return res;
  } catch (e) {
    logLine('[wasm-mods] 动态加载流程异常：' + (e && e.message || e));
    return { loaded: [], failed: [] };
  }
}
window.SRLinkWasmMods = loadDynamicWasmMods;


// ---------------------------------------------------------------- 本地导入
// .zip → resourcepacks；.smod → sunrise-mods + 启用列表；.hmod → 清单改名
// （horizon-mod.toml → sunrise-mod.toml，两者同为 zip）重打包成 .smod 装；
// .tar/.tar.gz → 解包成 resourcepacks/ 下的文件夹包（pack.mcmeta 在根）。
function crc32(bytes) {
  if (!crc32.t) {
    crc32.t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      crc32.t[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crc32.t[(crc ^ bytes[i]) & 0xFF];
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function inflateRaw(bytes) {
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
}
function deflateRaw(bytes) {
  try {
    return new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()
      .then((ab) => new Uint8Array(ab)).catch(() => null);
  } catch { return Promise.resolve(null); }
}
function buildZip(entries) {
  const enc3 = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  let seq = Promise.resolve();
  entries.forEach((e) => {
    seq = seq.then(() => deflateRaw(e.data).then((comp) => {
      const useComp = comp && comp.length < e.data.length;
      const data = useComp ? comp : e.data;
      const method = useComp ? 8 : 0;
      const crc = crc32(e.data);
      const nameB = enc3.encode(e.name);
      const lh = new Uint8Array(30 + nameB.length);
      const dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(8, method, true);
      dv.setUint32(14, crc, true);
      dv.setUint32(18, data.length, true);
      dv.setUint32(22, e.data.length, true);
      dv.setUint16(26, nameB.length, true);
      lh.set(nameB, 30);
      parts.push(lh, data);
      central.push({ nameB, method, crc, csize: data.length, usize: e.data.length, off: offset });
      offset += lh.length + data.length;
    }));
  });
  return seq.then(() => {
    const cdStart = offset;
    let cdSize = 0;
    central.forEach((c) => {
      const ch = new Uint8Array(46 + c.nameB.length);
      const dv = new DataView(ch.buffer);
      dv.setUint32(0, 0x02014b50, true);
      dv.setUint16(4, 20, true); dv.setUint16(6, 20, true);
      dv.setUint16(10, c.method, true);
      dv.setUint32(16, c.crc, true);
      dv.setUint32(20, c.csize, true);
      dv.setUint32(24, c.usize, true);
      dv.setUint16(28, c.nameB.length, true);
      dv.setUint32(42, c.off, true);
      ch.set(c.nameB, 46);
      parts.push(ch);
      cdSize += ch.length;
    });
    const eocd = new Uint8Array(22);
    const dv2 = new DataView(eocd.buffer);
    dv2.setUint32(0, 0x06054b50, true);
    dv2.setUint16(8, central.length, true);
    dv2.setUint16(10, central.length, true);
    dv2.setUint32(12, cdSize, true);
    dv2.setUint32(16, cdStart, true);
    parts.push(eocd);
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    parts.forEach((p) => { out.set(p, at); at += p.length; });
    return out;
  });
}
// 读 zip 条目（本地头顺序遍历，只收 deflate/store 两种方法）。
async function readZipEntries(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');
  const count = dv.getUint16(eocd + 10, true);
  let ptr = dv.getUint32(eocd + 16, true);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (ptr + 46 > bytes.length || dv.getUint32(ptr, true) !== 0x02014b50) break;
    const method = dv.getUint16(ptr + 10, true);
    const csize = dv.getUint32(ptr + 20, true);
    const nlen = dv.getUint16(ptr + 28, true);
    const elen = dv.getUint16(ptr + 30, true);
    const clen = dv.getUint16(ptr + 32, true);
    const lho = dv.getUint32(ptr + 42, true);
    const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nlen));
    ptr += 46 + nlen + elen + clen;
    if (name.endsWith('/')) continue;
    if (lho + 30 > bytes.length || dv.getUint32(lho, true) !== 0x04034b50) continue;
    // 本地文件头:26-27=文件名长度,28-29=扩展字段长度(与中央目录不同,无注释字段)
    const dataStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const raw = bytes.subarray(dataStart, dataStart + csize);
    let data;
    if (method === 0) data = raw.slice();
    else if (method === 8) data = new Uint8Array(await inflateRaw(raw));
    else continue;
    out.push({ name, data });
  }
  return out;
}
// .hmod（清单 horizon-mod.toml）→ .smod（清单 sunrise-mod.toml）：解包改名重建。
async function retagHmodToSmod(bytes) {
  const entries = await readZipEntries(bytes);
  const hasOld = entries.some((e) => e.name === 'horizon-mod.toml');
  if (!hasOld) return null; // 已是 sunrise 清单或非模组包，原样装
  const rebuilt = [];
  for (const e of entries) {
    if (e.name === 'horizon-mod.toml') rebuilt.push({ name: 'sunrise-mod.toml', data: e.data });
    else rebuilt.push(e);
  }
  return buildZip(rebuilt);
}
function stripNativeFromManifestToml(tomlText) {
  const lines = String(tomlText || '').split(/\r?\n/);
  const out = [];
  let skippingSection = false;
  let changed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const sec = /^\[\[?\s*([^\]\s]+)\s*\]\]?$/.exec(trimmed);
    if (sec) {
      const name = sec[1].toLowerCase();
      if (
        name === 'native' || name.startsWith('native.') ||
        name === 'runtime' || name.startsWith('runtime.') ||
        name === 'internals' || name.startsWith('internals.')
      ) {
        skippingSection = true;
        changed = true;
        continue;
      }
      skippingSection = false;
      out.push(line);
      continue;
    }
    if (skippingSection) {
      changed = true;
      continue;
    }
    if (/^(?:builtin|internals)\s*=/.test(trimmed)) {
      changed = true;
      continue;
    }
    out.push(line);
  }
  return changed ? out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n' : null;
}
async function sanitizeModArchiveForEngine(bytes) {
  try {
    const entries = await readZipEntries(bytes);
    if (!entries || !entries.length) return null;
    let needsRewrite = false;
    const dec2 = new TextDecoder();
    const enc2 = new TextEncoder();
    const rebuilt = [];
    for (const e of entries) {
      if (e.name === 'sunrise-mod.toml' || e.name === 'horizon-mod.toml') {
        const raw = dec2.decode(e.data);
        const cleaned = stripNativeFromManifestToml(raw);
        if (e.name === 'horizon-mod.toml' || cleaned !== null) needsRewrite = true;
        rebuilt.push({
          name: 'sunrise-mod.toml',
          data: cleaned !== null ? enc2.encode(cleaned) : e.data,
        });
      } else {
        rebuilt.push(e);
      }
    }
    if (!needsRewrite) return null;
    return await buildZip(rebuilt);
  } catch {
    return null;
  }
}
function readTomlId(tomlText) {
  const m = /^[ \t]*id[ \t]*=[ \t]*["']([^"']+)["']/m.exec(tomlText);
  return m ? m[1] : '';
}
// ustar/gnu tar 解析：512 字节头，支持 GNU 长名（typeflag L）与 pax 长路径。
function parseTar(bytes) {
  const entries = [];
  let off = 0, pendingLong = null;
  while (off + 512 <= bytes.length) {
    const hdr = bytes.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;
    const name = dec.decode(hdr.subarray(0, 100)).replace(/\0.*$/, '');
    const size = parseInt(dec.decode(hdr.subarray(124, 136)).replace(/\0.*$/, '').trim() || '0', 8) || 0;
    const type = String.fromCharCode(hdr[156] || 48);
    off += 512;
    const data = bytes.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type === 'L') { pendingLong = dec.decode(data).replace(/\0+$/, ''); continue; }
    if (type === 'x' || type === 'g') { // pax 头：摘出 path 覆写
      const text = dec.decode(data);
      const m = /\d+ path=([^\n]+)/.exec(text);
      if (m) pendingLong = m[1];
      continue;
    }
    if (type !== '0' && type !== '\0' && type !== '5') { pendingLong = null; continue; }
    const path = (pendingLong || name).replace(/^\.\//, '').replace(/^\/+/, '');
    pendingLong = null;
    if (!path || path.endsWith('/')) continue;
    entries.push({ path, data: data.slice(), isDir: type === '5' });
  }
  return entries;
}
function tarRootOf(paths) {
  const first = paths[0] || '';
  const seg = first.split('/')[0];
  return seg && paths.every((p) => p.split('/')[0] === seg) ? seg : '';
}
/** 壳层菜单“资源包导入”与 SREngine.seedFiles 的落地：按扩展名分流。 */
async function importLocalFile(file, targetKind) {
  const name = String(file.name || '').split('/').pop();
  const buf = new Uint8Array(await file.arrayBuffer());
  const lower = name.toLowerCase();
  if (/\.zip$/.test(lower)) {
    if (targetKind === 'shaderpacks') {
      await srFilesInstall(SHADERS_DIR + name, buf);
      return `光影包 ${name}`;
    }
    await srFilesInstall(PACKS_DIR + name, buf);
    return `资源包 ${name}`;
  }
  if (/\.smod$/.test(lower)) {
    const modid = await detectArchiveModId(buf, name);
    const stem = name.replace(/\.smod$/i, '');
    if (modid && BUILTIN_MOD_IDS.has(modid)) {
      await writeModEnable(modid);
      return `模组 ${modid}（引擎已内置 AOT 版，已自动启用，无需重复安装）`;
    }
    await srFilesInstall(MODS_DIR + stem + '.smod', buf);
    if (modid) await writeModEnable(modid);
    return `模组 ${stem}.smod${modid ? `（${modid}，已启用）` : ''}`;
  }
  if (/\.hmod$/.test(lower)) {
    const modid = await detectArchiveModId(buf, name);
    const stem = name.replace(/\.hmod$/i, '');
    if (modid && BUILTIN_MOD_IDS.has(modid)) {
      await writeModEnable(modid);
      return `模组 ${modid}（引擎已内置 AOT 版，已自动启用，无需重复安装）`;
    }
    await srFilesInstall(MODS_DIR + stem + '.hmod', buf);
    if (modid) await writeModEnable(modid);
    return `模组 ${stem}.hmod${modid ? `（${modid}，已启用）` : ''}`;
  }
  if (/\.(tar|tar\.gz|tgz)$/.test(lower)) {
    let tarBytes = buf;
    if (!/\.tar$/.test(lower)) {
      tarBytes = new Uint8Array(await new Response(
        new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    }
    const entries = parseTar(tarBytes);
    if (!entries.length) throw new Error('tar 里没有文件');
    const inner = tarRootOf(entries.map((e) => e.path));
    const rootName = inner || name.replace(/\.(tar|tar\.gz|tgz)$/i, '');
    const prefix = PACKS_DIR + rootName + '/';
    let n = 0;
    for (const e of entries) {
      const rel = inner ? e.path.slice(inner.length + 1) : e.path;
      if (!rel) continue;
      await srFilesInstall(prefix + rel, e.data);
      n++;
    }
    return `资源包文件夹 ${rootName}/（${n} 个文件）`;
  }
  throw new Error('不认识的格式（支持 .zip / .smod / .hmod / .tar.gz）');
}

// ---------------------------------------------------------------- 触屏 HUD
function initHud(canvas) {
  hud.style.display = 'block';
  document.getElementById('topbar').style.display = 'flex';
  try { canvas.focus({ preventScroll: true }); } catch { try { canvas.focus(); } catch { /* 无所谓 */ } }
  // 画布 CSS 尺寸钉到实际可视区：引擎建窗时按参数把内联 style 写成固定像素
  // （window_size 默认 1280×720，winit Canvas::create 直接 set_canvas_size），
  // 压过样式表 100%——这就是“分辨率不会自适应”的根源。这里用 !important
  // 持续压回可视区大小，随时响应工具栏收展/旋转/全屏；画布上的
  // ResizeObserver（winit）随之把新尺寸报给引擎重建渲染表面，位图由
  // wgpu 在 configure 时对齐，不在壳层里插手（抢写会与表面配置打架）。
  const vv = window.visualViewport;
  const fitCanvas = () => {
    const w = Math.round(vv ? vv.width : window.innerWidth);
    const h = Math.round(vv ? vv.height : window.innerHeight);
    if (w > 0 && h > 0) {
      canvas.style.setProperty('width', `${w}px`, 'important');
      canvas.style.setProperty('height', `${h}px`, 'important');
    }
  };
  fitCanvas();
  if (vv) vv.addEventListener('resize', fitCanvas);
  window.addEventListener('resize', fitCanvas);
  window.addEventListener('orientationchange', fitCanvas);
  document.addEventListener('fullscreenchange', fitCanvas);
  setInterval(fitCanvas, 600);
  let frames = 0, last = performance.now(), lastSub = (gpuDiag && gpuDiag.sub) || 0;
  const tick = () => {
    frames++;
    if (crashGuardian) crashGuardian.recordFrame(gpuDiag ? gpuDiag.sub : 0);
    const now = performance.now();
    if (now - last >= 1000) {
      const curSub = (gpuDiag && gpuDiag.sub) || 0;
      const gFps = curSub - lastSub;
      lastSub = curSub;
      const idg = window.__SRInputDiag;
      fpsTag.textContent = `${frames} FPS | G:${gFps}` + (idg ? ` | I:${idg.down}/${idg.up}(${idg.dp})@${idg.ox},${idg.oy}` : '');
      frames = 0; last = now;
      const curMb = (memory.buffer.byteLength / 1048576) | 0;
      const maxMb = ((memoryMaxPages * 65536) / 1048576) | 0;
      memTag.textContent = curMb === maxMb ? `${curMb} MB` : `${curMb}/${maxMb} MB`;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- 启动流程
// 引擎导出提升到模块作用域：定时存档回调也要访问。
let wasmExports = null;
let spawnFn = () => -1;
const progressCallbacks = new Set();

async function boot() {
  getCrashGuardian();
  try {
    let gfxBackend = 'auto';
    try { gfxBackend = localStorage.getItem('sr_gfx_backend') || 'auto'; } catch {}
    if (gfxBackend === 'webgl2') {
      try {
        Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true });
      } catch {}
      logLine('[壳] 渲染后端：强制 WebGL2（WGPU_BACKEND=gl，已屏蔽 WebGPU）\n');
    } else if (gfxBackend === 'webgpu') {
      logLine('[壳] 渲染后端：强制 WebGPU（WGPU_BACKEND=webgpu）\n');
    } else {
      logLine(`[壳] 渲染后端：自动（${navigator.gpu ? 'WebGPU 可用' : 'WebGL2 回退'}）\n`);
    }
    const LOW_MEM = isLowMemDevice();
    if (LOW_MEM) logLine('[壳] 小内存优化档位已启用（流式编译 + 精简线程栈池 + 降低图集显存预算）\n');
    // 桌面大内存设备并行预拉取 boot.tar.gz，缩短冷启动总耗时；小内存设备按顺序加载以压低峰值内存
    const prefetchedBootTar = LOW_MEM ? null : fetchBootTar();
    setProgress(8, '加载 WASM 引擎…');
    const WASM_GZ_HASH = '66e9e03c3ec74eaf';
    const WASM_CDN_TAG = 'wasm-66e9e03c3ec74eaf-p6';
    const WASM_PARTS = [
      { path: './out/sunrise_client_bg.wasm.gz.part0', hash: '499582a758518e78', size: 4026325 },
      { path: './out/sunrise_client_bg.wasm.gz.part1', hash: 'b0def4934e319e0c', size: 4026325 },
      { path: './out/sunrise_client_bg.wasm.gz.part2', hash: '58ab732355c2dede', size: 4026325 },
      { path: './out/sunrise_client_bg.wasm.gz.part3', hash: 'f3c26111dc94eeb6', size: 4026325 },
      { path: './out/sunrise_client_bg.wasm.gz.part4', hash: 'd6fbfd1a12bf477f', size: 4026325 },
      { path: './out/sunrise_client_bg.wasm.gz.part5', hash: '55070e245366a828', size: 4026323 }
    ];
    // 6×4MB 真·多线程并发分片下载器：
    // 1) 并行 HEAD 测速选出最快的 6 个 CDN 节点，将分片轮询分配到 Top-3 不同 CDN 域名并发拉取；
    // 2) 桌面 6 并发 / 小内存 3 并发；任一分片超时或失败只重试该 4MB 分片并切下一 CDN/直连；
    // 3) 每片独立写入 Cache API（支持断点续传 + 二次秒开），下完一片立刻按序喂入流式编译并释放缓冲。
    async function fetchWasmGzStream(label = 'WASM 引擎', forceDirect = false) {
      const isRemote = location.hostname.endsWith('github.io');
      if (!forceDirect && isRemote && typeof ReadableStream !== 'undefined' && WASM_PARTS.length > 1) {
        try {
          const ranked = await rankCdnHosts();
          const totalSize = WASM_PARTS.reduce((a, b) => a + b.size, 0);
          const concurrency = LOW_MEM ? 3 : Math.min(6, WASM_PARTS.length);
          const t0 = performance.now();
          let lastTick = 0;
          const partLoaded = new Array(WASM_PARTS.length).fill(0);
          const readyBufs = new Array(WASM_PARTS.length).fill(null);
          const waiters = new Map();
          let fatalErr = null;
          let cacheHits = 0;
          let cdnHits = 0;
          let nextToSchedule = 0;

          const reportProg = (srcTag) => {
            const sum = partLoaded.reduce((a, b) => a + b, 0);
            const now = performance.now();
            if (now - lastTick >= 150 || sum >= totalSize) {
              lastTick = now;
              const dt = Math.max(0.05, (now - t0) / 1000);
              const mbps = (sum / 1048576) / dt;
              const pct = Math.min(15, 8 + Math.round((sum / totalSize) * 7));
              setProgress(pct, `多线程下载引擎（${srcTag} ${concurrency}路 · ${(sum / 1048576).toFixed(1)}/${(totalSize / 1048576).toFixed(1)} MB · ${mbps.toFixed(1)} MB/s）…`);
            }
          };

          const downloadOnePart = async (idx) => {
            const part = WASM_PARTS[idx];
            const rel = part.path.replace(/^\.\//, '');
            const localUrl = new URL(`${part.path}?v=${part.hash}`, import.meta.url).href;
            // 优先命中单分片 Cache API（断点续传 / 二次秒开）
            if (typeof caches !== 'undefined') {
              try {
                const cache = await caches.open(ASSET_CACHE_NAME);
                const hit = await cache.match(localUrl);
                if (hit && hit.ok) {
                  const buf = new Uint8Array(await hit.arrayBuffer());
                  if (buf.byteLength === part.size) {
                    partLoaded[idx] = buf.byteLength;
                    cacheHits++;
                    reportProg('缓存');
                    return buf;
                  }
                }
              } catch {}
            }
            // 按 Top-3 CDN 轮询起始节点，多域名并发突破单节点限速
            const topCount = Math.max(1, Math.min(3, ranked.length));
            const startOff = idx % topCount;
            const orderedCdns = [
              ...ranked.slice(startOff),
              ...ranked.slice(0, startOff),
            ];
            const candidates = [
              ...orderedCdns.map((h) => ({ url: `${h.base}/${GH_REPO_SLUG}@${WASM_CDN_TAG}/${rel}`, name: h.name, isCdn: true })),
              { url: localUrl, name: '直连', isCdn: false },
            ];
            let lastErr = null;
            for (const cand of candidates) {
              const ac = new AbortController();
              const timer = setTimeout(() => ac.abort(), cand.isCdn ? 12000 : 45000);
              try {
                const r = await fetch(cand.url, { mode: cand.isCdn ? 'cors' : 'same-origin', cache: cand.isCdn ? 'force-cache' : 'default', signal: ac.signal });
                if (!r.ok) { clearTimeout(timer); continue; }
                let buf;
                if (r.body) {
                  const reader = r.body.getReader();
                  const chunks = [];
                  let got = 0;
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    chunks.push(value);
                    got += value.byteLength;
                    partLoaded[idx] = got;
                    reportProg(cand.isCdn ? '多CDN' : '直连');
                  }
                  clearTimeout(timer);
                  buf = new Uint8Array(got);
                  let off = 0;
                  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
                } else {
                  buf = new Uint8Array(await r.arrayBuffer());
                  clearTimeout(timer);
                  partLoaded[idx] = buf.byteLength;
                  reportProg(cand.isCdn ? '多CDN' : '直连');
                }
                if (buf.byteLength !== part.size) {
                  lastErr = new Error(`分片 ${idx} 长度不符: ${buf.byteLength} != ${part.size}`);
                  partLoaded[idx] = 0;
                  continue;
                }
                if (cand.isCdn) cdnHits++;
                // 异步持久化该分片并清理同路径旧版本
                if (typeof caches !== 'undefined') {
                  const targetPath = new URL(localUrl).pathname;
                  caches.open(ASSET_CACHE_NAME).then(async (cache) => {
                    await cache.put(localUrl, new Response(buf.slice(), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }));
                    for (const req of await cache.keys()) {
                      const u = new URL(req.url);
                      if (u.pathname === targetPath && u.href !== localUrl) await cache.delete(req);
                    }
                  }).catch(() => {});
                }
                return buf;
              } catch (e) {
                clearTimeout(timer);
                lastErr = e;
                partLoaded[idx] = 0;
              }
            }
            throw lastErr || new Error(`分片 ${idx} 全部源下载失败`);
          };

          // 启动并发调度 worker（不阻塞流式消费）
          const runWorker = async () => {
            while (nextToSchedule < WASM_PARTS.length && !fatalErr) {
              const idx = nextToSchedule++;
              try {
                const buf = await downloadOnePart(idx);
                readyBufs[idx] = buf;
                const w = waiters.get(idx);
                if (w) { waiters.delete(idx); w.resolve(buf); }
              } catch (e) {
                fatalErr = e;
                for (const [, w] of waiters) w.reject(e);
                waiters.clear();
              }
            }
          };
          for (let k = 0; k < concurrency; k++) runWorker();

          let emitIdx = 0;
          const combined = new ReadableStream({
            async pull(controller) {
              if (emitIdx >= WASM_PARTS.length) {
                if (cacheHits === WASM_PARTS.length) logLine(`[壳] ${label}全部 ${WASM_PARTS.length} 分片命中本地缓存（0 B 网络下载）\n`);
                else logLine(`[壳] ${label} ${WASM_PARTS.length}×4MB ${concurrency}路并发完成（CDN ${cdnHits} 片 / 缓存 ${cacheHits} 片）\n`);
                controller.close();
                return;
              }
              if (fatalErr) { controller.error(fatalErr); return; }
              let buf = readyBufs[emitIdx];
              if (!buf) {
                buf = await new Promise((resolve, reject) => waiters.set(emitIdx, { resolve, reject }));
              }
              readyBufs[emitIdx] = null; // 喂给解压流后立刻释放该分片内存
              emitIdx++;
              controller.enqueue(buf);
            },
          });
          return {
            resp: new Response(combined, { status: 200, headers: { 'Content-Length': String(totalSize) } }),
            source: 'cdn',
          };
        } catch (splitErr) {
          console.warn('[壳] 多线程分片 CDN 拉取失败，回退整包直连:', splitErr);
        }
      }
      return await fetchAssetFast('./out/sunrise_client_bg.wasm.gz', WASM_GZ_HASH, {
        label,
        onProgress: ({ loaded, total, mbps, source }) => {
          const tag = source === 'cdn' ? 'CDN' : '直连';
          const mb = (loaded / 1048576).toFixed(1);
          const tot = total > 0 ? `/${(total / 1048576).toFixed(1)}` : '';
          const pct = total > 0 ? Math.min(15, 8 + Math.round((loaded / total) * 7)) : 10;
          setProgress(pct, `下载引擎（${tag} ${mb}${tot} MB · ${mbps.toFixed(1)} MB/s）…`);
        },
      });
    }
    let wasmFetch = await fetchWasmGzStream('WASM 引擎');
    let wasmResp = wasmFetch.resp;
    let isCompressedGz = true;
    if (!wasmResp || !wasmResp.ok) {
      console.log('[壳] 无 .wasm.gz（HTTP ' + (wasmResp ? wasmResp.status : 0) + '），回退未压缩 .wasm（本地开发模式）');
      wasmResp = await fetch(new URL(`./out/sunrise_client_bg.wasm?v=c5c94dd8ac535870`, import.meta.url).href);
      isCompressedGz = false;
    }
    if (!wasmResp.ok) throw new Error(`WASM 获取失败：HTTP ${wasmResp.status}`);
    if (wasmFetch.source === 'cache') setProgress(12, '引擎已从本地缓存读取，流式编译中…');

    // 流式解压 + WebAssembly.compileStreaming：边解压边编译，避免在 JS 堆同时滞留
    // 压缩包 + 整份 130MB 解压字节码，仅截取头部 256KB 读取内存页上下限声明。
    let module = null;
    let totalBytes = 0;
    let limits = null;
    const canStreamCompile = !!(wasmResp.body && typeof WebAssembly.compileStreaming === 'function' && (!isCompressedGz || typeof DecompressionStream !== 'undefined'));
    if (canStreamCompile) {
      try {
        const HEADER_CAP = 262144;
        const headerChunks = [];
        let headerLen = 0;
        const rawStream = isCompressedGz
          ? wasmResp.body.pipeThrough(new DecompressionStream('gzip'))
          : wasmResp.body;
        const sniff = new TransformStream({
          transform(chunk, controller) {
            totalBytes += chunk.byteLength;
            if (headerLen < HEADER_CAP) {
              const need = Math.min(chunk.byteLength, HEADER_CAP - headerLen);
              headerChunks.push(need === chunk.byteLength ? chunk.slice() : chunk.slice(0, need));
              headerLen += need;
            }
            controller.enqueue(chunk);
          },
        });
        const wasmStreamResp = new Response(rawStream.pipeThrough(sniff), {
          headers: { 'Content-Type': 'application/wasm' },
        });
        module = await WebAssembly.compileStreaming(wasmStreamResp);
        const hdr = new Uint8Array(headerLen);
        let pos = 0;
        for (const c of headerChunks) { hdr.set(c, pos); pos += c.byteLength; }
        limits = parseWasmMemoryLimits(hdr);
        logLine(`[壳] WASM 流式编译完成（${(totalBytes / 1048576).toFixed(1)} MB，零整包缓冲）\n`);
      } catch (streamErr) {
        console.warn('[壳] compileStreaming 不可用，回退单缓冲编译:', streamErr);
        module = null;
        totalBytes = 0;
        // 流已消费，重新从缓存/网络读取一次用于回退编译
        try {
          const retryFetch = await fetchWasmGzStream('WASM 引擎（直连回退）', true);
          wasmResp = retryFetch.resp;
        } catch (directErr) {
          console.warn('[壳] 直连回退失败，尝试无缓存同源拉取:', directErr);
          wasmResp = await fetch(new URL(`./out/sunrise_client_bg.wasm.gz?v=${WASM_GZ_HASH}`, import.meta.url).href, { cache: 'no-store' });
        }
      }
    }
    if (!module) {
      if (isCompressedGz && wasmResp.body && typeof DecompressionStream !== 'undefined') {
        const buf = await new Response(wasmResp.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
        let bytes = new Uint8Array(buf);
        totalBytes = bytes.byteLength;
        limits = parseWasmMemoryLimits(bytes);
        module = await WebAssembly.compile(bytes.buffer);
        bytes = null;
      } else {
        let raw = new Uint8Array(await wasmResp.arrayBuffer());
        const isWasmMagic = raw.byteLength >= 4 && raw[0] === 0x00 && raw[1] === 0x61 && raw[2] === 0x73 && raw[3] === 0x6d;
        let bytes = isWasmMagic ? raw : new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
        raw = null;
        totalBytes = bytes.byteLength;
        limits = parseWasmMemoryLimits(bytes);
        module = await WebAssembly.compile(bytes.buffer);
        bytes = null;
      }
    }
    if (!memory) {
      memory = createSharedMemory(limits.minPages, limits.maxPages);
    }
    setProgress(16, `模块已编译（${(totalBytes / 1048576).toFixed(1)} MB）`);

    // 注入 glue 的 imports 合并钩子（保留兼容旧胶水；新胶水由下方手动合并）
    globalThis.__sunriseImports = () => ({
      sr: { sr_now, sr_epoch, sr_write, sr_exit, sr_thread_spawn: (tid) => spawnFn(tid), sr_wasm_mods_count, sr_wasm_mods_notify_hook, sr_wasm_mods_compute_fov, sr_wasm_mods_has_hook, sr_wasm_mods_call_hook, sr_wasm_mods_hook_reply, sr_tcp_connect, sr_tcp_read, sr_tcp_write, sr_tcp_close, sr_lan_open, sr_lan_accept, sr_lan_close, sr_http_request, sr_http_read_more },
    });

    // 实例化（手动路径，不走 initSync——start 链必须等播种完成后再由我们调用）。
    // wasm-ld 对 --initial-memory 有 +1 页的怪癖：从 LinkError 里解析真实页数并重建内存。
    let instance = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      setSrContext({ memory, write: hostWrite, exit: (c) => { throw new ExitSignal(c); }, spawn: null });
      // glue 形状防御：别名 getImports 可能随 wasm-bindgen 输出波动，回退到本名。
      const getImports = glue.getImports || glue.__wbg_get_imports;
      if (typeof getImports !== 'function') throw new Error('glue 无 getImports/__wbg_get_imports 导出（胶水形状不符）');
      const imports = getImports(memory);
      imports['./sunrise_client_bg.js'].memory = memory; // bindgen 从自身模块导入共享内存
      imports.sr = { sr_now, sr_epoch, sr_write, sr_exit, sr_thread_spawn: (tid) => spawnFn(tid), sr_wasm_mods_count, sr_wasm_mods_notify_hook, sr_wasm_mods_compute_fov, sr_wasm_mods_has_hook, sr_wasm_mods_call_hook, sr_wasm_mods_hook_reply, sr_tcp_connect, sr_tcp_read, sr_tcp_write, sr_tcp_close, sr_lan_open, sr_lan_accept, sr_lan_close, sr_http_request, sr_http_read_more };
      try {
        // 主线程对 >8MB 共享内存禁止同步实例化，必须用异步 instantiate。
        // （传入 Module 时 Promise 直接解析为 Instance。）
        instance = await WebAssembly.instantiate(module, imports);
        break;
      } catch (e) {
        const m = /declared initial of (\d+)/.exec(e && e.message ? e.message : '');
        if (!m || attempt === 2) throw e;
        const pages = Number(m[1]);
        console.log(`[壳] 内存页数需 ${pages}，重建共享内存`);
        memory = new WebAssembly.Memory({ initial: pages, maximum: 65536, shared: true });
      }
    }
    const g = glue.adoptInstance(instance, module);
    wasmModManager.setLogger((m) => logLine(m));
    wasmModManager.attachEngine(g, memory);
    setSrContext({ memory, spawn: (tid) => spawnFn(tid) });
    spawnCtrl = new SharedArrayBuffer(4096); // 供 worker 内嵌套 spawn 的 RPC 应答
    spawnFn = makeSpawn(module);
    // 嵌套 spawn 协调器：专职 Worker 仲裁，页面被引擎自旋阻塞时也能受理。
    // 其日志/事件走 owner 通道回传（self.postMessage → spawnCoordinator.onmessage）。
    try {
      spawnCoordinator = new Worker(new URL('./coordinator.js' + (SELF_STAMP ? `?v=${SELF_STAMP}` : ''), import.meta.url).href, { type: 'module', name: 'sunrise-coordinator' });
      spawnCoordinator.onmessage = (e) => {
        const d = e.data;
        if (d && d.type === 'log') logLine(d.text);
        else if (d && d.type === 'mod-register-trace') {
          if (d.trace) wasmModManager.applyRegisterTrace(d.trace);
        }
        // SR_R23: 楔死看门狗升级——协调器在页面被引擎阻塞/不阻塞时都能观测
        // 相位表与锁镜像；持续冻结时升级为启动失败横幅（单核重试按钮）。
        else if (d && d.type === 'wedge') showRetry(new Error(d.message || '分配器冻结'), true);
        else if (d && d.type === 'stall-warn') getCrashGuardian().showToast('⏳ 检测到引擎加载卡顿', d.message || '后台线程响应变慢', null, true);
        else if (d && d.type === 'worker-exit') {
          const why = d.code === 134 ? '内存耗尽或 abort (code=134)' : `code=${d.code}`;
          logLine(`[壳][错误] worker w${d.tid} 进程退出（${why}）。`);
          getCrashGuardian().reportFatal(new Error(`worker w${d.tid} 异常退出（${why}）`));
        }
        else if (d && d.type === 'worker-crash') {
          logLine(`[壳][错误] worker w${d.tid} 运行崩溃：${d.message || 'WASM trap'}\n${d.stack || ''}`);
          getCrashGuardian().reportFatal(new Error(`worker w${d.tid} 崩溃：${d.message || 'WASM trap'}`));
        }
      };
      spawnCoordinator.onerror = (e) => {
        logLine(`[壳] 协调器错误：${e.message}（嵌套 spawn 将退化为 5s 超时 + inline 回退）`);
      };
      // SR_R18C: 线程相位表地址（wasm 数据导出 sr_tel_table，每 tid 三列
      // u32：相位/FS锁完成数/malloc完成数）。协调器心跳读它——主线程冻结时
      // 「谁在哪」照样可观测。旧 wasm 无导出时保持 0（协调器跳过）。
      // SR_R20: 每 tid 四列（第 4 列 = 在途分配请求字节数）+ 表尾两个全局字
      // （live KiB / 分配失败计数）；telStride=4 与协调器解码一致。
      // SR_R20B: sr_op_table（每 tid 两列 [VFS 操作码, 路径哈希]）——楔死现场
      // 点名卡在哪个文件操作上。
      const telAddr = g.sr_tel_table ? g.sr_tel_table.value : 0;
      const opAddr = g.sr_op_table ? g.sr_op_table.value : 0;
      // SR_R21: sr_canary_ring（堆金丝雀环形账本，4096 条 × 16B
      // [base,size,align|tid,seq]）——协调器心跳每 5s 全环校验金丝雀，
      // free 已停摆（分配器楔死）时照样抓到被写爆的块。
      const canaryAddr = g.sr_canary_ring ? g.sr_canary_ring.value : 0;
      // SR_R21F: sr_lock_log（分配器锁事件环）——楔死时协调器倒放 acquire/
      // release 序列，点名重入者。
      const lockLogAddr = g.sr_lock_log ? g.sr_lock_log.value : 0;
      let coordNetPort = null;
      const coordTransfers = [];
      if (netSab && netWorker) {
        const cnch = new MessageChannel();
        coordNetPort = cnch.port1;
        coordTransfers.push(cnch.port1);
        try { netWorker.postMessage({ type: 'add-port', port: cnch.port2 }, [cnch.port2]); } catch {}
      }
      spawnCoordinator.postMessage({ type: 'init', module, memory, ctrl: spawnCtrl, workerUrl, telAddr, telSlots: 65, telStride: 4, opAddr, canaryAddr, lockLogAddr, netSab, netCtrlPort: coordNetPort, modBundle: wasmModManager.getWorkerBundle() }, coordTransfers);
      window.SRCoordinator = spawnCoordinator;
      wasmModManager.setOnRegisterTrace((trace) => {
        if (spawnCoordinator) {
          try { spawnCoordinator.postMessage({ type: 'mod-register-trace', trace }); } catch {}
        }
      });
    } catch (err) {
      console.warn('[壳] spawn 协调器创建失败，退回页面仲裁（嵌套 spawn 在主线程 join 期间会饿死）', err);
      spawnCoordinator = null;
    }
    wasmExports = g;
    // 音频桥：把胶水模块交给它（sr_audio_open/pull 的 JS 包装），游戏开跑后手势解锁
    window.SRAudio?.arm?.(glue, logLine);
    // 崩溃取证钩子：页面控制台可直接 sr_vfs_dump() 拉引擎写的崩溃报告。
    window.SRWasm = g;
    window.SRMemory = memory;
    // 取证：worker 花名册 + spawn 控制块位图（tid*2=请求位，tid*2+1=应答位）
    window.SRWorkers = workers;
    window.SRCtrl = () => Array.from(new Int32Array(spawnCtrl).slice(0, 72));

    // SREngine 真身：ui.js 的资源导入/分辨率/就绪契约由这里兑现。
    window.SREngine = {
      ready: () => !!wasmExports,
      onProgress(cb) { if (typeof cb === 'function') progressCallbacks.add(cb); },
      setResolutionScale() { /* 渲染分辨率由画布可视区 + wgpu 对齐，壳层不抢写位图 */ },
      async seedFiles(files) {
        let ok = 0;
        for (const f of Array.from(files || [])) {
          try { await importLocalFile(f); ok++; }
          catch (e) { logLine(`[壳] ${f.name} 导入失败：${e && e.message}`); SRShell?.toast?.(`${f.name} 导入失败：${e && e.message}`); }
        }
        if (ok) SRShell?.toast?.(`已导入 ${ok} 个文件：资源包在 设置 → 资源包 启用；模组重启生效`);
        return { installed: ok };
      },
    };

    // 应用被动数据段（--shared-memory 下 wasm-ld 把全部数据段改为 passive，
    // 由 __wasm_init_memory 原子守卫地应用；必须在任何 malloc 之前调用）。
    g.__wasm_init_memory();

    // 主线程 TLS 预初始化（dlmalloc 锁是 thread_local，先于一切分配）。
    const tlsPtr = g.sr_tls_alloc(g.__tls_size.value);
    if (!tlsPtr) throw new Error('主线程 TLS 池耗尽');
    g.__wasm_init_tls(tlsPtr);

    // 恢复存档（若有）
    setProgress(20, '检查本地存档…');
    const save = await loadSaveFromIdb();
    // boot 内容更新后必须作废引擎的 sunrise-data.bin 预读缓存：其有效性只比对
    // sunrise-resources.json（boot 更新不变），旧缓存会把新 boot 的字体/资产全部
    // 遮蔽成旧文件（中文方框不消失的根因）。boot 戳变化时：恢复跳过 + 持久转储
    // 一并清除，游戏随后从新 boot 重新生成（rest-ready 多 ~1-3s，一次）。
    let prevBoot = null;
    try { prevBoot = localStorage.getItem('SR_BOOT_V'); } catch { /* 隐私模式按变更处理 */ }
    const BOOT_CHANGED = prevBoot !== BOOT_STAMP;
    const modDedupState = { seenIds: new Set(), autoEnableIds: new Set() };
    if (save && save.byteLength > 16) {
      try {
        const files = parseDump(save);
        let n = 0;
        let skipped = 0;
        // 先种目录、再种文件，且跳过与文件同路径的旧假目录，并释放临时 scratch 缓冲
        for (const f of files) {
          if (f.data !== null) continue;
          if (SR_SAFE_MODE && f.path && (f.path.includes('/sunrise-mods/') || f.path.includes('/shaderpacks/') || f.path.includes('/.sunrise-cache/mod-content/') || f.path === MODS_LIST)) { skipped++; continue; }
          const p = seedStr(g, f.path);
          g.sr_vfs_seed_dir(p.p, p.n);
          g.sr_seed_free(p.p, p.n);
        }
        for (const f of files) {
          if (f.data === null) continue;
          if (BOOT_CHANGED && f.path && f.path.endsWith('/sunrise-data.bin')) { skipped++; continue; }
          if (SR_SAFE_MODE && f.path && (f.path.includes('/sunrise-mods/') || f.path.includes('/shaderpacks/') || f.path.includes('/.sunrise-cache/mod-content/') || f.path === MODS_LIST)) { skipped++; continue; }
          if (f.path && f.path.includes('/sunrise-mods/') && /\.(?:hmod|smod)$/i.test(f.path)) {
            // 外置模组包由 IndexedDB (filesDb) 权威管理；跳过旧 VFS 存档快照中的陈旧副本，避免覆盖或阻止新版 Wire v2 模组
            skipped++;
            continue;
          }
          const p = seedStr(g, f.path);
          const d = writeScratch(g, f.data);
          g.sr_vfs_seed_file(p.p, p.n, d, f.data.length);
          g.sr_seed_free(d, f.data.length);
          g.sr_seed_free(p.p, p.n);
          n++;
        }
        // 自动自愈：若旧存档里含重复/假目录脏条目，静默写回干净转储
        try {
          const cleaned = parseDumpToFiles(save);
          const rawCnt = new DataView(save.buffer, save.byteOffset, save.byteLength).getUint32(12, true);
          if (cleaned.length < rawCnt) {
            await saveDump(buildDump(cleaned));
            logLine(`[壳] 已自动清理旧存档中的 ${rawCnt - cleaned.length} 条重复/假目录脏条目，持久化恢复正常`);
          }
        } catch {}
        setProgress(24, `已恢复存档（${n} 个文件）`);
        logLine(`[壳] 已恢复本地 VFS 存档：${n} 个文件${skipped ? `（跳过 ${skipped} 个）` : ''}\n`);
        if (BOOT_CHANGED && skipped) logLine(`[壳] boot 已更新：作废旧预读缓存 ${skipped} 个（将重新生成）`);
      } catch (e) { console.warn('存档恢复失败，忽略', e); }
    }
    if (BOOT_CHANGED) {
      // 持久转储里的旧 data.bin 也清掉：防止本局未重生成（早退/崩溃）时下一次又被恢复。
      try {
        const dump = await loadSaveFromIdb();
        if (dump && dump.byteLength > 16) {
          const all = parseDumpToFiles(dump);
          const rest = all.filter((f) => !(f.path && f.path.endsWith('/sunrise-data.bin')));
          if (rest.length !== all.length) await saveDump(buildDump(rest));
        }
      } catch { /* 清理失败不影响启动 */ }
    }
    try { localStorage.setItem('SR_BOOT_V', BOOT_STAMP); } catch { /* 无法记录则每次启动都作废（偏安全） */ }

    // 播种 boot.tar.gz（若存在）
    const tar = await (prefetchedBootTar || fetchBootTar());
    if (tar) {
      setProgress(48, `解压完成（${(tar.length / 1048576).toFixed(1)} MB），播种 VFS…`);
      const tp = writeScratch(g, tar);
      // 引擎的资源根目录是 cwd 相对的 .local/sunrise-client/<版本>（launch_options.rs），
      // 而壳层的 cwd 是 /tmp/sunrise —— tar 条目（.local/...）必须播种到该前缀下，
      // 否则引擎在 /tmp/sunrise/.local/... 找不到 sunrise-resources.json（preflight 失败）。
      const pp = seedStr(g, '/tmp/sunrise');
      if (g.sr_vfs_seed_sealed(pp.p, pp.n, tp, tar.length) !== 0) {
        throw new Error('boot.tar.gz 播种失败（tar 解析错误）');
      }
      g.sr_seed_free(tp, tar.length);
    }

    // 多语言自动同步：优先遵循网页启动器语言设置（默认自动检测浏览器语言），
    // 无 options.txt 时播种 lang:<code>；若已存在 options.txt 且开启“自动同步游戏语言”，
    // 则自动同步更新其中的 lang: 行，确保切换网页语言后游戏内语言同步切换。
    {
      const mcLang = (globalThis.SRI18n && typeof globalThis.SRI18n.getMcLang === 'function')
        ? globalThis.SRI18n.getMcLang()
        : 'zh_cn';
      const syncGameLang = (globalThis.SRI18n && typeof globalThis.SRI18n.getSyncGameLang === 'function')
        ? globalThis.SRI18n.getSyncGameLang()
        : true;
      let savedOpt = null;
      if (save && save.byteLength > 16) {
        try {
          const allFiles = parseDump(save);
          savedOpt = allFiles.find((f) => f.path === '/tmp/sunrise/options.txt' || (f.path && f.path.endsWith('/options.txt'))) || null;
        } catch { /* 转储异常按无处理 */ }
      }
      if (!savedOpt) {
        const b = enc.encode(`lang:${mcLang}\n`);
        const p = seedStr(g, '/tmp/sunrise/options.txt');
        const d = writeScratch(g, b);
        g.sr_vfs_seed_file(p.p, p.n, d, b.length);
        g.sr_seed_free(d, b.length);
        g.sr_seed_free(p.p, p.n);
        logLine(`[壳] 默认语言 ${mcLang}（options.txt 播种）`);
      } else if (syncGameLang && savedOpt.data) {
        const dec = new TextDecoder();
        const curText = dec.decode(savedOpt.data);
        const curMatch = curText.match(/^lang:([^\r\n]*)/m);
        if (!curMatch || curMatch[1].trim() !== mcLang) {
          const nextText = curMatch
            ? curText.replace(/^lang:[^\r\n]*/m, `lang:${mcLang}`)
            : `${curText.replace(/\s*$/, '')}\nlang:${mcLang}\n`;
          const b = enc.encode(nextText);
          const p = seedStr(g, '/tmp/sunrise/options.txt');
          const d = writeScratch(g, b);
          g.sr_vfs_seed_file(p.p, p.n, d, b.length);
          g.sr_seed_free(d, b.length);
          g.sr_seed_free(p.p, p.n);
          logLine(`[壳] 已自动同步游戏语言 → ${mcLang}（options.txt）`);
        }
      }
    }

    // 游戏目录（日志/存档/崩溃报告所在）
    {
      for (const d of ['/tmp/sunrise', '/tmp/sunrise/logs', '/tmp/sunrise/crash-reports',
                       '/tmp/sunrise/saves', '/home/player']) {
        const p = seedStr(g, d);
        g.sr_vfs_seed_dir(p.p, p.n);
      }
    }

    // 内置（AOT）模组的包清单：引擎对启用的已编译模组做身份校验
    // （Runtime::load_with_builtins 读 exe 同级的 sunrise-native-mods/<id>/sunrise-mod.toml；
    // wasm 的 exe 在根，即 /sunrise-native-mods/<id>/sunrise-mod.toml）。桌面由启动器
    // xtask stage-builtins 落盘；web 壳直接播种（seed_file 自动建父目录），内容与
    // wasm 内嵌 BuiltInMod（web/wasm-builtins，源 extras/mods/<id>/sunrise-mod.toml）
    // 的 id/version/side/builtin 逐字段一致。多播的文件夹无害（引擎只查内嵌表）；
    // 新增内置模组时在此同步补一份。
    {
      const NATIVE_MOD_MANIFESTS = [
        `id = "sunrise_inventory"
name = "Sunrise Inventory"
version = "0.1.0"
description = "Mouse Tweaks-style inventory dragging, scroll-wheel transfers, and inventory sorting."
authors = ["The Sunrise contributors"]
license = "PolyForm Shield 1.0.0"
side = "client"
builtin = true
default_enabled = false
legacy_enabled_from = [
    { file = "sunrise-extras.txt", key = "mouseTweaks" },
    { file = "sunrise-extras.txt", key = "sort" },
]
`,
        `id = "jei"
name = "Just Enough Items"
version = "26.3.0"
description = "View Items and Recipes."
authors = ["mezz", "The Sunrise contributors"]
license = "MIT"
side = "both"
builtin = true
library = true
default_enabled = false
`,
        `id = "sunrise_video_plus"
name = "Video+"
version = "0.1.0"
description = "Extended graphics, performance, upscaling, culling, and HDR settings."
authors = ["The Sunrise contributors"]
license = "PolyForm Shield 1.0.0"
side = "client"
builtin = true
default_enabled = true
`,
      
      // NATIVE_MOD_MANIFESTS 数组尾部，与 wasm 内嵌 BuiltInMod 逐字段一致。
            `
id = "advplus"
name = "Advancements+"
version = "1.0.3"
description = "A clearer Advancements screen with a full tree, search and filters, plus on-screen plaques in place of the stock toasts. Fully offline."
license = "MIT"
authors = ["Zekrenlight"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "appleskin"
name = "AppleSkin"
version = "0.3.6"
description = "Shows what the food in your hand restores, your saturation and exhaustion on the HUD, and the hunger and saturation of foods in their tooltips."
license = "MIT"
credits = "Ported to Minecraft 26.3 by Jorungandr, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/horizon-rust-mods"
authors = ["squeek502", "Jorungandr", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "armorhud"
name = "Armor HUD"
version = "0.5.5"
description = "A vanilla-style widget beside the hotbar that shows your worn armour, its durability and a low-durability warning."
license = "MIT"
credits = "Original mod by BerdinskiyBear and uku (MIT); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["BerdinskiyBear", "uku", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "auto_fishing"
name = "LetMeFish"
version = "1.1.2"
description = "Automates fishing input: reels in on the bite and casts again, with break protection, inventory rod swapping and random delays. Many servers forbid automated fishing — check the rules first."
license = "MIT"
homepage = "https://github.com/SkyeSlav/horizon-auto-fishing"
authors = ["SkyeSlav"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "autologin"
name = "LetMeIn"
version = "1.2.2"
description = "Logs you in on join when a password is saved and consent is given, and watches for login/register prompts in chat, in the action bar and on the boss bar, per server."
license = "MIT"
homepage = "https://github.com/SkyeSlav/horizon-autologin"
authors = ["SkyeSlav"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "badwithernocookie"
name = "Bad Wither No Cookie - Reloaded"
version = "0.5.3"
description = "Silences loud global and mob sounds, with configurable toggles, Silence books for headwear, and operator commands."
license = "MIT"
credits = "Original mod by Kreezxil and Eleksploded (MIT); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Kreezxil", "Eleksploded", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "bebpm"
name = "Better Enchantment Bookshelf Placement"
version = "1.0.2"
description = "Enchanting tables count bookshelves further away, with an optional line of sight."
license = "CC0-1.0"
credits = "A port of BEBPM by CozyStudios, written for Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["CozyStudios", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "betterdays"
name = "Better Days"
version = "0.5.6"
description = "Set the length of day and night, and let sleeping speed the night up instead of skipping it."
license = "LGPL-3.0-or-later"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["wendall911", "lavoide", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "betterpingdisplay"
name = "Better Ping Display"
version = "0.5.5"
description = "Shows the actual ping number instead of just bars in the player list!"
license = "MIT"
credits = "Original mod by Vlad Marica (Quintinity) (MIT); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Quintinity", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "betterthanmending"
name = "Better Than Mending"
version = "0.5.5"
description = "Sneak and use a damaged Mending item to repair it with your own experience."
license = "GPL-3.0-only"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["legobmw99", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "better_inventory"
name = "Better Inventory"
version = "1.0.3"
description = "Sort buttons and a sort key, quiet hotbar auto-refill, armour and held items with their wear beside the hotbar, and a hotbar that glides and lifts the held item, and a list of what you pick up in a corner of the screen. Every part has its own switch."
license = "MIT"
authors = ["Zekrenlight"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "botania"
name = "Botania"
version = "0.7.0-alpha.1"
description = "Botania on Sunrise (slice 7): 7 generating & 6 functional flora, Runic Altar + 16 runes, Mana & Pulse Spreaders with 7 lenses, Mana Pools with Alchemy & Conjuration Catalysts and outputting mode, Mana Sparks + 4 augments + Spark Tinkerer, Terrestrial Agglomeration Plate & Terrasteel, Mana Pylon, Mana Enchanter, Mana Tablet/Mirror/Bands of Mana & Aura, Manasteel tools & Vitreous Pickaxe, Manasteel & Manaweave armour with custom 64x128 models, Mana in a Bottle, Biscuit of Totality, Mana Quartz, Petal Apothecary, Pure Daisy, 16 mystical flowers/petals with worldgen, Wand of the Forest, built-in Lexica Botania (43 entries), and 386 recipes. An alteration of Botania by Vazkii, ported from AdLf0208's Horizon port."
license = "LicenseRef-Botania-License"
credits = "Botania was created by Vazkii (github.com/VazkiiMods/Botania; authors Vazkii, wiiv, williewillus, dylan4ever, Hubry, Alwinfy, artemisSystem, Falkory220, Wormbo). This is an alteration of Botania, not Botania itself, and is not endorsed by its authors: a Sunrise port of AdLf0208's Horizon port (github.com/AdLf0208/botania) of Botania 1.20.1-456. Distributed under the Botania License (LICENSE, NOTICE); free of charge, source open."
homepage = "https://github.com/Nugwa628/Botania-Sunrise"
authors = ["Sunrise port: nugwa", "Horizon port: AdLf0208", "Vazkii", "wiiv", "williewillus", "dylan4ever"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "bridgingmod"
name = "Bridging Mod"
version = "0.5.5"
description = "Bedrock-style reach-around block placement past edges, with crosshair directional indicators, block outlines, and slab alignment."
license = "MIT"
credits = "Original mod by CG360 / Will Scully (MIT); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["CG360", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "chatty"
name = "Chatty"
version = "1.0.3"
description = "Player heads beside chat names, timestamps, repeated messages stacked with a count, chat history kept per server and world (with clear buttons and /chatty clear), and a symbol picker by the chat box. Every part has its own switch."
license = "MIT"
authors = ["Zekrenlight"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "chunksmith_bridge"
name = "Chunksmith Bridge"
version = "0.1.6"
description = "Draws the distant terrain a Chunksmith server sends (meant for Distant Horizons / voxy) beyond your render distance, plus the chunks you have visited."
license = "GPL-3.0-only"
authors = ["Galaxis_Boarder"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "cloudglass"
name = "Cloud Glass"
version = "1.1.6"
description = "Sixteen see-through, walk-through cloud glass blocks, one per dye colour."
license = "MIT"
credits = "Ported to Minecraft 26.3 by AdLf0208, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/cloud_glass"
authors = ["Mrbysco", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "clumps"
name = "Clumps"
version = "0.6.2"
description = "Groups nearby experience orbs into a single orb carrying their summed value and removes the pickup delay."
license = "MIT"
credits = "Original mod and icon by Jaredlll08 (MIT); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Jaredlll08", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "clutter"
name = "Clutter"
version = "0.3.3"
description = "Decorations by EmilSG: furniture you can sit on, candles, chandeliers and lamps that light up, curtains that open, cupboards, plushies, copper that weathers, silver and onyx, coral, plants and crops"
license = "MIT"
credits = "Original mod by EmilSG (MIT); ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["EmilSG", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "convenientnametags"
name = "Convenient Name Tags"
version = "1.1.4"
description = "Named mobs drop their name tag on death, shears take a name off as a tag, and a name tag with the mob's own name isn't wasted."
license = "Apache-2.0"
credits = "Ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Mim1q", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "cropsloverain"
name = "Crops Love Rain"
version = "0.5.6"
description = "Crops, saplings, sugar cane, bamboo and berries grow faster while it rains."
license = "MIT"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["ThePoultryMan", "lavoide", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "cutthrough"
name = "Cut Through"
version = "0.5.5"
description = "Cleanly swing through blocks without a collision shape, like tall grass, to hit mobs without breaking the block."
license = "MPL-2.0"
credits = "Original mod by Fuzs (MPL-2.0); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Fuzs", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "deepbore_quarry"
name = "Deepbore Quarry"
version = "0.4.6"
description = "A machine that digs a square pit down to bedrock on furnace fuel and fills a chest beside it."
license = "MIT"
credits = "Ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/deepbore-quarry"
authors = ["bioneisme", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "disenchanting_table"
name = "Dis-Enchanting Table"
version = "5.1.5"
description = "A table that moves an item's enchantments onto a book, or splits an enchanted book in two."
license = "Unlicense"
credits = "Ported to Minecraft 26.3 by AdLf0208, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/dis_enchanting_table"
authors = ["Lupin", "Jason13", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "enchantmentdescriptions"
name = "Enchantment Descriptions"
version = "0.5.5"
description = "Shows what each enchantment does, as a line under its name in item tooltips."
license = "LGPL-2.1-only"
credits = "Original mod by Darkhax (LGPL-2.1); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Darkhax", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "factory_blocks"
name = "Factory Blocks"
version = "1.4.9"
description = "49 industrial decorative blocks: panels, grates, vents, fans, pipes and hazard stripes."
license = "MIT"
credits = "Ported to Minecraft 26.3 by AdLf0208, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/factory_blocks_forge_fabric_neoforge"
authors = ["slaincow", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "fallingleaves"
name = "Falling Leaves"
version = "0.5.5"
description = "Adds wind-driven falling leaf and snowflake particles from leaf blocks."
license = "MIT"
credits = "Original mod by Fourmisain, BrekiTomasson, and RandomMcSomethin (MIT); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Fourmisain", "BrekiTomasson", "RandomMcSomethin", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "invisibleframes"
name = "Invisible Frames"
version = "0.5.4"
description = "Sneak and use an item frame to make it invisible, leaving only its item in view."
license = "MIT"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Roundaround", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "ironchest"
name = "ironchest"
version = "0.1.1"
description = "A faithful, data-driven port of IronChest: eight tiered storage chests, nine upgrades, crystal item display and a DirtChest 9000 filter."
license = "GPL-3.0-or-later"
credits = "IronChests by cpw, ProgWML6 and GTNewHorizons contributors; Sunrise port by darkliro."
homepage = "https://github.com/darkliro/ironchest-sunrise"
authors = ["cpw", "GTNewHorizons", "Sunrise port contributors"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "letmeafk"
name = "LetMeAFK"
version = "1.1.2"
description = "Keeps you from going AFK: timed jumps, sneak, swing, punch, use, a WASD walk cycle, camera moves, spin, auto-eat, hotbar shuffling, offhand swaps, inventory opens, chat messages, auto-commands, auto-disconnect, disconnect on damage and auto-logout. Many servers forbid AFK automation — check the rules first."
license = "MIT"
homepage = "https://github.com/SkyeSlav/letmeafk"
authors = ["SkyeSlav"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "locator_heads"
name = "Locator Heads"
version = "1.1.2"
description = "Shows the heads of nearby players on the locator bar, with a compass, team-coloured borders and name options. An independent Rust reimplementation of Haage001's Locator Heads idea."
license = "MIT"
homepage = "https://github.com/SkyeSlav/horizon-locator-heads"
authors = ["SkyeSlav"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "mcwdoors"
name = "Macaw's Doors"
version = "0.3.7"
description = "239 doors in every wood and in glass, metal and themed styles, with door prints."
license = "MIT"
credits = "Ported to Minecraft 26.3 by AdLf0208, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/macaws_doors"
authors = ["Sketch Macaw", "Peachy Macaw", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "mcwfences"
name = "Macaw's Fences and Walls"
version = "1.2.7"
description = "198 fences, gates, walls and hedges in every wood, in metal and in many stone finishes."
license = "MIT"
credits = "Ported to Minecraft 26.3 by unnamed0631, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/mcwfences"
authors = ["Sketch Macaw", "Peachy Macaw", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "mcwpaths"
name = "Macaw's Paths and Pavings"
version = "0.2.10"
description = "315 paths, pavings, slabs and stairs in stone, brick, wood and soil styles."
license = "MIT"
credits = "Ported to Minecraft 26.3 by AdLf0208, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/macaws_paths_and_pavings"
authors = ["Sketch Macaw", "Peachy Macaw", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "mcaccel"
name = "Minecraft Accelerated"
version = "0.5.5"
description = "Shears carve nine faces into carved pumpkins, jack o'lanterns and soul jack o'lanterns."
license = "CC0-1.0"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Mari", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "morechathistory"
name = "More Chat History"
version = "0.5.2"
description = "Keeps up to 16,384 chat messages instead of vanilla's 100."
license = "CC0-1.0"
credits = "Original mod by JackFred (CC0-1.0); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["JackFred", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "motion_blur"
name = "Motion Blur"
version = "0.1.9"
description = "Adds smooth motion blur."
license = "MIT"
homepage = "https://github.com/GeorgeDev22/sunrise-motion-blur"
authors = ["GeorgeDev22"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "overflowingbars"
name = "Overflowing Bars"
version = "0.5.4"
description = "Stacks health, armor and armor toughness into coloured rows with row counts instead of piling up vertically."
license = "MPL-2.0"
credits = "Original mod by Fuzs (MPL-2.0); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Fuzs", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "owo"
name = "oωo"
version = "0.13.2"
description = "A UI library for mod authors: a layout tree of flow, grid, stack and scroll containers with labels, buttons, sliders, text boxes and dropdowns, XML UI models with templates, mod screens, overlays on existing screens, and HUD components."
license = "MIT"
credits = "Original by glisco and the Wisp Forest team; recreated for Sunrise"
authors = ["glisco", "Wisp Forest", "Xmilon"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "pickupnotifier"
name = "Pick Up Notifier"
version = "0.5.5"
description = "Be notified about all the things you've just collected: items, experience orbs, and arrows."
license = "MPL-2.0"
credits = "Original mod by Fuzs (MPL-2.0); ported to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Fuzs", "arismoko"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "playeranimator"
name = "Player Animator"
version = "0.1.1"
description = "A library for mod authors: keyframe animation layers for player models, with easing, mirroring, speed and fades, the Emotecraft JSON format, and a server-to-client play payload."
license = "MIT"
credits = "Original by KosmX; recreated for Sunrise"
authors = ["KosmX", "Xmilon"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "preferredgamerules"
name = "Preferred Gamerules"
version = "0.5.5"
description = "New worlds start with the game rules you prefer, set once in a config file."
license = "MIT"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Estecka", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "respectmytrims"
name = "Respect My Trims"
version = "0.5.6"
description = "Armour with a gold trim, or the snout pattern, keeps piglins calm like gold armour."
license = "LGPL-2.1-only"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["N (tnoctua)", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "rightclickharvest"
name = "Right Click Harvest"
version = "0.5.6"
description = "Right-click a grown crop to harvest and replant it."
license = "MIT"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Jamalam", "lavoide", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "safespawn"
name = "SafeSpawn"
version = "0.5.5"
description = "New players never start standing in water, lava, fire or on leaves: they're moved to the nearest safe ground."
license = "CC0-1.0"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Tokimi", "CozyStudios", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "securecrops"
name = "Secure Crops"
version = "0.5.6"
description = "Three game rules that keep farmland, and the crops on it, from being trampled."
license = "MIT"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["zekk051", "arismoko"]
side = "server"
builtin = true
default_enabled = false
`,
        `
id = "smwyg"
name = "Show Me What You Got"
version = "0.5.4"
description = "Show the item under your cursor to everyone in chat, with its tooltip on hover."
license = "MIT"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["Apace", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "shulker_tooltip"
name = "Shulker Tooltip"
version = "0.1.4"
description = "Hold Ctrl over a shulker box to see its contents as a colour-matched 9x3 grid in the tooltip."
license = "MIT"
authors = ["Galaxis_Boarder"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "sootychimneys"
name = "Sooty Chimneys"
version = "0.6.4"
description = "Spiritual successor to campfires!"
license = "MIT"
credits = "Ported to Minecraft 26.3 by lavoide, and to Sunrise by arismoko."
homepage = "https://github.com/arismoko/sunrise-ports"
authors = ["mortuusars", "arismoko"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "statsplus"
name = "Statistics+"
version = "1.0.3"
description = "A clearer Statistics screen: tabs, search, sorting, grouping, units, and local snapshots. Fully offline."
license = "MIT"
authors = ["Zekrenlight"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "sunny_ultimine"
name = "Sunny Ultimine"
version = "0.1.2"
description = "Break whole ore veins, tunnels and stairways in one swing, apply tool actions across many blocks at once, and harvest crops in bulk. Built natively for Sunrise."
license = "Beerware"
homepage = "https://github.com/mathewneves/sunny-ultimine"
authors = ["mathewneves"]
side = "both"
builtin = true
default_enabled = false
`,
        `
id = "sunnyf3"
name = "SunnyF3"
version = "1.0.3"
description = "A cleaner F3 screen for Sunrise. The debug text comes in sections, Performance, Position, World, Looking At, System and Sunrise, each with a title, in the left or right column at any place or hidden. Values are coloured by meaning (frame rate, server time, light, memory, the X, Y and Z axes, true and false), with a 1% low, the in-game clock and readable names for biomes, blocks and creatures. Panels, strips or bare text, with opacity, shadow and an accent colour. Sunrise's charts and every F3 key work as before, and Sunrise's own debug entries (F3+F6) can be shown as a section too."
license = "MIT"
authors = ["Zekrenlight"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "sunnymods"
name = "SunnyMods"
version = "1.0.3"
description = "A better Mods list for Sunrise. It takes over the title screen's Mods button and Options > Mods... with each mod's own icon, its version, authors, licence and links, the full description, the keys it adds and a Settings button for its settings page. Search by name, @author or #id, filter to Running, Settings or Issues, and sort by name, author or settings first. Browse Mods, the mods folder and Sunrise's own list stay one click away."
license = "MIT"
authors = ["Zekrenlight"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "sunrise_tweaks"
name = "Sunrise Tweaks"
version = "0.1.5"
description = "A click menu of small client tweaks: Auto Tool, Autoclicker, Auto Eat, Fullbright, Light Overlay, Free Look, Easy Bridge and more."
license = "MIT"
authors = ["Galaxis_Boarder"]
side = "client"
builtin = true
default_enabled = false
`,
        `
id = "supercam"
name = "SuperCam"
version = "1.0.3"
description = "A smooth zoom you hold (C) and scroll, a free camera you toggle (F7) that flies while your player stays put, and camera motion: leaning into strafes and turns, a dip when you run, jump or fall, a gentle sway when you stand still, and a shake from nearby explosions and lightning. Also an FOV slider (the game's own FOV) and optional breathing hands. Every part has its own switch."
license = "MIT"
authors = ["Zekrenlight"]
side = "client"
builtin = true
default_enabled = false
`,];
      for (const text of NATIVE_MOD_MANIFESTS) {
        const id = (text.match(/^id = "([^"]+)"/m) || [])[1];
        if (!id) continue;
        const b = enc.encode(text);
        const p = seedStr(g, '/sunrise-native-mods/' + id + '/sunrise-mod.toml');
        const d = writeScratch(g, b);
        g.sr_vfs_seed_file(p.p, p.n, d, b.length);
        g.sr_seed_free(d, b.length);
        g.sr_seed_free(p.p, p.n);
      }
      const NATIVE_MOD_LANG_ASSETS = {"/sunrise-native-mods/sunrise_video_plus/assets/sunrise_video_plus/lang/en_us.json": {"sunrise_video_plus.button": "Video+...", "sunrise_video_plus.title": "Video+ Settings", "sunrise_video_plus.tab.general": "General", "sunrise_video_plus.tab.quality": "Quality", "sunrise_video_plus.tab.performance": "Performance", "sunrise_video_plus.tab.advanced": "Advanced", "sunrise_video_plus.tab.hdr": "HDR", "sunrise_video_plus.preset": "Graphics Preset", "sunrise_video_plus.preset.full_performance": "Full Performance", "sunrise_video_plus.preset.performance": "Performance", "sunrise_video_plus.preset.balanced": "Balanced", "sunrise_video_plus.preset.quality": "Quality", "sunrise_video_plus.preset.ultra": "Ultra", "sunrise_video_plus.preset.custom": "Custom", "sunrise_video_plus.render_distance": "Extended Render Distance", "sunrise_video_plus.sky": "Sky", "sunrise_video_plus.fog": "Fog", "sunrise_video_plus.weather": "Weather", "sunrise_video_plus.animated_textures": "Animated Textures", "sunrise_video_plus.dither_cutout_mips": "Dither Cutout Mips", "sunrise_video_plus.dynamic_lights": "Dynamic Lights", "sunrise_video_plus.hide_block_particles": "Hide Block-Break Particles", "sunrise_video_plus.resolution_scale": "Resolution Scale", "sunrise_video_plus.dynamic_resolution": "Dynamic Resolution", "sunrise_video_plus.target_fps": "Target FPS", "sunrise_video_plus.antialiasing": "Anti-Aliasing", "sunrise_video_plus.antialiasing.off": "Off", "sunrise_video_plus.antialiasing.fxaa": "FXAA", "sunrise_video_plus.antialiasing.taa": "TAA", "sunrise_video_plus.upscaling": "TAA Upscaling", "sunrise_video_plus.upscaling.native": "Native", "sunrise_video_plus.upscaling.quality": "Quality", "sunrise_video_plus.upscaling.balanced": "Balanced", "sunrise_video_plus.upscaling.performance": "Performance", "sunrise_video_plus.upscaling.ultra_performance": "Ultra Performance", "sunrise_video_plus.upscaling_sharpness": "Upscaling Sharpness", "sunrise_video_plus.screenshot_quality": "Screenshot Quality", "sunrise_video_plus.frame_generation": "Frame Generation", "sunrise_video_plus.frame_generation.off": "Off", "sunrise_video_plus.frame_generation.fsr31": "FSR 3.1", "sunrise_video_plus.chunk_updates": "Chunk Updates / Frame", "sunrise_video_plus.upload_budget": "Upload Budget (KiB)", "sunrise_video_plus.workers": "Chunk Workers", "sunrise_video_plus.cave_culling": "Cave Culling", "sunrise_video_plus.gpu_culling": "GPU Culling", "sunrise_video_plus.gpu_culling.off": "Off", "sunrise_video_plus.gpu_culling.on": "On", "sunrise_video_plus.gpu_culling.auto": "Auto", "sunrise_video_plus.entity_culling": "Entity Culling", "sunrise_video_plus.entity_culling.off": "Off", "sunrise_video_plus.entity_culling.sync": "Synchronous", "sunrise_video_plus.entity_culling.async": "Asynchronous", "sunrise_video_plus.entity_culling_precheck": "Entity Culling Precheck", "sunrise_video_plus.particle_culling": "Particle Culling", "sunrise_video_plus.particle_culling.off": "Off", "sunrise_video_plus.particle_culling.sync": "Synchronous", "sunrise_video_plus.particle_culling.async": "Asynchronous", "sunrise_video_plus.leaf_culling": "Leaf Culling", "sunrise_video_plus.leaf_culling.off": "Off", "sunrise_video_plus.leaf_culling.hidden": "Hidden Faces", "sunrise_video_plus.leaf_culling.solid": "Solid", "sunrise_video_plus.leaf_culling.solid_aggressive": "Solid Aggressive", "sunrise_video_plus.leaf_culling.hollow": "Hollow", "sunrise_video_plus.opaque_ice": "Opaque Ice", "sunrise_video_plus.cache_shulker_boxes": "Cache Shulker Boxes", "sunrise_video_plus.cache_signs": "Cache Signs", "sunrise_video_plus.cache_decorated_pots": "Cache Decorated Pots", "sunrise_video_plus.cache_bells": "Cache Bells", "sunrise_video_plus.cache_chests": "Cache Chests", "sunrise_video_plus.cache_banners": "Cache Banners", "sunrise_video_plus.cache_copper_golem_statues": "Cache Copper Golem Statues", "sunrise_video_plus.battery_mode": "Battery Mode", "sunrise_video_plus.present_mode": "Present Mode", "sunrise_video_plus.present_mode.auto": "Auto", "sunrise_video_plus.present_mode.fifo": "FIFO", "sunrise_video_plus.present_mode.mailbox": "Mailbox", "sunrise_video_plus.present_mode.immediate": "Immediate", "sunrise_video_plus.pacing": "Frame Pacing", "sunrise_video_plus.pacing.efficient": "Efficient", "sunrise_video_plus.pacing.precise": "Precise", "sunrise_video_plus.translucent_batching": "Translucent Batching", "sunrise_video_plus.hdr": "HDR Output", "sunrise_video_plus.hdr.off": "Off", "sunrise_video_plus.hdr.on": "On", "sunrise_video_plus.hdr.auto": "Auto", "sunrise_video_plus.hdr_smooth_gradients": "HDR Smooth Gradients", "sunrise_video_plus.hdr_calibrate": "Calibrate HDR...", "sunrise_video_plus.hdr_black_level": "HDR Black Level", "sunrise_video_plus.hdr_peak": "HDR Peak Brightness", "sunrise_video_plus.hdr_paper_white": "HDR Paper White", "sunrise_video_plus.hdr_ui_brightness": "HDR UI Brightness", "sunrise_video_plus.hdr_lighting": "HDR Lighting", "sunrise_video_plus.value.unlimited": "Unlimited", "sunrise_video_plus.value.auto": "Auto", "sunrise_video_plus.value.none": "None", "sunrise_video_plus.value.chunks": "%s chunks", "sunrise_video_plus.value.percent": "%s%%", "sunrise_video_plus.value.fps": "%s FPS", "sunrise_video_plus.value.nits": "%s nits"}, "/sunrise-native-mods/sunrise_video_plus/assets/sunrise_video_plus/lang/zh_cn.json": {"sunrise_video_plus.button": "视频增强 (Video+)...", "sunrise_video_plus.title": "Sunrise 视频增强设置", "sunrise_video_plus.tab.general": "常规", "sunrise_video_plus.tab.quality": "质量", "sunrise_video_plus.tab.performance": "性能", "sunrise_video_plus.tab.advanced": "高级", "sunrise_video_plus.tab.hdr": "HDR", "sunrise_video_plus.preset": "图形预设", "sunrise_video_plus.preset.full_performance": "极致性能", "sunrise_video_plus.preset.performance": "性能优先", "sunrise_video_plus.preset.balanced": "均衡", "sunrise_video_plus.preset.quality": "画质优先", "sunrise_video_plus.preset.ultra": "极致画质", "sunrise_video_plus.preset.custom": "自定义", "sunrise_video_plus.render_distance": "扩展渲染距离", "sunrise_video_plus.sky": "天空", "sunrise_video_plus.fog": "迷雾", "sunrise_video_plus.weather": "天气", "sunrise_video_plus.animated_textures": "动态纹理", "sunrise_video_plus.dither_cutout_mips": "镂空材质抖动 Mip", "sunrise_video_plus.dynamic_lights": "动态光源", "sunrise_video_plus.hide_block_particles": "隐藏方块破坏粒子", "sunrise_video_plus.resolution_scale": "渲染分辨率缩放", "sunrise_video_plus.dynamic_resolution": "动态分辨率", "sunrise_video_plus.target_fps": "目标帧率", "sunrise_video_plus.antialiasing": "抗锯齿", "sunrise_video_plus.antialiasing.off": "关", "sunrise_video_plus.antialiasing.fxaa": "FXAA", "sunrise_video_plus.antialiasing.taa": "TAA", "sunrise_video_plus.upscaling": "TAA 超分辨率", "sunrise_video_plus.upscaling.native": "原生", "sunrise_video_plus.upscaling.quality": "质量", "sunrise_video_plus.upscaling.balanced": "均衡", "sunrise_video_plus.upscaling.performance": "性能", "sunrise_video_plus.upscaling.ultra_performance": "超级性能", "sunrise_video_plus.upscaling_sharpness": "超分锐化", "sunrise_video_plus.screenshot_quality": "截图质量", "sunrise_video_plus.frame_generation": "帧生成", "sunrise_video_plus.frame_generation.off": "关", "sunrise_video_plus.frame_generation.fsr31": "FSR 3.1", "sunrise_video_plus.chunk_updates": "每帧区块更新数", "sunrise_video_plus.upload_budget": "上传预算 (KiB)", "sunrise_video_plus.workers": "区块工作线程", "sunrise_video_plus.cave_culling": "洞穴剔除", "sunrise_video_plus.gpu_culling": "GPU 剔除", "sunrise_video_plus.gpu_culling.off": "关", "sunrise_video_plus.gpu_culling.on": "开", "sunrise_video_plus.gpu_culling.auto": "自动", "sunrise_video_plus.entity_culling": "实体剔除", "sunrise_video_plus.entity_culling.off": "关", "sunrise_video_plus.entity_culling.sync": "同步", "sunrise_video_plus.entity_culling.async": "异步", "sunrise_video_plus.entity_culling_precheck": "实体剔除预检", "sunrise_video_plus.particle_culling": "粒子剔除", "sunrise_video_plus.particle_culling.off": "关", "sunrise_video_plus.particle_culling.sync": "同步", "sunrise_video_plus.particle_culling.async": "异步", "sunrise_video_plus.leaf_culling": "树叶剔除", "sunrise_video_plus.leaf_culling.off": "关", "sunrise_video_plus.leaf_culling.hidden": "隐藏面", "sunrise_video_plus.leaf_culling.solid": "实心", "sunrise_video_plus.leaf_culling.solid_aggressive": "激进实心", "sunrise_video_plus.leaf_culling.hollow": "空心", "sunrise_video_plus.opaque_ice": "不透明冰块", "sunrise_video_plus.cache_shulker_boxes": "缓存潜影盒", "sunrise_video_plus.cache_signs": "缓存告示牌", "sunrise_video_plus.cache_decorated_pots": "缓存饰纹陶罐", "sunrise_video_plus.cache_bells": "缓存钟", "sunrise_video_plus.cache_chests": "缓存箱子", "sunrise_video_plus.cache_banners": "缓存旗帜", "sunrise_video_plus.cache_copper_golem_statues": "缓存铜傀儡雕像", "sunrise_video_plus.battery_mode": "省电模式", "sunrise_video_plus.present_mode": "呈现模式", "sunrise_video_plus.present_mode.auto": "自动", "sunrise_video_plus.present_mode.fifo": "FIFO", "sunrise_video_plus.present_mode.mailbox": "Mailbox", "sunrise_video_plus.present_mode.immediate": "立即", "sunrise_video_plus.pacing": "帧步调", "sunrise_video_plus.pacing.efficient": "高效", "sunrise_video_plus.pacing.precise": "精确", "sunrise_video_plus.translucent_batching": "半透明合批", "sunrise_video_plus.hdr": "HDR 输出", "sunrise_video_plus.hdr.off": "关", "sunrise_video_plus.hdr.on": "开", "sunrise_video_plus.hdr.auto": "自动", "sunrise_video_plus.hdr_smooth_gradients": "HDR 平滑渐变", "sunrise_video_plus.hdr_calibrate": "校准 HDR...", "sunrise_video_plus.hdr_black_level": "HDR 黑位", "sunrise_video_plus.hdr_peak": "HDR 峰值亮度", "sunrise_video_plus.hdr_paper_white": "HDR 纸白亮度", "sunrise_video_plus.hdr_ui_brightness": "HDR 界面亮度", "sunrise_video_plus.hdr_lighting": "HDR 光照", "sunrise_video_plus.value.unlimited": "无限制", "sunrise_video_plus.value.auto": "自动", "sunrise_video_plus.value.none": "无", "sunrise_video_plus.value.chunks": "%s 区块", "sunrise_video_plus.value.percent": "%s%%", "sunrise_video_plus.value.fps": "%s FPS", "sunrise_video_plus.value.nits": "%s 尼特"}, "/sunrise-native-mods/sunrise_video_plus/assets/sunrise_video_plus/lang/zh_tw.json": {"sunrise_video_plus.button": "视频增强 (Video+)...", "sunrise_video_plus.title": "Sunrise 视频增强设置", "sunrise_video_plus.tab.general": "常规", "sunrise_video_plus.tab.quality": "质量", "sunrise_video_plus.tab.performance": "性能", "sunrise_video_plus.tab.advanced": "高级", "sunrise_video_plus.tab.hdr": "HDR", "sunrise_video_plus.preset": "图形预设", "sunrise_video_plus.preset.full_performance": "极致性能", "sunrise_video_plus.preset.performance": "性能优先", "sunrise_video_plus.preset.balanced": "均衡", "sunrise_video_plus.preset.quality": "画质优先", "sunrise_video_plus.preset.ultra": "极致画质", "sunrise_video_plus.preset.custom": "自定义", "sunrise_video_plus.render_distance": "扩展渲染距离", "sunrise_video_plus.sky": "天空", "sunrise_video_plus.fog": "迷雾", "sunrise_video_plus.weather": "天气", "sunrise_video_plus.animated_textures": "动态纹理", "sunrise_video_plus.dither_cutout_mips": "镂空材质抖动 Mip", "sunrise_video_plus.dynamic_lights": "动态光源", "sunrise_video_plus.hide_block_particles": "隐藏方块破坏粒子", "sunrise_video_plus.resolution_scale": "渲染分辨率缩放", "sunrise_video_plus.dynamic_resolution": "动态分辨率", "sunrise_video_plus.target_fps": "目标帧率", "sunrise_video_plus.antialiasing": "抗锯齿", "sunrise_video_plus.antialiasing.off": "关", "sunrise_video_plus.antialiasing.fxaa": "FXAA", "sunrise_video_plus.antialiasing.taa": "TAA", "sunrise_video_plus.upscaling": "TAA 超分辨率", "sunrise_video_plus.upscaling.native": "原生", "sunrise_video_plus.upscaling.quality": "质量", "sunrise_video_plus.upscaling.balanced": "均衡", "sunrise_video_plus.upscaling.performance": "性能", "sunrise_video_plus.upscaling.ultra_performance": "超级性能", "sunrise_video_plus.upscaling_sharpness": "超分锐化", "sunrise_video_plus.screenshot_quality": "截图质量", "sunrise_video_plus.frame_generation": "帧生成", "sunrise_video_plus.frame_generation.off": "关", "sunrise_video_plus.frame_generation.fsr31": "FSR 3.1", "sunrise_video_plus.chunk_updates": "每帧区块更新数", "sunrise_video_plus.upload_budget": "上传预算 (KiB)", "sunrise_video_plus.workers": "区块工作线程", "sunrise_video_plus.cave_culling": "洞穴剔除", "sunrise_video_plus.gpu_culling": "GPU 剔除", "sunrise_video_plus.gpu_culling.off": "关", "sunrise_video_plus.gpu_culling.on": "开", "sunrise_video_plus.gpu_culling.auto": "自动", "sunrise_video_plus.entity_culling": "实体剔除", "sunrise_video_plus.entity_culling.off": "关", "sunrise_video_plus.entity_culling.sync": "同步", "sunrise_video_plus.entity_culling.async": "异步", "sunrise_video_plus.entity_culling_precheck": "实体剔除预检", "sunrise_video_plus.particle_culling": "粒子剔除", "sunrise_video_plus.particle_culling.off": "关", "sunrise_video_plus.particle_culling.sync": "同步", "sunrise_video_plus.particle_culling.async": "异步", "sunrise_video_plus.leaf_culling": "树叶剔除", "sunrise_video_plus.leaf_culling.off": "关", "sunrise_video_plus.leaf_culling.hidden": "隐藏面", "sunrise_video_plus.leaf_culling.solid": "实心", "sunrise_video_plus.leaf_culling.solid_aggressive": "激进实心", "sunrise_video_plus.leaf_culling.hollow": "空心", "sunrise_video_plus.opaque_ice": "不透明冰块", "sunrise_video_plus.cache_shulker_boxes": "缓存潜影盒", "sunrise_video_plus.cache_signs": "缓存告示牌", "sunrise_video_plus.cache_decorated_pots": "缓存饰纹陶罐", "sunrise_video_plus.cache_bells": "缓存钟", "sunrise_video_plus.cache_chests": "缓存箱子", "sunrise_video_plus.cache_banners": "缓存旗帜", "sunrise_video_plus.cache_copper_golem_statues": "缓存铜傀儡雕像", "sunrise_video_plus.battery_mode": "省电模式", "sunrise_video_plus.present_mode": "呈现模式", "sunrise_video_plus.present_mode.auto": "自动", "sunrise_video_plus.present_mode.fifo": "FIFO", "sunrise_video_plus.present_mode.mailbox": "Mailbox", "sunrise_video_plus.present_mode.immediate": "立即", "sunrise_video_plus.pacing": "帧步调", "sunrise_video_plus.pacing.efficient": "高效", "sunrise_video_plus.pacing.precise": "精确", "sunrise_video_plus.translucent_batching": "半透明合批", "sunrise_video_plus.hdr": "HDR 输出", "sunrise_video_plus.hdr.off": "关", "sunrise_video_plus.hdr.on": "开", "sunrise_video_plus.hdr.auto": "自动", "sunrise_video_plus.hdr_smooth_gradients": "HDR 平滑渐变", "sunrise_video_plus.hdr_calibrate": "校准 HDR...", "sunrise_video_plus.hdr_black_level": "HDR 黑位", "sunrise_video_plus.hdr_peak": "HDR 峰值亮度", "sunrise_video_plus.hdr_paper_white": "HDR 纸白亮度", "sunrise_video_plus.hdr_ui_brightness": "HDR 界面亮度", "sunrise_video_plus.hdr_lighting": "HDR 光照", "sunrise_video_plus.value.unlimited": "无限制", "sunrise_video_plus.value.auto": "自动", "sunrise_video_plus.value.none": "无", "sunrise_video_plus.value.chunks": "%s 区块", "sunrise_video_plus.value.percent": "%s%%", "sunrise_video_plus.value.fps": "%s FPS", "sunrise_video_plus.value.nits": "%s 尼特"}, "/sunrise-native-mods/sunrise_inventory/assets/sunrise_inventory/lang/en_us.json": {"sunrise_inventory.category.mouse_tweaks": "Mouse Tweaks", "sunrise_inventory.category.sorting": "Sorting", "sunrise_inventory.setting.mouse_tweaks": "Mouse Tweaks controls", "sunrise_inventory.setting.mouse_tweaks.tooltip": "Right-drag places one per slot, left-drag gathers the held item, Shift + left-drag moves every slot.", "sunrise_inventory.setting.mouse_tweaks_wheel": "Scroll wheel moves items", "sunrise_inventory.setting.mouse_tweaks_wheel.tooltip": "Down sends one item of the slot to the other side, up brings one back.", "sunrise_inventory.setting.sort": "Sort buttons", "sunrise_inventory.setting.sort.tooltip": "Sorts the inventory, chests, barrels, ender chests and shulker boxes in creative tab order, merging stacks.", "sunrise_inventory.setting.sort_key": "Sort key", "sunrise_inventory.setting.sort_key.tooltip": "Sorts the part under the cursor. Click, then press a key; Escape unbinds it."}, "/sunrise-native-mods/sunrise_inventory/assets/sunrise_inventory/lang/zh_cn.json": {"sunrise_inventory.category.mouse_tweaks": "鼠标调整控制", "sunrise_inventory.category.sorting": "排序按钮", "sunrise_inventory.setting.mouse_tweaks": "鼠标调整控制", "sunrise_inventory.setting.mouse_tweaks.tooltip": "右键拖动每次放一个物品，左键拖动合并手持物品，Shift + 左键拖动移动所有槽位。", "sunrise_inventory.setting.mouse_tweaks_wheel": "滚轮移动物品", "sunrise_inventory.setting.mouse_tweaks_wheel.tooltip": "向下把槽位中的一个物品送到另一侧，向上取回一个。", "sunrise_inventory.setting.sort": "排序按钮", "sunrise_inventory.setting.sort.tooltip": "按创造模式标签页顺序排序物品栏、箱子、木桶、末影箱和潜影盒，并合并堆叠。", "sunrise_inventory.setting.sort_key": "排序快捷键", "sunrise_inventory.setting.sort_key.tooltip": "排序光标下的部分。点击后按一个键；按 Escape 取消绑定。"}, "/sunrise-native-mods/jei/assets/jei/lang/en_us.json": {"_comment": "Config", "jei.tooltip.config": "JEI Config", "jei.tooltip.config.open.quick": "Click for the JEI Quick Config Menu.", "jei.tooltip.config.open.full": "Click again to open the config screen.", "jei.tooltip.config.open.full.direct": "Click to open the config screen.", "jei.config.client.quickMenu": "JEI Quick Menu", "jei.config.client.bookmarkList.bookmarkPreviewMode": "Recipe Bookmark Previews", "jei.config.client.bookmarkList.bookmarkPreviewMode.description": "Choose when recipe previews and extra details appear on recipe bookmarks. The Shift option uses the configured bookmark details key.", "jei.config.client.bookmarkList.bookmarkPreviewMode.value.DISABLED": "Disabled", "jei.config.client.bookmarkList.bookmarkPreviewMode.value.DISABLED.description": "Hide recipe previews on recipe bookmarks.", "jei.config.client.bookmarkList.bookmarkPreviewMode.value.SHIFT": "Visible with Shift", "jei.config.client.bookmarkList.bookmarkPreviewMode.value.SHIFT.description": "Show recipe previews and extra details while holding the bookmark details key (Shift by default).", "jei.config.client.bookmarkList.bookmarkPreviewMode.value.ALWAYS": "Always Visible", "jei.config.client.bookmarkList.bookmarkPreviewMode.value.ALWAYS.description": "Show recipe previews and extra details without holding a key.", "jei.tooltip.show.recipes": "Show all recipes", "jei.tooltip.show.all.recipes.hotkey": "%s to show all recipes.", "jei.tooltip.delete.item": "Click to delete.", "jei.tooltip.liquid.amount.with.capacity": "%s / %s mB", "jei.tooltip.liquid.amount": "%s mB", "jei.tooltip.liquid.flowing": "%s (Flowing)", "jei.tooltip.transfer": "Move Items", "jei.tooltip.recipe.any": "Any %s", "jei.tooltip.recipe.any_fuel": "Any Fuel", "jei.tooltip.recipe.tag": "%s Tag:", "jei.tooltip.recipe.slot.options": "Hold %s to pin this tooltip, then click an ingredient to view recipes.", "jei.tooltip.item.colors": "Colors: %s", "jei.tooltip.item.search.aliases": "Search Aliases:", "jei.tooltip.shapeless.recipe": "Shapeless Recipe", "jei.tooltip.cheat.mode.button.enabled": "Cheat mode enabled.", "jei.tooltip.cheat.mode.how.to.disable.hotkey": "Press \"%s\" to toggle it.", "jei.tooltip.cheat.mode.how.to.disable.hover.config.button.hotkey": "Press \"%s\" here to toggle it.", "jei.tooltip.recipe.by": "Recipe By: %s", "jei.tooltip.recipe.id": "Recipe ID: %s", "jei.tooltip.not.enough.space": "The area on the right-hand side of this screen is too small for the JEI ingredient list overlay to display.", "jei.tooltip.ingredient.list.disabled": "JEI overlays are hidden.", "jei.tooltip.ingredient.list.disabled.how.to.fix": "Press \"%s\" to show them again.", "jei.tooltip.ingredient.list.hidden.when.not.searching": "Search to show ingredients.", "jei.tooltip.ingredient.list.show.always.hotkey": "%s: Always show ingredients.", "jei.tooltip.bookmarks.enable": "Show JEI Bookmarks", "jei.tooltip.bookmarks.disable": "Hide JEI Bookmarks", "jei.tooltip.bookmarks.usage.nokey": "Add a key binding for JEI bookmarks in your Controls settings.", "jei.tooltip.bookmarks.usage.key": "Hover over an ingredient and press \"%s\" to bookmark it.", "jei.tooltip.bookmarks.not.enough.space": "The area on the left-hand side of this screen is too small for the JEI bookmark list overlay to display.", "jei.tooltip.bookmarks.recipe.add": "Bookmark this recipe.", "jei.tooltip.bookmarks.recipe.remove": "Remove the bookmark for this recipe.", "jei.tooltip.bookmarks.tooltips.usage": "[Hold \"%s\" for recipe details]", "jei.tooltip.bookmarks.tooltips.transfer.usage": "[Press \"%s\" to craft one]", "jei.tooltip.bookmarks.tooltips.transfer.max.usage": "[Press \"%s\" to craft many]", "jei.tooltip.bookmarks.preview.pin.usage": "[Hold \"%s\" to pin this preview, then click an ingredient to view recipes]", "jei.tooltip.lookupHistory.enable": "Show JEI Lookup History", "jei.tooltip.lookupHistory.disable": "Hide JEI Lookup History", "jei.tooltip.lookupHistory.usage": "Shows a list of the ingredients recently used for looking up recipes.", "jei.tooltip.recipe.tooltips.craft.ingredients": "Ingredients summary:", "jei.tooltip.recipe.sort.bookmarks.first.enabled": "Show bookmarked recipes first (enabled).", "jei.tooltip.recipe.sort.bookmarks.first.disabled": "Show bookmarked recipes first (disabled).", "jei.tooltip.recipe.sort.craftable.first.enabled": "Show craftable recipes first (enabled).", "jei.tooltip.recipe.sort.craftable.first.disabled": "Show craftable recipes first (disabled).", "jei.tooltip.error.recipe.transfer.missing": "Missing Items", "jei.tooltip.error.recipe.transfer.inventory.full": "Inventory is too full.", "jei.tooltip.error.recipe.transfer.no.server": "The server must have JEI installed.", "jei.tooltip.error.recipe.transfer.too.large.player.inventory": "Recipe is too large to craft in the 2x2 player crafting grid.", "jei.tooltip.error.crash": "This ingredient crashed when getting its tooltip. Please see the client logs for details.", "jei.tooltip.error.render.crash": "This ingredient crashed when being rendered. Please see the client logs for details.", "jei.chat.error.no.cheat.permission.1": "You do not have permission to use JEI's cheat mode.", "jei.chat.error.no.cheat.permission.disabled": "On this server, it is disabled for all players.", "jei.chat.error.no.cheat.permission.enabled": "On this server, only the following types of players can use it:", "jei.chat.error.no.cheat.permission.creative": "players who are in the creative mode", "jei.chat.error.no.cheat.permission.op": "players who have an operator status (/op)", "jei.chat.error.no.cheat.permission.give": "players who can use the \"/give\" command", "key.category.jei.overlays": "JEI (Overlays)", "key.jei.toggleOverlay": "Show/Hide JEI Overlays", "key.jei.toggleOverlay.description": "Show or hide the ingredient and bookmark overlays.", "key.jei.toggleOverlay.context": "a GUI is open", "key.jei.focusSearch": "Select Search Bar", "key.jei.focusSearch.description": "Move keyboard focus to the JEI search field.", "key.jei.focusSearch.context": "a GUI is open", "key.jei.previousPage": "Previous Page", "key.jei.previousPage.description": "Go to the previous page in JEI overlay lists.", "key.jei.previousPage.context": "a GUI is open", "key.jei.nextPage": "Next Page", "key.jei.nextPage.description": "Go to the next page in JEI overlay lists.", "key.jei.nextPage.context": "a GUI is open", "key.jei.toggleBookmarkOverlay": "Show/Hide Bookmarked Ingredients", "key.jei.toggleBookmarkOverlay.description": "Show or hide the bookmarked ingredients overlay.", "key.jei.toggleBookmarkOverlay.context": "a GUI is open", "key.category.jei.recipe.gui": "JEI (Recipes)", "key.jei.recipeBack": "Previous Recipe", "key.jei.recipeBack.description": "Go back to the previous recipe lookup.", "key.jei.recipeBack.context": "a GUI is open", "key.jei.recipeForward": "Next Recipe", "key.jei.recipeForward.description": "Go forward to the next recipe lookup.", "key.jei.recipeForward.context": "a GUI is open", "key.jei.previousCategory": "Previous Recipe Category", "key.jei.previousCategory.description": "Move to the previous recipe category.", "key.jei.previousCategory.context": "a GUI is open", "key.jei.nextCategory": "Next Recipe Category", "key.jei.nextCategory.description": "Move to the next recipe category.", "key.jei.nextCategory.context": "a GUI is open", "key.jei.previousRecipePage": "Previous Recipe Page", "key.jei.previousRecipePage.description": "Show the previous page of recipes in the current category.", "key.jei.previousRecipePage.context": "a GUI is open", "key.jei.nextRecipePage": "Next Recipe Page", "key.jei.nextRecipePage.description": "Show the next page of recipes in the current category.", "key.jei.nextRecipePage.context": "a GUI is open", "key.jei.pauseRecipeCycling": "Pause Recipe Ingredient Cycling", "key.jei.closeRecipeGui": "Close Recipes GUI", "key.jei.closeRecipeGui.description": "Close the recipe display and return to the previous screen.", "key.jei.closeRecipeGui.context": "a GUI is open", "key.category.jei.cheat.mode": "JEI (Cheat Mode)", "key.jei.toggleCheatMode": "Toggle Cheat Mode", "key.jei.toggleCheatMode.description": "Turn cheat mode on or off.", "key.jei.toggleCheatMode.context": "a GUI is open", "key.jei.cheatOneItem": "Cheat One Item", "key.jei.cheatOneItem.description": "Give one copy of that ingredient.", "key.jei.cheatOneItem.context": "hovering over an ingredient with cheat mode available", "key.jei.cheatOneItem2": "Cheat One Item (Alternate)", "key.jei.cheatOneItem2.description": "Give one copy of that ingredient.", "key.jei.cheatOneItem2.context": "hovering over an ingredient with cheat mode available", "key.jei.cheatItemStack": "Cheat One Stack", "key.jei.cheatItemStack.description": "Give one full stack of that ingredient.", "key.jei.cheatItemStack.context": "hovering over an ingredient with cheat mode available", "key.jei.cheatItemStack2": "Cheat One Stack (Alternate)", "key.jei.cheatItemStack2.description": "Give one full stack of that ingredient.", "key.jei.cheatItemStack2.context": "hovering over an ingredient with cheat mode available", "key.jei.cheatOneItemToInventory": "Cheat One Item to Inventory", "key.jei.cheatOneItemToInventory.description": "Give one copy of the hovered ingredient directly to your inventory, including ingredients in recipes.", "key.jei.cheatOneItemToInventory.context": "hovering over an ingredient with cheat mode available", "key.jei.cheatItemStackToInventory": "Cheat One Stack to Inventory", "key.jei.cheatItemStackToInventory.description": "Give one full stack of the hovered ingredient directly to your inventory, including ingredients in recipes.", "key.jei.cheatItemStackToInventory.context": "hovering over an ingredient with cheat mode available", "key.category.jei.hover.config.button": "JEI (Hovering With Mouse Over Config Button)", "key.jei.toggleCheatModeConfigButton": "Toggle Cheat Mode", "key.jei.toggleCheatModeConfigButton.description": "Turn cheat mode on or off.", "key.jei.toggleCheatModeConfigButton.context": "hovering over the JEI config button", "key.jei.toggleHideIngredientsWhenNotSearching": "Toggle Hide Ingredients When Not Searching", "key.jei.toggleHideIngredientsWhenNotSearching.description": "Toggle hiding the ingredient list when the search is empty.", "key.jei.toggleHideIngredientsWhenNotSearching.context": "hovering over the JEI config button", "key.category.jei.edit.mode": "JEI (Edit Mode)", "key.jei.toggleEditMode": "Toggle Hide Ingredients Mode", "key.jei.toggleEditMode.description": "Turn hide ingredients mode on or off.", "key.jei.toggleEditMode.context": "a GUI is open", "key.jei.toggleHideIngredient": "Hide Ingredient", "key.jei.toggleHideIngredient.description": "Hide or unhide that ingredient.", "key.jei.toggleHideIngredient.context": "hovering over an ingredient", "key.jei.toggleWildcardHideIngredient": "Hide Ingredient (With Wildcard)", "key.jei.toggleWildcardHideIngredient.description": "Hide or unhide matching variants of that ingredient.", "key.jei.toggleWildcardHideIngredient.context": "hovering over an ingredient", "key.category.jei.mouse.hover": "JEI (Hovering With Mouse)", "key.jei.bookmark": "Add/Remove Bookmark", "key.jei.bookmark.description": "Add or remove a bookmark for the hovered ingredient.", "key.jei.bookmark.context": "hovering over JEI with the mouse", "key.jei.showRecipe": "Show Recipe for Hovered Ingredient", "key.jei.showRecipe.description": "Show recipes that create the hovered ingredient.", "key.jei.showRecipe.context": "hovering over JEI with the mouse", "key.jei.showRecipe2": "Show Recipe for Hovered Ingredient (Alternate)", "key.jei.showRecipe2.description": "Show recipes that create the hovered ingredient.", "key.jei.showRecipe2.context": "hovering over JEI with the mouse", "key.jei.showUses": "Show Uses for Hovered Ingredient", "key.jei.showUses.description": "Show recipes that use the hovered ingredient.", "key.jei.showUses.context": "hovering over JEI with the mouse", "key.jei.showUses2": "Show Uses for Hovered Ingredient (Alternate)", "key.jei.showUses2.description": "Show recipes that use the hovered ingredient.", "key.jei.showUses2.context": "hovering over JEI with the mouse", "key.jei.transferRecipeBookmark": "Craft Bookmarked Recipe (One)", "key.jei.transferRecipeBookmark.description": "Transfer one recipe from that bookmark when recipe transfer is available.", "key.jei.transferRecipeBookmark.context": "hovering over a JEI bookmark", "key.jei.maxTransferRecipeBookmark": "Craft Bookmarked Recipe (Many)", "key.jei.maxTransferRecipeBookmark.description": "Transfer as many recipes as possible from that bookmark.", "key.jei.maxTransferRecipeBookmark.context": "hovering over a JEI bookmark", "key.jei.quickMove": "Quick Move Ghost Item", "key.jei.quickMove.description": "Move the hovered ghost ingredient into the focused slot when supported.", "key.jei.quickMove.context": "hovering over JEI with the mouse", "key.jei.shareToChat": "Share Item to Chat", "key.category.jei.search": "JEI (Search Filter)", "key.jei.clearSearchBar": "Clear Search Filter", "key.jei.clearSearchBar.description": "Clear the search text.", "key.jei.clearSearchBar.context": "hovering over the JEI search field", "key.jei.previousSearch": "Previous Search", "key.jei.previousSearch.description": "Restore the previous search text.", "key.jei.previousSearch.context": "the JEI search field is focused", "key.jei.nextSearch": "Next Search", "key.jei.nextSearch.description": "Restore the next search text after going back through search history.", "key.jei.nextSearch.context": "the JEI search field is focused", "key.category.jei.dev.tools": "JEI (Dev Tools)", "key.jei.copy.recipe.id": "Copy Recipe ID to Clipboard", "key.jei.copy.recipe.id.description": "Copy the current recipe ID to the clipboard.", "key.jei.copy.recipe.id.context": "a GUI is open", "jei.config": "JEI Config", "jei.config.client.ingredientList.overlaysEnabled": "Show JEI Overlays", "jei.config.client.ingredientList.overlaysEnabled.description": "Show or hide the ingredient and bookmark overlays. This preference is saved across game launches.", "jei.config.client.ingredientList.overlaysEnabled.value.true.description": "Show JEI's ingredient and bookmark overlays.", "jei.config.client.ingredientList.overlaysEnabled.value.false.description": "Hide JEI's ingredient and bookmark overlays.", "jei.config.client.bookmarkList.bookmarkOverlayEnabled": "Show Bookmark Overlay", "jei.config.client.bookmarkList.bookmarkOverlayEnabled.description": "Show or hide the bookmark overlay for the current session when JEI overlays are enabled. This value is not saved to the configuration file.", "jei.config.client.bookmarkList.bookmarkOverlayEnabled.value.true.description": "Show bookmarked ingredients when JEI overlays are enabled.", "jei.config.client.bookmarkList.bookmarkOverlayEnabled.value.false.description": "Hide the bookmark overlay.", "jei.config.client.cheating.cheatModeEnabled": "Enable Cheat Mode", "jei.config.client.cheating.cheatModeEnabled.description": "Turn cheat mode on or off for the current session. This value is not saved to the configuration file. The server must allow JEI cheats.", "jei.config.client.cheating.cheatModeEnabled.value.true.description": "Enable cheat mode, subject to server permission.", "jei.config.client.cheating.cheatModeEnabled.value.false.description": "Disable cheat mode.", "jei.config.client.advanced.editModeEnabled": "Enable Hide Ingredients Mode", "jei.config.client.advanced.editModeEnabled.description": "Turn ingredient hiding mode on or off for the current session. This value is not saved to the configuration file.", "jei.config.client.advanced.editModeEnabled.value.true.description": "Allow ingredients to be hidden or unhidden from JEI.", "jei.config.client.advanced.editModeEnabled.value.false.description": "Use ingredients normally without hiding or unhiding them.", "jei.config.server": "JEI Server Config", "jei.config.server.permissions": "Server Cheat Permissions", "jei.config.server.permissions.description": "Choose who can use JEI cheat mode on this server.", "jei.config.server.permissions.enableCheatModeForOp": "Allow Cheat Mode for Operators", "jei.config.server.permissions.enableCheatModeForOp.description": "Allow players with operator status (/op) to use JEI cheat mode.", "jei.config.server.permissions.enableCheatModeForCreative": "Allow Cheat Mode in Creative Mode", "jei.config.server.permissions.enableCheatModeForCreative.description": "Allow players in Creative Mode to use JEI cheat mode.", "jei.config.server.permissions.enableCheatModeForGive": "Allow Cheat Mode with Give Permission", "jei.config.server.permissions.enableCheatModeForGive.description": "Allow players who can use the /give command to use JEI cheat mode.", "jei.config.title": "%MODNAME Config", "jei.config.valid": "Valid", "jei.config.mode": "Mode", "jei.config.mode.description": "Change the mode that JEI is operating in.", "jei.config.mode.cheatItemsEnabled": "Cheat Mode", "jei.config.mode.cheatItemsEnabled.description": "Give items instead of showing the recipe.", "jei.config.mode.editEnabled": "Hide Ingredients Mode", "jei.config.mode.editEnabled.description": "Hide or unhide ingredients by clicking them in the ingredient list overlay.", "jei.config.interface": "Interface", "jei.config.interface.description": "Options related to the user interface.", "jei.config.interface.overlayEnabled": "Show Ingredient List Overlay", "jei.config.interface.overlayEnabled.description": "Show the ingredient list overlay next to open GUIs.", "jei.config.interface.bookmarkOverlayEnabled": "Show Bookmark List Overlay", "jei.config.interface.bookmarkOverlayEnabled.description": "Show the bookmark list overlay next to open GUIs.", "jei.config.client.cheating": "Cheats", "jei.config.client.cheating.description": "Options for giving ingredients from JEI in cheat mode.", "jei.config.client.cheating.giveMode": "Cheated Ingredient Destination", "jei.config.client.cheating.giveMode.description": "Choose where cheated ingredients go after they are taken from JEI.", "jei.config.client.cheating.cheatToHotbarUsingHotkeysEnabled": "Cheat Items into Hotbar with Hotkeys", "jei.config.client.cheating.cheatToHotbarUsingHotkeysEnabled.description": "Allow JEI hotkeys to place cheated ingredients directly into hotbar slots.", "jei.config.client.cheating.showHiddenIngredients": "Show Hidden Ingredients in JEI", "jei.config.client.cheating.showHiddenIngredients.description": "Show ingredients that normally do not appear in the creative inventory.", "jei.config.client.bookmarks": "Bookmarks", "jei.config.client.bookmarks.description": "Options for saving ingredients to the bookmark list.", "jei.config.client.tooltips": "Tooltips", "jei.config.client.tooltips.description": "Options for extra information shown in tooltips.", "jei.config.client.tooltips.showCreativeTabNamesEnabled": "Show Creative Tab Names", "jei.config.client.tooltips.showCreativeTabNamesEnabled.description": "Show which creative inventory tab an ingredient appears in.", "jei.config.client.tooltips.tagContentTooltipEnabled": "Show Tag Contents", "jei.config.client.tooltips.tagContentTooltipEnabled.description": "When a recipe accepts any ingredient from a tag, show the matching ingredients in the tooltip.", "jei.config.client.tooltips.hideSingleTagContentTooltipEnabled": "Hide One-Item Tag Contents", "jei.config.client.tooltips.hideSingleTagContentTooltipEnabled.description": "Hide the tag contents line when a recipe tag only accepts one ingredient.", "jei.config.client.lookups": "Lookups", "jei.config.client.lookups.description": "Options for choosing which related recipes and uses JEI includes.", "jei.config.client.lookups.lookupFluidContentsEnabled": "Look Up Fluids Inside Items", "jei.config.client.lookups.lookupFluidContentsEnabled.description": "When looking up recipes for a bucket or other fluid container, also include recipes for the fluid inside.", "jei.config.client.lookups.lookupBlockTagsEnabled": "Look Up Matching Block Tags", "jei.config.client.lookups.lookupBlockTagsEnabled.description": "When looking up recipes for a block item, also include recipes that use matching block tags.", "jei.config.client.lookupHistory": "History", "jei.config.client.lookupHistory.description": "Options for the list of ingredients recently used for recipe and use lookups.", "jei.config.client.input": "Controls", "jei.config.client.input.description": "Keyboard, mouse, and scrolling options.", "jei.config.client.input.mouse": "Mouse", "jei.config.client.input.mouse.description": "Options for dragging and resizing with the mouse.", "jei.config.client.input.scrolling": "Scrolling", "jei.config.client.input.scrolling.description": "Options for mouse-wheel scrolling.", "jei.config.client.input.keyBindings": "Key Bindings", "jei.config.client.input.keyBindings.description": "Keyboard and mouse shortcuts for JEI actions.", "jei.config.client.input.guiResizeEnabled": "Enable GUI Resizing", "jei.config.client.input.guiResizeEnabled.description": "Resize the recipe screen, ingredient list, bookmarks, and lookup history by dragging their edges or corners.", "jei.config.client.input.dragDelayInMilliseconds": "Mouse Drag Start Delay", "jei.config.client.input.dragDelayInMilliseconds.description": "How long a mouse button must be held before JEI treats the action as dragging.", "jei.config.client.input.smoothScrollingEnabled": "Smooth Scrolling", "jei.config.client.input.smoothScrollingEnabled.description": "Scroll JEI lists smoothly instead of moving one row at a time.", "jei.config.client.input.smoothScrollRate": "Smooth Scroll Distance", "jei.config.client.input.smoothScrollRate.description": "How far JEI scrolls for each mouse-wheel step when smooth scrolling is enabled.", "jei.config.client.input.recipeSlotCyclingEnabled": "Recipe Slot Cycling", "jei.config.client.input.recipeSlotCyclingEnabled.description": "Automatically cycle through ingredients in recipe slots over time.", "jei.config.client.performance": "Performance", "jei.config.client.performance.description": "Options that trade speed for lower memory use.", "jei.config.client.advanced": "Advanced", "jei.config.client.advanced.description": "Options for troubleshooting and unusual cases.", "jei.config.client.advanced.catchRenderErrorsEnabled": "Prevent Ingredient Render Crashes", "jei.config.client.advanced.catchRenderErrorsEnabled.description": "Show an error placeholder when an ingredient fails to draw, instead of crashing the game.", "jei.config.client.advanced.recipeSyncWarningEnabled": "Recipe Sync Warning", "jei.config.client.advanced.recipeSyncWarningEnabled.description": "Show a chat warning when the server doesn't provide synced recipes to JEI (e.g. vanilla servers, or servers without JEI installed).", "jei.config.client.sorting": "Sorting", "jei.config.client.sorting.description": "Options for ordering recipes and ingredients.", "jei.config.client.search": "Search", "jei.config.client.search.description": "Options for what JEI checks when filtering the ingredient list.", "jei.config.client.search.completion": "Completion", "jei.config.client.search.completion.description": "Options for suggestions shown while typing in the search bar.", "jei.config.client.search.matching": "Matching", "jei.config.client.search.matching.description": "Choose which ingredient details and alternate names are searched.", "jei.config.client.search.searchCompletionEnabled": "Search Completion", "jei.config.client.search.searchCompletionEnabled.description": "Show search completion suggestions in the JEI search bar.", "jei.config.client.search.maxSearchCompletionRows": "Maximum Visible Suggestions", "jei.config.client.search.maxSearchCompletionRows.description": "Maximum number of search completion suggestions shown at once.", "jei.config.client.search.modNameSearchMode": "Search Mod Names", "jei.config.client.search.modNameSearchMode.description": "Search by the name of the mod that adds each ingredient. Prefix: @", "jei.config.client.search.tagSearchMode": "Search Ingredient Tags", "jei.config.client.search.tagSearchMode.description": "Search tags that group related ingredients, such as logs or ingots. Prefix: #", "jei.config.client.search.tooltipSearchMode": "Search Tooltip Text", "jei.config.client.search.tooltipSearchMode.description": "Search words shown in ingredient tooltips. Prefix: $", "jei.config.client.search.colorSearchMode": "Search Color Names", "jei.config.client.search.colorSearchMode.description": "Search ingredients by their main color. Prefix: ^", "jei.config.client.search.identifierSearchMode": "Search Ingredient IDs", "jei.config.client.search.identifierSearchMode.description": "Search ingredient IDs like minecraft:stone. Prefix: &", "jei.config.client.search.creativeTabSearchMode": "Search Creative Inventory Tabs", "jei.config.client.search.creativeTabSearchMode.description": "Search by the creative inventory tab that contains an ingredient. Prefix: %", "jei.config.client.search.searchAdvancedTooltips": "Search Advanced Tooltip Text", "jei.config.client.search.searchAdvancedTooltips.description": "Include the extra tooltip text shown when Minecraft advanced tooltips are enabled with F3 + H.", "jei.config.client.search.searchModIds": "Search Mod IDs", "jei.config.client.search.searchModIds.description": "Let mod-name search also match mod IDs, like minecraft.", "jei.config.client.search.searchModAliases": "Search Extra Mod Names", "jei.config.client.search.searchModAliases.description": "Let mod-name search match extra names added by mods and plugins.", "jei.config.client.search.searchShortModNames": "Search Mod Name Initials", "jei.config.client.search.searchShortModNames.description": "Let mod-name search match the first letters of each word in a mod name.", "jei.config.client.search.searchIngredientAliases": "Search Extra Ingredient Names", "jei.config.client.search.searchIngredientAliases.description": "Let ingredient search match extra names added by mods and plugins.", "jei.search.completion.prefix.modName": "Search mod names", "jei.search.completion.prefix.tag": "Search tag names", "jei.search.completion.prefix.tooltip": "Search tooltips", "jei.search.completion.prefix.creativeTab": "Search creative tabs", "jei.search.completion.prefix.color": "Search colors", "jei.search.completion.prefix.identifier": "Search identifiers", "jei.search.completion.operator.not": "NOT: exclude results matching this token", "jei.search.completion.operator.or": "OR: combine with another search group", "jei.config.client.lists": "Lists", "jei.config.client.lists.description": "Options shared by the ingredient and bookmark lists.", "jei.config.client.lists.drawBackground": "Background Style", "jei.config.client.lists.drawBackground.description": "Choose the background behind the ingredient, bookmark, and lookup history lists.", "jei.config.client.lists.navigationMode": "Navigation Mode", "jei.config.client.lists.navigationMode.description": "Choose how to move through the ingredient and bookmark lists.", "jei.config.client.lists.navigationVisibility": "Navigation Visibility", "jei.config.client.lists.navigationVisibility.description": "Choose when navigation controls are shown for the ingredient and bookmark lists. Also sets the default for recipe scrollbars.", "jei.config.client.lists.shrinkToFit": "Shrink to Fit", "jei.config.client.lists.shrinkToFit.description": "Reduce the height of the ingredient and bookmark lists when fewer rows are needed to show all ingredients.", "jei.config.client.ingredientList": "Ingredient List", "jei.config.client.ingredientList.description": "Options for the ingredient list shown on the right side of the screen.", "jei.config.client.ingredientList.maxRows": "Maximum Ingredient List Rows", "jei.config.client.ingredientList.maxRows.description": "Limit how many ingredient rows can be shown at once.", "jei.config.client.ingredientList.maxColumns": "Maximum Ingredient List Columns", "jei.config.client.ingredientList.maxColumns.description": "Limit how many ingredient columns can be shown at once.", "jei.config.client.ingredientList.alignment": "Ingredient List Alignment", "jei.config.client.ingredientList.alignment.description": "Choose where the ingredient list sits when there is extra space around it.", "jei.config.client.ingredientList.horizontalAlignment": "Horizontal Alignment", "jei.config.client.ingredientList.horizontalAlignment.description": "Horizontal alignment of the ingredient list inside the available area.", "jei.config.client.ingredientList.verticalAlignment": "Vertical Alignment", "jei.config.client.ingredientList.verticalAlignment.description": "Vertical alignment of the ingredient list inside the available area.", "jei.config.client.ingredientList.layoutMode": "Layout Mode", "jei.config.client.ingredientList.layoutMode.description": "Choose how the ingredient list uses the available screen space.", "jei.config.client.bookmarkList": "Bookmark List", "jei.config.client.bookmarkList.description": "Options for saved bookmarks and the bookmark list shown on the left side of the screen.", "jei.config.client.bookmarkList.maxRows": "Maximum Bookmark List Rows", "jei.config.client.bookmarkList.maxRows.description": "Limit how many bookmark rows can be shown at once.", "jei.config.client.bookmarkList.maxColumns": "Maximum Bookmark List Columns", "jei.config.client.bookmarkList.maxColumns.description": "Limit how many bookmark columns can be shown at once.", "jei.config.client.bookmarkList.alignment": "Bookmark List Alignment", "jei.config.client.bookmarkList.alignment.description": "Choose where the bookmark list sits when there is extra space around it.", "jei.config.client.bookmarkList.horizontalAlignment": "Horizontal Alignment", "jei.config.client.bookmarkList.horizontalAlignment.description": "Horizontal alignment of the bookmark list inside the available area.", "jei.config.client.bookmarkList.verticalAlignment": "Vertical Alignment", "jei.config.client.bookmarkList.verticalAlignment.description": "Vertical alignment of the bookmark list inside the available area.", "jei.config.client.bookmarkList.layoutMode": "Layout Mode", "jei.config.client.bookmarkList.layoutMode.description": "Choose how the bookmark list uses the available screen space.", "jei.config.client.advanced.itemBlacklist": "Ingredient Blacklist", "jei.config.client.advanced.itemBlacklist.description": "List of ingredients that should not be displayed in the ingredient list overlay. Format: modId[:name[:meta]]. The hide ingredients mode will automatically add or remove entries here.", "jei.config.client.advanced.maxColumns": "Max Overlay Width", "jei.config.client.advanced.maxColumns.description": "The maximum width of the ingredient and bookmark list overlays.", "jei.config.modIdFormat.modName": "Mod Names", "jei.config.modIdFormat.modName.description": "Options for showing mod names in item tooltips.", "jei.config.modIdFormat.modName.modNameFormat": "Mod Name Tooltip Style", "jei.config.modIdFormat.modName.modNameFormat.description": "Choose how mod names appear in item tooltips. Remove all styles to hide mod names.", "jei.config.debug.debug": "Debug", "jei.config.debug.debug.description": "Options for testing and debugging JEI.", "jei.config.debug.debug.debugIngredientsEnabled": "Debug Ingredients", "jei.config.debug.debug.debugIngredientsEnabled.description": "Log added and updated ingredients in JEI's ingredient filter.", "jei.config.debug.debug.debugGuis": "Debug GUIs", "jei.config.debug.debug.debugGuis.description": "Show extra GUI debugging tools.", "jei.config.debug.debug.debugInputs": "Debug Inputs", "jei.config.debug.debug.debugInputs.description": "Show extra input debugging tools.", "jei.config.debug.debug.debugInfoTooltipsEnabled": "Debug Info Tooltips", "jei.config.debug.debug.debugInfoTooltipsEnabled.description": "Add debug information to ingredient tooltips when advanced tooltips are enabled.", "jei.config.debug.debug.logSuffixTreeStats": "Log Search Statistics", "jei.config.debug.debug.logSuffixTreeStats.description": "Write search performance information to the log.", "jei.config.colors.colors": "Colors", "jei.config.colors.colors.description": "Options for color-name search.", "jei.config.colors.colors.searchColors": "Color Names for Search", "jei.config.colors.colors.searchColors.description": "Choose the color names JEI can match when color search is enabled.", "gui.jei.search": "Ingredient Filter", "gui.jei.editMode.description": "JEI Hide Ingredients Mode:", "gui.jei.editMode.description.hide": "Press \"%s\" to hide.", "gui.jei.editMode.description.hide.wild": "Press \"%s\" to hide by wildcard.", "gui.jei.category.craftingTable": "Crafting", "gui.jei.category.stoneCutter": "Stonecutting", "gui.jei.category.smelting": "Smelting", "gui.jei.category.smoking": "Smoking", "gui.jei.category.blasting": "Blasting", "gui.jei.category.campfire": "Campfire Cooking", "gui.jei.category.smelting.experience": "%s XP", "gui.jei.category.smelting.time.seconds": "%ss", "gui.jei.category.smelting_fuel": "Smelting Fuel", "gui.jei.category.smoking_fuel": "Smoking Fuel", "gui.jei.category.blasting_fuel": "Blasting Fuel", "gui.jei.category.fuel.smeltCount.single": "Smelts 1 item", "gui.jei.category.fuel.smeltCount": "Smelts %s items", "gui.jei.category.brewing": "Brewing", "gui.jei.category.brewing.steps": "Steps: %s", "gui.jei.category.compostable": "Composting", "gui.jei.category.compostable.chance": "Chance: %s%%", "gui.jei.category.grindstone": "Grinding", "gui.jei.category.grindstone.experience": "%s to %s XP", "gui.jei.category.itemInformation": "Information", "gui.jei.category.tagInformation": "%s Tags", "gui.jei.category.tagInformation.block": "Block Tags", "gui.jei.category.tagInformation.fluid": "Fluid Tags", "gui.jei.category.tagInformation.item": "Item Tags", "gui.jei.category.recipe.crashed": "This recipe crashed. Please see the client logs for details.", "jei.message.mezzConfigGui": "Install the \"MezzConfig GUI\" mod to access the in-game config", "jei.message.config.folder": "Or click here to open the JEI config folder instead", "jei.message.copy.recipe.id.success": "The following recipe ID was copied to the clipboard: %s", "jei.message.copy.recipe.id.failure": "Failed to copy the recipe ID to the clipboard because the ID is unknown", "jei.message.missing.recipes.from.server": "JEI is missing recipes. Please install JEI on the server to sync recipes to the client.\nSince Minecraft 1.21.2, recipes are stored on the server and not the client.", "jei.message.server.recipe.sync.error": "This server sent recipes to JEI, but none were usable. JEI cannot show this server's recipes. Check the server's JEI setup, datapacks, and recipe mods.", "jei.message.server.recipe.sync.vanilla": "This is a vanilla server. JEI is showing default recipes from your client, which may be different if the server uses datapacks. Install NeoForge or Fabric on the server, along with JEI, to show the server's recipes correctly.", "jei.message.server.recipe.sync.unavailable": "This %s server does not provide recipes to JEI. JEI is showing default recipes from your client, which may be different on the server.", "jei.message.server.recipe.sync.jei.missing": "This %s server does not have JEI installed. JEI is showing default recipes from your client, which may be different on the server. Install JEI on the server to show the server's recipes correctly.", "jei.key.combo.shift": "SHIFT + %s", "jei.key.combo.control": "CTRL + %s", "jei.key.combo.command": "CMD + %s", "jei.key.command": "Command", "jei.key.command.short": "Cmd", "jei.key.command.tiny": "Cmd", "jei.key.combo.alt": "ALT + %s", "jei.key.shift": "SHIFT", "jei.key.mouse.left": "CLICK", "jei.key.mouse.right": "RIGHT-CLICK", "description.jei.wooden.door.1": "Wooden doors allow you to block monsters from entering your building.\\nTesting sentences.", "description.jei.wooden.door.2": "Clicking on a door changes its state from open to closed and vice versa.", "description.jei.wooden.door.3": "Wooden doors can be opened/closed via redstone circuits.", "description.jei.debug.formatting.1": "Testing %s formatting replacements.", "description.jei.debug.formatting.2": "Testing %s %s formatting replacements.", "description.jei.debug.formatting.3": "%s nested", "jei.alias.panda.spawn.egg": "endangered", "jei.alias.villager.spawn.egg": "HMMM", "jei.config.client.search.centerSearch.standard": "Bottom Right", "jei.config.client.search.centerSearch.standard.description": "Place the search bar in the lower-right corner.", "jei.config.client.search.centerSearch.centered": "Bottom Center", "jei.config.client.search.centerSearch.centered.description": "Center the search bar at the bottom of the screen.", "jei.config.client.cheating.giveMode.inventory.description": "Add cheated ingredients directly to your inventory.", "jei.config.client.cheating.giveMode.mouse_pickup.description": "Put cheated ingredients on your cursor, as if picked up from a slot.", "jei.config.client.bookmarkList.addBookmarksToFrontEnabled.end": "End of List", "jei.config.client.bookmarkList.addBookmarksToFrontEnabled.end.description": "Add new bookmarks to the end of the bookmark list.", "jei.config.client.bookmarkList.addBookmarksToFrontEnabled.front": "Front of List", "jei.config.client.bookmarkList.addBookmarksToFrontEnabled.front.description": "Add new bookmarks to the front of the bookmark list.", "jei.config.client.lookups.displaySide.left.description": "Show lookup history on the left side of the screen.", "jei.config.client.lookups.displaySide.right.description": "Show lookup history on the right side of the screen.", "jei.config.client.ingredientList.ingredientSortStages.mod_name.description": "Keep ingredients from the same mod together.", "jei.config.client.ingredientList.ingredientSortStages.ingredient_type.description": "Keep items, fluids, and other ingredient types separate.", "jei.config.client.ingredientList.ingredientSortStages.alphabetical.description": "Sort ingredients by name.", "jei.config.client.ingredientList.ingredientSortStages.creative_menu": "Creative Inventory", "jei.config.client.ingredientList.ingredientSortStages.creative_menu.description": "Sort items in the same order as the creative inventory.", "jei.config.client.ingredientList.ingredientSortStages.tag.description": "Keep ingredients with the same tags together.", "jei.config.client.ingredientList.ingredientSortStages.armor.description": "Sort armor by armor slot and protection.", "jei.config.client.ingredientList.ingredientSortStages.max_durability.description": "Show items with higher maximum durability first.", "jei.config.client.search.modNameSearchMode.enabled.description": "Match mod names from normal search text.", "jei.config.client.search.modNameSearchMode.require_prefix.description": "Match mod names only when @ is typed first, like @minecraft.", "jei.config.client.search.modNameSearchMode.disabled.description": "Do not search mod names.", "jei.config.client.search.tagSearchMode.enabled.description": "Match ingredient tags from normal search text.", "jei.config.client.search.tagSearchMode.require_prefix.description": "Match ingredient tags only when # is typed first, like #forge.", "jei.config.client.search.tagSearchMode.disabled.description": "Do not search ingredient tags.", "jei.config.client.search.tooltipSearchMode.enabled.description": "Match tooltip text from normal search text.", "jei.config.client.search.tooltipSearchMode.require_prefix.description": "Match tooltip text only when $ is typed first, like $damage.", "jei.config.client.search.tooltipSearchMode.disabled.description": "Do not search ingredient tooltips.", "jei.config.client.search.colorSearchMode.enabled.description": "Match color names from normal search text.", "jei.config.client.search.colorSearchMode.require_prefix.description": "Match color names only when ^ is typed first, like ^red.", "jei.config.client.search.colorSearchMode.disabled.description": "Do not search ingredients by color name.", "jei.config.client.search.identifierSearchMode.enabled.description": "Match ingredient IDs from normal search text.", "jei.config.client.search.identifierSearchMode.require_prefix.description": "Match ingredient IDs only when & is typed first, like &minecraft:stone.", "jei.config.client.search.identifierSearchMode.disabled.description": "Do not search ingredient IDs.", "jei.config.client.search.creativeTabSearchMode.enabled.description": "Match creative inventory tab names from normal search text.", "jei.config.client.search.creativeTabSearchMode.require_prefix.description": "Match creative inventory tab names only when % is typed first, like %building.", "jei.config.client.search.creativeTabSearchMode.disabled.description": "Do not search creative inventory tab names.", "jei.config.client.ingredientList.toastReflowEnabled": "Move Ingredient List Away from Toasts", "jei.config.client.ingredientList.toastReflowEnabled.description": "Move the top-right ingredient list when a toast notification appears, so the toast does not cover it.", "jei.config.client.ingredientList.toastReflowEnabled.value.true.description": "Move the ingredient list when toasts appear.", "jei.config.client.ingredientList.toastReflowEnabled.value.false.description": "Leave the ingredient list where it is.", "jei.config.client.ingredientList.compactInventoryEffects": "Compact Inventory Effects When Needed", "jei.config.client.ingredientList.compactInventoryEffects.description": "Use compact status effect icons when the full bars would overlap JEI. Disable to let JEI move around the full bars instead.", "jei.config.client.ingredientList.compactInventoryEffects.value.true.description": "Compact status effects only when they overlap JEI.", "jei.config.client.ingredientList.compactInventoryEffects.value.false.description": "Let Minecraft choose the status effect bar size.", "jei.config.client.ingredientList.hideIngredientsWhenNotSearching": "Hide Ingredients When Not Searching", "jei.config.client.ingredientList.hideIngredientsWhenNotSearching.description": "Hide ingredients when the search is empty.", "jei.config.client.ingredientList.hideIngredientsWhenNotSearching.value.true.description": "Hide ingredients when not searching.", "jei.config.client.ingredientList.hideIngredientsWhenNotSearching.value.false.description": "Always show ingredients.", "jei.config.client.search.centerSearch": "JEI Search Bar Position", "jei.config.client.search.centerSearch.description": "Choose where the JEI search bar appears.", "jei.config.client.recipes.recipeGuiHeight": "Maximum Recipe Screen Height", "jei.config.client.recipes.recipeGuiHeight.description": "Limit how tall the recipe screen can grow.", "jei.config.client.recipes.recipeGuiWidth": "Recipe Screen Width", "jei.config.client.recipes.recipeGuiWidth.description": "Preferred recipe screen width. The screen expands when a recipe needs more room. Drag its edges or corners to resize it.", "jei.config.client.recipes.navigationMode": "Recipe Navigation Mode", "jei.config.client.recipes.navigationMode.description": "Choose how to move through recipes within a category. Categories always use pages.", "jei.config.client.recipes.navigationMode.paged": "Paged", "jei.config.client.recipes.navigationMode.paged.description": "Use page buttons to move through recipes.", "jei.config.client.recipes.navigationMode.scrolling": "Scrolling", "jei.config.client.recipes.navigationMode.scrolling.description": "Use the mouse wheel or scroll bar to move through recipes within the selected category.", "jei.config.client.recipes.maxRecipeGuiColumns": "Maximum Recipe Columns", "jei.config.client.recipes.maxRecipeGuiColumns.description": "Limit how many columns of recipes can appear when the recipe screen is wide enough. Drag its edges or corners to make room for more columns.", "jei.config.client.cheating.cheatToHotbarUsingHotkeysEnabled.value.true.description": "Allow cheating ingredients into hotbar slots.", "jei.config.client.cheating.cheatToHotbarUsingHotkeysEnabled.value.false.description": "Do not cheat ingredients directly into hotbar slots.", "jei.config.client.cheating.showHiddenIngredients.value.true.description": "Show ingredients that are hidden from the creative inventory.", "jei.config.client.cheating.showHiddenIngredients.value.false.description": "Hide ingredients that are not in the creative inventory.", "jei.config.client.recipes": "Recipes", "jei.config.client.recipes.description": "Options for recipe pages and recipe lookup behavior.", "jei.config.client.recipes.appearance": "Appearance", "jei.config.client.recipes.appearance.description": "Options for recipe screen size and ingredient animations.", "jei.config.client.recipes.showTagRecipesEnabled": "Show Tag Recipes", "jei.config.client.recipes.showTagRecipesEnabled.description": "Show recipe pages for tags, so recipes that accept a group of ingredients can show every matching ingredient.", "jei.config.client.recipes.showTagRecipesEnabled.value.true.description": "Show recipe pages for tags.", "jei.config.client.recipes.showTagRecipesEnabled.value.false.description": "Hide recipe pages for tags.", "jei.config.client.bookmarkList.addBookmarksToFrontEnabled": "New Bookmark Placement", "jei.config.client.bookmarkList.addBookmarksToFrontEnabled.description": "Choose where newly added bookmarks appear in the bookmark list.", "jei.config.client.bookmarkList.bookmarkOutputAsRecipe": "Bookmark Output as Recipe", "jei.config.client.bookmarkList.bookmarkOutputAsRecipe.description": "When true, pressing the bookmark key on a recipe's output will bookmark the recipe instead of the ingredient.", "jei.config.client.bookmarkList.dragToRearrangeBookmarksEnabled": "Drag to Rearrange Bookmarks", "jei.config.client.bookmarkList.dragToRearrangeBookmarksEnabled.description": "Allow bookmarks to be reordered by dragging them in the bookmark list.", "jei.config.client.bookmarkList.dragToRearrangeBookmarksEnabled.value.true.description": "Allow bookmarks to be reordered by dragging.", "jei.config.client.bookmarkList.dragToRearrangeBookmarksEnabled.value.false.description": "Keep bookmarks in place while dragging.", "jei.config.client.bookmarkList.bookmarkTooltipPreview": "Show Bookmark Recipe Preview", "jei.config.client.bookmarkList.bookmarkTooltipPreview.description": "Show a small recipe preview when hovering over recipe bookmarks.", "jei.config.client.bookmarkList.bookmarkTooltipPreview.value.true.description": "Show recipe previews on recipe bookmarks.", "jei.config.client.bookmarkList.bookmarkTooltipPreview.value.false.description": "Hide recipe previews on recipe bookmarks.", "jei.config.client.bookmarkList.bookmarkTooltipIngredients": "Show Bookmark Recipe Ingredients", "jei.config.client.bookmarkList.bookmarkTooltipIngredients.description": "Show the ingredients needed to craft a recipe bookmark.", "jei.config.client.bookmarkList.bookmarkTooltipIngredients.value.true.description": "Show ingredients needed by recipe bookmarks.", "jei.config.client.bookmarkList.bookmarkTooltipIngredients.value.false.description": "Hide ingredients needed by recipe bookmarks.", "jei.config.client.bookmarkList.holdShiftToShowBookmarkTooltipFeatures": "Require Key for Bookmark Details", "jei.config.client.bookmarkList.holdShiftToShowBookmarkTooltipFeatures.description": "Require the configured bookmark details key before showing extra bookmark details and transfer shortcuts.", "jei.config.client.bookmarkList.holdShiftToShowBookmarkTooltipFeatures.value.true.description": "Show extra bookmark details only while the configured key is held.", "jei.config.client.bookmarkList.holdShiftToShowBookmarkTooltipFeatures.value.false.description": "Always show extra bookmark details.", "jei.config.client.tooltips.showCreativeTabNamesEnabled.value.true.description": "Show creative inventory tab names in ingredient tooltips.", "jei.config.client.tooltips.showCreativeTabNamesEnabled.value.false.description": "Hide creative inventory tab names in ingredient tooltips.", "jei.config.client.tooltips.tagContentTooltipEnabled.value.true.description": "Show matching ingredients for recipe tags.", "jei.config.client.tooltips.tagContentTooltipEnabled.value.false.description": "Hide matching ingredients for recipe tags.", "jei.config.client.tooltips.hideSingleTagContentTooltipEnabled.value.true.description": "Hide tag contents when there is only one matching ingredient.", "jei.config.client.tooltips.hideSingleTagContentTooltipEnabled.value.false.description": "Show tag contents even when there is only one matching ingredient.", "jei.config.client.recipes.enableRecipesGuiIngredientsSummary": "Show Recipe Ingredient Summary in Tooltips", "jei.config.client.recipes.enableRecipesGuiIngredientsSummary.description": "Show a quick summary of ingredients needed for a recipe when hovering over the recipe output.", "jei.config.client.recipes.enableRecipesGuiIngredientsSummary.value.true.description": "Show the ingredient summary on recipe outputs.", "jei.config.client.recipes.enableRecipesGuiIngredientsSummary.value.false.description": "Hide the ingredient summary on recipe outputs.", "jei.config.client.lookups.lookupFluidContentsEnabled.value.true.description": "Include recipes for fluids inside items.", "jei.config.client.lookups.lookupFluidContentsEnabled.value.false.description": "Only look up recipes for the item itself.", "jei.config.client.lookups.lookupBlockTagsEnabled.value.true.description": "Include recipes that use matching block tags.", "jei.config.client.lookups.lookupBlockTagsEnabled.value.false.description": "Only use item tags when looking up block items.", "jei.config.client.lookups.enabled": "Show Lookup History", "jei.config.client.lookups.enabled.description": "Show a list of ingredients recently used for recipe and use lookups.", "jei.config.client.lookups.enabled.value.true.description": "Show recent recipe and use lookups.", "jei.config.client.lookups.enabled.value.false.description": "Hide recent recipe and use lookups.", "jei.config.client.lookups.maxRows": "Maximum Lookup History Rows", "jei.config.client.lookups.maxRows.description": "Limit how many rows of recent lookups are shown on screen.", "jei.config.client.lookups.maxColumns": "Maximum Lookup History Columns", "jei.config.client.lookups.maxColumns.description": "Limit how many columns of recent lookups are shown.", "jei.config.client.lookups.maxIngredients": "Maximum Saved Lookup History Ingredients", "jei.config.client.lookups.maxIngredients.description": "Limit how many recent lookup ingredients JEI remembers.", "jei.config.client.lookups.displaySide": "Lookup History Side", "jei.config.client.lookups.displaySide.description": "Choose the side of the screen that shows recent lookups.", "jei.config.client.advanced.catchRenderErrorsEnabled.value.true.description": "Show an error placeholder instead of crashing.", "jei.config.client.advanced.catchRenderErrorsEnabled.value.false.description": "Let ingredient drawing errors crash the game.", "jei.config.client.ingredientSorting": "Ingredient List Sorting", "jei.config.client.ingredientSorting.description": "Options for ordering ingredients in JEI's ingredient list.", "jei.config.client.ingredientList.ingredientSortStages": "Ingredient List Sorting Order", "jei.config.client.ingredientList.ingredientSortStages.description": "Choose the order of rules JEI uses to sort the ingredient list. Put Ingredient Type first to group item, fluid, and custom ingredient types globally.", "jei.config.client.recipes.recipeSortingBookmarks": "Show Bookmarked Recipes First", "jei.config.client.recipes.recipeSortingBookmarks.description": "Show recipes for bookmarked ingredients before other recipes.", "jei.config.client.recipes.recipeSortingBookmarks.value.true.description": "Put bookmarked recipes first.", "jei.config.client.recipes.recipeSortingBookmarks.value.false.description": "Keep bookmarked recipes in the normal order.", "jei.config.client.recipes.recipeSortingCraftable": "Show Craftable Recipes First", "jei.config.client.recipes.recipeSortingCraftable.description": "Show recipes with available ingredients before recipes with missing ingredients.", "jei.config.client.recipes.recipeSortingCraftable.value.true.description": "Put craftable recipes first.", "jei.config.client.recipes.recipeSortingCraftable.value.false.description": "Keep craftable recipes in the normal order.", "jei.config.client.recipeCategorySorting": "Recipe Category Sorting", "jei.config.client.recipeCategorySorting.description": "Ordering for JEI recipe category tabs.", "jei.config.client.sorting.recipeCategorySortOrder": "Recipe Category Sort Order", "jei.config.client.sorting.recipeCategorySortOrder.description": "Choose the order that JEI uses for recipe categories.", "jei.config.client.sorting.recipeCategorySortOrder.value": "%s: %s", "jei.config.client.sorting.recipeCategorySortOrder.value.description": "Recipe category ID: %s", "jei.config.client.sorting.ingredientModNameSortOrder": "Ingredient Mod Sort Order", "jei.config.client.sorting.ingredientModNameSortOrder.description": "Choose the order that JEI uses for ingredient mod names.", "jei.config.client.sorting.ingredientModNameSortOrder.value.description": "Ingredients from %s.", "jei.config.client.sorting.ingredientTypeSortOrder": "Ingredient Type Sort Order", "jei.config.client.sorting.ingredientTypeSortOrder.description": "Choose the order that JEI uses for ingredient types.", "jei.config.client.sorting.ingredientTypeSortOrder.value": "%s (%s)", "jei.config.client.sorting.ingredientTypeSortOrder.value.description": "Ingredient type class: %s", "jei.config.client.search.searchAdvancedTooltips.value.true.description": "Include advanced tooltip text.", "jei.config.client.search.searchAdvancedTooltips.value.false.description": "Ignore advanced tooltip text.", "jei.config.client.search.searchModIds.value.true.description": "Include mod IDs.", "jei.config.client.search.searchModIds.value.false.description": "Ignore mod IDs.", "jei.config.client.search.searchModAliases.value.true.description": "Include extra mod names.", "jei.config.client.search.searchModAliases.value.false.description": "Ignore extra mod names.", "jei.config.client.search.searchShortModNames.value.true.description": "Include mod name initials.", "jei.config.client.search.searchShortModNames.value.false.description": "Ignore mod name initials.", "jei.config.client.search.searchIngredientAliases.value.true.description": "Include extra ingredient names.", "jei.config.client.search.searchIngredientAliases.value.false.description": "Ignore extra ingredient names.", "jei.config.client.lists.drawBackground.none": "None", "jei.config.client.lists.drawBackground.none.description": "Show the lists without borders or backgrounds.", "jei.config.client.lists.drawBackground.background": "Background", "jei.config.client.lists.drawBackground.background.description": "Show the lists with the standard panel background.", "jei.config.client.lists.drawBackground.border_only": "Border Only", "jei.config.client.lists.drawBackground.border_only.description": "Show a border around the lists with a transparent interior.", "jei.config.client.lists.drawBackground.grid": "Background with Grid", "jei.config.client.lists.drawBackground.grid.description": "Show a panel background with a grid of ingredient slots.", "jei.config.client.lists.navigationMode.paged.description": "Use page buttons to move through both lists.", "jei.config.client.lists.navigationMode.scrolling.description": "Use scroll bars to move through both lists.", "jei.config.client.lists.navigationVisibility.enabled": "Always Show", "jei.config.client.lists.navigationVisibility.enabled.description": "Always show navigation controls and recipe scrollbars.", "jei.config.client.lists.navigationVisibility.auto_hide": "Auto Hide", "jei.config.client.lists.navigationVisibility.auto_hide.description": "Show navigation controls and recipe scrollbars only when their contents overflow.", "jei.config.client.lists.navigationVisibility.disabled": "Hide", "jei.config.client.lists.navigationVisibility.disabled.description": "Hide navigation controls and recipe scrollbars.", "jei.config.client.ingredientList.layoutMode.rectangular.description": "Keep navigation aligned to a rectangular grid while allowing excluded slots to be cut out.", "jei.config.client.ingredientList.layoutMode.maximize_available_space.description": "Resize and shift navigation around excluded areas to use more space.", "jei.config.client.bookmarkList.layoutMode.rectangular.description": "Keep navigation aligned to a rectangular grid while allowing excluded slots to be cut out.", "jei.config.client.bookmarkList.layoutMode.maximize_available_space.description": "Resize and shift navigation around excluded areas to use more space.", "jei.config.value.Alignment.TOP_LEFT.name": "Top Left", "jei.config.value.Alignment.TOP_CENTER.name": "Top Center", "jei.config.value.Alignment.TOP_RIGHT.name": "Top Right", "jei.config.value.Alignment.CENTER_LEFT.name": "Center Left", "jei.config.value.Alignment.CENTER.name": "Center", "jei.config.value.Alignment.CENTER_RIGHT.name": "Center Right", "jei.config.value.Alignment.BOTTOM_LEFT.name": "Bottom Left", "jei.config.value.Alignment.BOTTOM_CENTER.name": "Bottom Center", "jei.config.value.Alignment.BOTTOM_RIGHT.name": "Bottom Right", "jei.config.debug.debug.debugIngredientsEnabled.value.true.description": "Log JEI ingredient updates.", "jei.config.debug.debug.debugIngredientsEnabled.value.false.description": "Do not log JEI ingredient updates.", "jei.config.debug.debug.debugGuis.value.true.description": "Show extra GUI debugging tools.", "jei.config.debug.debug.debugGuis.value.false.description": "Hide extra GUI debugging tools.", "jei.config.debug.debug.debugInputs.value.true.description": "Show extra input debugging tools.", "jei.config.debug.debug.debugInputs.value.false.description": "Hide extra input debugging tools.", "jei.config.debug.debug.debugInfoTooltipsEnabled.value.true.description": "Add debug information to advanced ingredient tooltips.", "jei.config.debug.debug.debugInfoTooltipsEnabled.value.false.description": "Do not add debug information to ingredient tooltips.", "jei.config.debug.debug.logSuffixTreeStats.value.true.description": "Write search performance information to the log.", "jei.config.debug.debug.logSuffixTreeStats.value.false.description": "Do not write search performance information to the log.", "jei.key.modifier.shift": "SHIFT", "jei.key.modifier.control": "CTRL", "jei.key.modifier.command": "CMD", "jei.key.modifier.alt": "ALT"}};
      for (const [assetPath, obj] of Object.entries(NATIVE_MOD_LANG_ASSETS)) {
        const b = enc.encode(JSON.stringify(obj));
        const p = seedStr(g, assetPath);
        const d = writeScratch(g, b);
        g.sr_vfs_seed_file(p.p, p.n, d, b.length);
        g.sr_seed_free(d, b.length);
        g.sr_seed_free(p.p, p.n);
      }
      logLine('[壳] 内置模组包清单已播种（' + NATIVE_MOD_MANIFESTS.length + ' 个）');
    }

    // 商店/本地导入装过的内容（资源包/模组/启用列表）：转储恢复后回种。
    // 种子函数带幂等建父目录；mods.txt 在转储之后种，覆盖旧转储里的版本。
    let savedModsBytes = null;
    if (save && save.byteLength > 16) {
      try {
        const hit = parseDump(save).find((f) => f.path === MODS_LIST && f.data);
        if (hit) savedModsBytes = hit.data;
      } catch { /* 忽略 */ }
    }
    await seedStoredFiles(g, savedModsBytes, modDedupState);

    // env / args / cwd
    setProgress(62, '播种环境与参数…');
    {
      const envs = [
        // SR_WASM_PATCH：并行度。1 = 引擎所有被门控的并行步骤 inline 在
        // resource-loader 线程上单核跑（真机启动 70s 的主因）；桌面提到 4，
        // 让 core/textures/biomes/rest 等步骤真正并行——它们的 join 全部落在
        // loader worker 上（原子等待），不会回到主线程自旋。触屏仍 1：手机
        // 核心少、内存紧，避免 spawn 风暴。嵌套 spawn 若撞上主线程长同步段
        // （start_game），协调器应答可能延迟，5s 超时后引擎 inline 回退，
        // 不挂死。
        ...(() => {
          // SR_WASM_PATCH：诊断覆盖 ?workers=N（URL 参数），低内存环境/无头冒烟
          // 用它限制并行度避免分配失败；默认仍按触屏/桌面自动。
          const q = new URLSearchParams(location.search).get('workers');
          const n = q && /^\d+$/.test(q) && +q >= 1 && +q <= 8 ? q : null;
          if (n) { console.log(`[壳] ?workers=${n} 覆盖并行度（诊断）`); }
          const v = n ?? (IS_TOUCH ? '1' : '4');
          return [['SR_PARALLELISM', v], ['SUNRISE_WORKER_THREADS', v]];
        })(),
        // 启动时间线：handoff 后把全部命名步骤（≥5ms）打进日志，远程诊断
        // 启动慢的分布（renderer.pipelines / core.* / ui.* …）。
        ['SR_STARTUP_SUMMARY', '1'],
        // 崩溃取证：让引擎 panic 打出 wasm 符号回溯（定位 corruption 来源）。
        ['RUST_BACKTRACE', 'full'],  // r19: 完整 backtrace 定位 from_utf16 的真实调用者
        ['SR_STACK_POOL_COUNT', LOW_MEM ? '12' : '24'],
        ['SR_TEXTURE_BUDGET_MIB', IS_TOUCH ? '96' : (LOW_MEM ? '128' : '256')],
        ['HOME', '/home/player'],
        ['LANG', (globalThis.SRI18n && typeof globalThis.SRI18n.getPosixLang === 'function') ? globalThis.SRI18n.getPosixLang() : 'zh_CN.UTF-8'],
        ['TZ', Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'],
      ];
      if (gfxBackend === 'webgl2') envs.push(['WGPU_BACKEND', 'gl']);
      else if (gfxBackend === 'webgpu') envs.push(['WGPU_BACKEND', 'webgpu']);
      // Windows Dawn/D3D12 WebGPU 下 multidrawindirect 易出现地形顶点拉丝错乱，
      // WebGPU 禁用 flat storage-buffer vertex pulling 与 packed quads，避免 Dawn 顶点拉伸拉丝；引擎侧已禁用 INDIRECT_FIRST_INSTANCE 走直接 draw_indexed。
      if (gfxBackend !== 'webgl2') envs.push(['SUNRISE_FLAT_DRAWS', '0'], ['SUNRISE_PACKED_QUADS', '0']);
      for (const [k, v] of envs) {
        const a = seedStr(g, k), b = seedStr(g, v);
        g.sr_env_seed(a.p, a.n, b.p, b.n);
      }
      // 引擎的参数解析器对未知参数直接报错（launch_options.rs: unknown option），
      // 且没有 --mobile 选项：触屏适配全部由壳层 HUD 完成。
      // 触屏设备把渲染距离压到 4（默认 12）：世界内存随距离平方涨，手机
      // 浏览器难以为 512MB 共享堆扩容（grow 直接 RangeError），压缩半径
      // 让启动全程留在初始堆内。桌面保持默认 12。
      // 账号系统注入（离线 / 微软正版 MSA / 第三方外置登录 Yggdrasil）
      let activeAcc = null;
      try {
        if (window.SRAccounts && typeof window.SRAccounts.getActiveAccount === 'function') {
          activeAcc = window.SRAccounts.getActiveAccount();
        } else {
          const rawAccs = localStorage.getItem('sr_accounts_v1');
          const list = rawAccs ? JSON.parse(rawAccs) : [];
          const aid = localStorage.getItem('sr_active_account_id');
          activeAcc = list.find((x) => x.id === aid) || list[0] || null;
        }
      } catch {}
      const argv = IS_TOUCH ? ['/sunrise-client', '--radius', '4'] : (LOW_MEM ? ['/sunrise-client', '--radius', '6'] : ['/sunrise-client']);
      if (activeAcc && activeAcc.name) {
        if ((activeAcc.type === 'msa' || activeAcc.type === 'yggdrasil') && activeAcc.accessToken && activeAcc.uuid) {
          const sessionPath = '/tmp/sunrise/.sunrise-session.json';
          const sessionObj = {
            name: activeAcc.name,
            uuid: activeAcc.uuid,
            access_token: activeAcc.accessToken,
            user_type: 'msa',
            ...(activeAcc.xuid ? { xuid: activeAcc.xuid } : {}),
            ...(activeAcc.type === 'yggdrasil' && activeAcc.apiUrl ? { auth_server: activeAcc.apiUrl } : {}),
          };
          const sb = enc.encode(JSON.stringify(sessionObj));
          const sp = seedStr(g, sessionPath);
          const sd = writeScratch(g, sb);
          g.sr_vfs_seed_file(sp.p, sp.n, sd, sb.length);
          g.sr_seed_free(sd, sb.length);
          g.sr_seed_free(sp.p, sp.n);
          argv.push('--session-file', sessionPath, '--name', activeAcc.name);
          if (activeAcc.type === 'yggdrasil' && activeAcc.apiUrl) {
            const ek = seedStr(g, 'SUNRISE_YGGDRASIL_URL'), ev = seedStr(g, activeAcc.apiUrl);
            g.sr_env_seed(ek.p, ek.n, ev.p, ev.n);
          }
          logLine(`[壳·账号] 当前登录：${activeAcc.name}（${activeAcc.type === 'yggdrasil' ? '外置登录 ' + activeAcc.apiUrl : '微软正版'}）\n`);
        } else {
          argv.push('--name', activeAcc.name);
          logLine(`[壳·账号] 当前登录：${activeAcc.name}（离线账号）\n`);
        }
      }
      // SR_R18: URL 注入引擎参数（探针/深链）。引擎解析器对未知参数直接报错，
      // 所以白名单过滤：?srargs=--world%20Probe%20--seed%201234&radius=6 不再需要
      // 盲点画布进世界生成，也允许把「继续上次的存档」做成链接。
      try {
        const SR_ARG_ALLOW = new Set(['--world', '--seed', '--radius', '--render-distance',
          '--creative', '--test-terrain', '--world-frames', '--frames', '--width', '--height',
          '--name', '--server', '--quickPlaySingleplayer', '--nogui', '--pregen',
          '--dev-mod', '--smoke-report', '--benchmark', '--game-dir', '--player-dir']);
        const raw = new URLSearchParams(location.search).get('srargs') || '';
        const toks = raw.match(/"[^"]*"|\S+/g) || [];
        const extra = [];
        for (let i = 0; i < toks.length; i++) {
          const t = toks[i].replace(/^"|"$/g, '');
          if (SR_ARG_ALLOW.has(t)) {
            extra.push(t);
            const nx = toks[i + 1];
            if (nx && !nx.startsWith('--')) { extra.push(nx.replace(/^"|"$/g, '')); i++; }
          } else if (t.startsWith('--')) {
            logLine('[壳] srargs 白名单外参数已丢弃: ' + t);
          }
        }
        if (extra.length) { logLine('[壳] srargs 注入: ' + extra.join(' ')); argv.push(...extra); }
      } catch (e) { logLine('[壳] srargs 解析失败: ' + e); }
      const args = argv.join('\0') + '\0';
      const a = seedStr(g, args);
      g.sr_args_seed(a.p, a.n);
      const c = seedStr(g, '/tmp/sunrise');
      g.sr_env_cwd(c.p, c.n);
    }

    if (SR_SAFE_MODE) {
      logLine('[壳] 🛡️ 安全模式已启用：跳过所有第三方 .hmod/.smod 与光影包');
    } else {
      setProgress(70, '检查并动态链接 WASM 代码模组（.hmod / .smod）…');
      await loadDynamicWasmMods();
    }
    setProgress(72, `引导游戏（主栈让出保护帧，堆 ${((memory.buffer.byteLength / 1048576) | 0)} MB）…`);
    g.__stack_pointer.value -= 65536;
    initHud(document.getElementById('canvas'));

    // rt 启动。注意：wasm-ld 的 start 链会一路调用到 main——游戏的整个
    // 生命周期都在 __wbindgen_start 内运行；winit 的 Web 事件循环用 JS
    // 异常做控制流（良性），退出通过 sr_exit 抛出。
    // SR_HEARTBEAT: JS-side allocation heartbeat (survives a wasm freeze).
    // The buf is allocated once from the wasm heap before start; the snapshot
    // export itself is atomics-only (no malloc lock), so the interval can
    // never stall on the allocator. Every 2s one line:
    //   [hb] up=…ms | tid=13 sz=8388608 for=2310ms | mem=…KiB slow=… fail=…
    try {
      const hbPtr = g.sr_seed_alloc(1024);
      const hbCopy = new Uint8Array(1024); // plain AB: TextDecoder rejects SAB views
      const hbDec = new TextDecoder();
      window.__hbTimer = setInterval(() => {
        try {
          const n = g.sr_alloc_snapshot(hbPtr, 1024);
          if (n > 0) {
            const hbU8 = new Uint8Array(memory.buffer, hbPtr >>> 0, n >>> 0);
            hbCopy.set(hbU8);
            logLine(hbDec.decode(hbCopy.subarray(0, n)));
          }
          window.__hbTick = (window.__hbTick || 0) + 1;
          if (window.__hbTick % 3 === 1) logLine(gpuDiagSummary());
        } catch (e) { logLine('[hb] snapshot error: ' + e); }
      }, 2000);
    } catch (e) { console.log('[hb] heartbeat init failed:', e); }
    try {
      g.__wbindgen_start();
      setProgress(100, '游戏已退出。');
      await persistSave(g);
    } catch (e) {
      if (e instanceof ExitSignal) {
        console.log('[壳] 游戏退出，代码', e.code, '\n', (e && e.stack) || '');
        if (e.code !== 0) throw new Error(`进程异常退出，代码 ${e.code}`);
        setProgress(100, '游戏已退出。');
        await persistSave(g);
      } else if (/Using exceptions for control flow/.test(String((e && e.message) || e))) {
        // winit 用 JS 异常解栈跨越事件循环边界，下一帧由它自己重新捕获。
        // 游戏正在运行：切换到游戏态，不落盘、不报错。
        console.log('[壳] 游戏进入事件循环（winit 控制流异常，属正常）');
        window.SRAudio?.go?.();
        window.SRShell?.showGame?.();
        getCrashGuardian().markGameEntered();
        return;
      } else {
        throw e;
      }
    }
  } catch (e) {
    console.error(e);
    let heapLine = '';
    try { if (memory) heapLine = `\n[wasm 堆 ${(memory.buffer.byteLength / 1048576) | 0} / ${((memoryMaxPages * 65536) / 1048576) | 0} MB]`; } catch { /* buffer 已分离时忽略 */ }
    const msg = String((e && e.message) || e);
    if (/out of memory|insufficient|memory allocation|allocation.*failed/i.test(msg)) {
      e.message = `${e.message}${heapLine}\n[提示] 设备内存不足：请关闭其他标签页/后台应用后点“重试”；\n若仍失败，请展开日志把全部内容（尤其 [wasm 堆 …] 一行）发回，以便进一步定位。`;
    } else {
      e.message = `${e.message}${heapLine}`;
    }
    showRetry(e);
  }
}

let _persisting = false;
let _lastSavedSize = -1;
let _lastSavedAt = 0;

function readLiveVfsDumpBytes(g) {
  if (!g || !memory) return null;
  const ptr = g.sr_vfs_dump();
  if (!ptr) return null;
  const uptr = ptr >>> 0;
  const total = new DataView(memory.buffer, uptr, 4).getUint32(0, true);
  // 关键修复：memory.buffer 是 SharedArrayBuffer，.slice() 仍返回 SharedArrayBuffer，
  // 直接 put 进 IndexedDB 会恒抛 DataCloneError！必须复制到普通 ArrayBuffer 的 Uint8Array。
  const raw = new Uint8Array(total);
  raw.set(new Uint8Array(memory.buffer, uptr, total));
  g.sr_seed_free(ptr, total);
  return raw;
}

function compactVfsDumpForPersist(rawBytes) {
  // 剔除可由 boot.tar.gz 自动重建的 ~31 MB sunrise-data.bin 预读缓存，
  // 将每次落盘从 ~38 MB 压至 ~2-5 MB，Safari/移动端毫秒级写入且不再触发 IDB 单对象中止。
  try {
    const entries = parseDumpToFiles(rawBytes);
    const kept = entries.filter((f) => !(f.path && f.path.endsWith('/sunrise-data.bin')));
    if (kept.length !== entries.length) {
      return { bytes: buildDump(kept), fileCount: kept.filter((f) => f.data !== null).length };
    }
    return { bytes: rawBytes, fileCount: entries.filter((f) => f.data !== null).length };
  } catch {
    return { bytes: rawBytes, fileCount: 0 };
  }
}

async function persistSave(g, opts = {}) {
  if (globalThis.__SR_WIPING || !g || !memory || _persisting) return { ok: false, skipped: true };
  _persisting = true;
  try {
    if (!opts.silent) setProgress(97, '写入存档…');
    const raw = readLiveVfsDumpBytes(g);
    if (!raw) return { ok: false, error: 'VFS dump 返回空指针' };
    const { bytes, fileCount } = compactVfsDumpForPersist(raw);
    await saveToIdb(bytes);
    _lastSavedAt = Date.now();
    if (opts.force || bytes.byteLength !== _lastSavedSize) {
      _lastSavedSize = bytes.byteLength;
      logLine(`[壳] 存档已写入本地（${(bytes.byteLength / 1024).toFixed(1)} KB${fileCount ? `，${fileCount} 个文件` : ''}）`);
    }
    try { window.dispatchEvent(new CustomEvent('sr-save-updated', { detail: { bytes: bytes.byteLength, fileCount, at: _lastSavedAt } })); } catch {}
    return { ok: true, bytes: bytes.byteLength, fileCount, at: _lastSavedAt };
  } catch (e) {
    const msg = String((e && e.message) || e);
    console.warn('[壳] 自动存档失败', e);
    logLine(`[壳][错误] 存档写入本地失败：${msg}`);
    return { ok: false, error: msg };
  } finally {
    _persisting = false;
  }
}
window.SRPersistSave = (force = false) => wasmExports ? persistSave(wasmExports, { silent: true, force }) : Promise.resolve({ ok: false, error: '游戏未运行' });

const SAVES_PREFIX = '/tmp/sunrise/saves/';
async function getCurrentDumpFiles(preferLive = true) {
  if (preferLive && wasmExports && memory) {
    try {
      const raw = readLiveVfsDumpBytes(wasmExports);
      if (raw && raw.byteLength > 16) return { files: parseDumpToFiles(raw), rawSize: raw.byteLength, source: 'live' };
    } catch {}
  }
  const dump = await loadSaveFromIdb();
  if (dump && dump.byteLength > 16) {
    return { files: parseDumpToFiles(dump), rawSize: dump.byteLength, source: 'idb' };
  }
  return { files: [], rawSize: 0, source: 'empty' };
}

window.SRSaves = {
  isGameRunning: () => !!wasmExports,
  async getStats() {
    const dump = await loadSaveFromIdb();
    const idbBytes = dump ? dump.byteLength : 0;
    const { files, source } = await getCurrentDumpFiles(true);
    const worlds = new Set();
    let totalFiles = 0;
    for (const f of files) {
      if (f.data !== null) totalFiles++;
      if (f.path && f.path.startsWith(SAVES_PREFIX)) {
        const rest = f.path.slice(SAVES_PREFIX.length);
        const w = rest.split('/')[0];
        if (w) worlds.add(w);
      }
    }
    return { idbBytes, totalFiles, worldCount: worlds.size, lastSavedAt: _lastSavedAt, source, running: !!wasmExports };
  },
  async listWorlds() {
    const { files, source } = await getCurrentDumpFiles(true);
    const map = new Map();
    for (const f of files) {
      if (!f.path || !f.path.startsWith(SAVES_PREFIX)) continue;
      const rest = f.path.slice(SAVES_PREFIX.length);
      const slash = rest.indexOf('/');
      const name = slash >= 0 ? rest.slice(0, slash) : rest;
      if (!name) continue;
      let w = map.get(name);
      if (!w) {
        w = { name, fileCount: 0, totalBytes: 0, mtime: 0, hasLevelDat: false, source };
        map.set(name, w);
      }
      if (f.mtime && f.mtime > w.mtime) w.mtime = f.mtime;
      if (f.data !== null) {
        w.fileCount++;
        w.totalBytes += f.data.byteLength;
        const rel = slash >= 0 ? rest.slice(slash + 1) : '';
        if (rel === 'level.dat' || rel.endsWith('/level.dat')) w.hasLevelDat = true;
      }
    }
    return Array.from(map.values()).sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));
  },
  async getWorldFiles(worldName) {
    const prefix = SAVES_PREFIX + worldName + '/';
    const { files } = await getCurrentDumpFiles(true);
    const out = [];
    for (const f of files) {
      if (f.data === null || !f.path || !f.path.startsWith(prefix)) continue;
      const relPath = f.path.slice(prefix.length);
      if (!relPath) continue;
      out.push({ relPath, data: f.data, mtime: f.mtime || Date.now() });
    }
    return out;
  },
  async importWorldFiles(worldName, entries) {
    const cleanName = String(worldName || '').replace(/[\/]+/g, '_').trim();
    if (!cleanName) throw new Error('世界名称不能为空');
    const prefix = SAVES_PREFIX + cleanName + '/';
    // 先将当前运行态落盘（若有），再合并新世界并写回 IndexedDB
    if (wasmExports) {
      try { await persistSave(wasmExports, { silent: true }); } catch {}
    }
    const dump = await loadSaveFromIdb();
    const existing = dump && dump.byteLength > 16 ? parseDumpToFiles(dump) : [];
    const rest = existing.filter((f) => !(f.path === SAVES_PREFIX + cleanName || (f.path && f.path.startsWith(prefix))));
    const now = Date.now();
    rest.push({ path: SAVES_PREFIX.slice(0, -1), data: null, mtime: now });
    rest.push({ path: SAVES_PREFIX + cleanName, data: null, mtime: now });
    for (const ent of entries) {
      const rel = String(ent.relPath || '').replace(/^\/+/, '');
      if (!rel) continue;
      const fullPath = prefix + rel;
      const data = ensureNonSharedBytes(ent.data);
      rest.push({ path: fullPath, data, mtime: ent.mtime || now });
      if (wasmExports && memory) {
        try {
          const p = seedStr(wasmExports, fullPath);
          const d = writeScratch(wasmExports, data);
          wasmExports.sr_vfs_seed_file(p.p, p.n, d, data.length);
          wasmExports.sr_seed_free(d, data.length);
          wasmExports.sr_seed_free(p.p, p.n);
        } catch {}
      }
    }
    await saveToIdb(buildDump(rest));
    _lastSavedAt = Date.now();
    logLine(`[壳] 已导入世界存档「${cleanName}」（${entries.length} 个文件）`);
    return { name: cleanName, fileCount: entries.length };
  },
  async deleteWorld(worldName) {
    const base = SAVES_PREFIX + worldName;
    const prefix = base + '/';
    if (wasmExports) {
      try { await persistSave(wasmExports, { silent: true }); } catch {}
    }
    const dump = await loadSaveFromIdb();
    if (!dump || dump.byteLength <= 16) return { removed: 0 };
    const files = parseDumpToFiles(dump);
    const rest = files.filter((f) => !(f.path === base || (f.path && f.path.startsWith(prefix))));
    const removed = files.length - rest.length;
    await saveToIdb(buildDump(rest));
    logLine(`[壳] 已从本地存档删除世界「${worldName}」（${removed} 条记录）`);
    return { removed };
  },
  async saveNow() {
    if (!wasmExports) return { ok: false, error: '游戏未运行，无需落盘' };
    return await persistSave(wasmExports, { silent: true, force: true });
  },
};

// 前台每 60 秒静默自动存档 + 切后台 / 关闭页面立即落盘（避免 40MB VFS dump 频繁卡顿主线程）
setInterval(() => {
  if (wasmExports) persistSave(wasmExports, { silent: true });
}, 20000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && wasmExports) persistSave(wasmExports, { silent: true });
});
window.addEventListener('pagehide', () => {
  if (wasmExports) persistSave(wasmExports, { silent: true });
});

// ---------------------------------------------------------------- 隔离与缓存
// GitHub Pages 等静态托管无法设置 COOP/COEP 响应头，而引擎的共享内存
// （WebAssembly.Memory shared）只有在页面 cross-origin isolated 时才允许创建。
// sw.js 用 Service Worker 给每个同源响应补上这两个头：注册成功后主动刷新
// 一次页面，第二次加载即获得隔离上下文（与旧 Horizon 壳同款机制）。
async function cacheWorker() {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let active = false;
  try {
    await sw.register('sw.js');
    if (!sw.controller) {
      await Promise.race([
        new Promise((resolve) => sw.addEventListener('controllerchange', resolve, { once: true })),
        wait(3000),
      ]);
    }
    active = !!sw.controller ||
      (!window.crossOriginIsolated && !!(await Promise.race([sw.ready, wait(30000)]))?.active);
  } catch (e) {
    console.warn('[壳] 无 Service Worker：本站将不支持共享内存线程，稍后启动可能失败', e);
    return;
  }
  if (!window.crossOriginIsolated && active && !sessionStorage.getItem('sunrise-isolating')) {
    sessionStorage.setItem('sunrise-isolating', '1');
    location.reload();
    await new Promise(() => {}); // 刷新中：不再返回
  }
  sessionStorage.removeItem('sunrise-isolating');
}

let _bootStarted = false;
let _isolatedPromise = cacheWorker().then(() => {
  window.__srIsolatedReady = true;
  window.dispatchEvent(new CustomEvent('sr-isolated-ready'));
});
window.SRLaunch = function () {
  if (_bootStarted) return;
  _bootStarted = true;
  const bs = document.getElementById('boot-screen');
  if (bs) bs.style.display = 'flex';
  const mm = document.getElementById('main-menu');
  if (mm) mm.style.display = 'none';
  _isolatedPromise.then(boot);
};
window.addEventListener('sr-start', () => window.SRLaunch());


// ── 彻底重置所有本地数据（含完整 VFS 虚拟文件系统、存档、模组、配置、OPFS 与 SW 缓存）──
window.SRWipeAllData = async function SRWipeAllData() {
  globalThis.__SR_WIPING = true;
  try { if (window.__hbTimer) clearInterval(window.__hbTimer); } catch {}
  try {
    for (const w of workers) {
      try { w.terminate(); } catch {}
    }
    workers.length = 0;
  } catch {}
  wasmExports = null;

  // 1. 事务级强制清空 VFS 转储库（sunrise-web/saves）与文件库（sunrise-web-files/files），
  //    即便浏览器暂缓 deleteDatabase，VFS 数据也已 100% 物理抹除。
  try {
    const db = await openIdb();
    await new Promise((resolve) => {
      try {
        const tx = db.transaction('saves', 'readwrite');
        tx.objectStore('saves').clear();
        tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      } catch { resolve(); }
    });
  } catch {}
  try {
    const fdb = await filesDb();
    await new Promise((resolve) => {
      try {
        const tx = fdb.transaction(FILES_STORE, 'readwrite');
        tx.objectStore(FILES_STORE).clear();
        tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
      } catch { resolve(); }
    });
  } catch {}

  // 2. 关闭当前页面持有的全部 IDBDatabase 连接，避免 deleteDatabase 被 onblocked 阻塞。
  for (const conn of [..._openIdbConns]) {
    try { conn.close(); } catch {}
    _openIdbConns.delete(conn);
  }

  // 3. 删除所有 IndexedDB 数据库
  const dbNames = new Set(['sunrise-web', FILES_DB]);
  try {
    if (indexedDB && typeof indexedDB.databases === 'function') {
      const dbs = await indexedDB.databases();
      for (const d of dbs || []) { if (d && d.name) dbNames.add(d.name); }
    }
  } catch {}
  await Promise.all([...dbNames].map((name) => new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
      setTimeout(resolve, 2500);
    } catch { resolve(); }
  })));

  // 4. 清空 OPFS（Origin Private File System，如存在）
  try {
    if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
      const root = await navigator.storage.getDirectory();
      if (root && typeof root.entries === 'function') {
        for await (const [name] of root.entries()) {
          try { await root.removeEntry(name, { recursive: true }); } catch {}
        }
      }
    }
  } catch {}

  // 5. 清空 localStorage / sessionStorage / CacheStorage / Service Worker
  try { localStorage.clear(); } catch {}
  try { sessionStorage.clear(); } catch {}
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {}
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.getRegistrations === 'function') {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch {}

  window.location.replace(window.location.pathname + window.location.search);
};
