// net-worker.js — Sunrise Web 专职 TCP 联机网络 Worker（Wisp v1 多节点测速优选 + 故障自动切换）
'use strict';

import {
  NET_SLOT_COUNT, NET_RX_CAP, NET_RX_MASK, NET_TX_CAP, NET_TX_MASK,
  IDX_STATE, IDX_ERR, IDX_REQ_ACK, IDX_PORT, IDX_TIMEOUT, IDX_HOST_LEN,
  IDX_RX_HEAD, IDX_RX_TAIL, IDX_TX_HEAD, IDX_TX_TAIL, IDX_RX_NOTIFY,
  ST_FREE, ST_CONNECTING, ST_OPEN, ST_EOF, ST_ERROR, ST_CLOSED,
  LAN_IDX_STATE, LAN_IDX_PORT, LAN_IDX_OPEN_ACK, LAN_IDX_ACC_HEAD, LAN_IDX_ACC_TAIL, LAN_IDX_ACC_NOTIFY,
  LAN_RING_BASE, LAN_RING_CAP, LAN_RING_MASK,
  slotViews, lanViews,
  HTTP_IDX_ACK, HTTP_IDX_REQ_LEN, HTTP_IDX_RESP_LEN, HTTP_IDX_ERR, HTTP_RESP_CAP, httpViews,
} from './sr-net-ipc.js?v=13976601f75b26f8';

export const DEFAULT_WISP_NODES = [
  { id: 'mercury',      name: 'MercuryWorkshop 官方',  region: 'Global', url: 'wss://wisp.mercurywork.shop/' },
  { id: 'anura',        name: 'Anura Pro',             region: 'US',     url: 'wss://anura.pro/' },
  { id: 'xutilities',   name: 'xUtilities Main',       region: 'US',     url: 'wss://wisp.xutilities.dev/' },
  { id: 'bare_fly',     name: 'TOMP Fly.io',           region: 'Global', url: 'wss://bare-server.fly.dev/wisp/' },
  { id: 'gointospace',  name: 'GoIntoSpace',           region: 'US',     url: 'wss://gointospace.app/wisp/' },
  { id: 'tungtung',     name: 'TungTung',              region: 'Global', url: 'wss://tungtung.best/wisp/' },
  { id: 'terbium',      name: 'Terbium',               region: 'US',     url: 'wss://wisp.terbiumon.top/' },
  { id: 'rhw',          name: 'Rhw One',               region: 'EU',     url: 'wss://wisp.rhw.one/' },
  { id: 'epoxy_r58',    name: 'Epoxy R58',             region: 'US',     url: 'wss://epoxy.r58playz.dev/wisp/' },
  { id: 'pgis_sg',      name: 'PGIS 新加坡',            region: 'Asia',   url: 'wss://pgis-wisp-3.onrender.com/' },
  { id: 'pgis_eu',      name: 'PGIS 法兰克福',          region: 'EU',     url: 'wss://pgis-wisp.onrender.com/' },
  { id: 'pgis_us',      name: 'PGIS 美东俄亥俄',        region: 'US',     url: 'wss://pgis-wisp-2.onrender.com/' },
  { id: 'pgis_replit',  name: 'PGIS Replit',           region: 'US',     url: 'wss://homework--spmspy0800.replit.app/wisp/' },
  { id: 'ritebooks',    name: 'RiteBooks',             region: 'Global', url: 'wss://3658729.ritebooks.com/wisp/' },
  { id: 'sciencepark',  name: 'SciencePark',           region: 'Global', url: 'wss://sciencepark.cc/wisp/' },
  { id: 'bizschool',    name: 'BusinessSchool',        region: 'Global', url: 'wss://businessschool.cc/wisp/' },
  { id: 'shop1stop',    name: 'Shop1Stop',             region: 'Global', url: 'wss://info.shop1stoponline.com/wisp/' },
  { id: 'videnom',      name: 'Videnom',               region: 'Global', url: 'wss://info.videnom.com/wisp/' },
  { id: 'lunar',        name: 'Lunar Scholar',         region: 'US',     url: 'wss://lunar.globalscholarpress.com/w/' },
  { id: 'silvia',       name: 'Space Silvia',          region: 'SA',     url: 'wss://space.kkmsilvia.com/wisp/' },
];

const PKT_CONNECT = 0x01;
const PKT_DATA = 0x02;
const PKT_CONTINUE = 0x03;
const PKT_CLOSE = 0x04;
const STREAM_TCP = 0x01;
const MAX_WISP_CHUNK = 16384;

const dec = new TextDecoder();
const enc = new TextEncoder();

let netSab = null;
let nodes = DEFAULT_WISP_NODES.map((n) => ({
  ...n,
  status: 'idle',
  rtt: null,
  lastErr: '',
}));
let customUrl = '';
let pinnedUrl = '';
let activeUrl = '';
let benchRunning = false;

let wispWs = null;
let wispWsUrl = '';
let wispReady = false;
let wispInitCredit = 127;
let wispOpenPromise = null;
let nextStreamId = 1;

const streamsById = new Map();
const slotToStream = new Map();

function log(text) {
  try { self.postMessage({ type: 'log', text: `[壳·联机] ${text}` }); } catch {}
}

function getAllCandidateNodes() {
  const list = [];
  if (customUrl && /^wss?:\/\//i.test(customUrl)) {
    list.push({ id: 'custom', name: '自定义节点', region: 'Custom', url: customUrl, status: 'idle', rtt: null, lastErr: '' });
  }
  for (const n of nodes) {
    if (!customUrl || n.url !== customUrl) list.push(n);
  }
  return list;
}

function emitStatus() {
  const all = getAllCandidateNodes();
  const okList = all.filter((n) => n.status === 'ok' && n.rtt != null).sort((a, b) => a.rtt - b.rtt);
  const best = pinnedUrl
    ? (all.find((n) => n.url === pinnedUrl) || { url: pinnedUrl, name: '自定义/锁定节点', rtt: null, status: 'idle' })
    : (okList[0] || all[0] || null);
  if (best && !activeUrl) activeUrl = best.url;
  try {
    self.postMessage({
      type: 'net-status',
      running: benchRunning,
      activeUrl: activeUrl || (best ? best.url : ''),
      pinnedUrl,
      customUrl,
      okCount: okList.length,
      totalCount: all.length,
      bestRtt: best && best.rtt != null ? best.rtt : null,
      bestName: best ? best.name : '',
      nodes: all.map((n) => ({
        id: n.id,
        name: n.name,
        region: n.region,
        url: n.url,
        status: n.status,
        rtt: n.rtt,
        lastErr: n.lastErr,
      })),
    });
  } catch {}
}

function probeWispNode(url, timeoutMs = 4200) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let done = false;
    let ws = null;
    const finish = (ok, rtt, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ws) {
        try { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; ws.close(); } catch {}
      }
      resolve({ ok, rtt, err });
    };
    const timer = setTimeout(() => finish(false, null, '超时'), timeoutMs);
    try {
      ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
    } catch (e) {
      finish(false, null, String(e && e.message || 'WS 初始化失败'));
      return;
    }
    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) {
        finish(false, null, '非二进制帧');
        return;
      }
      const dv = new DataView(ev.data);
      if (dv.byteLength >= 9 && dv.getUint8(0) === PKT_CONTINUE && dv.getUint32(1, true) === 0) {
        const rtt = Math.max(1, Math.round(performance.now() - t0));
        finish(true, rtt, '');
      } else {
        finish(false, null, '非 Wisp 协议');
      }
    };
    ws.onerror = () => finish(false, null, '连接失败');
    ws.onclose = (ev) => finish(false, null, `关闭(${ev.code})`);
  });
}

async function runBenchmark() {
  if (benchRunning) return;
  benchRunning = true;
  const targetList = getAllCandidateNodes();
  for (const n of targetList) {
    n.status = 'testing';
    n.rtt = null;
    n.lastErr = '';
  }
  emitStatus();

  const CONCURRENCY = 8;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targetList.length) {
      const idx = cursor++;
      const node = targetList[idx];
      const res = await probeWispNode(node.url, 4200);
      node.status = res.ok ? 'ok' : 'fail';
      node.rtt = res.rtt;
      node.lastErr = res.err || '';
      const orig = nodes.find((x) => x.url === node.url);
      if (orig) {
        orig.status = node.status;
        orig.rtt = node.rtt;
        orig.lastErr = node.lastErr;
      }
      emitStatus();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targetList.length) }, worker));

  nodes.sort((a, b) => {
    const aOk = a.status === 'ok' && a.rtt != null;
    const bOk = b.status === 'ok' && b.rtt != null;
    if (aOk !== bOk) return aOk ? -1 : 1;
    if (aOk && bOk) return a.rtt - b.rtt;
    return 0;
  });

  const okNodes = getAllCandidateNodes().filter((n) => n.status === 'ok' && n.rtt != null).sort((a, b) => a.rtt - b.rtt);
  if (pinnedUrl) {
    activeUrl = pinnedUrl;
  } else if (okNodes.length > 0) {
    activeUrl = okNodes[0].url;
    log(`测速完成：${okNodes.length}/${targetList.length} 节点可用，已优选 ${okNodes[0].name} (${okNodes[0].rtt}ms)`);
  } else {
    log(`测速完成：0/${targetList.length} 公共节点响应，可在设置中填入自建/自定义 Wisp 节点`);
  }
  benchRunning = false;
  emitStatus();
}

function closeActiveWisp() {
  wispReady = false;
  wispOpenPromise = null;
  if (wispWs) {
    try { wispWs.onopen = wispWs.onmessage = wispWs.onerror = wispWs.onclose = null; wispWs.close(); } catch {}
    wispWs = null;
  }
  wispWsUrl = '';
  for (const [sid, st] of streamsById.entries()) {
    failSlot(st.slot, ST_EOF, -1);
    slotToStream.delete(st.slot);
    streamsById.delete(sid);
  }
}

function getOrderedRelayUrls() {
  const urls = [];
  const push = (u) => { if (u && /^wss?:\/\//i.test(u) && !urls.includes(u)) urls.push(u); };
  if (pinnedUrl) push(pinnedUrl);
  if (customUrl) push(customUrl);
  if (activeUrl) push(activeUrl);
  const all = getAllCandidateNodes();
  all.filter((n) => n.status === 'ok' && n.rtt != null)
    .sort((a, b) => a.rtt - b.rtt)
    .forEach((n) => push(n.url));
  all.filter((n) => n.status !== 'fail').forEach((n) => push(n.url));
  return urls;
}

function openWispConnection(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let done = false;
    let ws;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { ws && ws.close(); } catch {}
      reject(new Error('Wisp 握手超时'));
    }, timeoutMs);

    try {
      ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
    } catch (e) {
      clearTimeout(timer);
      reject(e);
      return;
    }

    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const buf = new Uint8Array(ev.data);
      if (buf.byteLength < 5) return;
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const type = dv.getUint8(0);
      const sid = dv.getUint32(1, true);

      if (!done) {
        if (type === PKT_CONTINUE && sid === 0 && buf.byteLength >= 9) {
          done = true;
          clearTimeout(timer);
          wispWs = ws;
          wispWsUrl = url;
          wispReady = true;
          wispInitCredit = Math.max(16, dv.getUint32(5, true) || 127);
          activeUrl = url;
          emitStatus();
          resolve(ws);
        } else {
          done = true;
          clearTimeout(timer);
          try { ws.close(); } catch {}
          reject(new Error('非 Wisp 协议响应'));
        }
        return;
      }

      handleWispPacket(type, sid, buf);
    };

    ws.onerror = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(new Error('Wisp WS 连接失败'));
      }
    };

    ws.onclose = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(new Error('Wisp WS 意外关闭'));
      } else if (ws === wispWs) {
        closeActiveWisp();
      }
    };
  });
}

async function ensureWispReady(timeoutMs = 7000) {
  if (wispReady && wispWs && wispWs.readyState === WebSocket.OPEN) {
    return wispWs;
  }
  if (wispOpenPromise) return wispOpenPromise;

  wispOpenPromise = (async () => {
    const candidates = getOrderedRelayUrls();
    const maxTries = Math.min(candidates.length, 6);
    for (let i = 0; i < maxTries; i++) {
      const url = candidates[i];
      try {
        const ws = await openWispConnection(url, Math.min(4500, timeoutMs));
        log(`已连接中继节点: ${url}`);
        return ws;
      } catch (e) {
        log(`中继节点 ${url} 不可用（${e.message}），尝试下一节点…`);
        const n = nodes.find((x) => x.url === url);
        if (n) { n.status = 'fail'; n.lastErr = e.message; }
      }
    }
    throw new Error('无可用 Wisp 中继节点');
  })();

  try {
    return await wispOpenPromise;
  } finally {
    wispOpenPromise = null;
  }
}

function sendWispConnect(ws, streamId, host, port) {
  const hostBytes = enc.encode(host);
  const pkt = new Uint8Array(8 + hostBytes.byteLength);
  const dv = new DataView(pkt.buffer);
  dv.setUint8(0, PKT_CONNECT);
  dv.setUint32(1, streamId, true);
  dv.setUint8(5, STREAM_TCP);
  dv.setUint16(6, port & 0xffff, true);
  pkt.set(hostBytes, 8);
  ws.send(pkt);
}

function sendWispData(ws, streamId, payload) {
  const pkt = new Uint8Array(5 + payload.byteLength);
  const dv = new DataView(pkt.buffer);
  dv.setUint8(0, PKT_DATA);
  dv.setUint32(1, streamId, true);
  pkt.set(payload, 5);
  ws.send(pkt);
}

function sendWispClose(ws, streamId, reason = 0x02) {
  const pkt = new Uint8Array(6);
  const dv = new DataView(pkt.buffer);
  dv.setUint8(0, PKT_CLOSE);
  dv.setUint32(1, streamId, true);
  dv.setUint8(5, reason);
  try { ws.send(pkt); } catch {}
}

function writeRxToSlot(slot, payload) {
  if (!netSab || payload.byteLength === 0) return;
  const { hdr, rx } = slotViews(netSab, slot);
  let off = 0;
  const total = payload.byteLength;
  while (off < total) {
    const st = Atomics.load(hdr, IDX_STATE);
    if (st === ST_CLOSED || st === ST_FREE) return;
    const head = Atomics.load(hdr, IDX_RX_HEAD) >>> 0;
    const tail = Atomics.load(hdr, IDX_RX_TAIL) >>> 0;
    const used = (tail - head) >>> 0;
    const free = NET_RX_CAP - 1 - used;
    if (free <= 0) {
      Atomics.add(hdr, IDX_RX_NOTIFY, 1);
      Atomics.notify(hdr, IDX_RX_NOTIFY);
      const rest = payload.slice(off);
      setTimeout(() => writeRxToSlot(slot, rest), 4);
      return;
    }
    const chunk = Math.min(free, total - off);
    const start = tail & NET_RX_MASK;
    const first = Math.min(chunk, NET_RX_CAP - start);
    rx.set(payload.subarray(off, off + first), start);
    if (chunk > first) {
      rx.set(payload.subarray(off + first, off + chunk), 0);
    }
    Atomics.store(hdr, IDX_RX_TAIL, (tail + chunk) | 0);
    Atomics.add(hdr, IDX_RX_NOTIFY, 1);
    Atomics.notify(hdr, IDX_RX_NOTIFY);
    off += chunk;
  }
}

function failSlot(slot, state, errCode) {
  if (!netSab) return;
  const { hdr } = slotViews(netSab, slot);
  const cur = Atomics.load(hdr, IDX_STATE);
  if (cur === ST_FREE) return;
  Atomics.store(hdr, IDX_ERR, errCode | 0);
  if (cur !== ST_CLOSED) {
    Atomics.store(hdr, IDX_STATE, state);
  }
  Atomics.store(hdr, IDX_REQ_ACK, 1);
  Atomics.notify(hdr, IDX_REQ_ACK);
  Atomics.add(hdr, IDX_RX_NOTIFY, 1);
  Atomics.notify(hdr, IDX_RX_NOTIFY);
}

function handleWispPacket(type, sid, buf) {
  const st = streamsById.get(sid);
  if (!st) return;

  if (type === PKT_DATA) {
    if (buf.byteLength > 5) {
      writeRxToSlot(st.slot, buf.subarray(5));
    }
  } else if (type === PKT_CONTINUE) {
    if (buf.byteLength >= 9) {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      st.credit = dv.getUint32(5, true);
      drainSlotTx(st.slot);
    }
  } else if (type === PKT_CLOSE) {
    const reason = buf.byteLength >= 6 ? buf[5] : 0x01;
    let errCode = -1;
    if (reason === 0x42) errCode = -3;
    else if (reason === 0x44) errCode = -2;
    const nextState = (reason === 0x02 || reason === 0x03) ? ST_EOF : ST_ERROR;
    streamsById.delete(sid);
    slotToStream.delete(st.slot);
    failSlot(st.slot, nextState, errCode);
  }
}

function drainSlotTx(slot) {
  if (!netSab) return;
  if (localLanSlotToId.has(slot)) { drainLocalLanSlotTx(slot); return; }
  if (tcSlotToId.has(slot)) { drainTcSlotTx(slot); return; }
  if (!wispReady || !wispWs || wispWs.readyState !== WebSocket.OPEN) return;
  const sid = slotToStream.get(slot);
  if (!sid) return;
  const st = streamsById.get(sid);
  if (!st) return;

  const { hdr, tx } = slotViews(netSab, slot);
  while (st.credit > 0) {
    const head = Atomics.load(hdr, IDX_TX_HEAD) >>> 0;
    const tail = Atomics.load(hdr, IDX_TX_TAIL) >>> 0;
    const avail = (tail - head) >>> 0;
    if (avail === 0) break;
    const chunk = Math.min(avail, MAX_WISP_CHUNK);
    const out = new Uint8Array(chunk);
    const start = head & NET_TX_MASK;
    const first = Math.min(chunk, NET_TX_CAP - start);
    out.set(tx.subarray(start, start + first), 0);
    if (chunk > first) {
      out.set(tx.subarray(0, chunk - first), first);
    }
    Atomics.store(hdr, IDX_TX_HEAD, (head + chunk) | 0);
    Atomics.notify(hdr, IDX_TX_HEAD);
    try {
      sendWispData(wispWs, sid, out);
      st.credit = Math.max(0, st.credit - 1);
    } catch {
      closeActiveWisp();
      break;
    }
  }
}

async function handleSlotConnect(slot) {
  if (!netSab || slot < 0 || slot >= NET_SLOT_COUNT) return;
  const { hdr, tx } = slotViews(netSab, slot);
  const port = Atomics.load(hdr, IDX_PORT) >>> 0;
  const timeoutMs = Atomics.load(hdr, IDX_TIMEOUT) >>> 0;
  const hostLen = Atomics.load(hdr, IDX_HOST_LEN) >>> 0;
  const host = dec.decode(tx.slice(0, Math.min(hostLen, 512)));

  if (/^(127\.0\.0\.1|localhost|lan\.local)$/i.test(host) && typeof BroadcastChannel !== 'undefined') {
    if (connectLocalLanClient(slot, host, port)) return;
  }

  try {
    const ws = await ensureWispReady(timeoutMs || 8000);
    const sid = nextStreamId++;
    if (nextStreamId >= 0x7fffffff) nextStreamId = 1;
    streamsById.set(sid, { slot, credit: wispInitCredit, host, port });
    slotToStream.set(slot, sid);

    Atomics.store(hdr, IDX_TX_HEAD, 0);
    Atomics.store(hdr, IDX_TX_TAIL, 0);

    sendWispConnect(ws, sid, host, port);
    Atomics.store(hdr, IDX_STATE, ST_OPEN);
    Atomics.store(hdr, IDX_REQ_ACK, 1);
    Atomics.notify(hdr, IDX_REQ_ACK);
    log(`TCP 建连 ${host}:${port} → sid=${sid} (${wispWsUrl})`);
  } catch (e) {
    log(`TCP 建连失败 ${host}:${port}: ${e.message}`);
    failSlot(slot, ST_ERROR, -4);
  }
}

function handleSlotClose(slot) {
  if (!netSab || slot < 0 || slot >= NET_SLOT_COUNT) return;
  if (localLanSlotToId.has(slot)) { handleLocalLanSlotClose(slot); return; }
  if (tcSlotToId.has(slot)) { handleTcSlotClose(slot); return; }
  const sid = slotToStream.get(slot);
  if (sid) {
    slotToStream.delete(slot);
    streamsById.delete(sid);
    if (wispReady && wispWs && wispWs.readyState === WebSocket.OPEN) {
      sendWispClose(wispWs, sid, 0x02);
    }
  }
  const { hdr } = slotViews(netSab, slot);
  Atomics.store(hdr, IDX_STATE, ST_FREE);
  Atomics.add(hdr, IDX_RX_NOTIFY, 1);
  Atomics.notify(hdr, IDX_RX_NOTIFY);
}

function bindPort(port) {
  port.onmessage = (e) => {
    const m = e.data;
    if (!m) return;
    if (m.type === 'connect') handleSlotConnect(m.slot);
    else if (m.type === 'tx') drainSlotTx(m.slot);
    else if (m.type === 'close') handleSlotClose(m.slot);
    else if (m.type === 'lan-open') handleLanOpen(m.port);
    else if (m.type === 'lan-close') handleLanClose();
    else if (m.type === 'http-req') handleHttpRequest(m.seq);
    else if (m.type === 'add-port' && m.port) bindPort(m.port);
  };
}

if (typeof BroadcastChannel !== 'undefined') {
  try {
    const bc = new BroadcastChannel('sr-net-ipc-v1');
    bc.onmessage = (e) => {
      const m = e.data;
      if (!m) return;
      if (m.type === 'connect') handleSlotConnect(m.slot);
      else if (m.type === 'tx') drainSlotTx(m.slot);
      else if (m.type === 'close') handleSlotClose(m.slot);
    else if (m.type === 'lan-open') handleLanOpen(m.port);
    else if (m.type === 'lan-close') handleLanClose();
    else if (m.type === 'http-req') handleHttpRequest(m.seq);
    };
  } catch {}
}

self.onmessage = (e) => {
  const m = e.data;
  if (!m) return;
  if (m.type === 'init') {
    netSab = m.netSab || null;
    if (m.customUrl) customUrl = String(m.customUrl).trim();
    if (m.pinnedUrl) pinnedUrl = String(m.pinnedUrl).trim();
    if (m.tcBridgeUrl) tcBridgeUrl = String(m.tcBridgeUrl).trim();
    if (m.tcBridgeToken) tcBridgeToken = String(m.tcBridgeToken).trim();
    if (m.customCorsProxy) customCorsProxy = String(m.customCorsProxy).trim();
    if (m.port) bindPort(m.port);
    emitStatus();
    if (m.autoBench !== false) runBenchmark();
  } else if (m.type === 'add-port' && m.port) {
    bindPort(m.port);
  } else if (m.type === 'benchmark') {
    runBenchmark();
  } else if (m.type === 'set-pinned') {
    const next = String(m.url || '').trim();
    pinnedUrl = next;
    if (next && next !== wispWsUrl) {
      activeUrl = next;
      closeActiveWisp();
    } else if (!next) {
      const okList = getAllCandidateNodes().filter((n) => n.status === 'ok' && n.rtt != null).sort((a, b) => a.rtt - b.rtt);
      if (okList[0]) activeUrl = okList[0].url;
    }
    emitStatus();
  } else if (m.type === 'set-custom') {
    customUrl = String(m.url || '').trim();
    if (customUrl) {
      pinnedUrl = customUrl;
      activeUrl = customUrl;
      closeActiveWisp();
    }
    emitStatus();
  } else if (m.type === 'connect') {
    handleSlotConnect(m.slot);
  } else if (m.type === 'tx') {
    drainSlotTx(m.slot);
  } else if (m.type === 'close') {
    handleSlotClose(m.slot);
  } else if (m.type === 'lan-open') {
    handleLanOpen(m.port);
  } else if (m.type === 'lan-close') {
    handleLanClose();
  } else if (m.type === 'http-req') {
    handleHttpRequest(m.seq);
  } else if (m.type === 'set-terracotta-bridge') {
    tcBridgeUrl = String(m.url || '').trim();
    tcBridgeToken = String(m.token || '').trim();
    emitTcStatus();
  }
};

// ─── 陶瓦联机（Terracotta）WebSocket 反向隧道多路复用器 ──────────────────────
const TC_OP_DATA = 0x02;
let tcBridgeUrl = '';
let customCorsProxy = '';
let tcBridgeToken = '';
let tcWs = null;
let tcState = { state: 'idle', code: '', port: 0, directAddr: '', terracotta: false, note: '', guests: 0 };
const tcStreamsById = new Map(); // streamId -> slot
const tcSlotToId = new Map();    // slot -> streamId

// ─── 浏览器本机多标签页局域网直连通道（无外部陶瓦桥接时的自动兜底）──────────
const LOCAL_LAN_PEER_ID = Math.random().toString(36).slice(2, 10);
let localLanBc = null;
let localLanHostingPort = 0;
let nextLocalLanId = 1;
const localLanStreamsById = new Map(); // streamKey -> { slot, role, peerId }
const localLanSlotToId = new Map();    // slot -> streamKey

function ensureLocalLanBc() {
  if (localLanBc || typeof BroadcastChannel === 'undefined') return localLanBc;
  try {
    localLanBc = new BroadcastChannel('sr-lan-tunnel-v1');
    localLanBc.onmessage = (ev) => {
      const m = ev.data;
      if (!m || m.from === LOCAL_LAN_PEER_ID) return;
      if (m.type === 'lan_connect' && localLanHostingPort > 0 && Number(m.port) === localLanHostingPort) {
        const slot = claimFreeSlotForTc();
        if (slot < 0) {
          localLanBc.postMessage({ type: 'lan_close', from: LOCAL_LAN_PEER_ID, to: m.from, key: m.key });
          return;
        }
        localLanStreamsById.set(m.key, { slot, role: 'host', peerId: m.from });
        localLanSlotToId.set(slot, m.key);
        if (!pushAcceptedHandle(slot + 1)) {
          handleLocalLanSlotClose(slot);
          return;
        }
        localLanBc.postMessage({ type: 'lan_accept', from: LOCAL_LAN_PEER_ID, to: m.from, key: m.key });
        emitTcLog(`[本机局域网] 新标签页房客已接入 (${m.key})`);
        tcState.guests = localLanStreamsById.size;
        emitTcStatus();
      } else if (m.to === LOCAL_LAN_PEER_ID && m.type === 'lan_accept') {
        const entry = localLanStreamsById.get(m.key);
        if (entry && entry.role === 'client') {
          entry.peerId = m.from;
          entry.connected = true;
          drainLocalLanSlotTx(entry.slot);
        }
      } else if (m.to === LOCAL_LAN_PEER_ID && m.type === 'lan_data') {
        const entry = localLanStreamsById.get(m.key);
        if (entry && m.bytes) {
          writeRxToSlot(entry.slot, new Uint8Array(m.bytes));
        }
      } else if (m.to === LOCAL_LAN_PEER_ID && m.type === 'lan_close') {
        const entry = localLanStreamsById.get(m.key);
        if (entry) {
          localLanStreamsById.delete(m.key);
          localLanSlotToId.delete(entry.slot);
          failSlot(entry.slot, ST_EOF, 0);
          if (localLanHostingPort > 0) {
            tcState.guests = localLanStreamsById.size;
            emitTcStatus();
          }
        }
      }
    };
  } catch {}
  return localLanBc;
}

function connectLocalLanClient(slot, host, port) {
  const bc = ensureLocalLanBc();
  if (!bc || !netSab) return false;
  const key = `${LOCAL_LAN_PEER_ID}:${nextLocalLanId++}`;
  localLanStreamsById.set(key, { slot, role: 'client', peerId: null, connected: false });
  localLanSlotToId.set(slot, key);
  const { hdr } = slotViews(netSab, slot);
  Atomics.store(hdr, IDX_TX_HEAD, 0);
  Atomics.store(hdr, IDX_TX_TAIL, 0);
  Atomics.store(hdr, IDX_STATE, ST_OPEN);
  Atomics.store(hdr, IDX_REQ_ACK, 1);
  Atomics.notify(hdr, IDX_REQ_ACK);
  bc.postMessage({ type: 'lan_connect', from: LOCAL_LAN_PEER_ID, key, port: port | 0 });
  log(`本机局域网通道建连 ${host}:${port} → ${key}`);
  return true;
}

function drainLocalLanSlotTx(slot) {
  if (!netSab || !localLanBc) return;
  const key = localLanSlotToId.get(slot);
  if (!key) return;
  const entry = localLanStreamsById.get(key);
  if (!entry) return;
  const { hdr, tx } = slotViews(netSab, slot);
  for (;;) {
    const head = Atomics.load(hdr, IDX_TX_HEAD) >>> 0;
    const tail = Atomics.load(hdr, IDX_TX_TAIL) >>> 0;
    const avail = (tail - head) >>> 0;
    if (avail === 0) break;
    const chunk = Math.min(avail, 32768);
    const out = new Uint8Array(chunk);
    const start = head & NET_TX_MASK;
    const first = Math.min(chunk, NET_TX_CAP - start);
    out.set(tx.subarray(start, start + first), 0);
    if (chunk > first) out.set(tx.subarray(0, chunk - first), first);
    Atomics.store(hdr, IDX_TX_HEAD, (head + chunk) | 0);
    Atomics.notify(hdr, IDX_TX_HEAD);
    try {
      localLanBc.postMessage({ type: 'lan_data', from: LOCAL_LAN_PEER_ID, to: entry.peerId || undefined, key, bytes: out });
    } catch { break; }
  }
}

function handleLocalLanSlotClose(slot) {
  const key = localLanSlotToId.get(slot);
  if (key) {
    const entry = localLanStreamsById.get(key);
    localLanSlotToId.delete(slot);
    localLanStreamsById.delete(key);
    if (localLanBc && entry) {
      try { localLanBc.postMessage({ type: 'lan_close', from: LOCAL_LAN_PEER_ID, to: entry.peerId || undefined, key }); } catch {}
    }
    if (localLanHostingPort > 0) {
      tcState.guests = localLanStreamsById.size;
      emitTcStatus();
    }
  }
  if (netSab) {
    const { hdr } = slotViews(netSab, slot);
    Atomics.store(hdr, IDX_STATE, ST_FREE);
    Atomics.add(hdr, IDX_RX_NOTIFY, 1);
    Atomics.notify(hdr, IDX_RX_NOTIFY);
  }
}

function openLocalLanFallback(requestedPort, reasonNote) {
  const port = (Number(requestedPort) > 0 && Number(requestedPort) < 65536) ? (Number(requestedPort) | 0) : 25565;
  ensureLocalLanBc();
  localLanHostingPort = port;
  tcState = {
    state: 'open',
    code: '',
    port,
    directAddr: `127.0.0.1:${port}`,
    terracotta: false,
    localOnly: true,
    note: reasonNote || `已启用浏览器本机局域网（同浏览器多标签页可直连 127.0.0.1:${port}；跨设备联机请在「陶瓦联机」页启动桥接服务）`,
    guests: 0,
  };
  emitTcStatus();
  log(`局域网已开放（浏览器本机模式）：端口=${port}（同浏览器其他标签页可直接输入 127.0.0.1:${port} 加入；跨设备联机需在「陶瓦联机」页启动桥接）`);
  finishLanOpen(true, port);
}

function emitTcStatus() {
  try {
    self.postMessage({ type: 'terracotta-status', ...tcState, guests: tcStreamsById.size, bridgeUrl: tcBridgeUrl });
  } catch {}
}

function emitTcLog(line) {
  try { self.postMessage({ type: 'terracotta-log', line: String(line || '') }); } catch {}
}

function finishLanOpen(ok, portOrErr) {
  if (!netSab) return;
  const lv = lanViews(netSab);
  Atomics.store(lv, LAN_IDX_PORT, portOrErr | 0);
  Atomics.store(lv, LAN_IDX_STATE, ok ? 2 : 3);
  Atomics.store(lv, LAN_IDX_OPEN_ACK, 1);
  Atomics.notify(lv, LAN_IDX_OPEN_ACK);
}

function pushAcceptedHandle(handle) {
  if (!netSab) return false;
  const lv = lanViews(netSab);
  const head = Atomics.load(lv, LAN_IDX_ACC_HEAD) >>> 0;
  const tail = Atomics.load(lv, LAN_IDX_ACC_TAIL) >>> 0;
  if (((tail - head) >>> 0) >= LAN_RING_CAP - 1) return false;
  Atomics.store(lv, LAN_RING_BASE + (tail & LAN_RING_MASK), handle | 0);
  Atomics.store(lv, LAN_IDX_ACC_TAIL, (tail + 1) | 0);
  Atomics.add(lv, LAN_IDX_ACC_NOTIFY, 1);
  Atomics.notify(lv, LAN_IDX_ACC_NOTIFY);
  return true;
}

function claimFreeSlotForTc() {
  if (!netSab) return -1;
  for (let i = 0; i < NET_SLOT_COUNT; i++) {
    const v = slotViews(netSab, i);
    if (Atomics.compareExchange(v.hdr, IDX_STATE, ST_FREE, ST_OPEN) === ST_FREE) {
      Atomics.store(v.hdr, IDX_ERR, 0);
      Atomics.store(v.hdr, IDX_RX_HEAD, 0);
      Atomics.store(v.hdr, IDX_RX_TAIL, 0);
      Atomics.store(v.hdr, IDX_TX_HEAD, 0);
      Atomics.store(v.hdr, IDX_TX_TAIL, 0);
      Atomics.store(v.hdr, IDX_RX_NOTIFY, 0);
      return i;
    }
  }
  return -1;
}

function packTcData(streamId, chunk) {
  const out = new Uint8Array(5 + chunk.byteLength);
  out[0] = TC_OP_DATA;
  const dv = new DataView(out.buffer);
  dv.setUint32(1, streamId >>> 0, false);
  out.set(chunk, 5);
  return out;
}

function drainTcSlotTx(slot) {
  if (!netSab || !tcWs || tcWs.readyState !== WebSocket.OPEN) return;
  const sid = tcSlotToId.get(slot);
  if (sid == null) return;
  const { hdr, tx } = slotViews(netSab, slot);
  for (;;) {
    const head = Atomics.load(hdr, IDX_TX_HEAD) >>> 0;
    const tail = Atomics.load(hdr, IDX_TX_TAIL) >>> 0;
    const avail = (tail - head) >>> 0;
    if (avail === 0) break;
    const chunk = Math.min(avail, 32768);
    const out = new Uint8Array(chunk);
    const start = head & NET_TX_MASK;
    const first = Math.min(chunk, NET_TX_CAP - start);
    out.set(tx.subarray(start, start + first), 0);
    if (chunk > first) out.set(tx.subarray(0, chunk - first), first);
    Atomics.store(hdr, IDX_TX_HEAD, (head + chunk) | 0);
    Atomics.notify(hdr, IDX_TX_HEAD);
    try { tcWs.send(packTcData(sid, out)); } catch { break; }
  }
}

function handleTcSlotClose(slot) {
  const sid = tcSlotToId.get(slot);
  if (sid != null) {
    tcSlotToId.delete(slot);
    tcStreamsById.delete(sid);
    if (tcWs && tcWs.readyState === WebSocket.OPEN) {
      try { tcWs.send(JSON.stringify({ type: 'conn_close', streamId: sid })); } catch {}
    }
    emitTcStatus();
  }
  if (netSab) {
    const { hdr } = slotViews(netSab, slot);
    Atomics.store(hdr, IDX_STATE, ST_FREE);
    Atomics.add(hdr, IDX_RX_NOTIFY, 1);
    Atomics.notify(hdr, IDX_RX_NOTIFY);
  }
}

function cleanupTcHost(reason = '') {
  localLanHostingPort = 0;
  for (const [key, entry] of localLanStreamsById) {
    if (entry.role === 'host') {
      localLanStreamsById.delete(key);
      localLanSlotToId.delete(entry.slot);
      failSlot(entry.slot, ST_EOF, 0);
    }
  }
  for (const [sid, slot] of tcStreamsById) {
    tcSlotToId.delete(slot);
    failSlot(slot, ST_EOF, 0);
  }
  tcStreamsById.clear();
  if (tcWs) {
    try { tcWs.close(); } catch {}
    tcWs = null;
  }
  if (netSab) {
    const lv = lanViews(netSab);
    Atomics.store(lv, LAN_IDX_STATE, 0);
    Atomics.add(lv, LAN_IDX_ACC_NOTIFY, 1);
    Atomics.notify(lv, LAN_IDX_ACC_NOTIFY);
  }
  tcState = { state: 'idle', code: '', port: 0, directAddr: '', terracotta: false, note: reason, guests: 0 };
  emitTcStatus();
}

function handleLanClose() {
  if (tcWs && tcWs.readyState === WebSocket.OPEN) {
    try { tcWs.send(JSON.stringify({ type: 'host_close' })); } catch {}
  }
  cleanupTcHost('房间已关闭');
  log('陶瓦联机房间已关闭');
}

function handleLanOpen(requestedPort) {
  if (!tcBridgeUrl || !/^wss?:\/\//i.test(tcBridgeUrl)) {
    openLocalLanFallback(requestedPort, '');
    return;
  }
  cleanupTcHost('');
  tcState = { state: 'opening', code: '', port: 0, directAddr: '', terracotta: false, note: '正在连接陶瓦桥接服务…', guests: 0 };
  emitTcStatus();

  let wsUrl = tcBridgeUrl;
  try {
    const u = new URL(wsUrl);
    if (!u.pathname || u.pathname === '/') u.pathname = '/ws';
    wsUrl = u.toString();
  } catch {}
  if (tcBridgeToken) {
    wsUrl += (wsUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(tcBridgeToken);
  }
  log(`陶瓦联机：正在连接桥接 ${wsUrl.split('?')[0]}（请求端口=${requestedPort || 0}）…`);
  let openResolved = false;
  try {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    tcWs = ws;

    ws.onopen = () => {
      emitTcLog(`[桥接] 已连接 ${tcBridgeUrl}，正在申请陶瓦房间…`);
      ws.send(JSON.stringify({ type: 'host_open', port: requestedPort || 0 }));
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'host_ready') {
          tcState = {
            state: 'open',
            code: msg.code || '',
            port: Number(msg.port) || 25565,
            directAddr: msg.directAddr || '',
            terracotta: Boolean(msg.terracotta),
            note: msg.note || '',
            guests: tcStreamsById.size,
          };
          emitTcStatus();
          log(`陶瓦局域网已公开：端口=${tcState.port}${tcState.code ? ` 联机码=${tcState.code}` : ''}`);
          if (!openResolved) {
            openResolved = true;
            finishLanOpen(true, tcState.port);
          }
        } else if (msg.type === 'host_error') {
          log(`陶瓦联机开房失败：${msg.error || '桥接返回 host_error'}`);
          tcState = { state: 'error', code: '', port: 0, directAddr: '', terracotta: false, note: msg.error || '开房失败', guests: 0 };
          emitTcStatus();
          if (!openResolved) { openResolved = true; finishLanOpen(false, -3); }
        } else if (msg.type === 'terracotta_log') {
          emitTcLog(msg.line);
          const m = String(msg.line || '').match(/([A-Z0-9]\/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})/);
          if (m && !tcState.code) {
            tcState.code = m[1];
            emitTcStatus();
          }
        } else if (msg.type === 'conn_open') {
          const slot = claimFreeSlotForTc();
          if (slot < 0) {
            try { ws.send(JSON.stringify({ type: 'conn_close', streamId: msg.streamId })); } catch {}
            return;
          }
          tcStreamsById.set(msg.streamId, slot);
          tcSlotToId.set(slot, msg.streamId);
          if (!pushAcceptedHandle(slot + 1)) {
            handleTcSlotClose(slot);
            return;
          }
          emitTcLog(`[房客] 新连接 #${msg.streamId} (${msg.peer || 'terracotta'})`);
          emitTcStatus();
        } else if (msg.type === 'conn_close') {
          const slot = tcStreamsById.get(msg.streamId);
          if (slot != null) {
            tcStreamsById.delete(msg.streamId);
            tcSlotToId.delete(slot);
            failSlot(slot, ST_EOF, 0);
            emitTcStatus();
          }
        }
      } else if (ev.data instanceof ArrayBuffer) {
        const u8 = new Uint8Array(ev.data);
        if (u8.byteLength < 5 || u8[0] !== TC_OP_DATA) return;
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        const sid = dv.getUint32(1, false);
        const slot = tcStreamsById.get(sid);
        if (slot != null) writeRxToSlot(slot, u8.subarray(5));
      }
    };

    ws.onerror = () => {
      emitTcLog('[桥接] WebSocket 连接失败，自动回退至浏览器本机局域网模式');
      log(`陶瓦桥接 ${wsUrl.split('?')[0]} 不可达，已自动回退为浏览器本机局域网模式`);
      if (tcWs === ws) {
        tcWs = null;
      }
      if (!openResolved) {
        openResolved = true;
        openLocalLanFallback(
          requestedPort,
          `陶瓦桥接未启动，已自动回退为浏览器本机局域网（同浏览器多标签页可连接 127.0.0.1:${requestedPort || 25565}；跨设备联机请先启动桥接服务）`
        );
      }
    };

    ws.onclose = () => {
      if (tcWs === ws) {
        tcWs = null;
        if (!openResolved) {
          openResolved = true;
          openLocalLanFallback(requestedPort, '');
        } else if (!localLanHostingPort) {
          cleanupTcHost('桥接连接已断开');
        }
      }
    };
  } catch (e) {
    if (!openResolved) { openResolved = true; finishLanOpen(false, -3); }
    tcState = { state: 'error', code: '', port: 0, directAddr: '', terracotta: false, note: String((e && e.message) || e), guests: 0 };
    emitTcStatus();
  }
}



// ─── 浏览器同步 HTTP(S) 代理（支持微软/Mojang 在线服务与 Bare v3 CORS 转发）────
const BARE_V3_ENDPOINTS = [
  'https://bare-server.fly.dev/v3/',
];
const MS_CORS_HOSTS = [
  'minecraftservices.com',
  'mojang.com',
  'live.com',
  'xboxlive.com',
  'minecraft.net',
];

function needsCorsProxy(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return MS_CORS_HOSTS.some((d) => h === d || h.endsWith('.' + d));
  } catch {
    return false;
  }
}

async function fetchViaBareV3(endpoint, method, urlStr, headersObj, bodyBytes) {
  const fwdHeaders = Object.assign({}, headersObj || {});
  try {
    const u = new URL(urlStr);
    const hasHost = Object.keys(fwdHeaders).some((k) => k.toLowerCase() === 'host');
    if (!hasHost && u.host) fwdHeaders['Host'] = u.host;
  } catch {}
  if (!Object.keys(fwdHeaders).some((k) => k.toLowerCase() === 'accept')) {
    fwdHeaders['Accept'] = '*/*';
  }
  if (!Object.keys(fwdHeaders).some((k) => k.toLowerCase() === 'user-agent')) {
    fwdHeaders['User-Agent'] = 'Minecraft/26.3';
  }
  const bareHeaders = {
    'X-Bare-URL': urlStr,
    'X-Bare-Headers': JSON.stringify(fwdHeaders),
  };
  const init = { method, headers: bareHeaders };
  if (method !== 'GET' && method !== 'HEAD' && bodyBytes && bodyBytes.byteLength > 0) {
    init.body = bodyBytes;
  }
  const resp = await fetch(endpoint, init);
  const status = parseInt(resp.headers.get('X-Bare-Status') || String(resp.status), 10) || resp.status;
  const respHeaders = [];
  const rawBareHdrs = resp.headers.get('X-Bare-Headers');
  if (rawBareHdrs) {
    try {
      const parsed = JSON.parse(rawBareHdrs);
      for (const [k, v] of Object.entries(parsed)) {
        if (Array.isArray(v)) {
          for (const item of v) respHeaders.push([k, String(item)]);
        } else {
          respHeaders.push([k, String(v)]);
        }
      }
    } catch {}
  } else {
    resp.headers.forEach((v, k) => respHeaders.push([k, v]));
  }
  const body = new Uint8Array(await resp.arrayBuffer());
  return { status, headers: respHeaders, body };
}

async function fetchViaCustomProxy(proxyTpl, method, urlStr, headersObj, bodyBytes) {
  const target = proxyTpl.includes('{url}')
    ? proxyTpl.replace('{url}', encodeURIComponent(urlStr))
    : proxyTpl.replace(/\/+$/, '') + '/' + urlStr;
  const init = { method, headers: headersObj };
  if (method !== 'GET' && method !== 'HEAD' && bodyBytes && bodyBytes.byteLength > 0) {
    init.body = bodyBytes;
  }
  const resp = await fetch(target, init);
  const respHeaders = [];
  resp.headers.forEach((v, k) => respHeaders.push([k, v]));
  const body = new Uint8Array(await resp.arrayBuffer());
  return { status: resp.status, headers: respHeaders, body };
}

async function fetchDirect(method, urlStr, headersObj, bodyBytes) {
  const safeHeaders = {};
  for (const [k, v] of Object.entries(headersObj)) {
    const lk = k.toLowerCase();
    if (lk === 'user-agent' || lk === 'host' || lk === 'content-length') continue;
    safeHeaders[k] = v;
  }
  const init = { method, headers: safeHeaders };
  if (method !== 'GET' && method !== 'HEAD' && bodyBytes && bodyBytes.byteLength > 0) {
    init.body = bodyBytes;
  }
  const resp = await fetch(urlStr, init);
  const respHeaders = [];
  resp.headers.forEach((v, k) => respHeaders.push([k, v]));
  const body = new Uint8Array(await resp.arrayBuffer());
  return { status: resp.status, headers: respHeaders, body };
}

async function handleHttpRequest(seq) {
  if (!netSab) return;
  const hv = httpViews(netSab);
  const finish = (errCode, respLen) => {
    Atomics.store(hv.hdr, HTTP_IDX_ERR, errCode | 0);
    Atomics.store(hv.hdr, HTTP_IDX_RESP_LEN, respLen | 0);
    Atomics.store(hv.hdr, HTTP_IDX_ACK, seq | 0);
    Atomics.notify(hv.hdr, HTTP_IDX_ACK);
  };
  try {
    const rlen = Atomics.load(hv.hdr, HTTP_IDX_REQ_LEN) >>> 0;
    const raw = hv.reqBuf.slice(0, rlen);
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const dec = new TextDecoder('utf-8');
    const enc = new TextEncoder();
    let off = 0;
    const takeBytes = () => {
      const len = dv.getUint32(off, true);
      off += 4;
      const s = raw.subarray(off, off + len);
      off += len;
      return s;
    };
    const method = dec.decode(takeBytes()).toUpperCase() || 'GET';
    const urlStr = dec.decode(takeBytes());
    const hdrCount = dv.getUint32(off, true);
    off += 4;
    const headersObj = {};
    for (let i = 0; i < hdrCount; i++) {
      const k = dec.decode(takeBytes());
      const v = dec.decode(takeBytes());
      headersObj[k] = v;
    }
    const bodyBytes = takeBytes();

    let result = null;
    const useProxyFirst = needsCorsProxy(urlStr);
    const attempts = [];
    if (useProxyFirst) {
      if (customCorsProxy) attempts.push(() => fetchViaCustomProxy(customCorsProxy, method, urlStr, headersObj, bodyBytes));
      for (const ep of BARE_V3_ENDPOINTS) attempts.push(() => fetchViaBareV3(ep, method, urlStr, headersObj, bodyBytes));
      attempts.push(() => fetchDirect(method, urlStr, headersObj, bodyBytes));
    } else {
      attempts.push(() => fetchDirect(method, urlStr, headersObj, bodyBytes));
      if (customCorsProxy) attempts.push(() => fetchViaCustomProxy(customCorsProxy, method, urlStr, headersObj, bodyBytes));
      for (const ep of BARE_V3_ENDPOINTS) attempts.push(() => fetchViaBareV3(ep, method, urlStr, headersObj, bodyBytes));
    }

    let lastErr = null;
    for (const fn of attempts) {
      try {
        result = await fn();
        if (result) break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!result) {
      console.warn('[net-worker] HTTP bridge failed:', method, urlStr, lastErr);
      finish(-10, 0);
      return;
    }

    const encHdrs = result.headers.map(([k, v]) => [enc.encode(k), enc.encode(v)]);
    let total = 8 + 4 + result.body.byteLength;
    for (const [kb, vb] of encHdrs) total += 4 + kb.byteLength + 4 + vb.byteLength;
    if (total > HTTP_RESP_CAP) {
      finish(-11, 0);
      return;
    }
    const out = new Uint8Array(total);
    const odv = new DataView(out.buffer);
    let w = 0;
    odv.setUint32(w, result.status >>> 0, true); w += 4;
    odv.setUint32(w, encHdrs.length >>> 0, true); w += 4;
    for (const [kb, vb] of encHdrs) {
      odv.setUint32(w, kb.byteLength >>> 0, true); w += 4;
      out.set(kb, w); w += kb.byteLength;
      odv.setUint32(w, vb.byteLength >>> 0, true); w += 4;
      out.set(vb, w); w += vb.byteLength;
    }
    odv.setUint32(w, result.body.byteLength >>> 0, true); w += 4;
    out.set(result.body, w); w += result.body.byteLength;
    hv.respBuf.set(out, 0);
    finish(0, w);
  } catch (e) {
    console.warn('[net-worker] handleHttpRequest exception:', e);
    finish(-12, 0);
  }
}
