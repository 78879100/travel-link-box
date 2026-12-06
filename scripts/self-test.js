'use strict';

/**
 * 端到端自测：在同一台机器上模拟“房主 + 玩家”，
 * 覆盖 Java TCP、基岩 UDP、P2P 直连、服务器中继、真实 MC 协议握手。
 *
 *   node scripts/self-test.js
 */

process.env.MCLINK_PORT = process.env.MCLINK_PORT || '65310';
process.env.MCLINK_HOST = '127.0.0.1';

const net = require('net');
const dgram = require('dgram');
const assert = require('assert');

const Engine = require('../src/core/engine');
const { javaPing } = require('../src/core/mc-ping');

const SIGNAL_URL = `ws://127.0.0.1:${process.env.MCLINK_PORT}`;
const silent = {
  info() {},
  warn() {},
  error() {},
  onLine() {
    return () => {};
  },
  tail() {
    return [];
  }
};

const results = [];
function pass(name, detail) {
  results.push({ name, ok: true, detail });
  console.log(`  \x1b[32m✓\x1b[0m ${name}${detail ? '  —  ' + detail : ''}`);
}
function fail(name, err) {
  results.push({ name, ok: false, detail: err.message });
  console.log(`  \x1b[31m✗\x1b[0m ${name}  —  ${err.message}`);
}

/* ---------------- MC 协议小工具 ---------------- */

function varint(n) {
  const out = [];
  while (true) {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
    if (!n) break;
  }
  return Buffer.from(out);
}

function readVarInt(buf, off = 0) {
  let value = 0;
  let shift = 0;
  let pos = off;
  while (pos < buf.length && pos - off < 5) {
    const b = buf[pos];
    value |= (b & 0x7f) << shift;
    pos += 1;
    shift += 7;
    if ((b & 0x80) === 0) return { value, pos };
  }
  return null;
}

/** 假 Java 服务器：正确响应 Server List Ping */
function startFakeJava(port, info) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      let acc = Buffer.alloc(0);
      let packets = 0;
      const loop = () => {
        while (true) {
          const l = readVarInt(acc, 0);
          if (!l) return;
          const end = l.pos + l.value;
          if (acc.length < end) return;
          const pkt = acc.subarray(l.pos, end);
          acc = acc.subarray(end);
          packets += 1;
          if (packets >= 2) {
            const json = Buffer.from(
              JSON.stringify({
                version: { name: info.version, protocol: info.protocol },
                players: { online: info.online, max: info.max },
                description: { text: info.motd }
              }),
              'utf8'
            );
            const body = Buffer.concat([varint(0), varint(json.length), json]);
            sock.write(Buffer.concat([varint(body.length), body]));
            setTimeout(() => sock.destroy(), 300);
            return;
          }
        }
      };
      sock.on('data', (chunk) => {
        acc = Buffer.concat([acc, chunk]);
        loop();
      });
      sock.on('error', () => {});
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

/** 回声 TCP 服务器 */
function startEchoTcp(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((sock) => {
      sock.setNoDelay(true);
      sock.on('data', (d) => sock.write(d));
      sock.on('error', () => {});
    });
    server.listen(port, '127.0.0.1', () => resolve(server));
    server.on('error', reject);
  });
}

/** 回声 UDP 服务器（模拟基岩版世界） */
function startEchoUdp(port) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.on('message', (msg, rinfo) => sock.send(msg, rinfo.port, rinfo.address));
    sock.bind(port, '127.0.0.1', () => resolve(sock));
    sock.on('error', reject);
  });
}

/* ---------------- 等待工具 ---------------- */

function waitFor(fn, timeout = 15000, label = '条件') {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let v = false;
      try {
        v = fn();
      } catch (_) {
        v = false;
      }
      if (v) return resolve(v);
      if (Date.now() - started > timeout) return reject(new Error(`等待超时：${label}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

/* ---------------- 联网测试 ---------------- */

async function joinRoom(hostEngine, guestEngine, opts) {
  const code = await hostEngine.host({
    javaPort: opts.javaPort,
    bedrockPort: opts.bedrockPort,
    enable: { java: true, bedrock: true },
    motd: '自测房间'
  });
  await guestEngine.join({ code, javaPort: opts.guestJava, bedrockPort: opts.guestBedrock });
  const expectMode = process.env.MCLINK_FORCE_RELAY === '1' ? 'relay' : 'p2p';
  await waitFor(() => {
    const snap = guestEngine.snapshot();
    const p = snap.peers[0];
    return p && p.state === expectMode && snap.guest.listening.java && snap.guest.listening.bedrock;
  }, 20000, `通道建立(${expectMode})`);
  return guestEngine.snapshot();
}

async function testJavaProtocol(guestPort, expected, label) {
  const info = await javaPing('127.0.0.1', guestPort, 2000);
  assert(info, 'Java 服务器无响应');
  assert.strictEqual(info.version, expected.version, '版本号不一致');
  assert.strictEqual(info.motd, expected.motd, 'MOTD 不一致');
  pass(label, `${info.version} · ${info.motd} · ${info.online}/${info.max}`);
}

function testUdpEcho(port) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const payload = Buffer.from('bedrock-ping-' + 'x'.repeat(60));
    const t0 = Date.now();
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error('UDP 无回包'));
    }, 3000);
    sock.on('message', (msg) => {
      clearTimeout(timer);
      sock.close();
      try {
        assert.strictEqual(msg.toString(), payload.toString(), 'UDP 回包内容不一致');
        resolve({ rtt: Date.now() - t0 });
      } catch (err) {
        reject(err);
      }
    });
    sock.send(payload, port, '127.0.0.1');
  });
}

function testTcpEcho(port, bytes) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.setNoDelay(true);
    let received = 0;
    const t0 = Date.now();
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`TCP 回显超时（收到 ${received}/${bytes} 字节）`));
    }, 20000);
    sock.on('connect', () => {
      let sent = 0;
      const chunk = Buffer.alloc(16384, 0x41);
      const pump = () => {
        while (sent < bytes) {
          const size = Math.min(chunk.length, bytes - sent);
          const ok = sock.write(sent === 0 ? chunk.subarray(0, size) : chunk.subarray(0, size));
          sent += size;
          if (!ok) {
            sock.once('drain', pump);
            return;
          }
        }
      };
      pump();
    });
    sock.on('data', (d) => {
      received += d.length;
      if (received >= bytes) {
        clearTimeout(timer);
        const ms = Date.now() - t0;
        sock.destroy();
        resolve({ ms, mbps: (bytes / 1024 / 1024) / (ms / 1000) });
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/* ---------------- 主流程 ---------------- */

(async () => {
  console.log('\nTravel 联机盒子 · 端到端自测\n');

  const fakePorts = [25566, 25567, 19133, 25568, 19134];
  const cleanups = [];

  const javaInfo = { version: '1.21.4', protocol: 769, online: 2, max: 10, motd: '方块世界 · 自测服' };
  const mcServer = await startFakeJava(fakePorts[0], javaInfo);
  const echoTcp = await startEchoTcp(fakePorts[1]);
  const echoUdp = await startEchoUdp(fakePorts[2]);
  cleanups.push(() => mcServer.close(), () => echoTcp.close(), () => echoUdp.close());

  process.env.MCLINK_PORT = process.env.MCLINK_PORT;
  const { httpServer } = require('../src/server/signal-server');
  await new Promise((r) => (httpServer.listening ? r() : httpServer.once('listening', r)));
  console.log(`信令服务已启动：${SIGNAL_URL}\n`);

  const engines = [];

  try {
    /* ---- 1. P2P 直连：Java 协议 + 基岩 UDP ---- */
    console.log('【1】P2P 直连模式');
    const host = new Engine({ signalUrl: SIGNAL_URL, name: '房主', log: silent });
    const guest = new Engine({ signalUrl: SIGNAL_URL, name: '玩家小明', log: silent });
    engines.push(host, guest);

    const snap = await joinRoom(host, guest, { javaPort: fakePorts[0], bedrockPort: fakePorts[2], guestJava: 25665, guestBedrock: 19233 });
    const peer = snap.peers[0];
    pass('P2P 通道建立', `模式=${peer.mode} 状态=${peer.state}`);

    await testJavaProtocol(snap.guest.listening.java, javaInfo, 'Java 版协议穿透');

    const u = await testUdpEcho(snap.guest.listening.bedrock);
    pass('基岩版 UDP 穿透', `回环 ${u.rtt} ms`);

    /* ---- 2. 吞吐：1MB 数据原样回显 ---- */
    console.log('\n【2】吞吐测试');
    const host2 = new Engine({ signalUrl: SIGNAL_URL, name: '房主2', log: silent });
    const guest2 = new Engine({ signalUrl: SIGNAL_URL, name: '玩家小李', log: silent });
    engines.push(host2, guest2);
    await joinRoom(host2, guest2, { javaPort: fakePorts[1], bedrockPort: fakePorts[2], guestJava: 25667, guestBedrock: 19234 });
    const bytes = 1024 * 1024;
    const perf = await testTcpEcho(25667, bytes);
    assert(perf.mbps > 2, '吞吐过低');
    pass('1MB 双向传输', `${perf.mbps.toFixed(2)} MB/s，耗时 ${perf.ms} ms`);

    /* ---- 3. 中继兜底 ---- */
    console.log('\n【3】中继兜底模式（模拟打洞失败）');
    host.leave();
    guest.leave();
    host2.leave();
    guest2.leave();

    process.env.MCLINK_FORCE_RELAY = '1';
    const host3 = new Engine({ signalUrl: SIGNAL_URL, name: '房主3', log: silent });
    const guest3 = new Engine({ signalUrl: SIGNAL_URL, name: '玩家小张', log: silent });
    engines.push(host3, guest3);
    const snap3 = await joinRoom(host3, guest3, { javaPort: fakePorts[0], bedrockPort: fakePorts[2], guestJava: 25669, guestBedrock: 19236 });
    pass('中继通道建立', `模式=${snap3.peers[0].mode}`);
    await testJavaProtocol(snap3.guest.listening.java, javaInfo, '中继模式 Java 协议');
    const u3 = await testUdpEcho(snap3.guest.listening.bedrock);
    pass('中继模式 UDP', `回环 ${u3.rtt} ms`);
    process.env.MCLINK_FORCE_RELAY = '0';

    /* ---- 4. 端口识别 ---- */
    console.log('\n【4】端口自动识别');
    const found = await host3.scanServers([fakePorts[0], fakePorts[1], fakePorts[2]]);
    const hit = found.find((f) => f.port === fakePorts[0]);
    assert(hit, '未识别到假 MC 服务器');
    pass('识别到 Java 服务器', `端口 ${hit.port} · ${hit.version}`);
  } catch (err) {
    fail('测试中断', err);
  } finally {
    for (const e of engines) {
      try {
        e.leave();
      } catch (_) {
        /* ignore */
      }
    }
    for (const fn of cleanups) {
      try {
        fn();
      } catch (_) {
        /* ignore */
      }
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 项通过\n`);
  setTimeout(() => process.exit(failed.length ? 1 : 0), 300);
})();
