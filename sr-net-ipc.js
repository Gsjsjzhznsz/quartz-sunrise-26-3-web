// sr-net-ipc.js — WASM 线程与 net-worker.js 之间的 SharedArrayBuffer 同步 TCP IPC 协议
// 32 个并发 TCP 槽位，每个槽位：64B 控制头 + 128KB RX 环形缓冲 + 64KB TX 环形缓冲（总计 ~6.0 MB）。
'use strict';

export const NET_SLOT_COUNT = 32;
export const NET_HDR_BYTES = 64;
export const NET_RX_CAP = 131072;
export const NET_TX_CAP = 65536;
export const NET_RX_MASK = NET_RX_CAP - 1;
export const NET_TX_MASK = NET_TX_CAP - 1;
export const NET_SLOT_STRIDE = NET_HDR_BYTES + NET_RX_CAP + NET_TX_CAP;
export const LAN_CTRL_OFFSET = NET_SLOT_COUNT * NET_SLOT_STRIDE;
export const LAN_CTRL_BYTES = 256;
export const HTTP_CTRL_OFFSET = LAN_CTRL_OFFSET + LAN_CTRL_BYTES;
export const HTTP_HDR_BYTES = 64;
export const HTTP_REQ_CAP = 262144;
export const HTTP_RESP_CAP = 4194304;
export const NET_SAB_BYTES = HTTP_CTRL_OFFSET + HTTP_HDR_BYTES + HTTP_REQ_CAP + HTTP_RESP_CAP;

export const HTTP_IDX_LOCK = 0;      // 0=idle, 1=busy
export const HTTP_IDX_SEQ = 1;       // monotonic request seq
export const HTTP_IDX_ACK = 2;       // Atomics.wait target (=seq when done)
export const HTTP_IDX_REQ_LEN = 3;
export const HTTP_IDX_RESP_LEN = 4;
export const HTTP_IDX_ERR = 5;       // 0=ok, <0 error

export const LAN_IDX_STATE = 0;      // 0=closed, 1=opening, 2=open, 3=error
export const LAN_IDX_PORT = 1;       // >0 assigned port, <0 error code
export const LAN_IDX_OPEN_ACK = 2;   // Atomics.wait target for srLanOpen
export const LAN_IDX_ACC_HEAD = 3;
export const LAN_IDX_ACC_TAIL = 4;
export const LAN_IDX_ACC_NOTIFY = 5;
export const LAN_RING_BASE = 8;
export const LAN_RING_CAP = 32;
export const LAN_RING_MASK = LAN_RING_CAP - 1;

export const IDX_STATE = 0;
export const IDX_ERR = 1;
export const IDX_REQ_OP = 2;
export const IDX_REQ_ACK = 3;
export const IDX_PORT = 4;
export const IDX_TIMEOUT = 5;
export const IDX_HOST_LEN = 6;
export const IDX_RX_HEAD = 7;
export const IDX_RX_TAIL = 8;
export const IDX_TX_HEAD = 9;
export const IDX_TX_TAIL = 10;
export const IDX_RX_NOTIFY = 11;
export const IDX_TX_NOTIFY = 12;
export const IDX_GEN = 13;

export const ST_FREE = 0;
export const ST_CONNECTING = 1;
export const ST_OPEN = 2;
export const ST_EOF = 3;
export const ST_ERROR = 4;
export const ST_CLOSED = 5;

export function createNetSab() {
  if (typeof SharedArrayBuffer === 'undefined') return null;
  try {
    return new SharedArrayBuffer(NET_SAB_BYTES);
  } catch {
    return null;
  }
}

export function slotViews(sab, slot) {
  const base = slot * NET_SLOT_STRIDE;
  return {
    hdr: new Int32Array(sab, base, 16),
    rx: new Uint8Array(sab, base + NET_HDR_BYTES, NET_RX_CAP),
    tx: new Uint8Array(sab, base + NET_HDR_BYTES + NET_RX_CAP, NET_TX_CAP),
  };
}

function handleToSlot(handle) {
  const slot = (handle - 1) | 0;
  if (slot < 0 || slot >= NET_SLOT_COUNT) return -1;
  return slot;
}

let sharedNetBc = null;
function getNetChannel(netPort) {
  if (netPort && typeof netPort.postMessage === 'function') return netPort;
  if (!sharedNetBc && typeof BroadcastChannel !== 'undefined') {
    try { sharedNetBc = new BroadcastChannel('sr-net-ipc-v1'); } catch {}
  }
  return sharedNetBc;
}

export function srTcpConnect(memory, netSab, netPort, hostPtr, hostLen, port, timeoutMs) {
  const ch = getNetChannel(netPort);
  if (!memory || !netSab || !ch) return -4;
  const hPtr = hostPtr >>> 0;
  const hLen = hostLen >>> 0;
  if (hLen === 0 || hLen > 512) return -3;

  let slot = -1;
  let views = null;
  for (let i = 0; i < NET_SLOT_COUNT; i++) {
    const v = slotViews(netSab, i);
    if (Atomics.compareExchange(v.hdr, IDX_STATE, ST_FREE, ST_CONNECTING) === ST_FREE) {
      slot = i;
      views = v;
      break;
    }
  }
  if (slot < 0 || !views) return -1;

  const { hdr, tx } = views;
  Atomics.store(hdr, IDX_ERR, 0);
  Atomics.store(hdr, IDX_RX_HEAD, 0);
  Atomics.store(hdr, IDX_RX_TAIL, 0);
  Atomics.store(hdr, IDX_TX_HEAD, 0);
  Atomics.store(hdr, IDX_TX_TAIL, 0);
  Atomics.store(hdr, IDX_RX_NOTIFY, 0);
  Atomics.store(hdr, IDX_TX_NOTIFY, 0);
  Atomics.store(hdr, IDX_REQ_ACK, 0);
  Atomics.store(hdr, IDX_PORT, port >>> 0);
  const tmo = Math.max(1500, Math.min(30000, (timeoutMs >>> 0) || 10000));
  Atomics.store(hdr, IDX_TIMEOUT, tmo);
  Atomics.store(hdr, IDX_HOST_LEN, hLen);
  Atomics.add(hdr, IDX_GEN, 1);

  const hostBytes = new Uint8Array(memory.buffer, hPtr, hLen);
  tx.set(hostBytes, 0);

  Atomics.store(hdr, IDX_REQ_OP, 1);
  try {
    ch.postMessage({ type: 'connect', slot });
  } catch {
    Atomics.store(hdr, IDX_STATE, ST_FREE);
    return -4;
  }

  const deadline = Date.now() + tmo + 2500;
  while (Atomics.load(hdr, IDX_REQ_ACK) === 0) {
    const rem = deadline - Date.now();
    if (rem <= 0) {
      Atomics.store(hdr, IDX_REQ_OP, 2);
      try { ch.postMessage({ type: 'close', slot }); } catch {}
      Atomics.store(hdr, IDX_STATE, ST_FREE);
      return -2;
    }
    try {
      Atomics.wait(hdr, IDX_REQ_ACK, 0, Math.min(rem, 500));
    } catch {
      Atomics.store(hdr, IDX_REQ_OP, 2);
      try { ch.postMessage({ type: 'close', slot }); } catch {}
      Atomics.store(hdr, IDX_STATE, ST_FREE);
      return -1;
    }
  }

  const st = Atomics.load(hdr, IDX_STATE);
  if (st === ST_OPEN) {
    return slot + 1;
  }
  const err = Atomics.load(hdr, IDX_ERR) || -1;
  Atomics.store(hdr, IDX_STATE, ST_FREE);
  return err < 0 ? err : -1;
}

export function srTcpRead(memory, netSab, handle, bufPtr, bufLen, timeoutMs) {
  if (!memory || !netSab) return -5;
  const slot = handleToSlot(handle);
  if (slot < 0) return -5;
  const bPtr = bufPtr >>> 0;
  const bLen = bufLen >>> 0;
  if (bLen === 0) return 0;

  const { hdr, rx } = slotViews(netSab, slot);
  const tmo = timeoutMs >>> 0;
  const deadline = tmo > 0 ? Date.now() + tmo : 0;

  while (true) {
    const seq = Atomics.load(hdr, IDX_RX_NOTIFY);
    const head = Atomics.load(hdr, IDX_RX_HEAD) >>> 0;
    const tail = Atomics.load(hdr, IDX_RX_TAIL) >>> 0;
    const avail = (tail - head) >>> 0;

    if (avail > 0) {
      const n = Math.min(avail, bLen);
      const out = new Uint8Array(memory.buffer, bPtr, n);
      const start = head & NET_RX_MASK;
      const first = Math.min(n, NET_RX_CAP - start);
      out.set(rx.subarray(start, start + first), 0);
      if (n > first) {
        out.set(rx.subarray(0, n - first), first);
      }
      Atomics.store(hdr, IDX_RX_HEAD, (head + n) | 0);
      return n;
    }

    const st = Atomics.load(hdr, IDX_STATE);
    if (st === ST_EOF) return 0;
    if (st === ST_CLOSED || st === ST_FREE) return -5;
    if (st === ST_ERROR) return Atomics.load(hdr, IDX_ERR) || -1;

    let waitMs = 500;
    if (deadline > 0) {
      const rem = deadline - Date.now();
      if (rem <= 0) return -2;
      waitMs = Math.min(rem, 500);
    }
    try {
      Atomics.wait(hdr, IDX_RX_NOTIFY, seq, waitMs);
    } catch {
      return -1;
    }
  }
}

export function srTcpWrite(memory, netSab, netPort, handle, dataPtr, dataLen) {
  const ch = getNetChannel(netPort);
  if (!memory || !netSab || !ch) return -5;
  const slot = handleToSlot(handle);
  if (slot < 0) return -5;
  const dPtr = dataPtr >>> 0;
  const dLen = dataLen >>> 0;
  if (dLen === 0) return 0;

  const { hdr, tx } = slotViews(netSab, slot);
  const st = Atomics.load(hdr, IDX_STATE);
  if (st !== ST_OPEN) return -5;

  const src = new Uint8Array(memory.buffer, dPtr, dLen);
  let written = 0;
  const deadline = Date.now() + 15000;

  while (written < dLen) {
    if (Atomics.load(hdr, IDX_STATE) !== ST_OPEN) {
      return written > 0 ? written : -5;
    }
    const head = Atomics.load(hdr, IDX_TX_HEAD) >>> 0;
    const tail = Atomics.load(hdr, IDX_TX_TAIL) >>> 0;
    const used = (tail - head) >>> 0;
    const free = NET_TX_CAP - 1 - used;
    if (free > 0) {
      const chunk = Math.min(free, dLen - written);
      const start = tail & NET_TX_MASK;
      const first = Math.min(chunk, NET_TX_CAP - start);
      tx.set(src.subarray(written, written + first), start);
      if (chunk > first) {
        tx.set(src.subarray(written + first, written + chunk), 0);
      }
      Atomics.store(hdr, IDX_TX_TAIL, (tail + chunk) | 0);
      Atomics.add(hdr, IDX_TX_NOTIFY, 1);
      written += chunk;
      try {
        ch.postMessage({ type: 'tx', slot });
      } catch {
        return written;
      }
      continue;
    }
    if (Date.now() > deadline) return written > 0 ? written : -2;
    try {
      Atomics.wait(hdr, IDX_TX_HEAD, head | 0, 50);
    } catch {
      break;
    }
  }
  return written;
}

export function srTcpClose(netSab, netPort, handle) {
  if (!netSab) return;
  const slot = handleToSlot(handle);
  if (slot < 0) return;
  const { hdr } = slotViews(netSab, slot);
  const prev = Atomics.load(hdr, IDX_STATE);
  if (prev === ST_FREE) return;
  Atomics.store(hdr, IDX_STATE, ST_CLOSED);
  Atomics.add(hdr, IDX_RX_NOTIFY, 1);
  Atomics.notify(hdr, IDX_RX_NOTIFY);
  if (netPort) {
    try { ch.postMessage({ type: 'close', slot }); } catch {}
  }
}

export function lanViews(sab) {
  return new Int32Array(sab, LAN_CTRL_OFFSET, 64);
}

export function srLanOpen(netSab, netPort, port) {
  const ch = getNetChannel(netPort);
  if (!netSab || !ch) return -1;
  const lv = lanViews(netSab);
  Atomics.store(lv, LAN_IDX_STATE, 1);
  Atomics.store(lv, LAN_IDX_PORT, (port | 0) & 0xffff);
  Atomics.store(lv, LAN_IDX_OPEN_ACK, 0);
  Atomics.store(lv, LAN_IDX_ACC_HEAD, 0);
  Atomics.store(lv, LAN_IDX_ACC_TAIL, 0);
  Atomics.store(lv, LAN_IDX_ACC_NOTIFY, 0);
  try { ch.postMessage({ type: 'lan-open', port: (port | 0) & 0xffff }); } catch { return -3; }

  const deadline = performance.now() + 18000;
  while (Atomics.load(lv, LAN_IDX_OPEN_ACK) === 0) {
    const rem = Math.max(1, Math.min(250, (deadline - performance.now()) | 0));
    if (performance.now() >= deadline) {
      Atomics.store(lv, LAN_IDX_STATE, 3);
      return -2;
    }
    try { Atomics.wait(lv, LAN_IDX_OPEN_ACK, 0, rem); } catch { break; }
  }
  const st = Atomics.load(lv, LAN_IDX_STATE);
  const res = Atomics.load(lv, LAN_IDX_PORT);
  return st === 2 && res > 0 ? res : (res < 0 ? res : -3);
}

export function srLanAccept(netSab, timeoutMs) {
  if (!netSab) return -1;
  const lv = lanViews(netSab);
  const deadline = performance.now() + Math.max(1, timeoutMs >>> 0);
  for (;;) {
    const head = Atomics.load(lv, LAN_IDX_ACC_HEAD) >>> 0;
    const tail = Atomics.load(lv, LAN_IDX_ACC_TAIL) >>> 0;
    if (head !== tail) {
      const handle = Atomics.load(lv, LAN_RING_BASE + (head & LAN_RING_MASK));
      Atomics.store(lv, LAN_IDX_ACC_HEAD, (head + 1) | 0);
      return handle;
    }
    const st = Atomics.load(lv, LAN_IDX_STATE);
    if (st !== 2) return -1;
    const now = performance.now();
    if (now >= deadline) return 0;
    const snap = Atomics.load(lv, LAN_IDX_ACC_NOTIFY);
    const rem = Math.max(1, Math.min(100, (deadline - now) | 0));
    try { Atomics.wait(lv, LAN_IDX_ACC_NOTIFY, snap, rem); } catch { return 0; }
  }
}

export function srLanClose(netSab, netPort) {
  const ch = getNetChannel(netPort);
  if (netSab) {
    const lv = lanViews(netSab);
    Atomics.store(lv, LAN_IDX_STATE, 0);
    Atomics.add(lv, LAN_IDX_ACC_NOTIFY, 1);
    Atomics.notify(lv, LAN_IDX_ACC_NOTIFY);
  }
  if (ch) {
    try { ch.postMessage({ type: 'lan-close' }); } catch {}
  }
}


// ─── 同步 HTTP(S) RPC 桥接（供 ureq-wasm-stub 访问微软/Mojang 在线服务）────────
let _pendingHttpResp = null;

export function httpViews(sab) {
  const hdr = new Int32Array(sab, HTTP_CTRL_OFFSET, HTTP_HDR_BYTES >> 2);
  const reqBuf = new Uint8Array(sab, HTTP_CTRL_OFFSET + HTTP_HDR_BYTES, HTTP_REQ_CAP);
  const respBuf = new Uint8Array(sab, HTTP_CTRL_OFFSET + HTTP_HDR_BYTES + HTTP_REQ_CAP, HTTP_RESP_CAP);
  return { hdr, reqBuf, respBuf };
}

export function srHttpRequest(memory, netSab, netPort, reqPtr, reqLen, respPtr, respCap) {
  _pendingHttpResp = null;
  const ch = getNetChannel(netPort);
  if (!memory || !netSab || !ch) return -1;
  const rlen = reqLen >>> 0;
  if (rlen === 0 || rlen > HTTP_REQ_CAP) return -2;

  const hv = httpViews(netSab);
  const lockDeadline = performance.now() + 25000;
  while (Atomics.compareExchange(hv.hdr, HTTP_IDX_LOCK, 0, 1) !== 0) {
    const rem = Math.max(1, Math.min(50, (lockDeadline - performance.now()) | 0));
    if (performance.now() >= lockDeadline) return -3;
    try { Atomics.wait(hv.hdr, HTTP_IDX_LOCK, 1, rem); } catch { break; }
  }

  try {
    const reqBytes = new Uint8Array(memory.buffer, reqPtr >>> 0, rlen);
    hv.reqBuf.set(reqBytes, 0);
    Atomics.store(hv.hdr, HTTP_IDX_REQ_LEN, rlen | 0);
    Atomics.store(hv.hdr, HTTP_IDX_RESP_LEN, 0);
    Atomics.store(hv.hdr, HTTP_IDX_ERR, 0);
    const seq = ((Atomics.load(hv.hdr, HTTP_IDX_SEQ) + 1) | 0) || 1;
    Atomics.store(hv.hdr, HTTP_IDX_SEQ, seq);
    try {
      ch.postMessage({ type: 'http-req', seq });
    } catch {
      return -4;
    }

    const deadline = performance.now() + 25000;
    while (Atomics.load(hv.hdr, HTTP_IDX_ACK) !== seq) {
      const rem = Math.max(1, Math.min(250, (deadline - performance.now()) | 0));
      if (performance.now() >= deadline) return -5;
      try { Atomics.wait(hv.hdr, HTTP_IDX_ACK, Atomics.load(hv.hdr, HTTP_IDX_ACK), rem); } catch { break; }
    }

    const err = Atomics.load(hv.hdr, HTTP_IDX_ERR);
    if (err < 0) return err;
    const respLen = Atomics.load(hv.hdr, HTTP_IDX_RESP_LEN) >>> 0;
    if (respLen > HTTP_RESP_CAP) return -6;
    const cap = respCap >>> 0;
    if (respLen <= cap) {
      new Uint8Array(memory.buffer, respPtr >>> 0, respLen).set(hv.respBuf.subarray(0, respLen));
    } else {
      _pendingHttpResp = hv.respBuf.slice(0, respLen);
    }
    return respLen | 0;
  } finally {
    Atomics.store(hv.hdr, HTTP_IDX_LOCK, 0);
    Atomics.notify(hv.hdr, HTTP_IDX_LOCK, 1);
  }
}

export function srHttpReadMore(memory, _netSab, respPtr, respCap) {
  const buf = _pendingHttpResp;
  _pendingHttpResp = null;
  if (!memory || !buf) return -1;
  const n = Math.min(buf.byteLength, respCap >>> 0);
  new Uint8Array(memory.buffer, respPtr >>> 0, n).set(buf.subarray(0, n));
  return n | 0;
}
