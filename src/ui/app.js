'use strict';

const $ = (id) => document.getElementById(id);
const state = {
  data: null,
  mode: 'host',
  ws: null,
  retry: 0,
  logKey: 0,
  rtt: [],
  scanning: false,
  pendingHost: null,
  preflighting: false
};

const LS = {
  get(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v === null ? d : v;
    } catch (_) {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch (_) {
      /* ignore */
    }
  }
};

/* ---------------- WebSocket ---------------- */

function connect() {
  const url = `ws://${location.host}/api/live`;
  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    state.retry = 0;
    const saved = LS.get('signal', '');
    const nick = LS.get('nick', '');
    if (saved || nick) ws.send(JSON.stringify({ t: 'config', signal: saved, name: nick }));
  };
  ws.onclose = () => {
    state.retry += 1;
    setTimeout(connect, Math.min(5000, 600 * state.retry));
  };
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (_) {
      return;
    }
    handle(msg);
  };
}

function send(obj) {
  if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(obj));
}

function handle(msg) {
  switch (msg.t) {
    case 'hello':
      if (!$('signalUrl').value) {
        $('signalUrl').value = LS.get('signal', '') || msg.config.signal;
      }
      if (!$('nickname').value) $('nickname').value = LS.get('nick', '') || msg.config.name;
      break;
    case 'status':
      state.data = msg.data;
      render();
      break;
    case 'scan':
      state.scanning = false;
      renderScan(msg.data || []);
      toast(`识别到 ${(msg.data || []).length} 个 MC 服务器`, (msg.data || []).length ? 'ok' : 'err');
      break;
    case 'scanning':
      state.scanning = true;
      $('scanResult').innerHTML = '<div class="empty-players">正在扫描本机端口…</div>';
      break;
    case 'preflight':
      onPreflight(msg.data || null);
      break;
    case 'toast':
      toast(msg.msg, msg.level);
      if (msg.level === 'err' && state.preflighting) {
        state.preflighting = false;
        resetHostButton();
      }
      break;
    default:
      break;
  }
}

/* ---------------- 渲染 ---------------- */

function render() {
  const s = state.data;
  if (!s) return;

  const active = s.mode === 'host' || s.mode === 'guest';
  const online = s.status === 'online';
  const connecting = s.status === 'connecting';

  $('viewIdle').classList.toggle('hidden', active);
  $('viewRoom').classList.toggle('hidden', !active);
  $('viewMetrics').classList.toggle('hidden', !active);
  $('viewLogs').classList.toggle('hidden', !active);

  // 顶部状态
  const badge = $('netBadge');
  const label = badge.querySelector('span');
  badge.classList.remove('on', 'busy', 'bad');
  if (!active) {
    label.textContent = '未启动';
  } else if (connecting) {
    badge.classList.add('busy');
    label.textContent = '连接中…';
  } else if (s.status === 'error') {
    badge.classList.add('bad');
    label.textContent = '连接失败';
  } else if (online && s.room.connected) {
    badge.classList.add('on');
    label.textContent = s.mode === 'host' ? (s.peers.length ? `${s.peers.length} 人在线` : '等待玩家加入') : '已连接';
  } else {
    badge.classList.add('busy');
    label.textContent = '信令断开';
  }

  if (active) renderRoom(s);
  renderMetrics(s);
  renderLogs(s);
  renderButtons(s);
}

function renderRoom(s) {
  const isHost = s.mode === 'host';
  $('roomLabel').textContent = isHost ? '房间码 · 让朋友加入' : '已加入的房间';
  $('roomCode').textContent = s.room.code || '------';

  const grid = $('addrGrid');
  const cards = [];
  if (isHost) {
    const ports = s.host || {};
    if (ports.enable && ports.enable.java) {
      cards.push({
        label: 'Java 版 · 朋友在游戏里直连（同一局域网）',
        value: lanAddr(s, 'java'),
        copy: lanAddr(s, 'java')
      });
    }
    if (ports.enable && ports.enable.bedrock) {
      cards.push({
        label: '基岩版 · 局域网直连地址',
        value: lanAddr(s, 'bedrock'),
        copy: lanAddr(s, 'bedrock')
      });
    }
    cards.push({
      label: '你的服务器端口',
      value: `Java ${ports.enable && ports.enable.java ? ports.javaPort : '关'} · 基岩 ${ports.enable && ports.enable.bedrock ? ports.bedrockPort : '关'}`,
      copy: ''
    });
  } else {
    const g = s.guest || {};
    const en = (s.host && s.host.enable) || { java: true, bedrock: true };
    if (en.java !== false) {
      cards.push({ label: 'Java 版服务器地址', value: `127.0.0.1:${g.java}`, copy: `127.0.0.1:${g.java}` });
    }
    if (en.bedrock !== false) {
      cards.push({ label: '基岩版服务器地址', value: `127.0.0.1:${g.bedrock}`, copy: `127.0.0.1:${g.bedrock}` });
    }
    const h = s.host || {};
    cards.push({
      label: '房主房间',
      value: `${h.name || '房主'}${h.motd ? ' · ' + h.motd : ''}`,
      copy: ''
    });
  }

  grid.innerHTML = cards
    .map(
      (c, i) => `<div class="addr-card">
        <div class="a-left"><small>${esc(c.label)}</small><b>${esc(c.value)}</b></div>
        ${c.copy ? `<button class="copy-btn" data-copy="${esc(c.copy)}">复制</button>` : ''}
      </div>`
    )
    .join('');
  grid.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.onclick = () => copy(btn.getAttribute('data-copy'));
  });

  // 玩家列表
  const list = $('players');
  const peers = s.peers || [];
  $('playerCount').textContent = `${s.mode === 'host' ? peers.length : peers.length ? 1 : 0} / 8`;

  if (!peers.length) {
    list.innerHTML = `<div class="empty-players">${s.mode === 'host' ? '把房间码发给朋友，他们输入后就会出现在这里' : '正在等待房主建立通道…'}</div>`;
  } else {
    list.innerHTML = peers
      .map((p) => {
        const modeChip = p.mode === 'p2p' ? `<span class="pill p2p">P2P 直连</span>` : p.mode === 'relay' ? `<span class="pill relay">服务器中继</span>` : `<span class="pill wait">协商中</span>`;
        const pingCls = p.rtt <= 50 ? 'good' : p.rtt <= 150 ? 'mid' : p.rtt > 0 ? 'bad' : '';
        const ping = p.rtt > 0 ? `${p.rtt.toFixed(p.rtt < 10 ? 1 : 0)} ms` : '测量中';
        const sub = s.mode === 'guest' ? '房主' : `${p.streams || 0} 条 TCP · ${p.udpClients || 0} 个基岩客户端`;
        return `<div class="player">
          <div class="avatar">${esc((p.name || '玩').slice(0, 1))}</div>
          <div>
            <div class="p-name">${esc(p.name || '玩家')} ${modeChip}</div>
            <div class="p-sub">${esc(sub)}</div>
          </div>
          <div class="p-sub">${fmtBytes(p.up + p.down)}</div>
          <div class="ping ${pingCls}">${ping}</div>
        </div>`;
      })
      .join('');
  }
}

function lanAddr(s, kind) {
  const d = (s.direct || [])[0];
  const port = kind === 'java' ? (s.host && s.host.javaPort) || 25565 : (s.host && s.host.bedrockPort) || 19132;
  if (!d) return `:${port}`;
  return `${d.address}:${port}`;
}

function renderMetrics(s) {
  const net = s.net || { rtt: 0, up: 0, down: 0 };
  const has = (s.peers || []).length > 0;
  const p0 = (s.peers || [])[0];
  $('rttValue').textContent = p0 && p0.rtt > 0 ? String(Math.round(p0.rtt)) : has ? '…' : '--';
  $('upValue').textContent = fmtBytes(net.up);
  $('downValue').textContent = fmtBytes(net.down);
  $('timeValue').textContent = fmtTime(net.elapsed);
  $('modeValue').textContent = p0 ? (p0.mode === 'p2p' ? 'P2P 直连' : p0.mode === 'relay' ? '中继' : '协商中') : '--';

  if (s.status === 'online' && p0) {
    state.rtt.push(p0.rtt || 0);
    if (state.rtt.length > 60) state.rtt.shift();
  }
  drawChart();
}

let lastLogLen = -1;
let lastLogCode = '';
function renderLogs(s) {
  const logs = s.logs || [];
  const list = $('logList');
  if (logs.length === lastLogLen && s.room.code === lastLogCode) return;
  lastLogLen = logs.length;
  lastLogCode = s.room.code;
  list.innerHTML = logs
    .map((l) => {
      const time = new Date(l.t).toTimeString().slice(0, 8);
      const cls = l.level === 'error' ? 'error' : l.level === 'warn' ? 'warn' : '';
      return `<div class="${cls}"><span class="t">${time}</span>${esc(l.msg)}</div>`;
    })
    .join('');
  list.scrollTop = list.scrollHeight;
}

function renderButtons(s) {
  const busy = s.status === 'connecting';
  $('btnHost').disabled = busy || s.mode !== 'idle';
  $('btnJoin').disabled = busy || s.mode !== 'idle';
  document.querySelectorAll('.seg').forEach((el) => {
    el.classList.toggle('active', el.dataset.mode === state.mode);
    el.disabled = s.mode !== 'idle';
  });
}

/* ---------------- 图表 ---------------- */

let chartFrame = 0;
function drawChart() {
  const canvas = $('chart');
  if (!canvas || canvas.offsetParent === null) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = 92;
  if (canvas.width !== Math.floor(w * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const data = state.rtt.slice(-60);
  const max = Math.max(60, ...data);
  const padX = 2;
  const stepX = data.length > 1 ? (w - padX * 2) / (data.length - 1) : 0;

  // 网格
  ctx.strokeStyle = 'rgba(120, 150, 180, 0.10)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const y = (h / 4) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  if (data.length < 2) {
    $('chartNow').textContent = '-- ms';
    return;
  }

  const yOf = (v) => h - 8 - (v / max) * (h - 18);

  // 面积
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(107, 208, 106, 0.28)');
  grad.addColorStop(1, 'rgba(107, 208, 106, 0.00)');
  ctx.beginPath();
  ctx.moveTo(padX, yOf(data[0]));
  data.forEach((v, i) => ctx.lineTo(padX + i * stepX, yOf(v)));
  ctx.lineTo(padX + (data.length - 1) * stepX, h);
  ctx.lineTo(padX, h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // 折线
  ctx.beginPath();
  data.forEach((v, i) => {
    const x = padX + i * stepX;
    const y = yOf(v);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#6bd06a';
  ctx.lineWidth = 1.6;
  ctx.stroke();

  const last = data[data.length - 1];
  ctx.fillStyle = '#8bff8b';
  ctx.beginPath();
  ctx.arc(padX + (data.length - 1) * stepX, yOf(last), 3, 0, Math.PI * 2);
  ctx.fill();
  $('chartNow').textContent = `${Math.round(last)} ms`;
}

/* ---------------- 操作 ---------------- */

function switchMode(mode) {
  state.mode = mode;
  document.querySelectorAll('.seg').forEach((el) => el.classList.toggle('active', el.dataset.mode === mode));
  $('pane-host').classList.toggle('hidden', mode !== 'host');
  $('pane-join').classList.toggle('hidden', mode !== 'join');
}

function currentEnable() {
  return {
    java: $('swJava').classList.contains('on'),
    bedrock: $('swBedrock').classList.contains('on')
  };
}

/* 开房前预检：先在游戏里确认已「对局域网开放」，再开房 */
function doHost() {
  if (state.preflighting) return;
  const enable = currentEnable();
  if (!enable.java && !enable.bedrock) return toast('至少开启一个版本', 'err');
  state.pendingHost = {
    javaPort: Number($('hostJavaPort').value) || 25565,
    bedrockPort: Number($('hostBedrockPort').value) || 19132,
    enable,
    motd: $('motd').value.trim()
  };
  LS.set('motd', state.pendingHost.motd);
  sendPreflight();
}

function sendPreflight() {
  const p = state.pendingHost;
  if (!p) return;
  state.preflighting = true;
  $('btnHost').disabled = true;
  $('btnHost').querySelector('span').textContent = '正在检查游戏…';
  setNote('checking', '正在确认游戏是否已「对局域网开放」…');
  send({ t: 'preflight', javaPort: p.javaPort, bedrockPort: p.bedrockPort, enable: p.enable });
}

function resetHostButton() {
  const btn = $('btnHost');
  btn.disabled = false;
  const span = btn.querySelector('span');
  if (span) span.textContent = '创建房间';
}

function onPreflight(data) {
  state.preflighting = false;
  resetHostButton();
  const p = state.pendingHost;
  if (!p) return;
  if (!data) {
    setNote('err', '检测超时，请确认游戏已开放后重试');
    return toast('检测超时，请重试', 'err');
  }

  // Java 版「对局域网开放」常用随机端口 → 自动纠正
  if (data.suggestion && data.suggestion.java) {
    $('hostJavaPort').value = String(data.suggestion.java);
    p.javaPort = data.suggestion.java;
  }
  if (data.suggestion && data.suggestion.bedrock) {
    $('hostBedrockPort').value = String(data.suggestion.bedrock);
    p.bedrockPort = data.suggestion.bedrock;
  }

  renderNote(data);
  if (data.ready) {
    const desc = (data.found || [])
      .map((f) => `${f.edition === 'bedrock' ? '基岩版' : 'Java 版'} ${f.port}`)
      .join('、');
    if (data.partial) {
      const miss = (data.lacking || []).map(editionText).join('、');
      toast(`已开放 ${desc}；${miss} 未检测到，这类玩家会连不上`, 'warn');
      setNote('warn', `已检测到 ${desc}；${miss} 未开放，只有对应版本玩家能进`);
    } else {
      toast(`已确认世界开放（${desc}），正在开房…`, 'ok');
    }
    actuallyHost();
    return;
  }
  showPreflightModal(data);
}

function actuallyHost() {
  const p = state.pendingHost;
  if (!p) return;
  const motd = $('motd').value.trim();
  LS.set('motd', motd);
  send({
    t: 'host',
    javaPort: Number($('hostJavaPort').value) || p.javaPort,
    bedrockPort: Number($('hostBedrockPort').value) || p.bedrockPort,
    enable: p.enable,
    motd
  });
  state.pendingHost = null;
}

function editionText(k) {
  return k === 'bedrock' ? '基岩版' : 'Java 版';
}

function renderNote(data) {
  if (!data.ready) {
    setNote('err', data.hint || '没有检测到已开放的世界');
    return;
  }
  const parts = (data.found || []).map((f) => {
    const info = f.info || {};
    const extra = [info.version, info.motd || info.levelName].filter(Boolean).join(' · ');
    return `${editionText(f.edition)} 127.0.0.1:${f.port}${extra ? '（' + extra + '）' : ''}`;
  });
  setNote('ok', `已检测到：${parts.join('；')}`);
}

function setNote(kind, text) {
  const el = $('preflightNote');
  el.className = `preflight-note show ${kind}`;
  el.textContent = text;
}

function showPreflightModal(data) {
  const body = $('preflightBody');
  const rows = [];
  const enabled = Object.keys(data.editions || {});
  for (const k of enabled) {
    const e = data.editions[k];
    if (!e.enabled) continue;
    if (e.ok) {
      const info = e.info || {};
      const extra = [info.version, info.motd || info.levelName].filter(Boolean).join(' · ');
      rows.push(`<div class="row"><i class="dot ok"></i><span>${editionText(k)} 已开放：<b>127.0.0.1:${e.port}</b>${extra ? ' ' + esc(extra) : ''}</span></div>`);
    } else {
      rows.push(`<div class="row"><i class="dot bad"></i><span>${editionText(k)}：<b>127.0.0.1:${e.port}</b> 没有 Minecraft 服务在响应</span></div>`);
    }
  }
  const lacking = (data.lacking || []).map(editionText).join('、');
  $('preflightTitle').textContent = `${lacking} 没有开放，无法正常联机`;
  body.innerHTML =
    rows.join('') +
    `<div class="tip">请在游戏里点「对局域网开放」：<br>` +
    `· Java 版：按 <code>Esc</code> → 菜单底部「对局域网开放」，聊天栏会显示 <code>Local game hosted on port 端口</code><br>` +
    `· 基岩版：设置 → 游戏 → 打开「对局域网开放」（默认 19132）<br>` +
    `开放后本工具会自动识别随机端口；如果确认已开放，也可以点「重新检测」。</div>`;

  $('preflightMask').classList.remove('hidden');
  requestAnimationFrame(() => $('preflightMask').classList.add('show'));
}

function closePreflightModal() {
  const mask = $('preflightMask');
  mask.classList.remove('show');
  setTimeout(() => mask.classList.add('hidden'), 180);
}

async function doJoin() {
  const code = $('joinCode').value.trim().toUpperCase();
  if (code.length !== 6) return toast('请输入 6 位房间码', 'err');
  send({
    t: 'join',
    code,
    javaPort: Number($('joinJavaPort').value) || 25565,
    bedrockPort: Number($('joinBedrockPort').value) || 19132
  });
}

function renderScan(list) {
  const box = $('scanResult');
  if (!list.length) {
    box.innerHTML = '<div class="empty-players">没有识别到 MC 服务器，请先在游戏里「对局域网开放」</div>';
    return;
  }
  box.innerHTML = list
    .map(
      (s) => `<div class="target" data-port="${s.port}" data-edition="${s.edition}">
        <div class="t-left">
          <b>127.0.0.1:${s.port}</b>
          <small>${esc(s.motd || s.levelName || '未命名服务器')} ${s.version ? '· ' + esc(s.version) : ''} ${s.max ? '· ' + s.online + '/' + s.max : ''}</small>
        </div>
        <span class="tag ${s.edition === 'bedrock' ? 'bedrock' : ''}">${s.edition === 'bedrock' ? '基岩' : 'Java'}</span>
      </div>`
    )
    .join('');
  box.querySelectorAll('.target').forEach((el) => {
    el.onclick = () => {
      const port = el.getAttribute('data-port');
      const edition = el.getAttribute('data-edition');
      if (edition === 'bedrock') $('hostBedrockPort').value = port;
      else $('hostJavaPort').value = port;
      toast(`已填入端口 ${port}`, 'ok');
    };
  });
}

function toast(msg, level = 'info') {
  const wrap = $('toastWrap');
  const el = document.createElement('div');
  el.className = `toast ${level}`;
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = '0.2s';
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制：' + text, 'ok');
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制：' + text, 'ok');
  }
}

/* ---------------- 工具 ---------------- */

function esc(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

function fmtTime(sec) {
  const s = sec || 0;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

/* ---------------- 绑定 ---------------- */

function bind() {
  document.querySelectorAll('.seg').forEach((el) => {
    el.onclick = () => switchMode(el.dataset.mode);
  });

  $('btnHost').onclick = doHost;
  $('btnPreflightRetry').onclick = () => {
    closePreflightModal();
    sendPreflight();
  };
  $('btnPreflightStill').onclick = () => {
    closePreflightModal();
    toast('已跳过检测，若朋友连不上请检查游戏是否开放', 'warn');
    if (state.pendingHost) {
      setNote('warn', '已跳过检测，房间创建后仍可能需要你在游戏里开放世界');
      actuallyHost();
    }
  };
  $('btnPreflightClose').onclick = () => {
    closePreflightModal();
    state.pendingHost = null;
    setNote('err', '已取消创建：请先在游戏里「对局域网开放」');
  };
  $('btnJoin').onclick = doJoin;
  $('joinCode').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });
  $('joinCode').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doJoin();
  });

  $('swJava').onclick = () => $('swJava').classList.toggle('on');
  $('swBedrock').onclick = () => $('swBedrock').classList.toggle('on');

  $('btnScanJava').onclick = () => scan();
  $('btnScanBedrock').onclick = () => scan();

  $('btnLeave').onclick = () => send({ t: 'leave' });
  $('btnCopyCode').onclick = () => copy($('roomCode').textContent);
  $('btnClearLog').onclick = () => {
    $('logList').innerHTML = '';
    lastLogLen = -1;
  };

  $('btnSettings').onclick = openDrawer;
  $('btnCloseDrawer').onclick = closeDrawer;
  $('drawerMask').onclick = closeDrawer;
  $('btnSaveSettings').onclick = () => {
    const signal = $('signalUrl').value.trim();
    const name = $('nickname').value.trim();
    LS.set('signal', signal);
    LS.set('nick', name);
    send({ t: 'config', signal, name });
    toast('设置已保存，重新开房后生效', 'ok');
    closeDrawer();
  };

  window.addEventListener('resize', () => drawChart());
  setInterval(drawChart, 1000);
}

function scan() {
  if (state.scanning) return;
  send({ t: 'scan' });
}

function openDrawer() {
  $('drawer').classList.add('show');
  $('drawerMask').classList.remove('hidden');
  requestAnimationFrame(() => $('drawerMask').classList.add('show'));
}

function closeDrawer() {
  $('drawer').classList.remove('show');
  $('drawerMask').classList.remove('show');
  setTimeout(() => $('drawerMask').classList.add('hidden'), 200);
}

bind();
connect();
