'use strict';

const { javaPing, bedrockPing } = require('./mc-ping');
const { listeningPorts } = require('./net-info');

/**
 * 开房前预检：确认游戏里真的「对局域网开放」了。
 *
 * 关键点：Java 版「对局域网开放」用的是随机高端口（聊天栏会显示
 * "Local game hosted on port 52341"），并不总是 25565。
 * 所以不能只 ping 用户填的端口，还要扫本机监听端口，把真正跑着的世界找出来。
 */

function probe(port, timeout) {
  return Promise.all([
    javaPing('127.0.0.1', port, timeout),
    bedrockPing('127.0.0.1', port, timeout + 120)
  ]).then(([java, bedrock]) => {
    if (java) return { edition: 'java', port, info: java };
    if (bedrock) return { edition: 'bedrock', port, info: bedrock };
    return null;
  });
}

/** 扫本机监听端口，找出正在跑的 MC 服务 */
async function discover(exclude = [], { limit = 96, timeout = 450, concurrency = 16 } = {}) {
  let raw = [];
  try {
    raw = await listeningPorts();
  } catch (_) {
    raw = [];
  }
  // Java「对局域网开放」用 49152 以上的随机高端口，优先扫这一段
  const common = [25565, 19132, 19133, 25566, 25567, 25568];
  const score = (p) => (p >= 49152 ? 0 : common.includes(p) ? 1 : 2);
  const ports = raw
    .filter((p) => p >= 1024 && !exclude.includes(p))
    .sort((a, b) => score(a) - score(b) || a - b)
    .slice(0, limit);

  const hits = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < ports.length) {
      const port = ports[cursor++];
      const hit = await probe(port, timeout);
      if (hit) hits.push(hit);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ports.length) }, worker));
  return hits.sort((a, b) => a.port - b.port);
}

async function preflight({
  javaPort = 25565,
  bedrockPort = 19132,
  enable = { java: true, bedrock: true },
  timeout = 900
} = {}) {
  const want = { java: enable.java !== false, bedrock: enable.bedrock !== false };
  const editions = {
    java: { enabled: want.java, ok: false, port: javaPort, info: null },
    bedrock: { enabled: want.bedrock, ok: false, port: bedrockPort, info: null }
  };

  // 1) 先查用户填的端口
  const targets = [];
  if (want.java) targets.push(probe(javaPort, timeout));
  if (want.bedrock) targets.push(probe(bedrockPort, timeout));
  for (const hit of await Promise.all(targets)) {
    if (!hit) continue;
    editions[hit.edition].ok = true;
    editions[hit.edition].info = hit.info;
  }

  // 2) 有版本没命中 → 扫本机监听端口（Java 随机端口就在这里被找回来）
  const missing = Object.keys(editions).filter((k) => editions[k].enabled && !editions[k].ok);
  if (missing.length) {
    const extra = await discover([javaPort, bedrockPort]);
    for (const hit of extra) {
      const ed = editions[hit.edition];
      if (!ed.enabled || ed.ok) continue;
      ed.ok = true;
      ed.port = hit.port;
      ed.info = hit.info;
    }
  }

  const found = [];
  const suggestion = {};
  for (const k of Object.keys(editions)) {
    const e = editions[k];
    if (!e.ok) continue;
    found.push({ edition: k, port: e.port, info: e.info });
    const asked = k === 'java' ? javaPort : bedrockPort;
    if (e.port !== asked) suggestion[k] = e.port;
  }

  const required = Object.keys(editions).filter((k) => editions[k].enabled);
  const lacking = required.filter((k) => !editions[k].ok);
  // 至少有一个版本的世界开着就能联机；其余缺的只提示，不拦死
  const ready = found.length > 0;
  const partial = ready && lacking.length > 0;

  return {
    ready,
    partial,
    checkedAt: Date.now(),
    editions,
    found,
    suggestion,
    lacking,
    hint: ready
      ? partial
        ? `已开放：${found.map((f) => (f.edition === 'bedrock' ? '基岩版' : 'Java 版')).join('、')}；未检测到：${lacking.map((k) => (k === 'bedrock' ? '基岩版' : 'Java 版')).join('、')}`
        : ''
      : '没有检测到任何已开放的 Minecraft 世界'
  };
}

module.exports = { preflight, discover, probe };
