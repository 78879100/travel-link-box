(function () {
  'use strict';

  var el = function (id) { return document.getElementById(id); };
  var bridge = window.MCLink || null;
  var meta = null;
  try { meta = bridge && bridge.meta ? JSON.parse(bridge.meta()) : null; } catch (e) { meta = null; }

  var S = {
    mode: 'idle', status: 'idle', error: '', code: '',
    self: { name: '玩家' }, host: null, guest: { java: 25565, bedrock: 19132 },
    peers: [], net: { up: 0, down: 0, rtt: 0, elapsed: 0 }, enable: { java: true, bedrock: true }, logs: []
  };
  var rttHistory = [];
  var lastError = '';
  var cfg = { nick: '', signal: '' };

  try {
    cfg.nick = localStorage.getItem('mclink.nick') || '';
    cfg.signal = localStorage.getItem('mclink.signal') || '';
  } catch (e) {}

  function invoke(name) {
    if (!bridge || typeof bridge[name] !== 'function') return false;
    try {
      bridge[name].apply(bridge, Array.prototype.slice.call(arguments, 1));
      return true;
    } catch (e) {
      console.warn('bridge error', name, e);
      return false;
    }
  }

  /* ---------------- 原生回调 ---------------- */

  window.MCLinkNative = {
    onState: function (raw) {
      try {
        var next = JSON.parse(raw);
        var prevMode = S.mode;
        S = next;
        if (S.error && S.error !== lastError) {
          lastError = S.error;
          toast(S.error);
        }
        if (!S.error) lastError = '';
        if (S.net && S.net.rtt > 0) {
          rttHistory.push(S.net.rtt);
          if (rttHistory.length > 60) rttHistory.shift();
        }
        render(prevMode);
      } catch (e) { console.warn(e); }
    },
    onLog: function (line) {
      var box = el('logList');
      if (!box) return;
      var div = document.createElement('div');
      div.textContent = line;
      box.appendChild(div);
      while (box.children.length > 90) box.removeChild(box.firstChild);
      box.scrollTop = box.scrollHeight;
    }
  };

  /* ---------------- 渲染 ---------------- */

  function fmtBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function badge(text, cls) {
    var b = el('badge');
    b.className = 'badge' + (cls ? ' ' + cls : '');
    b.querySelector('span').textContent = text;
  }

  function toast(msg) {
    var t = el('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove('show'); }, 2400);
  }

  function render(prevMode) {
    var busy = S.mode === 'host' || S.mode === 'guest';
    var online = S.status === 'online';

    el('viewSetup').classList.toggle('hide', busy);
    el('viewRoom').classList.toggle('hide', !busy);

    if (!busy) {
      badge(S.status === 'error' ? '连接失败' : '未启动', S.status === 'error' ? 'err' : '');
      return;
    }

    badge(online ? (S.mode === 'host' ? '房间已开' : '已进房') : '连接中…', online ? 'ok' : '');
    el('roomCode').textContent = S.code || '------';

    if (S.mode === 'host') {
      el('roomSub').textContent = online
        ? '把房间码发给朋友，让他们在「加入房间」填这个码'
        : '正在创建房间…';
    } else {
      el('roomSub').textContent = online
        ? '连上了，按下面的地址进服：' + (S.host && S.host.motd ? '「' + S.host.motd + '」' : '')
        : '正在连接房主…';
    }

    /* 地址卡 */
    var rows = [];
    if (S.mode === 'guest') {
      if (S.enable.java !== false) rows.push(['Java 版', '127.0.0.1', S.guest.java || 25565]);
      if (S.enable.bedrock !== false) rows.push(['基岩版', '127.0.0.1', S.guest.bedrock || 19132]);
    } else {
      if (S.enable.java !== false) rows.push(['本机 Java', '127.0.0.1', (S.host && S.host.javaPort) || 25565]);
      if (S.enable.bedrock !== false) rows.push(['本机基岩', '127.0.0.1', (S.host && S.host.bedrockPort) || 19132]);
    }
    var list = el('addrList');
    list.innerHTML = '';
    rows.forEach(function (r) {
      var d = document.createElement('div');
      d.className = 'addr-row';
      d.innerHTML = '<span class="k">' + r[0] + '</span><span class="v">' + r[1] + ':<i>' + r[2] + '</i></span>';
      list.appendChild(d);
    });
    if (!rows.length) {
      list.innerHTML = '<div class="addr-row"><span class="k">等待房主信息…</span></div>';
    }

    /* 指标 */
    var rtt = S.net.rtt || 0;
    el('rtt').textContent = rtt > 0 ? Math.round(rtt) : '--';
    el('up').textContent = fmtBytes(S.net.up);
    el('down').textContent = fmtBytes(S.net.down);
    el('elapsed').textContent = fmtTime(S.net.elapsed);
    var modeTxt = '--';
    if (S.peers.length) {
      var m = S.peers[0].mode;
      modeTxt = m === 'p2p' ? 'P2P 直连' : m === 'relay' ? '服务器中继' : '连接中';
    }
    el('mode').textContent = modeTxt;

    drawSpark();

    /* 玩家列表 */
    var plist = el('plist');
    plist.innerHTML = '';
    el('pcount').textContent = S.peers.length + ' / 8';
    if (!S.peers.length) {
      plist.innerHTML = '<div class="prow"><div class="pavatar">…</div><div class="pmeta"><div class="pname">等待玩家加入</div><div class="psub">把房间码发给朋友</div></div></div>';
    }
    S.peers.forEach(function (p) {
      var row = document.createElement('div');
      row.className = 'prow';
      var initial = (p.name || '?').slice(0, 1).toUpperCase();
      var kind = p.mode === 'p2p' ? '直连' : p.mode === 'relay' ? '中继' : '连接中';
      var rtt = p.rtt > 0 ? Math.round(p.rtt) + ' ms' : '--';
      row.innerHTML =
        '<div class="pavatar">' + initial + '</div>' +
        '<div class="pmeta"><div class="pname">' + (p.name || '玩家') + '</div>' +
        '<div class="psub">' + fmtBytes(p.up) + ' ↑ · ' + fmtBytes(p.down) + ' ↓</div></div>' +
        '<span class="pills ' + (p.mode === 'p2p' ? 'p2p' : '') + '">' + kind + ' · ' + rtt + '</span>';
      plist.appendChild(row);
    });

    /* 日志同步 */
    if (S.logs && S.logs.length) {
      var box = el('logList');
      if (box.children.length !== S.logs.length) {
        box.innerHTML = '';
        S.logs.forEach(function (l) {
          var d = document.createElement('div');
          d.textContent = l;
          box.appendChild(d);
        });
        box.scrollTop = box.scrollHeight;
      }
    }
  }

  function drawSpark() {
    var c = el('spark');
    if (!c) return;
    var dpr = window.devicePixelRatio || 1;
    var w = c.clientWidth || 320;
    var h = 60;
    if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
    var ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (rttHistory.length < 2) return;
    var max = Math.max.apply(null, rttHistory) || 1;
    max = Math.max(max, 20);

    ctx.strokeStyle = 'rgba(73,197,121,.85)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    rttHistory.forEach(function (v, i) {
      var x = (i / (rttHistory.length - 1)) * (w - 4) + 2;
      var y = h - 4 - (v / max) * (h - 10);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.stroke();

    ctx.fillStyle = 'rgba(140,240,174,.12)';
    ctx.lineTo(w - 2, h);
    ctx.lineTo(2, h);
    ctx.closePath();
    ctx.fill();
  }

  /* ---------------- 交互 ---------------- */

  function setSeg(mode) {
    Array.prototype.forEach.call(el('seg').children, function (b) {
      b.classList.toggle('on', b.dataset.m === mode);
    });
    el('paneHost').classList.toggle('hide', mode !== 'host');
    el('paneJoin').classList.toggle('hide', mode !== 'join');
  }

  el('seg').addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (b) setSeg(b.dataset.m);
  });

  var toggles = { java: true, bedrock: true };
  ['Java', 'Bedrock'].forEach(function (k) {
    el('chip' + k).addEventListener('click', function () {
      var key = k.toLowerCase() === 'java' ? 'java' : 'bedrock';
      toggles[key] = !toggles[key];
      this.classList.toggle('on', toggles[key]);
    });
  });

  function needSignal() {
    if (cfg.signal) return true;
    openSheet();
    toast('先填写信令服务器地址');
    return false;
  }

  /* 开房前先检查本机游戏是否「对局域网开放」 */
  var pendingHost = null;

  function actuallyHost() {
    var p = pendingHost;
    if (!p) return;
    pendingHost = null;
    if (!invoke('host', p.java, p.bedrock, p.javaOn, p.bedrockOn, p.motd)) {
      toast('当前环境不支持联机内核');
    }
  }

  function checkHost() {
    var p = pendingHost;
    if (!p) return;
    el('btnHost').disabled = true;
    el('btnHost').querySelector('span').textContent = '正在检查游戏…';
    toast('正在确认游戏是否已「对局域网开放」…');
    var ok = invoke('preflight', p.java, p.bedrock, p.javaOn, p.bedrockOn);
    if (!ok) {
      // 预览环境没有原生内核，直接放行
      el('btnHost').disabled = false;
      el('btnHost').querySelector('span').textContent = '创建房间';
      actuallyHost();
    }
  }

  function resetHostBtn() {
    var b = el('btnHost');
    b.disabled = false;
    var sp = b.querySelector('span');
    if (sp) sp.textContent = '创建房间';
  }

  window.MCLinkNative.onPreflight = function (raw) {
    resetHostBtn();
    if (!pendingHost) return;
    var data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!data) {
      toast('检测超时，请确认游戏已开放后重试');
      return;
    }
    if (data.ready) {
      var names = (data.found || []).map(function (f) {
        return (f.edition === 'bedrock' ? '基岩版' : 'Java 版') + ' ' + f.port;
      }).join('、');
      var miss = (data.lacking || []).map(editionName).join('、');
      toast('已确认世界开放（' + names + '）' + (miss ? '；' + miss + ' 未检测到，这类玩家会连不上' : '') + '，正在开房…');
      actuallyHost();
      return;
    }
    showPreflight(data);
  };

  function editionName(k) { return k === 'bedrock' ? '基岩版' : 'Java 版'; }

  function showPreflight(data) {
    var rows = '';
    var eds = data.editions || {};
    Object.keys(eds).forEach(function (k) {
      var e = eds[k];
      if (!e.enabled) return;
      if (e.ok) {
        var info = e.info || {};
        var extra = [info.version, info.motd || info.levelName].filter(Boolean).join(' · ');
        rows += '<div class="row"><i class="dot ok"></i><span>' + editionName(k) + ' 已开放：<b>127.0.0.1:' + e.port + '</b>' + (extra ? ' ' + extra : '') + '</span></div>';
      } else {
        rows += '<div class="row"><i class="dot bad"></i><span>' + editionName(k) + '：<b>127.0.0.1:' + e.port + '</b> 没有 Minecraft 服务在响应</span></div>';
      }
    });
    var lacking = (data.lacking || []).map(editionName).join('、');
    el('pfTitle').textContent = lacking + ' 没有开放，无法正常联机';
    el('pfBody').innerHTML = rows +
      '<div class="tip">请先在游戏里打开「对局域网开放」：<br>' +
      '· 基岩版：设置 → 游戏 → 对局域网开放（默认 19132）<br>' +
      '· Java 版：Esc 菜单 → 对局域网开放，记下聊天栏显示的端口<br>' +
      '开放后回到本 App 点「重新检测」。</div>';
    el('pfMask').classList.remove('hide');
    setTimeout(function () { el('pfMask').classList.add('show'); }, 10);
  }

  function hidePreflight() {
    el('pfMask').classList.remove('show');
    setTimeout(function () { el('pfMask').classList.add('hide'); }, 180);
  }

  el('btnHost').addEventListener('click', function () {
    if (!needSignal()) return;
    var java = parseInt(el('hostJava').value, 10) || 25565;
    var bedrock = parseInt(el('hostBedrock').value, 10) || 19132;
    pendingHost = {
      java: java, bedrock: bedrock,
      javaOn: toggles.java, bedrockOn: toggles.bedrock,
      motd: el('motd').value.trim()
    };
    checkHost();
  });

  el('pfRetry').addEventListener('click', function () {
    hidePreflight();
    checkHost();
  });
  el('pfStill').addEventListener('click', function () {
    hidePreflight();
    toast('已跳过检测，若朋友连不上请检查游戏是否已开放');
    actuallyHost();
  });
  el('pfMask').addEventListener('click', function (e) {
    if (e.target !== el('pfMask')) return;
    hidePreflight();
    pendingHost = null;
    toast('已取消创建，请先在游戏里开放世界');
  });

  el('btnJoin').addEventListener('click', function () {
    if (!needSignal()) return;
    var code = (el('joinCode').value || '').trim().toUpperCase();
    if (code.length < 4) return toast('请输入正确的房间码');
    var java = parseInt(el('joinJava').value, 10) || 25565;
    var bedrock = parseInt(el('joinBedrock').value, 10) || 19132;
    invoke('join', code, java, bedrock);
  });

  el('btnLeave').addEventListener('click', function () { invoke('leave'); });

  el('btnCopy').addEventListener('click', function () {
    var text = S.code || '';
    if (!text) return;
    var done = function () { toast('房间码已复制：' + text); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallbackCopy);
    } else fallbackCopy();
    function fallbackCopy() {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动记下 ' + text); }
      document.body.removeChild(ta);
    }
  });

  el('btnClear').addEventListener('click', function () { el('logList').innerHTML = ''; });

  function openSheet() {
    el('mask').classList.remove('hide');
    el('sheet').classList.remove('hide');
    el('nick').value = cfg.nick;
    el('signal').value = cfg.signal;
    el('ver').textContent = (meta ? 'v' + meta.version + ' · ' + meta.abi : 'v1.0.0');
  }

  function closeSheet() {
    el('mask').classList.add('hide');
    el('sheet').classList.add('hide');
  }

  el('btnSettings').addEventListener('click', openSheet);
  el('mask').addEventListener('click', closeSheet);

  el('btnSave').addEventListener('click', function () {
    cfg.nick = (el('nick').value || '').trim();
    cfg.signal = (el('signal').value || '').trim();
    try {
      localStorage.setItem('mclink.nick', cfg.nick);
      localStorage.setItem('mclink.signal', cfg.signal);
    } catch (e) {}
    invoke('configure', cfg.signal, cfg.nick);
    closeSheet();
    toast('设置已保存');
  });

  /* 首屏 */
  (function boot() {
    if (cfg.signal) invoke('configure', cfg.signal, cfg.nick);
    render('idle');
    if (!bridge) {
      badge('浏览器预览', '');
      toast('这是预览模式，联机功能需要 App');
    }
  })();
})();
