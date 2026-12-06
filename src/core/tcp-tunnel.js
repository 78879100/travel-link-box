'use strict';

const net = require('net');
const { EventEmitter } = require('events');
const { T } = require('./framing');
const cfg = require('./config');

/**
 * Java 版 TCP 隧道（多路复用）
 * 玩家侧：在本机监听一个端口，游戏连上来 → 每个连接分配 streamId
 * 房主侧：收到 OPEN 就去连本机 MC 服务器的端口，字节原样回传
 */
class TcpTunnel extends EventEmitter {
  /**
   * @param {'host'|'guest'} side
   */
  constructor({ side, transport, targetPort = cfg.JAVA_PORT, log }) {
    super();
    this.side = side;
    this.transport = transport;
    this.targetPort = targetPort;
    this.log = log;
    this.nextId = 1;
    this.streams = new Map(); // id -> socket（双向都用）
    this.server = null;
    this.actualPort = 0;
    this.paused = [];
    this.closed = false;
    this.monitor = setInterval(() => this._resume(), 40);
  }

  _allocId() {
    for (let i = 0; i < 4096; i++) {
      const id = this.nextId;
      this.nextId = this.nextId >= 0xffffffff ? 2 : this.nextId + 1;
      if (!this.streams.has(id)) return id;
    }
    throw new Error('streamId 耗尽');
  }

  /** 玩家侧：开始监听本地端口 */
  listen(port, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      this.server = net.createServer({ allowHalfOpen: true }, (sock) => this._onGuestSocket(sock));
      this.server.on('error', (err) => reject(err));
      this.server.listen(port, host, () => {
        this.actualPort = this.server.address().port;
        resolve(this.actualPort);
      });
    });
  }

  _onGuestSocket(sock) {
    const id = this._allocId();
    this.streams.set(id, sock);
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30000);
    this.transport.send(T.OPEN, id);
    this.emit('stream-open', id);

    sock.on('data', (chunk) => {
      for (let i = 0; i < chunk.length; i += cfg.CHUNK) {
        const slice = chunk.subarray(i, i + cfg.CHUNK);
        this.transport.send(T.DATA, id, slice);
      }
      if (this.transport.buffered() > cfg.HIGH_WATER) this._pause(sock);
    });
    sock.on('end', () => {
      if (sock.writableEnded) return;
      this.transport.send(T.CLOSE, id);
    });
    sock.on('close', () => {
      this.streams.delete(id);
      this.transport.send(T.CLOSE, id);
      this.emit('stream-close', id);
    });
    sock.on('error', () => {
      /* 客户端断开，等 close 处理 */
    });
  }

  _pause(sock) {
    if (sock.isPaused()) return;
    sock.pause();
    this.paused.push(sock);
  }

  _resume() {
    if (!this.paused.length) return;
    if (this.transport.buffered() > cfg.LOW_WATER) return;
    const list = this.paused;
    this.paused = [];
    for (const s of list) {
      if (!s.destroyed) s.resume();
    }
  }

  /** 处理来自对端的帧 */
  handle(type, id, payload) {
    if (type === T.OPEN) {
      this._onRemoteOpen(id);
    } else if (type === T.DATA) {
      const sock = this.streams.get(id);
      if (sock && !sock.destroyed) {
        sock.write(payload);
      }
    } else if (type === T.CLOSE) {
      const sock = this.streams.get(id);
      if (sock && !sock.destroyed) {
        sock.end();
        setTimeout(() => {
          if (!sock.destroyed) sock.destroy();
        }, 3000).unref?.();
      }
      this.streams.delete(id);
    }
  }

  _onRemoteOpen(id) {
    if (this.side !== 'host') return;
    if (this.streams.size > 256) {
      this.transport.send(T.CLOSE, id);
      return;
    }
    const sock = net.connect({ port: this.targetPort, host: '127.0.0.1' });
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30000);
    this.streams.set(id, sock);
    this.emit('stream-open', id);

    sock.on('connect', () => {
      this.emit('upstream-ok', id);
    });
    sock.on('data', (chunk) => {
      for (let i = 0; i < chunk.length; i += cfg.CHUNK) {
        const slice = chunk.subarray(i, i + cfg.CHUNK);
        this.transport.send(T.DATA, id, slice);
      }
      if (this.transport.buffered() > cfg.HIGH_WATER) this._pause(sock);
    });
    sock.on('close', () => {
      this.streams.delete(id);
      this.transport.send(T.CLOSE, id);
      this.emit('stream-close', id);
    });
    sock.on('error', () => {
      this.streams.delete(id);
      this.transport.send(T.CLOSE, id);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.monitor);
    for (const sock of this.streams.values()) {
      if (!sock.destroyed) sock.destroy();
    }
    this.streams.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch (_) {
        /* ignore */
      }
      this.server = null;
    }
  }
}

module.exports = TcpTunnel;
