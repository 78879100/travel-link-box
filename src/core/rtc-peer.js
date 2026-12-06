'use strict';

const { EventEmitter } = require('events');
const { PeerConnection } = require('node-datachannel');
const cfg = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 一条 WebRTC 点对点链路，内部带 3 个数据通道：
 *   ctrl : 可靠有序，传递房间信息 / 心跳
 *   tcp  : 可靠有序，承载 Java 版 TCP 流量
 *   udp  : 不可靠无序（0 次重传），承载基岩版 UDP 数据包
 *
 * udp 通道故意关闭重传：基岩的 RakNet 自己有重传机制，
 * 传输层再重传只会把延迟放大。丢掉一个包由游戏端补，延迟最低。
 */
class RtcPeer extends EventEmitter {
  constructor({ label = 'peer', iceServers = cfg.STUN } = {}) {
    super();
    this.label = label;
    this.channels = new Map();
    this.dead = false;
    this.remoteSet = false;
    this.pendingCandidates = [];
    this.pc = new PeerConnection(label, { iceServers });

    this.pc.onLocalCandidate((candidate, mid) => {
      if (this.dead) return;
      this.emit('candidate', { candidate, mid });
    });

    this.pc.onStateChange((state) => {
      if (this.dead) return;
      this.emit('state', state);
    });

    this.pc.onDataChannel((dc) => this._attach(dc));
  }

  _attach(dc) {
    const label = dc.getLabel();
    this.channels.set(label, dc);
    try {
      dc.setBufferedAmountLowThreshold(cfg.LOW_WATER);
    } catch (_) {
      /* ignore */
    }
    dc.onMessage((msg) => {
      if (this.dead) return;
      if (typeof msg === 'string') msg = Buffer.from(msg, 'utf8');
      this.emit('frame', label, msg);
    });
    dc.onOpen(() => {
      if (this.dead) return;
      this.emit('open', label);
      this.emit('channel-open', label);
    });
    dc.onClosed(() => {
      if (this.dead) return;
      this.emit('channel-close', label);
    });
    if (dc.isOpen()) {
      this.emit('open', label);
      this.emit('channel-open', label);
    }
    return dc;
  }

  _createChannel(label, init) {
    const dc = this._attach(this.pc.createDataChannel(label, init));
    return dc;
  }

  /** 房主：创建三个通道并生成 offer */
  async createOffer() {
    this._createChannel('ctrl', {});
    this._createChannel('tcp', {});
    this._createChannel('udp', { unordered: true, maxRetransmits: 0 });
    const desc = await this._waitLocalDescription();
    return { type: 'offer', sdp: desc.sdp };
  }

  /** 玩家：收到 offer，生成 answer */
  async acceptOffer({ sdp, type }) {
    this.pc.setRemoteDescription(sdp, type || 'offer');
    this.remoteSet = true;
    this._flushCandidates();
    const desc = await this._waitLocalDescription();
    return { type: 'answer', sdp: desc.sdp };
  }

  /** 房主：收到 answer */
  acceptAnswer({ sdp, type }) {
    this.pc.setRemoteDescription(sdp, type || 'answer');
    this.remoteSet = true;
    this._flushCandidates();
  }

  addCandidate({ candidate, mid }) {
    if (this.dead) return;
    if (!this.remoteSet) {
      this.pendingCandidates.push({ candidate, mid });
      return;
    }
    try {
      this.pc.addRemoteCandidate(candidate, mid);
    } catch (err) {
      this.emit('warn', `addRemoteCandidate 失败: ${err.message}`);
    }
  }

  _flushCandidates() {
    const list = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const c of list) {
      try {
        this.pc.addRemoteCandidate(c.candidate, c.mid);
      } catch (_) {
        /* ignore */
      }
    }
  }

  async _waitLocalDescription(timeout = 500) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const d = this.pc.localDescription();
      if (d && d.sdp) return d;
      await sleep(10);
    }
    throw new Error('生成 SDP 超时');
  }

  send(label, buf) {
    if (this.dead) return false;
    const dc = this.channels.get(label);
    if (!dc || !dc.isOpen()) return false;
    try {
      return dc.sendMessageBinary(buf);
    } catch (_) {
      return false;
    }
  }

  buffered(label) {
    const dc = this.channels.get(label);
    if (!dc) return 0;
    try {
      return dc.bufferedAmount();
    } catch (_) {
      return 0;
    }
  }

  isOpen(label = 'ctrl') {
    const dc = this.channels.get(label);
    return !!(dc && dc.isOpen());
  }

  state() {
    return this.pc.state();
  }

  rtt() {
    try {
      return this.pc.rtt();
    } catch (_) {
      return 0;
    }
  }

  selectedPair() {
    try {
      return this.pc.getSelectedCandidatePair();
    } catch (_) {
      return null;
    }
  }

  close() {
    if (this.dead) return;
    this.dead = true;
    for (const dc of this.channels.values()) {
      try {
        dc.close();
      } catch (_) {
        /* ignore */
      }
    }
    this.channels.clear();
    try {
      this.pc.close();
    } catch (_) {
      /* ignore */
    }
    try {
      this.pc.destroy();
    } catch (_) {
      /* ignore */
    }
  }
}

module.exports = RtcPeer;
