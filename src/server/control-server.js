'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const Engine = require('../core/engine');
const Logger = require('../core/logger');
const cfg = require('../core/config');

const UI_DIR = path.join(__dirname, '..', 'ui');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

/**
 * 本地控制服务：给图形界面提供静态页面 + 实时状态推送。
 * 引擎和界面完全解耦，界面也可以是 Electron 窗口。
 */
class ControlServer {
  constructor({ port = cfg.CONTROL_PORT, signalUrl = cfg.DEFAULT_SIGNAL, name } = {}) {
    this.port = port;
    this.signalUrl = signalUrl;
    this.name = name || '';
    this.log = new Logger('app');
    this.engine = new Engine({ signalUrl, name: this.name || undefined, log: this.log });
    this.clients = new Set();
    this.server = null;
    this.wss = null;
    this.actualPort = 0;
    this.pushTimer = null;

    this.engine.on('update', () => this.pushStatus());
    this.engine.on('log', () => this.pushStatus());
  }

  async start() {
    this.server = http.createServer((req, res) => this._http(req, res));
    this.wss = new WebSocketServer({ noServer: true });

    this.server.on('upgrade', (req, socket, head) => {
      if (!req.url || !req.url.startsWith('/api/live')) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this._onSocket(ws));
    });

    await new Promise((resolve, reject) => {
      const tryListen = (port, attempt = 0) => {
        this.server.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && attempt < 12) {
            tryListen(port + 1, attempt + 1);
          } else {
            reject(err);
          }
        });
        this.server.listen(port, '127.0.0.1', () => {
          this.actualPort = this.server.address().port;
          resolve();
        });
      };
      tryListen(this.port);
    });

    this.pushTimer = setInterval(() => this.pushStatus(), 1000);
    this.log.info(`控制台已启动：http://127.0.0.1:${this.actualPort}`);
    return this.actualPort;
  }

  _http(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: cfg.VERSION, mode: this.engine.mode }));
      return;
    }
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(UI_DIR, file);
    if (!full.startsWith(UI_DIR)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    fs.readFile(full, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(full)] || 'application/octet-stream',
        'cache-control': 'no-cache'
      });
      res.end(data);
    });
  }

  _onSocket(ws) {
    this.clients.add(ws);
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (_) {
        return;
      }
      this._onCommand(ws, msg);
    });

    this._send(ws, {
      t: 'hello',
      app: { name: cfg.APP_NAME, version: cfg.VERSION, platform: process.platform },
      config: {
        signal: this.engine.signalUrl,
        javaPort: cfg.JAVA_PORT,
        bedrockPort: cfg.BEDROCK_PORT,
        guestJavaPort: cfg.GUEST_JAVA_PORT,
        guestBedrockPort: cfg.GUEST_BEDROCK_PORT,
        name: this.engine.name
      }
    });
    this._send(ws, { t: 'status', data: this.engine.snapshot() });
  }

  async _onCommand(ws, msg) {
    const engine = this.engine;
    try {
      switch (msg.t) {
        case 'config': {
          if (typeof msg.name === 'string' && msg.name.trim()) engine.name = msg.name.trim().slice(0, 24);
          if (typeof msg.signal === 'string' && msg.signal.trim() && msg.signal.trim() !== engine.signalUrl) {
            engine.leave();
            this.engine = new Engine({ signalUrl: msg.signal.trim(), name: engine.name, log: this.log });
            this.engine.on('update', () => this.pushStatus());
            this.engine.on('log', () => this.pushStatus());
          }
          this.pushStatus();
          break;
        }
        case 'host': {
          const code = await engine.host({
            javaPort: Number(msg.javaPort) || cfg.JAVA_PORT,
            bedrockPort: Number(msg.bedrockPort) || cfg.BEDROCK_PORT,
            enable: msg.enable || { java: true, bedrock: true },
            motd: msg.motd || ''
          });
          this._send(ws, { t: 'toast', level: 'ok', msg: `房间已创建：${code}` });
          break;
        }
        case 'join': {
          await engine.join({
            code: msg.code,
            javaPort: Number(msg.javaPort) || cfg.GUEST_JAVA_PORT,
            bedrockPort: Number(msg.bedrockPort) || cfg.GUEST_BEDROCK_PORT
          });
          this._send(ws, { t: 'toast', level: 'ok', msg: '已加入房间，正在建立直连通道…' });
          break;
        }
        case 'leave': {
          engine.leave();
          this._send(ws, { t: 'toast', level: 'info', msg: '已断开' });
          break;
        }
        case 'preflight': {
          // 开房前预检：只检测不下发，结果回给界面决定是否继续
          const r = await engine.preflight({
            javaPort: Number(msg.javaPort) || cfg.JAVA_PORT,
            bedrockPort: Number(msg.bedrockPort) || cfg.BEDROCK_PORT,
            enable: msg.enable || { java: true, bedrock: true }
          });
          this._send(ws, { t: 'preflight', data: r });
          break;
        }
        case 'scan': {
          this._send(ws, { t: 'scanning' });
          const found = await engine.scanServers();
          this._send(ws, { t: 'scan', data: found });
          break;
        }
        case 'rename': {
          if (msg.name) engine.name = String(msg.name).slice(0, 24);
          this.pushStatus();
          break;
        }
        default:
          break;
      }
    } catch (err) {
      this._send(ws, { t: 'toast', level: 'err', msg: err.message });
    }
    this.pushStatus();
  }

  _send(ws, obj) {
    if (ws.readyState !== ws.OPEN) return;
    try {
      ws.send(JSON.stringify(obj));
    } catch (_) {
      /* ignore */
    }
  }

  pushStatus() {
    const snapshot = this.engine.snapshot();
    for (const ws of this.clients) this._send(ws, { t: 'status', data: snapshot });
  }

  async stop() {
    clearInterval(this.pushTimer);
    for (const ws of this.clients) {
      try {
        ws.close();
      } catch (_) {
        /* ignore */
      }
    }
    this.clients.clear();
    this.engine.leave();
    await new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}

module.exports = ControlServer;
