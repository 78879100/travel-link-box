'use strict';

const http = require('http');
const { WebSocketServer } = require('ws');
const cfg = require('../core/config');

const PORT = Number(process.env.MCLINK_PORT || cfg.SIGNAL_PORT);
const HOST = process.env.MCLINK_HOST || '0.0.0.0';
const MAX_PEERS = Number(process.env.MCLINK_MAX_PEERS || cfg.MAX_PEERS);
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** code -> { code, hostId, hostMeta, peers: Map<id, {id,name,ws}>, createdAt } */
const rooms = new Map();
let seq = 0;

function newId() {
  seq = (seq + 1) % 1e9;
  return `p${Date.now().toString(36)}${seq.toString(36)}`;
}

function newCode() {
  for (let attempt = 0; attempt < 200; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  return `R${Date.now().toString(36).slice(-5).toUpperCase()}`;
}

function send(ws, obj) {
  if (!ws || ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch (_) {
    /* ignore */
  }
}

function clientsOf(room) {
  const list = [];
  for (const p of room.peers.values()) list.push(p);
  if (room.hostWs) list.push({ id: room.hostId, name: room.hostMeta && room.hostMeta.name, ws: room.hostWs });
  return list;
}

function broadcast(room, obj, exceptId) {
  for (const p of clientsOf(room)) {
    if (p.id === exceptId) continue;
    send(p.ws, obj);
  }
}

const httpServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, uptime: process.uptime(), version: cfg.VERSION }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(
    `<title>Travel 联机盒子 · 信令服务</title><body style="font-family:system-ui;background:#0d1117;color:#e6edf3;padding:40px">` +
      `<h1>Travel 联机盒子信令服务运行中</h1><p>在线房间：<b>${rooms.size}</b></p>` +
      `<p>客户端请填写：<code>ws://本机IP:${PORT}</code></p></body>`
  );
});

const signalWss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
const relayWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

httpServer.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    socket.destroy();
    return;
  }
  if (url.pathname === '/relay') {
    relayWss.handleUpgrade(req, socket, head, (ws) => relayWss.emit('connection', ws, req, url));
  } else {
    signalWss.handleUpgrade(req, socket, head, (ws) => signalWss.emit('connection', ws, req, url));
  }
});

/* ---------------- 中继 ---------------- */

const relayPairs = new Map(); // key -> { host, guest }

relayWss.on('connection', (ws, req, url) => {
  const code = (url.searchParams.get('code') || '').toUpperCase();
  const peer = url.searchParams.get('peer') || '';
  const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
  if (!code || !peer) {
    ws.close(1008, 'missing params');
    return;
  }
  const key = `${code}:${peer}`;
  let pair = relayPairs.get(key);
  if (!pair) {
    pair = { host: null, guest: null, queue: [] };
    relayPairs.set(key, pair);
  }
  pair[role] = ws;

  const other = () => (role === 'host' ? pair.guest : pair.host);
  const flush = () => {
    const o = other();
    if (!o || o.readyState !== o.OPEN) return;
    while (pair.queue.length) {
      const item = pair.queue.shift();
      try {
        o.send(item.buf);
      } catch (_) {
        /* ignore */
      }
    }
  };

  ws.on('message', (data, isBinary) => {
    const o = other();
    if (o && o.readyState === o.OPEN) {
      try {
        o.send(data, { binary: isBinary });
      } catch (_) {
        /* ignore */
      }
    } else {
      // 对端还没连上，先缓存，避免首包丢失
      if (pair.queue.length < 512) pair.queue.push({ buf: data });
    }
  });
  ws.on('close', () => {
    if (pair[role] === ws) pair[role] = null;
    const o = other();
    if (o && o.readyState === o.OPEN) {
      try {
        o.close();
      } catch (_) {
        /* ignore */
      }
    }
    if (!pair.host && !pair.guest) relayPairs.delete(key);
  });
  ws.on('error', () => {
    /* ignore */
  });

  flush();
});

/* ---------------- 信令 ---------------- */

signalWss.on('connection', (ws) => {
  const id = newId();
  let joinedRoom = '';
  const state = { id, name: '', room: '' };

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }
    switch (msg.t) {
      case 'hello': {
        state.name = String(msg.name || '玩家').slice(0, 24);
        send(ws, { t: 'welcome', id, maxPeers: MAX_PEERS });
        break;
      }
      case 'create': {
        const code = newCode();
        const room = {
          code,
          hostId: id,
          hostWs: ws,
          hostMeta: {
            id,
            name: state.name,
            ports: msg.ports || {},
            enable: msg.enable || {},
            motd: String(msg.motd || '').slice(0, 120),
            lan: Array.isArray(msg.lan) ? msg.lan.slice(0, 6) : []
          },
          peers: new Map(),
          createdAt: Date.now()
        };
        rooms.set(code, room);
        joinedRoom = code;
        send(ws, { t: 'room', code });
        log(`房间 ${code} 由 ${state.name} 创建`);
        break;
      }
      case 'join': {
        const code = String(msg.code || '').toUpperCase();
        const room = rooms.get(code);
        if (!room) return send(ws, { t: 'error', msg: '房间不存在或已关闭' });
        if (room.peers.size >= MAX_PEERS) return send(ws, { t: 'error', msg: '房间人数已满' });
        if (!room.hostWs || room.hostWs.readyState !== room.hostWs.OPEN) {
          return send(ws, { t: 'error', msg: '房主已离线' });
        }
        room.peers.set(id, { id, name: state.name, ws });
        joinedRoom = code;
        send(ws, {
          t: 'joined',
          code,
          host: {
            id: room.hostId,
            name: room.hostMeta.name,
            ports: room.hostMeta.ports,
            enable: room.hostMeta.enable,
            motd: room.hostMeta.motd,
            lan: room.hostMeta.lan
          },
          peers: Array.from(room.peers.values()).map((p) => ({ id: p.id, name: p.name }))
        });
        send(room.hostWs, { t: 'peer-join', peer: { id, name: state.name } });
        // 通知其他玩家（不要重复发给房主，否则房主会为同一玩家建两条会话）
        for (const p of room.peers.values()) {
          if (p.id === id) continue;
          send(p.ws, { t: 'peer-join', peer: { id, name: state.name } });
        }
        log(`${state.name} 加入房间 ${code}`);
        break;
      }
      case 'sig': {
        const room = rooms.get(joinedRoom);
        if (!room) return;
        const target =
          room.peers.get(msg.to) || (msg.to === room.hostId ? { id: room.hostId, ws: room.hostWs } : null);
        if (target && target.ws) send(target.ws, { t: 'sig', from: id, data: msg.data });
        break;
      }
      case 'leave': {
        leaveRoom(ws, id, joinedRoom);
        joinedRoom = '';
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => leaveRoom(ws, id, joinedRoom));
  ws.on('error', () => {});
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  send(ws, { t: 'hello' });
});

function leaveRoom(ws, id, code) {
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;
  if (room.hostId === id) {
    // 房主离开：整个房间解散
    for (const p of room.peers.values()) {
      send(p.ws, { t: 'peer-left', id: room.hostId });
      send(p.ws, { t: 'error', msg: '房主已解散房间' });
    }
    rooms.delete(code);
    log(`房间 ${code} 已解散`);
    return;
  }
  if (room.peers.has(id)) {
    const p = room.peers.get(id);
    room.peers.delete(id);
    broadcast(room, { t: 'peer-left', id }, id);
    log(`${p.name} 离开房间 ${code}`);
  }
}

function log(msg) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}] ${msg}`);
}

// 心跳，清理僵死连接
const heartbeat = setInterval(() => {
  for (const ws of signalWss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {
      /* ignore */
    }
  }
  for (const ws of relayWss.clients) {
    try {
      ws.ping();
    } catch (_) {
      /* ignore */
    }
  }
}, 30000);
heartbeat.unref?.();

httpServer.on('error', (err) => {
  log(`信令服务监听失败：${err.message}`);
});

httpServer.listen(PORT, HOST, () => {
  log(`Travel 联机盒子信令服务已启动：ws://${HOST === '0.0.0.0' ? '0.0.0.0' : HOST}:${PORT}`);
});

module.exports = { httpServer, rooms };
