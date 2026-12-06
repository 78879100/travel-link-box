'use strict';

const dgram = require('dgram');
const { EventEmitter } = require('events');
const { T } = require('./framing');
const cfg = require('./config');

/**
 * 基岩版 UDP 隧道
 * 玩家侧：本机监听 UDP 端口（游戏里添加服务器 → 127.0.0.1:19132）
 * 房主侧：每个玩家分配一个独立 UDP socket 转发到本机 BDS/基岩版世界
 */
class UdpTunnel extends EventEmitter {
  constructor({ side, transport, targetPort = cfg.BEDROCK_PORT, log }) {
    super();
    this.side = side;
    this.transport = transport;
    this.targetPort = targetPort;
    this.log = log;
    this.nextId = 1;
    this.byId = new Map(); // id -> { sock, key, last }
    this.byKey = new Map(); // key -> id
    this.socket = null; // 玩家侧监听 socket
    this.actualPort = 0;
    this.closed = false;
    this.gc = setInterval(() => this._sweep(), 15000);
  }

  listen(port, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      this.socket = sock;
      sock.on('error', (err) => {
        if (!this.actualPort) reject(err);
        else this.log && this.log.warn(`UDP 监听错误: ${err.message}`);
      });
      sock.on('message', (msg, rinfo) => {
        if (this.closed) return;
        const key = `${rinfo.address}:${rinfo.port}`;
        let id = this.byKey.get(key);
        if (!id) {
          id = this._allocId();
          this.byKey.set(key, id);
          this.byId.set(id, { key, rinfo: { address: rinfo.address, port: rinfo.port }, last: Date.now() });
          this.emit('client-add', id, key);
        }
        const entry = this.byId.get(id);
        if (entry) entry.last = Date.now();
        this.transport.send(T.UDP, id, msg);
      });
      sock.bind(port, host, () => {
        this.actualPort = sock.address().port;
        resolve(this.actualPort);
      });
    });
  }

  _allocId() {
    for (let i = 0; i < 2048; i++) {
      const id = this.nextId;
      this.nextId = this.nextId >= 0xffffffff ? 2 : this.nextId + 1;
      if (!this.byId.has(id)) return id;
    }
    return 0;
  }

  handle(type, id, payload) {
    if (type !== T.UDP) return;
    if (this.side === 'guest') {
      const entry = this.byId.get(id);
      if (!entry || !this.socket) return;
      entry.last = Date.now();
      try {
        this.socket.send(payload, entry.rinfo.port, entry.rinfo.address);
      } catch (_) {
        /* ignore */
      }
      return;
    }

    // 房主侧：每个玩家一个 socket，保证游戏服务器回包能找到来源
    let entry = this.byId.get(id);
    if (!entry) {
      const sock = dgram.createSocket('udp4');
      sock.on('message', (msg) => {
        const e = this.byId.get(id);
        if (e) e.last = Date.now();
        this.transport.send(T.UDP, id, msg);
      });
      sock.on('error', (err) => {
        this.log && this.log.warn(`UDP 转发错误: ${err.message}`);
      });
      entry = { sock, last: Date.now() };
      this.byId.set(id, entry);
      this.emit('client-add', id);
    }
    entry.last = Date.now();
    try {
      entry.sock.send(payload, this.targetPort, '127.0.0.1');
    } catch (_) {
      /* ignore */
    }
  }

  _sweep() {
    const now = Date.now();
    for (const [id, e] of this.byId) {
      if (now - e.last > 120000) {
        if (this.side === 'host' && e.sock) {
          try {
            e.sock.close();
          } catch (_) {
            /* ignore */
          }
        }
        if (e.key) this.byKey.delete(e.key);
        this.byId.delete(id);
        this.emit('client-remove', id);
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.gc);
    for (const e of this.byId.values()) {
      if (e.sock) {
        try {
          e.sock.close();
        } catch (_) {
          /* ignore */
        }
      }
    }
    this.byId.clear();
    this.byKey.clear();
    if (this.socket) {
      try {
        this.socket.close();
      } catch (_) {
        /* ignore */
      }
      this.socket = null;
    }
  }
}

module.exports = UdpTunnel;
