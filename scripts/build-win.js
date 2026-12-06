'use strict';

/**
 * Windows 交叉打包脚本（在 Linux / macOS 上运行时自动处理原生模块）。
 *
 * 背景：node-datachannel 是原生模块，npm install 只会装当前平台的二进制。
 * 在 Linux 上直接 electron-builder --win，打出来的包里是 ELF 的 .node，
 * Windows 一启动就报 "A JavaScript error occurred in the main process"。
 *
 * 本脚本会：
 *   1. 下载 Windows x64 的 N-API 预编译（N-API 跨版本通用，不受 Electron ABI 影响）
 *   2. 临时替换 node_modules 里的 .node
 *   3. 跑 electron-builder
 *   4. 无论成功失败都还原 Linux 二进制
 *   5. 校验产物里的 .node 确实是 PE 文件
 */

const { execFileSync, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const VERSION = require('../node_modules/node-datachannel/package.json').version;
const REL = 'node-datachannel-v' + VERSION + '-napi-v8-win32-x64.tar.gz';
const URL = `https://github.com/murat-dogan/node-datachannel/releases/download/v${VERSION}/${REL}`;

const NATIVE_DIR = path.join(ROOT, 'node_modules/node-datachannel/build/Release');
const NATIVE = path.join(NATIVE_DIR, 'node_datachannel.node');
const CACHE = path.join(ROOT, 'build/.cache-win-rtc');

function log(msg) {
  console.log(`[build-win] ${msg}`);
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    https
      .get(url, { headers: { 'User-Agent': 'mclink-build' } }, (res) => {
        if (res.statusCode !== 200 && res.statusCode !== 302) {
          file.destroy();
          return reject(new Error(`下载失败 HTTP ${res.statusCode}: ${url}`));
        }
        if (res.statusCode === 302 && res.headers.location) {
          file.destroy();
          return download(res.headers.location, dest).then(resolve, reject);
        }
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
      })
      .on('error', reject);
  });
}

function isPE(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(64);
  fs.readSync(fd, buf, 0, 64, 0);
  fs.closeSync(fd);
  if (buf.readUInt16LE(0) !== 0x5a4d) return false; // "MZ"
  const peOff = buf.readUInt32LE(0x3c);
  const b2 = Buffer.alloc(6);
  const fd2 = fs.openSync(file, 'r');
  fs.readSync(fd2, b2, 0, 6, peOff);
  fs.closeSync(fd2);
  return b2.readUInt32LE(0) === 0x00004550; // "PE\0\0"
}

async function getWinBinary() {
  fs.mkdirSync(CACHE, { recursive: true });
  const tar = path.join(CACHE, REL);
  const out = path.join(CACHE, 'build/Release/node_datachannel.node');
  if (!fs.existsSync(out)) {
    if (!fs.existsSync(tar)) {
      log(`下载 Windows 预编译：${REL}`);
      await download(URL, tar);
    }
    log('解压预编译');
    execFileSync('tar', ['xzf', tar, '-C', CACHE], { stdio: 'inherit' });
  }
  if (!fs.existsSync(out)) throw new Error('预编译解压后未找到 node_datachannel.node');
  return out;
}

function verifyPackage() {
  const packed = path.join(
    ROOT,
    'dist/win-unpacked/resources/app.asar.unpacked/node_modules/node-datachannel/build/Release/node_datachannel.node'
  );
  if (!fs.existsSync(packed)) {
    throw new Error('产物里找不到外置的 node_datachannel.node（asarUnpack 失效？）');
  }
  if (!isPE(packed)) throw new Error('产物里的 node_datachannel.node 不是 Windows PE 文件，运行会崩溃');
  log(`校验通过：产物内为 Windows x64 二进制（${(fs.statSync(packed).size / 1048576).toFixed(1)} MB）`);
}

(async () => {
  const args = process.argv.slice(2);

  if (process.platform === 'win32') {
    log('当前就是 Windows，直接打包');
    execSync(`npx electron-builder --win --x64 ${args.join(' ')}`, { stdio: 'inherit', cwd: ROOT });
    verifyPackage();
    return;
  }

  const winBin = await getWinBinary();
  const backup = path.join(os.tmpdir(), `node_datachannel-linux-${process.pid}.node`);
  const hadOriginal = fs.existsSync(NATIVE);
  if (hadOriginal) fs.copyFileSync(NATIVE, backup);

  log('临时替换为 Windows 二进制');
  fs.copyFileSync(winBin, NATIVE);

  try {
    execSync(`npx electron-builder --win --x64 ${args.join(' ')}`, { stdio: 'inherit', cwd: ROOT });
    verifyPackage();
  } finally {
    if (hadOriginal) {
      fs.copyFileSync(backup, NATIVE);
      fs.unlinkSync(backup);
      log('已还原本机二进制');
    }
  }
})().catch((err) => {
  console.error(`[build-win] 失败：${err.message}`);
  process.exit(1);
});
