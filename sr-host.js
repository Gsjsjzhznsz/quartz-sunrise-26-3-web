// sr 导入模块实现（由 main.js 注入运行时上下文；glue 通过 import map 引用本模块）。
'use strict';

import { srTcpConnect, srTcpRead, srTcpWrite, srTcpClose, srLanOpen, srLanAccept, srLanClose, srHttpRequest, srHttpReadMore } from './sr-net-ipc.js?v=13976601f75b26f8';

const ctx = {
  memory: null,
  netSab: null,
  netPort: null,
  write: () => 0,
  exit: () => { throw new Error('sr_exit 在引导前被调用'); },
  spawn: () => -1,
};

const hookDec = new TextDecoder('utf-8', { fatal: false });

export function setSrContext(next) {
  Object.assign(ctx, next);
}

export function sr_now() {
  return performance.now();
}

export function sr_epoch() {
  return Date.now();
}

export function sr_write(fd, ptr, len) {
  return ctx.write(fd, ptr >>> 0, len >>> 0);
}

export function sr_exit(code) {
  ctx.exit(code);
}

export function sr_thread_spawn(tid) {
  return ctx.spawn(tid);
}

// ─── 动态 WASM 模组（.hmod / .smod mod.wasm）宿主桥接导出 ──────────────────
export function sr_wasm_mods_count() {
  return globalThis.SunriseWasmMods ? globalThis.SunriseWasmMods.count() : 0;
}

export function sr_wasm_mods_notify_hook(hookPtr, hookLen, arg0, arg1) {
  const mgr = globalThis.SunriseWasmMods;
  if (!mgr || mgr.count() === 0) return 0;
  if (!ctx.memory || !(hookLen > 0) || hookLen > 128) return 0;
  try {
    const raw = new Uint8Array(ctx.memory.buffer, hookPtr >>> 0, hookLen >>> 0).slice();
    const hookName = hookDec.decode(raw);
    if (hookName.startsWith('__set_mod:')) {
      if (typeof mgr.setActiveMod === 'function') mgr.setActiveMod(hookName.slice(10) || null);
      return 1;
    }
    if (hookName.startsWith('__has_mod:')) {
      return (typeof mgr.hasLinkedMod === 'function' && mgr.hasLinkedMod(hookName.slice(10))) ? 1 : 0;
    }
    if (typeof mgr.hasActiveBridge === 'function' && !mgr.hasActiveBridge()) return 0;
    return mgr.notifyEngineHook(hookName, arg0 | 0, arg1 | 0) | 0;
  } catch {
    return 0;
  }
}

export function sr_wasm_mods_compute_fov(partial, currentDegrees) {
  const mgr = globalThis.SunriseWasmMods;
  if (!mgr || mgr.count() === 0 || (typeof mgr.hasActiveBridge === 'function' && !mgr.hasActiveBridge())) return currentDegrees;
  try {
    return mgr.computeEngineFov(partial, currentDegrees);
  } catch {
    return currentDegrees;
  }
}

let _pendingHookReply = new Uint8Array(0);

export function sr_wasm_mods_has_hook(hookId) {
  const mgr = globalThis.SunriseWasmMods;
  if (!mgr || typeof mgr.hasHook !== 'function') return 0;
  try {
    return mgr.hasHook(hookId | 0) ? 1 : 0;
  } catch {
    return 0;
  }
}

export function sr_wasm_mods_call_hook(hookId, reqPtr, reqLen, outPtr, outCap) {
  const mgr = globalThis.SunriseWasmMods;
  if (!mgr || typeof mgr.callHookWire !== 'function' || !ctx.memory) return -1;
  try {
    const rPtr = reqPtr >>> 0;
    const rLen = reqLen >>> 0;
    const oPtr = outPtr >>> 0;
    const oCap = outCap >>> 0;
    const req = rLen > 0 ? new Uint8Array(ctx.memory.buffer, rPtr, rLen).slice() : new Uint8Array(0);
    const reply = mgr.callHookWire(hookId | 0, req);
    if (reply === null || reply === undefined) return -1;
    if (reply.byteLength === 0) return 0;
    if (reply.byteLength <= oCap) {
      new Uint8Array(ctx.memory.buffer, oPtr, reply.byteLength).set(reply);
      return reply.byteLength;
    }
    _pendingHookReply = reply;
    return reply.byteLength;
  } catch {
    return -1;
  }
}

export function sr_wasm_mods_hook_reply(outPtr, outCap) {
  if (!ctx.memory || _pendingHookReply.byteLength === 0) {
    _pendingHookReply = new Uint8Array(0);
    return 0;
  }
  const n = Math.min(_pendingHookReply.byteLength, outCap >>> 0);
  if (n > 0) {
    new Uint8Array(ctx.memory.buffer, outPtr >>> 0, n).set(_pendingHookReply.subarray(0, n));
  }
  _pendingHookReply = new Uint8Array(0);
  return n;
}

// ─── 浏览器 TCP 联机宿主桥接（Wisp v1 多节点测速中继池）────────────────────
export function sr_tcp_connect(hostPtr, hostLen, port, timeoutMs) {
  return srTcpConnect(ctx.memory, ctx.netSab, ctx.netPort, hostPtr, hostLen, port, timeoutMs);
}

export function sr_tcp_read(handle, bufPtr, bufLen, timeoutMs) {
  return srTcpRead(ctx.memory, ctx.netSab, handle, bufPtr, bufLen, timeoutMs);
}

export function sr_tcp_write(handle, dataPtr, dataLen) {
  return srTcpWrite(ctx.memory, ctx.netSab, ctx.netPort, handle, dataPtr, dataLen);
}

export function sr_tcp_close(handle) {
  srTcpClose(ctx.netSab, ctx.netPort, handle);
}

export function sr_lan_open(port) {
  return srLanOpen(ctx.netSab, ctx.netPort, port);
}

export function sr_lan_accept(timeoutMs) {
  return srLanAccept(ctx.netSab, timeoutMs);
}

export function sr_lan_close() {
  srLanClose(ctx.netSab, ctx.netPort);
}

export function sr_http_request(reqPtr, reqLen, respPtr, respCap) {
  return srHttpRequest(ctx.memory, ctx.netSab, ctx.netPort, reqPtr, reqLen, respPtr, respCap);
}

export function sr_http_read_more(respPtr, respCap) {
  return srHttpReadMore(ctx.memory, ctx.netSab, respPtr, respCap);
}
