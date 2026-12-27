// Sunrise Web 嵌套 spawn 协调器（专职 Worker）。
//
// 背景：页面主线程运行游戏 wasm 主线程，而补丁版 std 的主线程 futex/join 是
// 自旋等待 —— 引擎在加载收尾（join_world_rest 的轮询 + JoinHandle::join）期间
// 会把页面事件循环完全阻塞。此前嵌套 spawn 请求统一发往页面仲裁，一旦撞上
// 这段自旋，请求就饿死：请求方只能等自己的超时（表现为"卡 60s 后继续"），
// 且 spawn 被拒绝后引擎整段跳过对应工作（如 sunrise-data.bin 写盘）。
//
// 方案：把仲裁搬进这个专职 Worker —— 它不跑 wasm、永不被引擎阻塞，无论页面
// 在干什么都能立刻受理 spawn 请求并创建 Worker（Worker 可以再建 Worker）。
// 页面直建的 Worker 通过 MessagePort 把请求转到这里；协调器自建的 Worker
// 天然把请求发回这里（owner 就是协调器）。
//
// 应答协议与旧版一致（main.js 注释）：SAB 控制块 tid*2=请求位、tid*2+1=应答位
// （1=已受理，-1=受理失败），协调器原子写入并 notify 唤醒等待的请求方。
'use strict';

let mod = null, mem = null, ctrl = null, workerUrl = '', netSab = null, netCtrlPort = null, modBundle = null;
const registerTraces = new Map();
const PREWARM_TARGET = 2;
const PREWARM_MAX = 4;
const prewarmPool = [];
const workerPorts = new Map(); // Worker -> MessagePort（正常退出后按 Worker 实例直接回收，不受 tid 立即复用竞态影响）
let prewarmInFlight = 0;
let prewarmTimer = null;

function schedulePrewarm(delayMs = 500) {
  if (prewarmTimer) return;
  prewarmTimer = setTimeout(() => {
    prewarmTimer = null;
    replenishPrewarm();
  }, delayMs);
}

// Safari/WebKit 并发实例化多个 131MB WASM Worker 容易触发内存压力导致 onerror；
// 每次最多串行预热 1 个空闲 Worker，避开冷启动期并发洪峰，正常退出线程会通过 worker-idle 零成本回池。
function replenishPrewarm() {
  if (!mod || !mem || !ctrl || !workerUrl) return;
  if (prewarmInFlight >= 1) return;
  if (spawnPending.size > 0) {
    schedulePrewarm(800);
    return;
  }
  if (prewarmPool.length >= PREWARM_TARGET) return;
  prewarmInFlight++;
  try {
    const w = new Worker(workerUrl, { type: 'module', name: 'sunrise-prewarm' });
    let settled = false;
    const onFail = () => {
      if (settled) return;
      settled = true;
      prewarmInFlight = Math.max(0, prewarmInFlight - 1);
      try { w.terminate(); } catch {}
    };
    w.onmessage = (e) => {
      const d = e.data;
      if (!settled && d && d.type === 'prewarm-ready') {
        settled = true;
        prewarmInFlight = Math.max(0, prewarmInFlight - 1);
        prewarmPool.push(w);
        if (prewarmPool.length < PREWARM_TARGET) schedulePrewarm(600);
      } else if (!settled && d && d.type === 'prewarm-fail') {
        onFail();
      }
    };
    w.onerror = onFail;
    const pTransfers = [];
    let pNetPort = null;
    if (netSab && netCtrlPort) {
      try {
        const nch = new MessageChannel();
        pNetPort = nch.port1;
        pTransfers.push(nch.port1);
        netCtrlPort.postMessage({ type: 'add-port', port: nch.port2 }, [nch.port2]);
      } catch {}
    }
    w.postMessage({ type: 'prewarm', module: mod, memory: mem, ctrl, netSab, netPort: pNetPort, modBundle }, pTransfers);
  } catch {
    prewarmInFlight = Math.max(0, prewarmInFlight - 1);
  }
}
// SR_R18C: 线程相位表（wasm sr_tel_table 数据导出的地址）。
// SR_R20: 每 tid 四列 u32：[相位, FS锁完成数, malloc完成数, 在途分配请求字节]，
// 表尾两个全局字：[liveKiB, 分配失败次数]。相位：
// 0=run 1=spawn 2=fs-hold 3=alloc 4=park 5=exited 6=main-spin 7=fs-wait
let telAddr = 0, telSlots = 0, telStride = 4;
// SR_R20B: VFS 操作表（每 tid 两列 [操作码, 路径哈希]，fd 类哈希高位 0xFD00）。
let opAddr = 0;
// SR_R21: 堆金丝雀环形账本（4096 条 × 16B [base,size,align|tid,seq]）。
let canaryAddr = 0;
let lockLogAddr = 0; // SR_R21F: sr_lock_log 地址
const CANARY_RING_LEN = 4096;
const CANARY_WORD_LO = 0x5a5a5a55, CANARY_WORD_HI = 0xc0ffee2a; // 0xC0FFEE2A_5A5A5A55
let canaryReported = 0; // 已上报过的坏块计数（避免心跳重复刷屏）
let emergReported = 0;  // SR_R21F: 已上报的紧急释放计数
let lockOwnerPrev = 0xFFFFFFFF; // SR_R23: 锁持有者连续冻结看门狗状态
let lockOwnerSinceT = 0;
let wedgeAnnounced = false;
const PH_NAMES = ['run', 'spawn', 'fs-hold', 'alloc', 'park', 'exited', 'main-spin', 'fs-wait', 'alloc-wait'];
const OP_NAMES = ['', 'open', 'read', 'write', 'seek', 'close', 'dup', 'fd-meta', 'copy',
  'list-dir', 'trunc', 'unlink', 'rename', 'mkdir', 'rmdir', 'exists', 'canon',
  'lookup', 'validate', 'seed-file', 'seed-dir', 'seed-sealed', 'dump'];
const spawnPending = new Set();  // tid：已受理、等待初始化应答
const spawnWorkers = new Map();  // tid -> { w, port, t0 }（超时取消时终止迟到的 Worker）

// ================= SR_R18_HEARTBEAT =================
// 页面被引擎冻结时，本 Worker 的 console 事件仍直达 CDP，IndexedDB 可写。
// 心跳同时走两路：探针/console 直接看；监视页（同源任意页面）读 IDB。
const T0 = Date.now();
const COORD_IDB = 'sunrise-web-coordlog';
function idbWrite(t, line) {
  try {
    const rq = indexedDB.open(COORD_IDB, 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('log');
    rq.onsuccess = () => {
      try {
        const db = rq.result;
        const tx = db.transaction('log', 'readwrite');
        tx.objectStore('log').put(line, 't' + String(t).padStart(8, '0'));
        // 只留最近 120 条：按字典序删最老的
        const st = tx.objectStore('log');
        const keysReq = st.getAllKeys();
        keysReq.onsuccess = () => {
          const keys = keysReq.result;
          if (keys.length > 120) for (const k of keys.slice(0, keys.length - 120)) st.delete(k);
        };
      } catch { /* 尽力而为 */ }
    };
  } catch { /* 无 IDB 环境 */ }
}
setInterval(() => {
  const t = Math.round((Date.now() - T0) / 1000);
  const tel = telSnapshot();
  const can = canaryScan();
  const canTxt = can.total ? ` canary=${can.total}${can.bad ? '/SMASH=' + can.bad : ''}` : '';
  const line = `[壳·协调] 心跳 t=${t}s pending=${spawnPending.size} 监控中=${spawnWorkers.size}${tel ? ' | ' + tel.text : ''}${canTxt}`;
  try { console.log(line); } catch { /* 通道尽空 */ }
  if (can.bad > canaryReported) {
    relay(`[壳·协调] ⚠ 堆金丝雀击中 ×${can.bad - canaryReported}（累计 ${can.bad}）：${can.detail}\n—— 指向真实堆写爆者，见 [canary-SMASH] 行`);
    canaryReported = can.bad;
  }
  // SR_R21F: emerg（紧急释放）计数上升 → 立即倒放锁事件环，抓重入现场。
  // SR_R23: 文案覆盖新 cause（自等/死亡/冻结在 malloc 内/幽灵持有者）。
  if (tel && tel.emerg !== undefined && tel.emerg > emergReported) {
    relay(`[壳·协调] ⚠ 分配器锁紧急释放 ×${tel.emerg - emergReported}（累计 ${tel.emerg}）——持有者自等/死亡/冻结被强拆，stderr 有 [alloc-emerg] cause 点名行`);
    dumpLockLog();
    emergReported = tel.emerg;
  }
  // SR_R23: 锁持有者连续冻结看门狗——同一非空持有者持续 ≥90s（18 拍）即
  // 升级为启动失败横幅。r22 线上实锤：持有者冻死在自由表里（fps 仍活、
  // 心跳仍在），装载屏数小时无提示；旧冻结看门狗只写 console/IDB。
  // 持有者一变（自愈成功/重新竞争）即复位。主线程被引擎自旋阻塞时该
  // postMessage 会排队，解锁后补显横幅；正常时立即可见。
  if (tel && tel.owner !== undefined) {
    const own = tel.owner;
    if (own !== 0xFFFFFFFF) {
      if (own === lockOwnerPrev) {
        if (!wedgeAnnounced && t - lockOwnerSinceT >= 35) {
          wedgeAnnounced = true;
          relay(`[壳·协调] ⚠ 分配器锁持有者 w${own} 已连续持锁 ≥90s（疑似自由表损坏死循环）——升级为启动失败横幅`);
          dumpLockLog();
          try { self.postMessage({ type: 'wedge', message: `分配器锁持有者 w${own} 冻结 ≥90s（装载卡死的已知形态）。点“重试”重启；反复出现请展开日志反馈。` }); } catch { /* 尽力而为 */ }
        }
      } else {
        lockOwnerPrev = own;
        lockOwnerSinceT = t;
        wedgeAnnounced = false;
      }
    } else {
      lockOwnerPrev = 0xFFFFFFFF;
      wedgeAnnounced = false;
    }
  }
  idbWrite(t, line);
  watchdogTick(tel);
}, 5000);

// SR_R21: 堆金丝雀扫描。读环内每条有效分配（seq≠0），校验头/尾金丝雀
// （user=align_up(base+24,align)；头 @user-8、尾 @user+size，小端 u64）。
// Rust 侧 verify 只在 free 时跑；分配器楔死（free 停摆）后的新增损坏只能
// 靠本扫描抓——它不依赖任何引擎线程，主线程冻结时照样读共享内存。
function canaryScan() {
  if (!canaryAddr || !mem) return { bad: 0, total: 0, detail: '' };
  try {
    const dv = new DataView(mem.buffer);
    const ring = new Uint32Array(mem.buffer, canaryAddr >>> 0, CANARY_RING_LEN * 4);
    let total = 0, bad = 0, detail = '';
    for (let i = 0; i < CANARY_RING_LEN; i++) {
      const b = i * 4;
      const seq0 = ring[b + 3];
      if (!seq0) continue;
      try {
        const base = ring[b], size = ring[b + 1], at = ring[b + 2];
        if (at === 0xFFFFFFFF) continue; // 超界对齐：无法算 user，跳过扫描
        const align = at >>> 8;
        const tid = at & 0xff;
        const user = ((base + 24 + align - 1) & ~(align - 1)) >>> 0;
        const hOK = dv.getUint32(user - 8, true) === CANARY_WORD_LO && dv.getUint32(user - 4, true) === CANARY_WORD_HI;
        const tOK = dv.getUint32(user + size, true) === CANARY_WORD_LO && dv.getUint32(user + size + 4, true) === CANARY_WORD_HI;
        const seq1 = ring[b + 3];
        if (seq1 !== seq0) continue; // 扫描期间被复用/摘账，跳过防误报
        total++;
        if (hOK && tOK) continue;
        bad++;
        if (bad <= 3) {
          detail += ` [tid=${tid} base=0x${base.toString(16)} sz=${size}${hOK ? '' : ' HEAD-BAD'}${tOK ? '' : ' TAIL-BAD'}]`;
        }
      } catch { /* 坏条目越界（环被写坏时可能发生）——单条跳过，不拖垮整轮扫描 */ }
    }
    return { bad, total, detail };
  } catch { return { bad: 0, total: 0, detail: '' }; }
}

// SR_R20: 相位表快照。视图每次现建（memory.grow 会让旧视图脱钩）；
// 纯读原子列，无 wasm 调用、无锁——主线程冻结时照样可读。
// 返回 { text, rows, liveKiB, fail }：rows 供冻结看门狗逐线程比对。
function telSnapshot() {
  if (!telAddr || !mem || !telSlots) return { text: '', rows: [] };
  try {
    const memMB = Math.round(mem.buffer.byteLength / 1048576);
    // SR_R21D: 表尾 2→4 字（liveKiB, fail, allocLockOwner, 预留）——旧 wasm
    // 只有 2 字时读越界会抛异常，用 byteLength 护住。
    const words = telSlots * telStride + 4;
    const u = new Uint32Array(mem.buffer, telAddr >>> 0, words);
    let ops = null;
    if (opAddr) {
      try { ops = new Uint32Array(mem.buffer, opAddr >>> 0, telSlots * 2); } catch { ops = null; }
    }
    const opTxt = (code, hash) => {
      if (!code) return '';
      const nm = OP_NAMES[code] || 'op' + code;
      const h = (hash & 0xFFFF0000) === 0xFD000000
        ? 'fd' + (hash & 0xFFFF)
        : '#' + (hash >>> 0).toString(16).padStart(8, '0');
      return `[op=${nm}${h}]`;
    };
    const parts = [];
    const rows = [];
    for (let i = 0; i < telSlots; i++) {
      const b = i * telStride;
      const ph = u[b], fs = u[b + 1], ml = u[b + 2], req = u[b + 3];
      if (!ph && !fs && !ml && !req) continue;
      const reqTxt = req ? `/req=${req >= 1048576 ? (req / 1048576).toFixed(1) + 'M' : req}` : '';
      const oTxt = ops ? opTxt(ops[i * 2], ops[i * 2 + 1]) : '';
      parts.push(`w${i}=${PH_NAMES[ph] || 'ph' + ph}/fs${fs}/ml${ml}${reqTxt}${oTxt}`);
      rows.push({ i, ph, fs, ml, req });
    }
    const liveKiB = u[telSlots * telStride];
    const fail = u[telSlots * telStride + 1];
    const emerg = u.length > telSlots * telStride + 3 ? u[telSlots * telStride + 3] : 0;
    const owner = u.length > telSlots * telStride + 2 ? u[telSlots * telStride + 2] : 0xFFFFFFFF;
    const liveTxt = liveKiB ? ` live=${(liveKiB / 1024).toFixed(0)}M` : '';
    const failTxt = fail ? ` fail=${fail}` : '';
    let lockTxt = '';
    if (u.length > telSlots * telStride + 3) {
      lockTxt = owner === 0xFFFFFFFF ? ' lock=free' : ` lock=w${owner}`;
      if (emerg) lockTxt += ` emerg=${emerg}`;
    }
    const head = `mem=${memMB}MB${liveTxt}${failTxt}${lockTxt} `;
    return { text: head + parts.slice(0, 24).join(' '), rows, liveKiB, fail, emerg, owner };
  } catch { return { text: '', rows: [] }; }
}

// SR_R20: 分配器冻结看门狗。r20 探针实锤的模态：全部线程同时楔死在 alloc
// 相位（分配器锁被无限期持有），计数器停走、无 abort 无退出、画面永久红屏。
// 判据：≥2 个线程相位=alloc 且 fs/ml 计数与上一拍完全相同，连续 ≥3 拍（15s）。
// 触发后每 12 拍（1 分钟）重申一次，console + IDB 双通道——用户看到的是
// "日志里有明确告警"而不是无声卡死。
let prevRows = null;
let frozenBeats = 0;
let wedgeAnnouncedFrozen = false; // SR_R23: 全员冻结升级横幅（只发一次，直到解冻）
function watchdogTick(tel) {
  const rows = tel.rows || [];
  let frozenCount = 0;
  const frozenIds = [];
  if (prevRows) {
    const prev = new Map(prevRows.map((r) => [r.i, r]));
    for (const r of rows) {
      const p = prev.get(r.i);
      if (r.ph === 3 && p && p.fs === r.fs && p.ml === r.ml && p.req === r.req) {
        frozenCount++;
        frozenIds.push(`w${r.i}`);
      }
    }
  }
  prevRows = rows;
  if (frozenCount >= 2) {
    frozenBeats++;
    if (frozenBeats >= 3 && frozenBeats % 12 === 3) {
      relay(`[壳·协调] ⚠ 分配器冻结嫌疑：${frozenIds.join(',')} 在 alloc 相位停摆 ≥${frozenBeats * 5}s（计数零进展）。` +
        `现场已写入 IndexedDB，可刷新重试；请反馈日志。`);
      dumpLockLog();
    }
    // SR_R23: 冻结 ≥120s → 升级为启动失败横幅（单核重试）。旧看门狗只写
    // console/IDB，用户面对的是永久静默装载屏。
    if (frozenBeats === 8 && !wedgeAnnouncedFrozen) {
      try { self.postMessage({ type: 'stall-warn', message: `后台线程在分配器内已等待约 20 秒（${frozenIds.join(',')}），疑似模组或内存压力引起卡顿。` }); } catch {}
    }
    if (frozenBeats >= 16 && !wedgeAnnouncedFrozen) {
      wedgeAnnouncedFrozen = true;
      try { self.postMessage({ type: 'wedge', message: `装载线程在分配器内冻结 ≥120s（${frozenIds.join(',')}）。点“重试”重启，或点“单核模式重试”降低并发装载。` }); } catch { /* 尽力而为 */ }
    }
  } else {
    frozenBeats = 0;
    wedgeAnnouncedFrozen = false;
  }
}

// SR_R21F: 分配器锁事件环倒放（最后 20 条 [tid|event, seq]）——楔死现场直接
// 点名「谁在没释放的情况下再次 acquire」。
const LOCK_EV_NAMES = { 1: 'acquire', 2: 'release', 3: 'wait', 4: 'FREED' };
function dumpLockLog() {
  if (!lockLogAddr || !mem) return;
  try {
    const ring = new Uint32Array(mem.buffer, lockLogAddr >>> 0, 128);
    const items = [];
    for (let i = 0; i < 64; i++) {
      const idx = i * 2;
      const seq = ring[idx + 1];
      if (!seq) continue;
      const te = ring[idx];
      items.push({ seq, tid: te >>> 8, ev: te & 0xff });
    }
    items.sort((a, b) => b.seq - a.seq);
    const parts = items.slice(0, 20).map((it) => `#${it.seq} w${it.tid}:${LOCK_EV_NAMES[it.ev] || 'ev' + it.ev}`);
    relay(`[壳·协调] 锁事件倒放：${parts.join(' -> ')}`);
  } catch { /* 尽力而为 */ }
}

// 受理看门狗：嵌套 spawn 超 25s 无应答则终止并拒绝；主线程 main-spawn 不强杀（w0 已按成功返回，强杀必致启动屏永久死锁）。
setInterval(() => {
  const now = Date.now();
  for (const [tid, rec] of spawnWorkers) {
    const age = now - rec.t0;
    if (rec.isMainSpawn) {
      if (age > 15000 && !rec.warned) {
        rec.warned = true;
        relay(`[壳·协调] 提示：w${tid} 初始化较慢（${age / 1000 | 0}s），继续等待就绪…`);
      }
      continue;
    }
    if (age > 25000) {
      relay(`[壳·协调] 看门狗：w${tid} 受理 ${age / 1000 | 0}s 无初始化应答，终止并拒绝`);
      try { rec.w.terminate(); } catch { /* 已退出 */ }
      spawnWorkers.delete(tid);
      spawnPending.delete(tid);
      ack(tid, -1);
    }
  }
}, 2500);

self.addEventListener('error', (e) => {
  relay('[壳·协调] 未捕获错误：' + ((e && e.message) || e.filename || String(e)));
});
self.addEventListener('unhandledrejection', (e) => {
  relay('[壳·协调] 未处理的 rejection：' + ((e && e.reason && e.reason.message) || String(e && e.reason)));
});
// ====================================================


function relay(text) {
  // 日志/事件回传页面：走 owner 通道（页面 spawnCoordinator.onmessage）。
  // 页面被引擎自旋阻塞时这些消息会排队，解锁后补显 —— 只是日志，不影响仲裁。
  try { self.postMessage({ type: 'log', text }); } catch { /* 页面已关闭 */ }
}

function ack(tid, value) {
  if (!ctrl) return;
  const c = new Int32Array(ctrl);
  if (!(tid >= 1) || tid * 2 + 1 >= c.length) return;
  Atomics.store(c, tid * 2 + 1, value);
  Atomics.notify(c, tid * 2 + 1); // 唤醒 Atomics.wait 里的请求方
}

function doSpawn(tid, isMainSpawn = false, attempt = 0) {
  if (!mod || !workerUrl) {
    ack(tid, -1);
    relay(`[壳·协调] w${tid} 拒绝：协调器未就绪`);
    return;
  }
  if (spawnPending.has(tid)) {
    // 引擎不应在上一线程未退出前复用 tid；这里保底：作废旧请求后重建。
    relay(`[壳·协调] 警告：w${tid} 仍在受理中又收到生成请求，作废旧请求重建`);
    const stale = spawnWorkers.get(tid);
    if (stale) { try { stale.w.terminate(); } catch { /* 已退出 */ } }
    spawnWorkers.delete(tid);
  }
  spawnPending.add(tid);
  relay(`[壳·协调] +worker w${tid}`);
  try {
    const ch = new MessageChannel();
    const warm = prewarmPool.shift();
    const w = warm || new Worker(workerUrl, { type: 'module', name: `sunrise-w${tid}` });
    w.onerror = (ev) => {
      const detail = ev ? [ev.message, ev.filename && `${ev.filename}:${ev.lineno || 0}`].filter(Boolean).join(' @ ') : '';
      const msg = detail || 'Worker 脚本加载或运行异常';
      if (attempt < 2 && spawnPending.has(tid)) {
        relay(`[壳·协调] w${tid} onerror（第 ${attempt + 1} 次，${msg}），稍后自动重试`);
        try { w.terminate(); } catch {}
        try { ch.port2.close(); } catch {}
        workerPorts.delete(w);
        spawnWorkers.delete(tid);
        spawnPending.delete(tid);
        setTimeout(() => doSpawn(tid, isMainSpawn, attempt + 1), 220 * (attempt + 1));
        return;
      }
      relay(`[壳·协调] w${tid} onerror: ${msg}`);
      finish(tid, false, msg);
    };
    w.onmessageerror = () => {
      relay(`[壳·协调] w${tid} onmessageerror: 消息反序列化失败`);
      finish(tid, false, 'onmessageerror');
    };
    w.onmessage = (e) => onWorkerMsg(e, tid);
    ch.port2.onmessage = (e) => onWorkerMsg(e, tid);
    if (warm) {
      w.postMessage({ type: 'run', tid, spawnPort: ch.port1, modBundle }, [ch.port1]);
      schedulePrewarm(600);
    } else {
      const cTransfers = [ch.port1];
      let cNetPort = null;
      if (netSab && netCtrlPort) {
        try {
          const nch = new MessageChannel();
          cNetPort = nch.port1;
          cTransfers.push(nch.port1);
          netCtrlPort.postMessage({ type: 'add-port', port: nch.port2 }, [nch.port2]);
        } catch {}
      }
      w.postMessage({ tid, module: mod, memory: mem, ctrl, spawnPort: ch.port1, netSab, netPort: cNetPort, modBundle }, cTransfers);
    }
    const rec = { w, port: ch.port2, t0: Date.now(), isMainSpawn, warned: false };
    spawnWorkers.set(tid, rec);
    workerPorts.set(w, ch.port2);
  } catch (err) {
    spawnPending.delete(tid);
    spawnWorkers.delete(tid);
    relay(`[壳·协调] 嵌套 Worker 创建失败（tid=${tid}）：${err && err.message}`);
    ack(tid, -1);
  }
}

function finish(tid, ok, message) {
  if (!spawnPending.delete(tid)) return; // 迟到/重复应答：忽略
  const rec = spawnWorkers.get(tid);
  spawnWorkers.delete(tid);
  if (ok) {
    ack(tid, 1);
  } else {
    if (rec) workerPorts.delete(rec.w);
    relay(`[壳·协调] 嵌套 Worker w${tid} 初始化失败：${message}`);
    if (rec) { try { rec.w.terminate(); } catch { /* 已退出 */ } }
    ack(tid, -1);
  }
}

function cancel(tid) {
  const rec = spawnWorkers.get(tid);
  if (!rec) return; // 页面直建的 Worker 不归协调器管
  spawnWorkers.delete(tid);
  spawnPending.delete(tid);
  try { rec.w.terminate(); } catch { /* 已退出 */ }
}

function onWorkerMsg(e, fallbackTid) {
  const d = e.data;
  if (!d || typeof d !== 'object') return;
  const tid = (typeof d.tid === 'number') ? d.tid : fallbackTid;
  switch (d.type) {
    case 'log': relay(d.text); break;
    case 'mod-register-trace': {
      const trace = d.trace;
      if (trace && trace.modId) {
        registerTraces.set(trace.modId, trace);
        if (modBundle) {
          modBundle = Object.assign({}, modBundle, { registerTraces: Object.fromEntries(registerTraces) });
        }
        try { self.postMessage({ type: 'mod-register-trace', trace }); } catch {}
        for (const pw of prewarmPool) {
          try { pw.postMessage({ type: 'mod-register-trace', trace }); } catch {}
        }
      }
      break;
    }
    case 'spawn-req': doSpawn(tid); break;
    case 'spawn-init-ok': finish(tid, true); break;
    case 'spawn-init-fail': finish(tid, false, d.message); break;
    case 'spawn-cancel': cancel(tid); break;
    case 'worker-idle': {
      const w = e.currentTarget;
      if (w && workerPorts.has(w)) {
        const port = workerPorts.get(w);
        workerPorts.delete(w);
        try { port && port.close(); } catch {}
        if (prewarmPool.length < PREWARM_MAX) {
          w.onmessage = null;
          w.onerror = null;
          w.onmessageerror = null;
          prewarmPool.push(w);
        } else {
          try { w.terminate(); } catch {}
        }
      }
      break;
    }
    case 'worker-exit':
      workerPorts.delete(e.currentTarget);
      try { self.postMessage({ type: 'worker-exit', tid, code: d.code, stack: d.stack || '' }); } catch {}
      break;
    case 'worker-crash':
      workerPorts.delete(e.currentTarget);
      try { self.postMessage({ type: 'worker-crash', tid, message: d.message || 'worker crash', stack: d.stack || '' }); } catch {}
      break;
  }
}

self.onmessage = (e) => {
  const d = e.data;
  if (!d || typeof d !== 'object') return;
  if (d.type === 'init') {
    mod = d.module || null;
    mem = d.memory || null;
    ctrl = d.ctrl || null;
    workerUrl = d.workerUrl || '';
    netSab = d.netSab || null;
    netCtrlPort = d.netCtrlPort || null;
    modBundle = d.modBundle || null;
    telAddr = d.telAddr || 0;
    telSlots = d.telSlots || 0;
    telStride = d.telStride || 4;
    opAddr = d.opAddr || 0;
    canaryAddr = d.canaryAddr || 0;
    lockLogAddr = d.lockLogAddr || 0;
    relay('[壳·协调] 嵌套 spawn 协调器就绪（已启用预热线程池 + 模组桥接同步）');
    schedulePrewarm(6000);
    return;
  }
  if (d.type === 'mod-register-trace') {
    const trace = d.trace;
    if (trace && trace.modId) {
      registerTraces.set(trace.modId, trace);
      if (modBundle) {
        modBundle = Object.assign({}, modBundle, { registerTraces: Object.fromEntries(registerTraces) });
      }
      for (const pw of prewarmPool) {
        try { pw.postMessage({ type: 'mod-register-trace', trace }); } catch {}
      }
      relay(`[壳·协调] 缓存 registerTrace: ${trace.modId} (${(trace.replies || []).length} ops)`);
    }
    return;
  }
  if (d.type === 'update-mod-bundle') {
    modBundle = d.modBundle || null;
    if (modBundle && registerTraces.size > 0) {
      modBundle = Object.assign({}, modBundle, { registerTraces: Object.fromEntries(registerTraces) });
    }
    relay(`[壳·协调] 收到 modBundle: ${modBundle ? modBundle.mods.length : 0} 个模组, prewarmPool=${prewarmPool.length}`);
    for (const w of prewarmPool) {
      try { w.postMessage({ type: 'update-mod-bundle', modBundle }); } catch {}
    }
    return;
  }
  if (d.type === 'wire') {
    // 页面直建 Worker 的 spawn 请求通道接入（其日志/初始化应答仍走页面）。
    if (d.port) d.port.onmessage = (ev) => onWorkerMsg(ev, undefined);
    return;
  }
  if (d.type === 'main-spawn') {
    // Safari/WebKit：页面主线程 w0 直接 new Worker() 后若立刻阻塞在 join()，
    // 新 Worker 在主线程交回事件循环前无法启动，必触发 10s [w0-JOIN] 死锁。
    // 转由常驻协调器线程代建，w0 阻塞期间子 Worker 也能 15ms 内正常启动。
    doSpawn(d.tid, true);
    return;
  }
};
