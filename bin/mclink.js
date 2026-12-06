#!/usr/bin/env node
'use strict';

/**
 * 纯 Node 启动（不装 Electron 也能用）：
 *   node bin/mclink.js
 * 会自动打开系统浏览器访问本地界面。
 */

const { spawn } = require('child_process');
const ControlServer = require('../src/server/control-server');
const cfg = require('../src/core/config');

async function openBrowser(url) {
  if (process.env.MCLINK_NO_OPEN === '1') return;
  const cmd =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref();
  } catch (_) {
    /* 打不开就算了，用户手动访问 */
  }
}

(async () => {
  const server = new ControlServer({ port: cfg.CONTROL_PORT });
  const port = await server.start();
  const url = `http://127.0.0.1:${port}`;
  console.log('');
  console.log('  Travel 联机盒子已启动');
  console.log(`  界面地址：${url}`);
  console.log('  关闭窗口后按 Ctrl+C 退出');
  console.log('');
  await openBrowser(url);

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})();
