'use strict';

const { EventEmitter } = require('events');
const os = require('os');
const SignalingClient = require('./signaling');
const PeerSession = require('./peer-session');
const Logger = require('./logger');
const cfg = require('./config');
const { lanAddresses, listeningPorts, prioritize } = require('./net-info');
const { probePorts } = require('./mc-ping');
const { preflight: preflightCheck } = require('./preflight');

/**
 * 联机引擎：开房 / 加入 / 统计 / 自动兜底。
 * 图形界面只和这一层打交道。
 */
class Engine extends EventEmitter {
  constructor({ signalUrl = cfg.DEFAULT_SIGNAL, name = '玩家', log } = {}) {
    super();
    this.signalUrl = signalUrl;
    this.name = name || `玩家${Math.floor(Math.random() * 900 + 100)}`;
    this.log = log || new Logger('engine');
    this.mode = 'idle';
    this.status = 'idle';
    this.error = '';
    this.signal = null;
    this.session = null; // 玩家侧：与房主的会话
    this.sessions = new Map(); // 房主侧：所有玩家会话
    this.roomCode = '';
    this.hostInfo = null;
    this.localPorts = { java: cfg.GUEST_JAVA_PORT, bedrock: cfg.GUEST_BEDROCK_PORT };
    this.actualLocal = { java: 0, bedrock: 0 };
    this.enable = { java: true, bedrock: true };
    this.startedAt = 0;
    this.ticker = null;
    this.lan = [];

    this.log.onLine(() => this.emit('log'));
  }

  /* ---------------- 开房 ---------------- */

  async host({ javaPort = cfg.JAVA_PORT, bedrockPort = cfg.BEDROCK_PORT, enable = { java: true, bedrock: true }, motd = '' } = {}) {
    if (this.mode !== 'idle') this.leave();
    this.mode = 'host';
    this.status = 'connecting';
    this.error = '';
    this.enable = { java: !!enable.java, bedrock: !!enable.bedrock };
    this.hostInfo = { javaPort, bedrockPort, enable: this.enable, motd, name: this.name };
    this.lan = lanAddresses();
    this.emit('update');

    try {
      await this._ensureSignal();
      const room = await this.signal.create({
        name: this.name,
        ports: { java: javaPort, bedrock: bedrockPort },
        enable: this.enable,
        motd,
        lan: this.lan.map((x) => x.address)
      });
      this.roomCode = room.code;
      this.status = 'online';
      this.startedAt = Date.now();
      this.log.info(`房间已创建：${room.code}（Java ${enable.java ? javaPort : '关'} / 基岩 ${enable.bedrock ? bedrockPort : '关'}）`);
      this.emit('update');
      this._startTicker();
      return room.code;
    } catch (err) {
      this.status = 'error';
      this.error = err.message;
      this.log.error(`开房失败：${err.message}`);
      this.emit('update');
      throw err;
    }
  }

  /* ---------------- 加入 ---------------- */

  async join({ code, javaPort = cfg.GUEST_JAVA_PORT, bedrockPort = cfg.GUEST_BEDROCK_PORT } = {}) {
    if (this.mode !== 'idle') this.leave();
    this.mode = 'guest';
    this.status = 'connecting';
    this.error = '';
    this.localPorts = { java: javaPort, bedrock: bedrockPort };
    this.roomCode = String(code || '').trim().toUpperCase();
    this.emit('update');

    try {
      await this._ensureSignal();
      const joined = await this.signal.join(this.roomCode);
      const host = joined.host || {};
      this.hostInfo = {
        javaPort: (host.ports && host.ports.java) || cfg.JAVA_PORT,
        bedrockPort: (host.ports && host.ports.bedrock) || cfg.BEDROCK_PORT,
        enable: host.enable || { java: true, bedrock: true },
        motd: host.motd || '',
        name: host.name || '房主',
        lan: host.lan || []
      };
      this.enable = this.hostInfo.enable;
      this.status = 'online';
      this.startedAt = Date.now();
      this.log.info(`已加入房间 ${this.roomCode}，房主：${this.hostInfo.name}`);
      this.emit('update');
      this._startTicker();

      if (host.id) {
        this.session = this._newSession({
          side: 'guest',
          remote: { id: host.id, name: host.name },
          info: this.hostInfo
        });
        if (process.env.MCLINK_FORCE_RELAY === '1') this.session.forceRelay();
      }
      return this.hostInfo;
    } catch (err) {
      this.status = 'error';
      this.error = err.message;
      this.log.error(`加入失败：${err.message}`);
      this.emit('update');
      throw err;
    }
  }

  /* ---------------- 内部 ---------------- */

  async _ensureSignal() {
    if (this.signal && this.signal.connected) return this.signal;
    this.signal = new SignalingClient(this.signalUrl, { name: this.name, log: this.log });
    this.signal.on('close', () => {
      this.log.warn('信令服务器连接已断开');
      this.emit('update');
    });
    this.signal.on('server-error', (m) => this.log.warn(`服务器提示：${m}`));
    this.signal.on('peer-left', (id) => {
      const s = this.sessions.get(id);
      if (s) {
        s.stop();
        this.sessions.delete(id);
        this.log.info(`玩家 ${s.remoteName} 已离开`);
        this.emit('update');
      }
    });
    this.signal.on('peer-join', (peer) => this._onPeerJoin(peer));
    this.signal.on('sig', (from, data) => {
      const session = this.session && this.session.remoteId === from ? this.session : this.sessions.get(from);
      if (!session || !data) return;
      if (data.type === 'offer') {
        if (session.side === 'guest' && !session.rtc) {
          session.acceptOffer(data).catch((err) => this.log.error(`应答失败：${err.message}`));
        }
        return;
      }
      session.onSignal(data);
    });
    await this.signal.connect();
    this.log.info(`已连接信令服务器 ${this.signalUrl}`);
    return this.signal;
  }

  _newSession({ side, remote, info }) {
    const session = new PeerSession({
      side,
      remote,
      selfId: this.signal.id,
      roomCode: this.roomCode,
      signal: this.signal,
      log: this.log,
      hostPorts: this.hostInfo ? { java: this.hostInfo.javaPort, bedrock: this.hostInfo.bedrockPort } : undefined,
      enable: this.hostInfo ? this.hostInfo.enable : this.enable,
      localPorts: this.localPorts,
      info
    });

    session.on('state', () => this.emit('update'));
    session.on('listen', (ports) => {
      this.actualLocal = { ...this.actualLocal, ...ports };
      this.emit('update');
    });
    session.on('error', (err) => {
      this.log.warn(err.message);
      this.emit('update');
    });
    session.on('ready', (st) => {
      this.status = 'online';
      this.log.info(`与 ${remote.name} 建立${st === 'p2p' ? ' P2P 直连' : '服务器中继'}通道`);
      this.emit('update');
    });

    if (side === 'host') {
      session.setHostInfo({ name: this.name, motd: this.hostInfo ? this.hostInfo.motd : '' });
      this.sessions.set(remote.id, session);
      session.start().catch((err) => {
        this.log.error(`向 ${remote.name} 发起连接失败：${err.message}`);
        this.emit('update');
      });
      this.log.info(`玩家 ${remote.name} 加入房间`);
    }
    return session;
  }

  _startTicker() {
    if (this.ticker) return;
    this.ticker = setInterval(() => this.emit('update'), 1000);
  }

  /** 房主：等待玩家加入（信令服务器推送） */
  _onPeerJoin(peer) {
    if (this.mode !== 'host' || !peer || !peer.id) return;
    if (this.sessions.has(peer.id)) return;
    this._newSession({ side: 'host', remote: { id: peer.id, name: peer.name } });
  }

  /* ---------------- 断开 ---------------- */

  leave() {
    if (this.session) {
      this.session.stop();
      this.session = null;
    }
    for (const s of this.sessions.values()) s.stop();
    this.sessions.clear();
    if (this.signal) {
      try {
        this.signal.leave();
      } catch (_) {
        /* ignore */
      }
      this.signal.close();
      this.signal = null;
    }
    clearInterval(this.ticker);
    this.ticker = null;
    this.mode = 'idle';
    this.status = 'idle';
    this.roomCode = '';
    this.hostInfo = null;
    this.actualLocal = { java: 0, bedrock: 0 };
    this.error = '';
    this.log.info('已断开会话');
    this.emit('update');
  }

  /** 本机端口扫描：找出所有可能的 MC 服务器（含“对局域网开放”的随机端口） */
  async scanServers(extra = []) {
    const ports = prioritize([...extra, ...(await listeningPorts())]);
    this.log.info(`扫描本机 ${ports.length} 个监听端口…`);
    const found = await probePorts(ports.slice(0, 120), { concurrency: 24, timeout: 450 });
    if (found.length) {
      this.log.info(`识别到 ${found.length} 个 Minecraft 服务器：${found.map((f) => `${f.port}(${f.edition})`).join(', ')}`);
    } else {
      this.log.warn('未识别到 Minecraft 服务器，请确认游戏里已「对局域网开放」');
    }
    return found;
  }

  /** 开房前预检：确认游戏里已「对局域网开放」（按 MC 协议握手判断，不是只看端口在监听） */
  async preflight(opts = {}) {
    this.emit('preflighting', true);
    try {
      const r = await preflightCheck(opts);
      if (r.ready) {
        this.log.info(`预检通过：${r.found.map((f) => `${f.edition}:${f.port}`).join(', ')}`);
      } else {
        this.log.warn(`预检未通过：${r.lacking.join(', ')} 没有检测到已开放的世界`);
      }
      return r;
    } finally {
      this.emit('preflighting', false);
    }
  }

  /* ---------------- 状态快照 ---------------- */

  peers() {
    const list = [];
    if (this.mode === 'guest' && this.session) list.push(this.session.snapshot());
    if (this.mode === 'host') {
      for (const s of this.sessions.values()) list.push(s.snapshot());
    }
    return list;
  }

  snapshot() {
    const peers = this.peers();
    const up = peers.reduce((a, p) => a + p.up, 0);
    const down = peers.reduce((a, p) => a + p.down, 0);
    const rtts = peers.filter((p) => p.rtt > 0).map((p) => p.rtt);
    const avgRtt = rtts.length ? Math.round((rtts.reduce((a, b) => a + b, 0) / rtts.length) * 10) / 10 : 0;

    const lan = this.mode === 'host' ? this.lan : this.hostInfo ? (this.hostInfo.lan || []) : [];
    const javaAddr = this.mode === 'host' && this.hostInfo ? this.hostInfo.javaPort : this.hostInfo ? this.hostInfo.javaPort : 0;

    return {
      app: { name: cfg.APP_NAME, version: cfg.VERSION, platform: process.platform },
      mode: this.mode,
      status: this.status,
      error: this.error,
      self: { id: this.signal ? this.signal.id : '', name: this.name },
      room: {
        code: this.roomCode,
        signal: this.signalUrl,
        connected: !!(this.signal && this.signal.connected)
      },
      host: this.hostInfo,
      guest: {
        java: this.actualLocal.java || this.localPorts.java,
        bedrock: this.actualLocal.bedrock || this.localPorts.bedrock,
        listening: this.actualLocal
      },
      direct: lan.map((x) => ({
        iface: x.iface || '',
        address: x.address || x,
        java: `${x.address || x}:${javaAddr}`
      })),
      enable: this.enable,
      peers,
      net: { up, down, rtt: avgRtt, elapsed: this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0 },
      logs: this.log.tail(60)
    };
  }
}

module.exports = Engine;
module.exports.os = os;
