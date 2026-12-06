'use strict';

const net = require('net');
const dgram = require('dgram');

/**
 * Minecraft 服务器探测
 * Java 版：Server List Ping（握手 + status 请求），拿到 MOTD / 版本 / 在线人数
 * 基岩版：RakNet UnconnectedPing（0x01 + magic），拿到世界名 / 版本 / 在线人数
 */

function varint(n) {
  const bytes = [];
  while (true) {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    bytes.push(b);
    if (!n) break;
  }
  return Buffer.from(bytes);
}

function mcStringVarint(str, max = 256) {
  const s = Buffer.from(String(str), 'utf8');
  const len = varint(Math.min(s.length, max));
  return Buffer.concat([len, s]);
}

function readVarInt(buf, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && pos - offset < 5) {
    const b = buf[pos];
    value |= (b & 0x7f) << shift;
    pos += 1;
    shift += 7;
    if ((b & 0x80) === 0) return { value, pos };
  }
  return null;
}

function javaPing(host = '127.0.0.1', port = 25565, timeout = 500) {
  return new Promise((resolve) => {
    let done = false;
    let hardTimer = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (hardTimer) clearTimeout(hardTimer);
      try {
        sock.destroy();
      } catch (_) {
        /* ignore */
      }
      resolve(res);
    };
    const sock = net.connect({ host, port });
    sock.setTimeout(timeout);
    sock.setNoDelay(true);
    sock.on('timeout', () => finish(null));
    sock.on('error', () => finish(null));
    // 对端直接关连接（很多非 MC 服务就是接受后立刻断开）也必须结束，否则永远挂住
    sock.on('close', () => finish(null));
    // 兜底硬超时，防止 timeout 事件在某些状态下不触发
    hardTimer = setTimeout(() => finish(null), timeout + 200);
    sock.on('connect', () => {
      const handshake = Buffer.concat([
        varint(0x00), // packet id
        varint(-1 & 0xffffffff), // protocol version (-1 → 0xffffffff 表示任意版本)
        mcStringVarint(host, 255),
        Buffer.from([port >> 8, port & 0xff]),
        varint(1) // next state: status
      ]);
      sock.write(Buffer.concat([varint(handshake.length), handshake]));
      sock.write(Buffer.concat([varint(1), varint(0x00)])); // status request
    });
    let acc = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const lenField = readVarInt(acc, 0);
      if (!lenField) return;
      const total = lenField.pos + lenField.value;
      if (acc.length < total) return;
      const body = acc.subarray(lenField.pos, total);
      const idField = readVarInt(body, 0);
      if (!idField || idField.value !== 0) return finish(null);
      const sLen = readVarInt(body, idField.pos);
      if (!sLen) return finish(null);
      const jsonStr = body.subarray(sLen.pos, sLen.pos + sLen.value).toString('utf8');
      try {
        const data = JSON.parse(jsonStr);
        const desc = data.description;
        let motd = '';
        if (typeof desc === 'string') motd = desc;
        else if (desc && typeof desc === 'object') motd = flattenChat(desc);
        finish({
          edition: 'java',
          motd,
          version: (data.version && data.version.name) || '',
          protocol: (data.version && data.version.protocol) || 0,
          online: data.players ? data.players.online : 0,
          max: data.players ? data.players.max : 0,
          latency: 0
        });
      } catch (_) {
        finish(null);
      }
    });
  });
}

function flattenChat(node, depth = 0) {
  if (!node || depth > 6) return '';
  let out = '';
  if (typeof node === 'string') return node;
  if (node.text) out += node.text;
  if (Array.isArray(node.extra)) {
    for (const child of node.extra) out += flattenChat(child, depth + 1);
  }
  return out;
}

function bedrockPing(host = '127.0.0.1', port = 19132, timeout = 500) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch (_) {
        /* ignore */
      }
      resolve(res);
    };
    const timer = setTimeout(() => finish(null), timeout);
    sock.on('error', () => finish(null));
    sock.on('message', (msg) => {
      if (msg.length < 34 || msg[0] !== 0x1c) return finish(null);
      // 0x1c + 8B 时间 + 8B guid + 字符串(serverName)
      const payload = msg.subarray(33).toString('utf8');
      const parts = payload.split(';');
      finish({
        edition: 'bedrock',
        motd: parts[1] || '',
        version: parts[3] || '',
        protocol: Number(parts[2] || 0),
        online: Number(parts[4] || 0),
        max: Number(parts[5] || 0),
        levelName: parts[7] || '',
        gamemode: parts[8] || ''
      });
    });
    const magic = Buffer.from([0x00, 0xff, 0xff, 0x00, 0xfe, 0xfe, 0xfe, 0xfe, 0xfd, 0xfd, 0xfd, 0xfd, 0x12, 0x34, 0x56, 0x78]);
    const ping = Buffer.alloc(33);
    ping.writeUInt8(0x01, 0);
    ping.writeUInt32BE(0, 1); // 时间戳高 32 位
    ping.writeUInt32BE(0, 5); // 时间戳低 32 位
    magic.copy(ping, 9);
    ping.writeUInt32BE(0, 25); // 客户端 guid
    ping.writeUInt32BE(0x4d434c4b, 29);
    try {
      sock.send(ping, port, host);
    } catch (_) {
      finish(null);
    }
  });
}

async function probePort(port, timeout = 400) {
  const [java, bedrock] = await Promise.all([
    javaPing('127.0.0.1', port, timeout),
    bedrockPing('127.0.0.1', port, timeout + 150)
  ]);
  return java || bedrock || null;
}

/** 批量探测若干端口，返回识别成功的 MC 服务器 */
async function probePorts(ports, { concurrency = 16, timeout = 400 } = {}) {
  const unique = Array.from(new Set(ports.filter((p) => p > 0 && p < 65536)));
  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < unique.length) {
      const port = unique[cursor++];
      const info = await probePort(port, timeout);
      if (info) results.push({ port, ...info });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return results.sort((a, b) => a.port - b.port);
}

module.exports = { javaPing, bedrockPing, probePort, probePorts };
