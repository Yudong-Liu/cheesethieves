# 🧀 奶酪大盗 (Cheese Thief) Web H5 联机助手

极简、零数据库、服务端防作弊的《奶酪大盗》线下聚会联机辅助工具。

## 1. 快速启动（本地 / 局域网聚会）

确保电脑已安装 [Node.js](https://nodejs.org/)（18+），在解压后的目录打开终端运行：

```bash
npm install
npm start
```

启动后终端会打印本机地址和局域网地址（例如 `http://192.168.1.10:3000`）。
朋友手机连接同一个 Wi-Fi，用浏览器或微信打开局域网地址即可开玩，也可在大厅点击**“复制链接”**一键带房号邀请。

## 2. 本地双开自测（2 人即可开局）

正式局默认最少 4 人。如果你想自己开两个浏览器无痕窗口测试流程：

- **Windows PowerShell**：
  ```powershell
  $env:MIN_PLAYERS=2; node server.js
  ```
- **Windows CMD**：
  ```cmd
  set MIN_PLAYERS=2 && node server.js
  ```
- **macOS / Linux**：
  ```bash
  MIN_PLAYERS=2 node server.js
  ```

> 可选环境变量：`NIGHT_HOUR_MS=6000` 可调节夜晚每个点数的停留时长（默认 9000 毫秒）。

## 3. 公网部署（Zeabur / Render）

1. 将整个文件夹推送到你的 GitHub 仓库。
2. 在 Zeabur 或 Render 中新建 Web Service，绑定该仓库。
3. 启动命令填 `npm start`，安装命令填 `npm install`，无需配置任何数据库。

## 4. 包含规则特性

- **防作弊战争迷雾**：服务端按玩家身份裁剪数据，抓包也看不到他人身份与点数。
- **4–8 人自动适配**：4 人双骰无共犯；5 人同点/补选共犯；6 人 1 共犯互认；7 人 2 共犯仅共犯互认；8 人三方互认。
- **房主语音播报**：利用浏览器原生 TTS 自动喊 1–6 点，支持防息屏与 iOS 语音解锁。
- **无感断线重连**：手机锁屏或切去回微信后再切回自动恢复原身份与进度。
