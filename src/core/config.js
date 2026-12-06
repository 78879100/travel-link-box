'use strict';

const VERSION = '1.0.2';

module.exports = {
  APP_NAME: 'Travel 联机盒子',
  VERSION,

  // 本地控制台（图形界面）端口
  CONTROL_PORT: 65321,
  // 内置/独立信令服务端口
  SIGNAL_PORT: 65300,

  // 默认信令服务地址，可在界面里改成自己的公网服务器
  DEFAULT_SIGNAL: 'ws://127.0.0.1:65300',

  // P2P 打洞用的 STUN 服务器（只用于探测公网地址，不中转数据）
  STUN: [
    'stun:stun.l.google.com:19302',
    'stun:stun1.l.google.com:19302',
    'stun:stun.miwifi.com:3478',
    'stun:stun.nextcloud.com:443'
  ],

  JAVA_PORT: 25565,
  BEDROCK_PORT: 19132,
  GUEST_JAVA_PORT: 25565,
  GUEST_BEDROCK_PORT: 19132,

  // 单帧最大负载：越小越跟手（延迟低），越大吞吐越高。8KB 在两者之间折中
  CHUNK: 8192,
  MAX_FRAME: 1024 * 1024,

  // 背压水位
  HIGH_WATER: 1024 * 1024,
  LOW_WATER: 256 * 1024,

  // P2P 打洞超时，超过则走中继兜底
  P2P_TIMEOUT: 9000,
  // 中继保活/测速间隔
  KEEPALIVE: 2000,
  // 单个房间最多几名玩家
  MAX_PEERS: 8
};
