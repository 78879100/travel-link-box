'use strict';

const os = require('os');
const fs = require('fs');
const { exec } = require('child_process');

/** 本机可用于局域网直连的 IPv4 地址 */
function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) {
        out.push({ iface: name, address: a.address });
      }
    }
  }
  return out;
}

function run(cmd, timeout = 3000) {
  return new Promise((resolve) => {
    exec(cmd, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err && !stdout ? '' : String(stdout || ''));
    });
  });
}

function parseHexPort(hex) {
  return parseInt(hex.split(':').pop(), 16);
}

/** 枚举本机正在监听的端口（TCP 监听 + UDP 绑定） */
async function listeningPorts() {
  const ports = [];

  if (process.platform === 'win32') {
    const out = await run('netstat -ano -p TCP');
    for (const line of out.split(/\r?\n/)) {
      if (!/LISTENING/.test(line)) continue;
      const m = line.match(/[:](\d+)\s+/);
      if (m) ports.push(Number(m[1]));
    }
    const udp = await run('netstat -ano -p UDP');
    for (const line of udp.split(/\r?\n/)) {
      const m = line.match(/[:](\d+)\s+/);
      if (m && !line.includes('127.0.0.1')) ports.push(Number(m[1]));
    }
  } else if (process.platform === 'darwin') {
    const out = await run('lsof -nP -iTCP -sTCP:LISTEN');
    for (const line of out.split('\n')) {
      const m = line.match(/:(\d+)\s+\(LISTEN\)/);
      if (m) ports.push(Number(m[1]));
    }
  } else {
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      try {
        const txt = fs.readFileSync(file, 'utf8');
        for (const line of txt.split('\n').slice(1)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 4) continue;
          if (cols[3] !== '0A') continue; // LISTEN
          ports.push(parseHexPort(cols[1]));
        }
      } catch (_) {
        /* ignore */
      }
    }
    try {
      const txt = fs.readFileSync('/proc/net/udp', 'utf8');
      for (const line of txt.split('\n').slice(1)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 4) continue;
        ports.push(parseHexPort(cols[1]));
      }
    } catch (_) {
      /* ignore */
    }
  }

  return Array.from(new Set(ports.filter((p) => p > 0 && p < 65536))).sort((a, b) => a - b);
}

/** 常见的 MC 端口优先探测，其余按端口号顺序 */
function prioritize(ports) {
  const common = [25565, 19132, 19133, 25566, 25567, 25568, 25569, 25570, 25575];
  const first = [];
  const rest = [];
  for (const p of ports) {
    if (p < 1024) continue; // 系统端口跳过
    if (common.includes(p)) first.push(p);
    else rest.push(p);
  }
  return [...first, ...rest];
}

module.exports = { lanAddresses, listeningPorts, prioritize };
