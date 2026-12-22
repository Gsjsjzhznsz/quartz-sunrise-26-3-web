// Quartz Sunrise 26.3 Web — Terracotta (陶瓦联机) WebSocket 反向隧道桥接服务
// 原理：浏览器 WASM 内置服务端通过 WS /ws 连接到本桥接服务 → 桥接在本地监听 TCP 端口
//       → 自动拉起 terracotta-server / Terracotta 暴露标准 U/XXXX-XXXX-XXXX-XXXX 联机码
//       → 好友通过 HMCL / PCL / 陶瓦加入后，原始 Minecraft TCP 流量经二进制帧透传至浏览器。
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { WebSocketServer } from 'ws';

const PORT = parseInt(process.env.PORT || '8787', 10);
const HOST = process.env.HOST || '0.0.0.0';
const BRIDGE_TOKEN = (process.env.BRIDGE_TOKEN || '').trim();
const PUBLIC_HOST = (process.env.PUBLIC_HOST || '').trim();
const TERRACOTTA_BIN = (process.env.TERRACOTTA_BIN || '').trim() || detectTerracottaBin();
const TERRACOTTA_EXTRA_ARGS = (process.env.TERRACOTTA_ARGS || '').trim().split(/\s+/).filter(Boolean);

const OP_DATA = 0x02;
const ROOM_CODE_RE = /\b([A-Z0-9]\/[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})\b/;

function detectTerracottaBin() {
  for (const cand of ['terracotta-server', 'terracotta']) {
    try {
      const r = spawnSync('which', [cand], { encoding: 'utf-8' });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
    } catch {}
  }
  return '';
}

function packDataFrame(streamId, chunk) {
  const out = Buffer.allocUnsafe(5 + chunk.length);
  out[0] = OP_DATA;
  out.writeUInt32BE(streamId >>> 0, 1);
  chunk.copy(out, 5);
  return out;
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.url && req.url.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      service: 'sunrise-terracotta-bridge',
      terracottaAvailable: Boolean(TERRACOTTA_BIN),
      terracottaBin: TERRACOTTA_BIN ? TERRACOTTA_BIN.split('/').pop() : null,
      authRequired: Boolean(BRIDGE_TOKEN),
    }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Quartz Sunrise Terracotta Bridge is running. Connect via WebSocket /ws\n');
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });

wss.on('connection', (ws, req) => {
  const reqUrl = new URL(req.url || '/ws', `http://${req.headers.host || 'localhost'}`);
  if (BRIDGE_TOKEN && reqUrl.searchParams.get('token') !== BRIDGE_TOKEN) {
    ws.close(4001, 'Unauthorized');
    return;
  }

  let tcpServer = null;
  let tcProc = null;
  let nextStreamId = 1;
  const streams = new Map();

  const sendJson = (obj) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };

  const cleanupHost = () => {
    for (const [id, sock] of streams) {
      try { sock.destroy(); } catch {}
    }
    streams.clear();
    if (tcProc) {
      try { tcProc.kill('SIGTERM'); } catch {}
      tcProc = null;
    }
    if (tcpServer) {
      try { tcpServer.close(); } catch {}
      tcpServer = null;
    }
  };

  const startHost = async (requestedPort = 0) => {
    cleanupHost();
    tcpServer = net.createServer((sock) => {
      sock.setNoDelay(true);
      const streamId = nextStreamId++;
      streams.set(streamId, sock);
      const peer = `${sock.remoteAddress || '127.0.0.1'}:${sock.remotePort || 0}`;
      sendJson({ type: 'conn_open', streamId, peer });

      sock.on('data', (chunk) => {
        if (ws.readyState === ws.OPEN) ws.send(packDataFrame(streamId, chunk));
      });
      sock.on('end', () => {
        streams.delete(streamId);
        sendJson({ type: 'conn_close', streamId, reason: 'eof' });
      });
      sock.on('error', (err) => {
        streams.delete(streamId);
        sendJson({ type: 'conn_close', streamId, reason: err.message });
      });
      sock.on('close', () => {
        if (streams.delete(streamId)) sendJson({ type: 'conn_close', streamId, reason: 'closed' });
      });
    });

    await new Promise((resolve, reject) => {
      tcpServer.once('error', reject);
      tcpServer.listen(requestedPort > 0 && requestedPort <= 65535 ? requestedPort : 0, '0.0.0.0', () => {
        tcpServer.off('error', reject);
        resolve();
      });
    });

    const boundPort = tcpServer.address().port;
    const directAddr = PUBLIC_HOST ? `${PUBLIC_HOST}:${boundPort}` : `127.0.0.1:${boundPort}`;

    if (!TERRACOTTA_BIN) {
      sendJson({
        type: 'host_ready',
        port: boundPort,
        code: '',
        terracotta: false,
        directAddr,
        note: '未检测到 terracotta-server，已启用直连 TCP 隧道模式（可将 directAddr 分享给好友或安装 terracotta-server 自动生成陶瓦联机码）',
      });
      return;
    }

    // 拉起 terracotta-server / Terracotta 绑定到 boundPort 并解析标准联机码
    let codeSent = false;
    const args = TERRACOTTA_BIN.endsWith('terracotta-server')
      ? ['--port', String(boundPort), ...TERRACOTTA_EXTRA_ARGS]
      : ['--mode', 'host', '--port', String(boundPort), ...TERRACOTTA_EXTRA_ARGS];

    tcProc = spawn(TERRACOTTA_BIN, args, {
      env: { ...process.env, TERRACOTTA_PORT: String(boundPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onLine = (raw) => {
      const line = String(raw || '').trim();
      if (!line) return;
      sendJson({ type: 'terracotta_log', line });
      const m = line.match(ROOM_CODE_RE);
      if (m && !codeSent) {
        codeSent = true;
        sendJson({ type: 'host_ready', port: boundPort, code: m[1], terracotta: true, directAddr });
      }
    };

    tcProc.stdout.setEncoding('utf-8');
    tcProc.stderr.setEncoding('utf-8');
    tcProc.stdout.on('data', (d) => d.split(/\r?\n/).forEach(onLine));
    tcProc.stderr.on('data', (d) => d.split(/\r?\n/).forEach(onLine));
    tcProc.on('exit', (code) => {
      sendJson({ type: 'terracotta_log', line: `[terracotta] 进程退出（code=${code}）` });
      if (!codeSent) {
        codeSent = true;
        sendJson({ type: 'host_ready', port: boundPort, code: '', terracotta: false, directAddr, note: 'terracotta-server 未输出联机码，已回退直连端口' });
      }
    });

    // 若 12 秒内尚未解析到联机码，先回传就绪状态让游戏不阻塞，后续解析到再补推 room_code
    setTimeout(() => {
      if (!codeSent && tcpServer) {
        codeSent = true;
        sendJson({ type: 'host_ready', port: boundPort, code: '', terracotta: true, directAddr, note: '正在等待陶瓦联机码生成…' });
      }
    }, 12000);
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length < 5 || buf[0] !== OP_DATA) return;
      const streamId = buf.readUInt32BE(1);
      const sock = streams.get(streamId);
      if (sock && !sock.destroyed) sock.write(buf.subarray(5));
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString('utf-8')); } catch { return; }
    if (msg.type === 'host_open') {
      startHost(Number(msg.port) || 0).catch((e) => {
        sendJson({ type: 'host_error', error: String((e && e.message) || e) });
      });
    } else if (msg.type === 'host_close') {
      cleanupHost();
      sendJson({ type: 'host_closed' });
    } else if (msg.type === 'conn_close') {
      const sock = streams.get(msg.streamId);
      if (sock) {
        streams.delete(msg.streamId);
        try { sock.end(); } catch {}
      }
    } else if (msg.type === 'ping') {
      sendJson({ type: 'pong', ts: Date.now() });
    }
  });

  ws.on('close', cleanupHost);
  ws.on('error', cleanupHost);
});

server.listen(PORT, HOST, () => {
  console.log(`[sunrise-terracotta-bridge] listening on http://${HOST}:${PORT} (WS /ws)`);
  console.log(`[sunrise-terracotta-bridge] terracotta bin: ${TERRACOTTA_BIN || '(未检测到，直连 TCP 模式)'}`);
});
