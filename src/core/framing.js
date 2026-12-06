'use strict';

/**
 * 隧道帧格式（紧凑二进制，9 字节头）
 *   0      : type   (u8)
 *   1..4   : streamId (u32 BE)
 *   5..8   : length  (u32 BE)
 *   9..    : payload
 *
 * 头部只有 9 字节，8KB 负载时开销约 0.1%，比 JSON 省 20 倍以上，
 * 也避免了序列化带来的额外延迟。
 */

const T = {
  DATA: 1,
  OPEN: 2,
  CLOSE: 3,
  UDP: 4,
  PING: 5,
  PONG: 6,
  INFO: 7
};

const HEADER = 9;

function encode(type, id, payload) {
  const len = payload ? payload.length : 0;
  const buf = Buffer.allocUnsafe(HEADER + len);
  buf.writeUInt8(type, 0);
  buf.writeUInt32BE(id >>> 0, 1);
  buf.writeUInt32BE(len, 5);
  if (len) payload.copy(buf, HEADER);
  return buf;
}

function infoFrame(obj) {
  return encode(T.INFO, 0, Buffer.from(JSON.stringify(obj), 'utf8'));
}

/** 一个消息就是完整一帧（SCTP / WebSocket 都保留消息边界），直接解析即可 */
function parseFrame(buf) {
  if (!buf || buf.length < HEADER) return null;
  const type = buf[0];
  const id = buf.readUInt32BE(1);
  const len = buf.readUInt32BE(5);
  if (buf.length < HEADER + len) return null;
  return { type, id, payload: buf.subarray(HEADER, HEADER + len) };
}

class Decoder {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    let off = 0;
    const total = this.buf.length;
    while (total - off >= HEADER) {
      const type = this.buf[off];
      const id = this.buf.readUInt32BE(off + 1);
      const len = this.buf.readUInt32BE(off + 5);
      if (len > 16 * 1024 * 1024) {
        // 数据异常，直接丢弃缓存，等对方重连
        this.buf = Buffer.alloc(0);
        return;
      }
      if (total - off < HEADER + len) break;
      const payload = this.buf.subarray(off + HEADER, off + HEADER + len);
      off += HEADER + len;
      this.onFrame(type, id, payload);
    }
    this.buf = off ? this.buf.subarray(off) : this.buf;
  }

  reset() {
    this.buf = Buffer.alloc(0);
  }
}

module.exports = { T, HEADER, encode, infoFrame, Decoder, parseFrame };
