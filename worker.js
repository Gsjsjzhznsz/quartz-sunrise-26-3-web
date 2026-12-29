// Sunrise Web 线程 Worker（模块型）：用共享内存实例化同一模块。
// 支持「预热池两段启动」（prewarm 提前完成 WebAssembly.Instance，run 毫秒级进入线程体，
// 消除光影编译等高负载场景下 [w0-JOIN] >10s 死锁）+ Worker 侧延迟模组桥接（支持资源线程注册模组物品/方块）。
'use strict';

import {
  setSrContext,
  sr_now, sr_epoch, sr_write, sr_exit, sr_thread_spawn,
  sr_wasm_mods_count, sr_wasm_mods_notify_hook, sr_wasm_mods_compute_fov,
  sr_wasm_mods_has_hook, sr_wasm_mods_call_hook, sr_wasm_mods_hook_reply,
  sr_tcp_connect, sr_tcp_read, sr_tcp_write, sr_tcp_close,
  sr_lan_open, sr_lan_accept, sr_lan_close, sr_http_request, sr_http_read_more,
} from './sr-host.js?v=eeea723199fa4a16';
import { wasmModManager } from './sr-wasm-mods.js?v=650092e679116c22';
import * as glue from './out/sunrise_client.js?v=6e235c308948fb34';

let ctrl = null;
let spawnPort = null;
let prewarmed = null;
let activeTid = -1;
const SPAWN_TIMEOUT_MS = 5000;

function postSpawnMsg(msg) {
  if (spawnPort) spawnPort.postMessage(msg); else self.postMessage(msg);
}

function spawnNested(tid) {
  if (!ctrl) return -1;
  const c = new Int32Array(ctrl);
  if (!(tid >= 1) || tid * 2 + 1 >= c.length) return -1;
  Atomics.store(c, tid * 2 + 1, 0);
  Atomics.store(c, tid * 2, 1);
  const t0 = Date.now();
  postSpawnMsg({ type: 'spawn-req', tid });
  self.postMessage({ type: 'log', text: `[w${activeTid >= 0 ? activeTid : (self.name?.replace('sunrise-w', '') ?? '?')}→w${tid}] 生成请求已发` });
  const deadline = Date.now() + SPAWN_TIMEOUT_MS;
  while (Atomics.load(c, tid * 2 + 1) === 0) {
    if (Date.now() > deadline) {
      Atomics.store(c, tid * 2, 0);
      self.postMessage({ type: 'log', text: `[spawn] 嵌套线程生成应答超时（tid=${tid}，等了 ${Math.round(SPAWN_TIMEOUT_MS / 1000)}s）` });
      postSpawnMsg({ type: 'spawn-cancel', tid });
      return -1;
    }
    try {
      Atomics.wait(c, tid * 2 + 1, 0, 500);
    } catch {}
  }
  Atomics.store(c, tid * 2, 0);
  const ack = Atomics.load(c, tid * 2 + 1);
  self.postMessage({ type: 'log', text: `[spawn] w${tid} 应答=${ack}（${Date.now() - t0}ms）` });
  return ack === 1 ? 0 : -1;
}

function setupRuntime(module, memory, ctrlBuf, netSab, netPort, modBundle) {
  ctrl = ctrlBuf || null;
  const log = (s) => self.postMessage({ type: 'log', text: `[w${activeTid >= 0 ? activeTid : '?'}] ${s}` });

  setSrContext({
    memory,
    netSab: netSab || null,
    netPort: netPort || null,
    write: (fd, ptr, len) => {
      const bytes = new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0).slice();
      let s = new TextDecoder().decode(bytes);
      if (len > 4096) s = `${s.slice(0, 200)}…（二进制/超长写入已截断：${len} 字节 fd=${fd}）`;
      if (s.startsWith('t]') || s.startsWith('b]') || s.startsWith('[slow-alloc]')) {
        try { console.log(s.trimEnd()); } catch {}
      }
      log(s);
      return len;
    },
    exit: (code) => {
      const tid = activeTid;
      try {
        self.postMessage({ type: 'worker-exit', tid, code, stack: String((new Error()).stack || '') });
        self.postMessage({ type: 'log', text: `[w${tid}] 进程退出 code=${code}（abort/exit），宿主将提示重启` });
      } catch (_) {}
      self.close();
    },
    spawn: spawnNested,
  });

  wasmModManager.setOnRegisterTrace((trace) => {
    try { self.postMessage({ type: 'mod-register-trace', trace }); } catch {}
  });
  if (modBundle) {
    wasmModManager.installWorkerBundle(modBundle, log);
  }

  const getImports = glue.getImports || glue.__wbg_get_imports;
  if (typeof getImports !== 'function') {
    throw new Error('worker glue 缺少 getImports/__wbg_get_imports 导出');
  }
  const imports = getImports(memory);
  imports['./sunrise_client_bg.js'].memory = memory;
  imports.sr = {
    sr_now, sr_epoch, sr_write, sr_exit, sr_thread_spawn,
    sr_wasm_mods_count, sr_wasm_mods_notify_hook, sr_wasm_mods_compute_fov,
    sr_wasm_mods_has_hook, sr_wasm_mods_call_hook, sr_wasm_mods_hook_reply,
    sr_tcp_connect, sr_tcp_read, sr_tcp_write, sr_tcp_close,
    sr_lan_open, sr_lan_accept, sr_lan_close, sr_http_request, sr_http_read_more,
  };

  const instance = new WebAssembly.Instance(module, imports);
  const g = typeof glue.adoptInstance === 'function'
    ? glue.adoptInstance(instance, module)
    : instance.exports;
  if (typeof imports['./sunrise_client_bg.js'].__wbindgen_init_externref_table === 'function') {
    imports['./sunrise_client_bg.js'].__wbindgen_init_externref_table();
  }
  g.__wasm_init_memory();
  wasmModManager.attachEngine(g, memory);
  return { instance, exports: g, memory };
}

function runThread(tid, g) {
  activeTid = tid;
  let initDone = false;
  try {
    const tlsSize = g.__tls_size ? g.__tls_size.value : -1;
    const tlsPtr = g.sr_tls_alloc_for
      ? g.sr_tls_alloc_for(tid, tlsSize)
      : g.sr_tls_alloc(tlsSize);
    if (!tlsPtr) throw new Error(`TLS 池耗尽（tid=${tid}，tls_size=${tlsSize}）`);
    g.__wasm_init_tls(tlsPtr);
    self.postMessage({ type: 'log', text: `[spawn] w${tid} TLS 就绪@${tlsPtr}，取栈顶` });
    let stackTop;
    if (g.sr_thread_stack) {
      stackTop = g.sr_thread_stack(tid);
    } else if (g.sr_alloc_snapshot || g.sr_tel_table) {
      throw new Error(`wasm 缺 sr_thread_stack 导出 tid=${tid}`);
    } else {
      stackTop = g.sr_stack_base() + tid * g.sr_stack_size();
    }
    if (!stackTop) throw new Error(`线程栈分配失败（tid=${tid}）`);
    g.__stack_pointer.value = stackTop;
    self.postMessage({ type: 'spawn-init-ok', tid });
    initDone = true;
    g.sr_thread_entry(tid);
    // 线程体正常返回：清理本次通道并通知协调器回收本 Worker（复用已有 WebAssembly.Instance，
    // 后续短生命周期线程毫秒级复用，避免 iPad Safari 反复冷启动触发 [w0-JOIN] >10s 死锁与内存泄漏）。
    if (spawnPort) {
      try { spawnPort.close(); } catch {}
      spawnPort = null;
    }
    activeTid = -1;
    self.postMessage({ type: 'worker-idle', tid });
  } catch (err) {
    const msg = String((err && err.message) || err);
    const stk = String((err && err.stack) || '');
    if (initDone) {
      self.postMessage({ type: 'worker-crash', tid, message: msg, stack: stk });
    } else {
      self.postMessage({ type: 'spawn-init-fail', tid, message: msg });
    }
    self.postMessage({ type: 'log', text: `[w${tid}] 崩溃: ${msg}\n${stk || '(无 JS 栈)'}` });
  }
}

self.onmessage = (e) => {
  const d = e.data;
  if (!d || typeof d !== 'object') return;
  if (d.type === 'prewarm') {
    try {
      prewarmed = setupRuntime(d.module, d.memory, d.ctrl, d.netSab, d.netPort, d.modBundle);
      self.postMessage({ type: 'prewarm-ready' });
    } catch (err) {
      self.postMessage({ type: 'prewarm-fail', message: String((err && err.message) || err) });
    }
    return;
  }
  if (d.type === 'mod-register-trace') {
    if (d.trace) wasmModManager.applyRegisterTrace(d.trace);
    return;
  }
  if (d.type === 'update-mod-bundle') {
    if (d.modBundle) {
      const log = (s) => self.postMessage({ type: 'log', text: `[w${activeTid >= 0 ? activeTid : '?'}] ${s}` });
      wasmModManager.installWorkerBundle(d.modBundle, log);
    }
    return;
  }
  if (d.type === 'run') {
    if (d.modBundle && wasmModManager.count() === 0) {
      const log = (s) => self.postMessage({ type: 'log', text: `[w${d.tid}] ${s}` });
      wasmModManager.installWorkerBundle(d.modBundle, log);
    }
    spawnPort = d.spawnPort || null;
    if (!prewarmed) {
      self.postMessage({ type: 'spawn-init-fail', tid: d.tid, message: 'prewarmed instance missing' });
      return;
    }
    runThread(d.tid, prewarmed.exports);
    return;
  }
  activeTid = d.tid;
  spawnPort = d.spawnPort || null;
  try {
    prewarmed = setupRuntime(d.module, d.memory, d.ctrl, d.netSab, d.netPort, d.modBundle);
    runThread(d.tid, prewarmed.exports);
  } catch (err) {
    const msg = String((err && err.message) || err);
    self.postMessage({ type: 'spawn-init-fail', tid: d.tid, message: msg });
    self.postMessage({ type: 'log', text: `[w${d.tid}] 初始化失败: ${msg}` });
  }
};
