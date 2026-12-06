'use strict';

/**
 * 还原仓库里的二进制资源（图标、Gradle wrapper、Android 启动图）。
 *
 * 这些文件本身是二进制，为了能通过纯文本方式分发，仓库里以 base64 形式
 * 存放在 assets/base64/ 下。构建前跑一次本脚本即可把它们写回原位置。
 *
 *   node scripts/restore-assets.js          # 还原缺失的文件
 *   node scripts/restore-assets.js --force  # 覆盖已存在的文件
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'assets', 'base64');
const force = process.argv.includes('--force');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.b64')) out.push(full);
  }
  return out;
}

function main() {
  if (!fs.existsSync(SRC)) {
    console.log('[assets] 没有 assets/base64 目录，跳过');
    return;
  }
  const files = walk(SRC);
  let restored = 0;
  let skipped = 0;
  for (const file of files) {
    // assets/base64/build/icon.ico.b64 -> build/icon.ico
    const rel = path.relative(SRC, file).replace(/\.b64$/, '');
    const target = path.join(ROOT, rel);
    if (fs.existsSync(target) && !force) {
      skipped += 1;
      continue;
    }
    const raw = fs.readFileSync(file, 'utf8').replace(/\s+/g, '');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, Buffer.from(raw, 'base64'));
    console.log(`[assets] 还原 ${rel}`);
    restored += 1;
  }
  console.log(`[assets] 完成：还原 ${restored} 个，跳过 ${skipped} 个已存在文件`);
}

main();
