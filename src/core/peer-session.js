'use strict';

const { EventEmitter } = require('events');
const RtcPeer = require('./rtc-peer');
const TcpTunnel = require('./tcp-tunnel');
const UdpTunnel = require('./udp-tunnel');
const { RtcTransport, RelayTransport } = require('./transport');
const { T, infoFrame } = require('./framing');
const cfg = require('./config');

/**
 * 与某一个玩家的联机会话。
 * 房主侧：RTC 发起方（offer），把本机 MC 端口开放给这个玩家
 * 玩家侧：RTC 应答方（answer），在本机开代理端口
 */
class PeerSession extends EventEmitter {
  constructor(opts) {
    super();
    this.side = opts.side; // 'host' | 'guest'
    this.remoteId = opts.remote.id;
    this.remoteName = opts.remote.name || '玩家';
    this.selfId = opts.selfId;
    this.roomCode = opts.roomCode;
    this.signal = opts.signal;
    this.log = opts.log;
    this.hostPorts = opts.hostPorts || { java: cfg.JAVA_PORT, bedrock: cfg.BEDROCK_PORT };
    this.enable = opts.enable || { java: true, bedrock: true };
    this.localPorts = opts.localPorts || { java: cfg.JAVA_PORT, bedrock: cfg.BEDROCK_PORT };
    this.iceServers = opts.iceServers || cfg.STUN;

    this.rtc = null;
    this.transport = null;
    this.tcp = null;
    this.udp = null;
    this.info = opts.info || null;
    this.state = 'connecting';
    this.rtt = 0;
    this.since = Date.now();
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.closed = false;
    this.started = false;
    this.relayStarted = false;
    this.actual = { java: 0, bedrock: 0 };
  }

  /* ---------------- 建立连接 ---------------- */

  async start() {
    if (this.side !== 'host') return;
    if (process.env.MCLINK_FORCE_RELAY === '1') {
      this._fallbackRelay();
      return;
    }
    this.rtc = new RtcPeer({ label: `host-${this.remoteId.slice(0, 6)}`, iceServers: this.iceServers });
    this._wireRtc();
    const offer = await this.rtc.createOffer();
    this.signal.sig(this.remoteId, { type: 'offer', sdp: offer.sdp });
    this.log && this.log.info(`已向 ${this.remoteName} 发起 P2P 协商`);
    this._p2pTimeout();
  }

  async acceptOffer(data) {
    if (process.env.MCLINK_FORCE_RELAY === '1') {
      this._fallbackRelay();
      return;
    }
    this.rtc = new RtcPeer({ label: `guest-${this.remoteId.slice(0, 6)}`, iceServers: this.iceServers });
    this._wireRtc();
    const answer = await this.rtc.acceptOffer({ sdp: data.sdp, type: data.type || 'offer' });
    this.signal.sig(this.remoteId, { type: 'answer', sdp: answer.sdp });
    this._p2pTimeout();
  }

  _wireRtc() {
    this.rtc.on('candidate', ({ candidate, mid }) => {
      this.signal.sig(this.remoteId, { type: 'cand', candidate, mid });
    });
    this.rtc.on('state', (s) => {
      this.log && this.log.info(`P2P 状态: ${s}`);
      if (s === 'connected') this.state = 'p2p';
      if (s === 'failed' || s === 'closed' || s === 'disconnected') {
        if (this.transport && this.transport.kind === 'p2p') this._fallbackRelay();
      }
    });
    this._bindTransport(new RtcTransport(this.rtc));
  }

  _p2pTimeout() {
    this.reconnectTimer = setTimeout(() => {
      if (this.closed) return;
      if (this.transport && this.transport.ready) return;
      this.log && this.log.warn('P2P 打洞超时，切换到服务器中继');
      this._fallbackRelay();
    }, cfg.P2P_TIMEOUT);
  }

  onSignal(data) {
    if (!data || this.closed) return;
    if (data.type === 'cand') {
      if (this.rtc) this.rtc.addCandidate({ candidate: data.candidate, mid: data.mid });
    } else if (data.type === 'answer') {
      if (this.rtc && this.side === 'host') this.rtc.acceptAnswer({ sdp: data.sdp, type: data.type });
    }
  }

  _bindTransport(transport) {
    const old = this.transport;
    // 传输层切换（P2P → 中继）时隧道必须重建，否则仍绑在旧通道上
    if (this.tcp) {
      this.tcp.close();
      this.tcp = null;
    }
    if (this.udp) {
      this.udp.close();
      this.udp = null;
    }
    this.started = false;
    this.transport = transport;

    transport.on('frame', (type, id, payload) => {
      if (type === T.INFO) {
        try {
          this.info = JSON.parse(payload.toString('utf8'));
          this.emit('info', this.info);
          this._startGuestTunnels();
        } catch (_) {
          /* ignore */
        }
        return;
      }
      if (type === T.PING) {
        transport.send(T.PONG, 0, payload);
        return;
      }
      if (type === T.PONG) {
        this.rtt = Math.max(1, Date.now() - Number(payload.readBigUInt64BE(0)));
        return;
      }
      if (this.tcp) this.tcp.handle(type, id, payload);
      if (this.udp) this.udp.handle(type, id, payload);
    });

    transport.on('ready', () => this._onReady());
    transport.on('close', () => {
      if (this.closed) return;
      this.state = 'failed';
      this.emit('state', this.state);
    });

    if (transport.ready) this._onReady();
    if (old && old.kind === 'p2p' && transport.kind !== 'p2p') {
      // 旧通道保留到新通道就绪，避免瞬断
      setTimeout(() => old.close(), 1000).unref?.();
    }
  }

  _onReady() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    this.state = this.transport.kind === 'p2p' ? 'p2p' : 'relay';
    if (this.side === 'host') {
      this._startHostTunnels();
      this.transport.sendRaw(
        infoFrame({
          name: this.infoName || '',
          javaPort: this.hostPorts.java,
          bedrockPort: this.hostPorts.bedrock,
          enable: this.enable,
          motd: this.motd || ''
        })
      );
    } else {
      this._startGuestTunnels();
    }
    this.emit('state', this.state);
    this.emit('ready', this.state);
    this._startPing();
  }

  _startHostTunnels() {
    if (this.enable.java && !this.tcp) {
      this.tcp = new TcpTunnel({
        side: 'host',
        transport: this.transport,
        targetPort: this.hostPorts.java,
        log: this.log
      });
      this.tcp.on('stream-open', () => this.emit('traffic-update'));
    }
    if (this.enable.bedrock && !this.udp) {
      this.udp = new UdpTunnel({
        side: 'host',
        transport: this.transport,
        targetPort: this.hostPorts.bedrock,
        log: this.log
      });
    }
  }

  _startGuestTunnels() {
    if (this.closed) return;
    if (this.side !== 'guest') return;
    if (!this.transport || !this.transport.ready) return;
    if (this.started) return;

    const ports = this.info || {};
    const enable = ports.enable || this.enable;
    const javaPort = ports.javaPort || this.hostPorts.java;
    const bedrockPort = ports.bedrockPort || this.hostPorts.bedrock;
    this.hostPorts = { java: javaPort, bedrock: bedrockPort };
    this.enable = enable;
    this.started = true;

    if (enable.java && !this.tcp) {
      this.tcp = new TcpTunnel({ side: 'guest', transport: this.transport, log: this.log });
      this.tcp
        .listen(this.localPorts.java)
        .then((p) => {
          this.actual.java = p;
          this.log && this.log.info(`Java 代理已就绪 127.0.0.1:${p}`);
          this.emit('listen', { java: p });
        })
        .catch((err) => {
          this.log && this.log.error(`Java 代理端口 ${this.localPorts.java} 监听失败: ${err.message}`);
          this.emit('error', err);
        });
    }
    if (enable.bedrock && !this.udp) {
      this.udp = new UdpTunnel({ side: 'guest', transport: this.transport, log: this.log });
      this.udp
        .listen(this.localPorts.bedrock)
        .then((p) => {
          this.actual.bedrock = p;
          this.log && this.log.info(`基岩代理已就绪 127.0.0.1:${p}`);
          this.emit('listen', { bedrock: p });
        })
        .catch((err) => {
          this.log && this.log.error(`基岩代理端口 ${this.localPorts.bedrock} 监听失败: ${err.message}`);
          this.emit('error', err);
        });
    }
  }

  _startPing() {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => {
      if (this.closed || !this.transport || !this.transport.ready) return;
      try {
        const buf = Buffer.alloc(8);
        buf.writeBigUInt64BE(BigInt(Date.now()), 0);
        this.transport.send(T.PING, 0, buf);
      } catch (_) {
        /* ignore */
      }
      if (this.transport.kind === 'p2p' && this.rtc) {
        const r = this.rtc.rtt();
        if (r) this.rtt = Math.round(r * 100) / 100;
      }
    }, cfg.KEEPALIVE);
  }

  _fallbackRelay() {
    if (this.closed || this.relayStarted) return;
    this.relayStarted = true;
    const url = this.signal.relayUrl(
      this.roomCode,
      this.side === 'host' ? this.remoteId : this.selfId,
      this.side === 'host' ? 'host' : 'guest'
    );
    this.log && this.log.info('正在通过服务器中继建立连接…');
    const relay = new RelayTransport(url, { log: this.log });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      this.log && this.log.error('中继连接超时，请检查服务器地址');
      this.emit('error', new Error('中继连接超时'));
    }, 12000);
    relay.on('ready', () => {
      done = true;
      clearTimeout(timer);
      this.log && this.log.info('中继连接已建立');
      if (this.rtc) {
        try {
          this.rtc.close();
        } catch (_) {
          /* ignore */
        }
        this.rtc = null;
      }
      this._bindTransport(relay);
    });
    relay.on('close', () => {
      if (!done && !this.closed) this.emit('error', new Error('中继连接失败'));
      done = true;
      clearTimeout(timer);
    });
  }

  /** 玩家侧：不等待房主 offer，直接走中继（调试/兜底用） */
  forceRelay() {
    this._fallbackRelay();
  }

  /** 房主向玩家推送自己的信息（端口 / 名称 / MOTD） */
  setHostInfo({ name, motd }) {
    this.infoName = name;
    this.motd = motd;
  }

  snapshot() {
    const st = this.transport ? this.transport.stats : { up: 0, down: 0 };
    return {
      id: this.remoteId,
      name: this.remoteName,
      state: this.state,
      mode: this.transport ? this.transport.kind : 'none',
      rtt: this.rtt,
      up: st.up,
      down: st.down,
      since: this.since,
      streams: this.tcp ? this.tcp.streams.size : 0,
      udpClients: this.udp ? this.udp.byId.size : 0,
      ports: this.actual
    };
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    if (this.tcp) this.tcp.close();
    if (this.udp) this.udp.close();
    if (this.transport) this.transport.close();
    if (this.rtc) this.rtc.close();
    this.tcp = null;
    this.udp = null;
    this.state = 'closed';
  }
}

module.exports = PeerSession;
