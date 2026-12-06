# Travel 联机盒子 v1.0.2

品牌更名：MC联机盒子 → **Travel 联机盒子（Travel Link Box）**，功能与内核不变。内部包名 `com.mclink.box` 保留，新版本可直接覆盖安装旧版。

## 本版变化

- 用户可见名称全部更新：桌面标题栏与页面标题、Android 应用名与启动图标标签、控制台与会话日志、安装包名（`TravelLinkBox-Setup-*` / `TravelLinkBox-Portable-*`）
- 新增开房前「对局域网开放」预检：按 MC 协议握手判断，不是只看端口在监听；未开放时弹窗给出基岩版 / Java 版的具体操作路径，并支持「重新检测」「仍然创建」
- 仓库改为不含二进制：图标由 `scripts/make-icon.js` 生成，Android 使用矢量启动图标，WebRTC 依赖缺省走 Maven，签名缺省回退 debug
- CI 调整：Windows 构建前自动生成图标，Android 改用系统 gradle（不再依赖 gradle wrapper）

## 下载

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| `TravelLinkBox-Setup-1.0.2-x64.exe` | 84,080,334 B | `b4080c1c0dbab007e3e25bb558ec73e14edf27f8080edcec560c599d31f9ef4b` |
| `TravelLinkBox-Portable-1.0.2-x64.exe` | 83,750,449 B | `b59d272eb205af0818f92e198cdfffb1e70416a9f6d11daf61c05a6f0aba62a2` |
| `TravelLinkBox-1.0.2-release.apk` | 38,733,772 B | `1ddf842fc70ce49e9d4cc6c51333ffbe33f3da10dca703e8f0e299d5a60d21a1` |

- Windows 安装版：可选安装目录，创建桌面快捷方式
- Windows 便携版：免安装，双击即用
- APK：Android 8.0+，沿用原 MCLink Box 证书签名，可直接覆盖安装旧版本

## 使用要点

1. 先在游戏里「对局域网开放」，再点「创建房间」；预检会告诉你是否真的开了
2. 房主把 6 位房间码发给朋友，朋友在「加入房间」填入
3. 同一 WiFi 用本机信令即可；跨网需要在有公网 IP 的机器上部署信令服务（`deploy/` 里有 Docker 与 systemd 配置，放行 65300/tcp）
4. 直连时游戏数据在两端之间传输，不经过中转服务器；打洞失败会自动切中继，保证能连上

## 从源码构建

```bash
npm install
npm run dist:win        # 自动生成图标 + 交叉打包 Windows
```

```bash
cd android && gradle assembleRelease --no-daemon   # 需 JDK 17 + Android SDK，仓库不含 gradle wrapper
```

自测：`npm test`，覆盖 P2P 直连、中继兜底、Java 协议握手、基岩 UDP、1MB 吞吐与端口识别。
