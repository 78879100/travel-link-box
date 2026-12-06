'use strict';

const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { T, encode, parseFrame } = require('./framing');

function channelOf(type) {
  if (type === T.UDP) return 'udp';
  if (type === T.PING || type === T.PONG || type === T.INFO) return 'ctrl';
  return 'tcp';
}

/**
 * WebRTC 传输层：数据不经过任何服务器，直连对端。
 * SCTP 会保留消息边界，所以一个消息就是完整一帧，直接解析。
 */
class RtcTransport extends EventEmitter {
  constructor(rtc) {
    super();
    this.rtc = rtc;
    this.kind = 'p2p';
    this.ready = false;
    this.stats = { up: 0, down: 0 };
    this.closed = false;

    rtc.on('frame', (label, buf) => {
      if (this.closed) return;
      this.stats.down += buf.length;
      const frame = parseFrame(buf);
      if (!frame) return;
      this.emit('frame', frame.type, frame.id, frame.payload);
    });
    rtc.on('channel-open', () => this._checkReady());
    rtc.on('channel-close', () => {
      this.ready = false;
      if (!this.closed) this.emit('close');
    });
  }

  _checkReady() {
    if (this.ready) return;
    if (this.rtc.isOpen('tcp') && this.rtc.isOpen('udp') && this.rtc.isOpen('ctrl')) {
      this.ready = true;
      this.emit('ready');
    }
  }

  send(type, id, payload) {
    return this.sendRaw(encode(type, id, payload));
  }

  sendRaw(buf) {
    if (!this.ready) return false;
    const ok = this.rtc.send(channelOf(buf[0]), buf);
    if (ok) this.stats.up += buf.length;
    return ok;
  }

  buffered() {
    return this.rtc.buffered('tcp');
  }

  rtt() {
    return this.rtc.rtt();
  }

  close() {
    this.closed = true;
    this.ready = false;
  }
}

/**
 * 中继传输层：P2P 打洞失败时通过信令服务器转发。
 * 协议与 P2P 完全一致，只是多了一跳。
 */
class RelayTransport extends EventEmitter {
  constructor(url, { log } = {}) {
    super();
    this.url = url;
    this.kind = 'relay';
    this.ready = false;
    this.stats = { up: 0, down: 0 };
    this.closed = false;
    this.ws = new WebSocket(url, { perMessageDeflate: false });

    this.ws.on('open', () => {
      if (this.closed) return;
      this.ready = true;
      this.emit('ready');
    });
    this.ws.on('message', (data, isBinary) => {
      if (this.closed) return;
      if (!Buffer.isBuffer(data)) return;
      this.stats.down += data.length;
      const frame = parseFrame(data);
      if (frame) this.emit('frame', frame.type, frame.id, frame.payload);
    });
    this.ws.on('close', () => {
      this.ready = false;
      if (!this.closed) this.emit('close');
    });
    this.ws.on('error', (err) => {
      log && log.warn(`中继连接错误: ${err.message}`);
    });
  }

  send(type, id, payload) {
    return this.sendRaw(encode(type, id, payload));
  }

  sendRaw(buf) {
    if (!this.ready || this.ws.readyState !== WebSocket.OPEN) return false;
    this.stats.up += buf.length;
    this.ws.send(buf);
    return true;
  }

  buffered() {
    return this.ws.bufferedAmount || 0;
  }

  rtt() {
    return 0;
  }

  close() {
    this.closed = true;
    this.ready = false;
    try {
      this.ws.close();
    } catch (_) {
      /* ignore */
    }
  }
}

module.exports = { RtcTransport, RelayTransport, channelOf };
