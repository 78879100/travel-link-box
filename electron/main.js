'use strict';

const { app, BrowserWindow, shell } = require('electron');
const path = require('path');
const ControlServer = require('../src/server/control-server');
const cfg = require('../src/core/config');

let mainWindow = null;
let server = null;

/**
 * 内置信令服务：启动即监听，保证「本机 / 同一局域网」开箱即用。
 * 跨网联机请在设置里改成自己的公网服务器（见 README 的部署章节）。
 */
function startBuiltinSignal() {
  try {
    require('../src/server/signal-server');
    console.log(`内置信令服务已启动：ws://0.0.0.0:${cfg.SIGNAL_PORT}`);
  } catch (err) {
    console.warn('内置信令服务启动失败（端口占用？）', err.message);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

async function createWindow() {
  startBuiltinSignal();
  server = new ControlServer({ port: cfg.CONTROL_PORT });
  const port = await server.start();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 1080,
    minHeight: 700,
    title: cfg.APP_NAME,
    backgroundColor: '#070b10',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.loadURL(`http://127.0.0.1:${port}`);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(createWindow).catch((err) => {
  console.error('启动失败', err);
  app.quit();
});

app.on('window-all-closed', async () => {
  if (server) await server.stop();
  app.quit();
});

app.on('before-quit', async () => {
  if (server) await server.stop();
});
