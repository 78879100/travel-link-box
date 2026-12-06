# Travel 联机盒子（Travel Link Box）

我的世界 **Java 版 / 基岩版** 点对点联机工具。两台设备各拿到一个 `127.0.0.1` 本地入口，游戏数据在两端之间直连传输，**0 跳中转**；只有 P2P 打洞失败时才自动降级到中继，保证一定连得上。

- 桌面端：Electron（Windows 安装版 / 便携版，也支持 macOS、Linux）
- 移动端：Kotlin + WebView + WebRTC（Android 8.0+）
- 内核：Node.js + WebRTC DataChannel，纯 JS 实现房间、隧道、探测，不依赖任何游戏服务端

## 它解决什么问题

原版游戏「对局域网开放」只在同一 WiFi 下有效。想和朋友远程联机，传统做法是路由器端口映射、内网穿透，或者开一台云服务器做代理——前者要公网 IP，后者游戏数据绕远路。

Travel 联机盒子只用一个轻量信令服务器交换双方网络信息（不到 1KB 的控制报文），随后两端直接建立 WebRTC 通道，游戏数据走最短路径。信令服务器不接触、也无法解密游戏流量。

## 功能

- **双版本同时联机**：Java 版走 TCP，基岩版走 UDP，一次开房可同时开两条通道
- **6 位房间码**：房主点「创建房间」拿到形如 `ABC123` 的码，朋友填入即可加入
- **打洞超时自动兜底**：9 秒内没打通就切中继，不会卡死
- **开房前预检**：自动探测本机是否真的「对局域网开放」，并读出游戏版本、MOTD、在线人数；没开放会直接告诉你怎么开，而不是等朋友连不上再排查
- **端口自动识别**：扫描常见端口，找出正在监听的 Java / 基岩世界
- **断线兜底**：通道半死时靠 keepalive 心跳发现并重建

## 工作原理

```
游戏客户端 ──TCP/UDP──▶ 127.0.0.1:25565 / 19132（玩家侧本地入口）
                                  │
                        WebRTC DataChannel × 3
                    ctrl（控制） / tcp / udp（数据）
                                  │
游戏服务端 ◀──TCP/UDP── 127.0.0.1:25565 / 19132（房主侧本地出口）
```

- 信令服务器只负责房间登记与 SDP/ICE 交换（`src/server/signal-server.js`）
- 数据帧走 9 字节紧凑帧头，避免 JSON 开销
- 背压按 1MB / 256KB 高低水位控制，打满时暂停读取，防止内存爆掉

## 目录结构

```
electron/main.js        Electron 主进程（拉起控制台 / 内置信令）
bin/mclink.js           纯命令行 / 浏览器模式入口
src/core/               协议内核
  framing.js            帧编解码（9 字节头）
  transport.js          传输抽象
  rtc-peer.js           WebRTC 通道封装（ctrl/tcp/udp）
  signaling.js          信令客户端
  peer-session.js       单个玩家的会话生命周期
  tcp-tunnel.js         Java 版 TCP 隧道
  udp-tunnel.js         基岩版 UDP 隧道
  engine.js             房间编排（开房 / 加入 / 离开 / 快照）
  mc-ping.js            Java 版 Server List Ping
  preflight.js          开房前「对局域网开放」预检
  net-info.js           本机网卡与公网地址探测
  logger.js             日志环形缓冲
  config.js             端口、超时、水位等常量
src/server/
  signal-server.js      信令服务器（可独立部署）
  control-server.js     本地 HTTP + WebSocket 控制台
src/ui/                 桌面端界面
android/                Android 工程（Kotlin + WebView）
deploy/                 Dockerfile / docker-compose / systemd 单元
scripts/                图标生成、交叉打包、端到端自测
```

## 快速开始

### 桌面端开发运行

```bash
npm install
npm start
```

会打开图形界面，同时在本地起一个信令服务（默认 `ws://127.0.0.1:65300`）。同一 WiFi 下两台电脑可以直接用。

### 构建 Windows 安装包

```bash
npm run dist:win
```

在 Linux / macOS 上交叉打包时，脚本会自动下载 Windows x64 的 `node-datachannel` 预编译并临时替换，打完再还原，最后校验产物里的 `.node` 确实是 PE 文件。Windows 上直接打包。

产物在 `dist/`：`TravelLinkBox-Setup-<版本>-x64.exe`、`TravelLinkBox-Portable-<版本>-x64.exe`。

### 构建 APK

```bash
cd android
gradle assembleRelease --no-daemon      # 仓库不含 gradle wrapper，用系统 gradle 8.7+
```

需要先准备：

- JDK 17
- Android SDK（build-tools 34）
- `android/local.properties` 里写 `sdk.dir=/path/to/android-sdk`

签名是可选的：把 keystore 放到 `android/keystore/travellinkbox-release.jks`，或设置环境变量 `TLB_STORE_PASS`、`TLB_KEY_ALIAS`、`TLB_KEY_PASS`。**没有 keystore 时自动回退 debug 签名**，本地装来测试完全够用。仓库里不放任何 jks。

WebRTC 依赖同样有回退：本地有 `android/app/libs/webrtc-android.aar` 就用本地文件，否则从 Maven 拉 `io.github.webrtc-sdk:android:125.6422.07`。

### 部署信令服务器（跨网联机必需）

同一片 WiFi 用本机信令即可；跨网需要一台有公网 IP 的机器。

```bash
cd deploy
docker compose up -d
```

不用 Docker 也行：

```bash
MCLINK_PORT=65300 npm run server
```

systemd 部署用 `deploy/mclink-signal.service`。记得在云服务器安全组 / 防火墙放行 `65300/tcp`（信令是 WebSocket，只放行 UDP 没用）。

部署完成后，在客户端「设置」里把信令地址改成 `ws://你的域名或IP:65300`。

## 关于本仓库的二进制文件

仓库只放源码，不含编译产物和签名文件。因此：

- `build/icon.ico` 由 `node scripts/make-icon.js` 生成（纯 Node + zlib，手写 PNG/ICO 编码，不依赖图形库）。构建前跑一次即可，CI 已加上这一步。
- Android 启动图标用矢量图（`res/drawable/ic_launcher_fg.xml` + `mipmap-anydpi-v26`），不需要各分辨率 PNG。
- `android/app/libs/*.aar`、`android/keystore/*.jks`、`dist/` 都在 `.gitignore` 里。

## 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MCLINK_PORT` | `65300` | 信令服务器监听端口 |
| `MCLINK_HOST` | `0.0.0.0` | 信令服务器绑定地址 |
| `MCLINK_MAX_PEERS` | `8` | 单房间人数上限 |
| `MCLINK_FORCE_RELAY` | — | 设为 `1` 强制走中继（调试用） |
| `TLB_STORE_PASS` / `TLB_KEY_ALIAS` / `TLB_KEY_PASS` | — | Android 签名口令 |

常用常量集中在 `src/core/config.js`：打洞超时 9 秒、单帧 8KB、背压水位 1MB / 256KB。

## 自测

```bash
npm test
```

会起一个假 Java 服务器、TCP/UDP 回声服务器和本地信令，跑四组用例：P2P 通道 + 真实 MC 协议握手、1MB 双向吞吐、强制中继兜底、端口自动识别。全程本机回环，不需要外网。

## 常见问题

**朋友连不上，显示「服务器中继」怎么办？**
中继能用说明链路通、只是打洞失败。对称型 NAT（部分 4G / 校园网）打洞成功率低，中继是预期行为，游戏能玩但延迟略高。

**游戏里提示连接超时？**
先确认开房端游戏确实「对局域网开放」了。预检弹窗如果提示没开放，说明服务端端口没人监听，隧道建起来也没内容可转。

**手机开房后切后台就断？**
Android 会限制后台网络与 CPU。开房期间尽量保持游戏或本 App 在前台，或在系统设置里给本 App 关掉电池优化。

**端口冲突？**
`65300`（信令）和 `65321`（本地控制台）被占用时，改 `src/core/config.js` 或设 `MCLINK_PORT`。

## 许可

MIT
