'use strict';

const WebSocket = require('ws');
const { EventEmitter } = require('events');

/**
 * 信令客户端：只负责“牵线”（房间 / 玩家 / SDP / ICE），
 * 联机数据一律不经过这里（P2P 打洞成功时）。
 */
class SignalingClient extends EventEmitter {
  constructor(url, { name, log } = {}) {
    super();
    this.url = url;
    this.name = name || '玩家';
    this.log = log;
    this.ws = null;
    this.id = '';
    this.connected = false;
    this.reqSeq = 0;
    this.pending = new Map();
    this.closedByUser = false;
  }

  connect(timeout = 8000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { handshakeTimeout: timeout });
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('连接信令服务器超时'));
        try {
          ws.terminate();
        } catch (_) {
          /* ignore */
        }
      }, timeout);

      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      ws.on('open', () => {
        this.connected = true;
        this._send({ t: 'hello', name: this.name, ver: '1.0.0' });
      });
      ws.on('message', (data) => {
        let msg;
        try {
          msg = JSON.parse(data.toString());
        } catch (_) {
          return;
        }
        if (msg.t === 'welcome') {
          this.id = msg.id;
          this.emit('welcome', msg);
          done();
          return;
        }
        this._onMessage(msg);
      });
      ws.on('error', (err) => {
        this.emit('error', err.message);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      ws.on('close', () => {
        this.connected = false;
        for (const { reject: rj } of this.pending.values()) {
          rj(new Error('信令连接已断开'));
        }
        this.pending.clear();
        if (!this.closedByUser) this.emit('close');
      });
    });
  }

  _onMessage(msg) {
    if (msg.t === 'welcome') {
      this.id = msg.id;
      if (this._welcomeResolve) this._welcomeResolve();
      this.emit('welcome', msg);
      return;
    }
    if (msg.t === 'room') {
      this.emit('room', msg);
      return;
    }
    if (msg.t === 'joined') {
      this.emit('joined', msg);
      return;
    }
    if (msg.t === 'peer-join') {
      this.emit('peer-join', msg.peer);
      return;
    }
    if (msg.t === 'peer-left') {
      this.emit('peer-left', msg.id);
      return;
    }
    if (msg.t === 'sig') {
      this.emit('sig', msg.from, msg.data);
      return;
    }
    if (msg.t === 'error') {
      this.emit('server-error', msg.msg || '未知错误');
      return;
    }
    this.emit('message', msg);
  }

  _send(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  create(payload) {
    return new Promise((resolve, reject) => {
      if (!this._send({ t: 'create', ...payload })) return reject(new Error('未连接'));
      const onRoom = (msg) => {
        cleanup();
        resolve(msg);
      };
      const onErr = (m) => {
        cleanup();
        reject(new Error(m));
      };
      const cleanup = () => {
        this.off('room', onRoom);
        this.off('server-error', onErr);
        setTimeout(() => this.off('room', onRoom), 0);
      };
      this.once('room', onRoom);
      this.once('server-error', onErr);
      setTimeout(() => {
        cleanup();
        reject(new Error('创建房间超时'));
      }, 8000).unref?.();
    });
  }

  join(code) {
    return new Promise((resolve, reject) => {
      if (!this._send({ t: 'join', code })) return reject(new Error('未连接'));
      const onJoined = (msg) => {
        cleanup();
        resolve(msg);
      };
      const onErr = (m) => {
        cleanup();
        reject(new Error(m));
      };
      const cleanup = () => {
        this.off('joined', onJoined);
        this.off('server-error', onErr);
      };
      this.on('joined', onJoined);
      this.on('server-error', onErr);
      setTimeout(() => {
        cleanup();
        reject(new Error('加入房间超时，请检查房间码'));
      }, 8000).unref?.();
    });
  }

  sig(to, data) {
    return this._send({ t: 'sig', to, data });
  }

  leave() {
    this._send({ t: 'leave' });
  }

  close() {
    this.closedByUser = true;
    this.connected = false;
    try {
      this.ws && this.ws.close();
    } catch (_) {
      /* ignore */
    }
  }

  relayUrl(code, peerId, role) {
    const base = this.url.replace(/^ws/, 'http').replace(/\/$/, '');
    const q = new URLSearchParams({ code, peer: peerId, role });
    return `${base}/relay?${q.toString()}`;
  }
}

module.exports = SignalingClient;
