# 听屿 · 计划任务播放器

一个自用的移动端音乐 / 视频播放器原型，支持本地文件、跨平台分享下载与 HTTP 音视频直链，以及从本地同步文件夹导入离线副本。

## 功能概览

- 移动端唱片播放器界面，支持只听与视频两种模式，音视频共用队列与播放模式（顺序 / 随机 / 单曲循环）。
- 本地文件与 HTTP 直链媒体可直接播放。
- 「媒体库 → 本地文件」支持多选音视频，也可导入已经下载到本机的同步文件夹；副本保存在浏览器 IndexedDB，移除只删副本。无需网盘授权。
- 在「媒体库 → 分享与链接」粘贴完整分享文案或作品链接，点「下载并播放」。支持抖音、小红书、B站、快手、TikTok、小宇宙单集和网易云音乐单曲。手机也可通过系统分享发送给听屿。详见[分享导入与限制](player/README.md#分享导入)。
- 默认 `npm run dev`（Vite，端口 5173）由本机 `/api/share` 处理分享链接下载；原生应用改用手机系统的分享与下载能力。本地文件与 HTTP 直链不依赖该接口。
- 播放器界面不提供百度网盘入口，也不会请求 `/api/baidu` 或 `127.0.0.1:8787`。

## 飞牛 NAS 版

[听屿 fnOS 版](player/fnos/README.md) 支持在「本机播放」和「NAS 后台」之间切换。切换只改变界面，两端各自独立播放，不会暂停、恢复或改写对方的队列。手机或电脑可以直接播放 NAS 曲库，使用移动端的只听、视频、收藏、队列、歌单、倍速与定时功能。

NAS 后台可以在关闭页面后执行播放计划，并把曲库投到同一局域网内的 DLNA 音箱或电视；原有蓝牙输出保留。DLNA 只发送 NAS 授权曲库中的原文件、不转码，仅支持原速，音量和定位能力取决于设备。

应用适用于 x86_64，依赖 Node.js v24。蓝牙输出需要适配器、BlueZ、BlueALSA 和带 ALSA 输出的 FFmpeg，安装包内置支持 ALSA 的音频版 FFmpeg；DLNA 不需要蓝牙硬件。使用方式、格式与网络限制见[飞牛版说明](player/fnos/README.md#dlna-播放输出)。

**定时续播（0.2.18 起）** 在「NAS 后台 → 播放计划」为指定曲目或歌单设置重复计划，NAS 会为每个计划单独记住曲目和播放位置，重启后仍保留。例如，工作日 07:10 开始、每次播放 50 分钟的计划，周五停在第二首的 18 分 35 秒，周一就从这里接着播 50 分钟。

从旧版升级后无需重建计划。首次执行从头开始记录，下一次自动续播。单次计划不记录进度。DLNA 续播需要设备支持远程定位，实际位置可能有几秒误差。详见[定时行为](player/fnos/README.md#定时行为)和[安装与升级](player/fnos/README.md#安装与升级)。

## 开发与调试

Android 调试默认使用 apksim，操作步骤见 [移动端开发说明](player/README.md#android)。

## 百度网盘后端（仅保留工具）

百度网盘授权与按需缓存入口已经从 Web 和移动端界面移除。原有独立 Node 服务、命令行工具与后端测试仍然保留，供独立调试或脚本使用，不会随播放器界面加载。

环境要求 Node.js 22.12+，命令都在 `player/` 目录执行。需要自建百度开放平台应用时，可参考下列工具：

- `player/server/baidu.mjs`：百度网盘同源接口（OAuth、列表、媒体代理）。
- `player/server/dev.mjs`：`dev:baidu` 一体化入口（8787 API + 5181 Vite 代理）。
- `player/scripts/baidu-login.mjs`：终端登录向导（`npm run baidu:login`）。
- `登录百度网盘.command`：双击运行上面的登录向导。
- `.baidu-local/`：本机隔离的 bdpan 与按需缓存，已被 `.gitignore` 忽略。
- `player/.env.example`：百度凭证模板（复制为 `player/.env` 后填写）。

```bash
cd player
npm ci
cp -n .env.example .env   # -n：若 .env 已存在则不覆盖
npm run test:baidu         # 后端测试，不访问真实网络与凭证
```

该文件的凭证只供保留的后端工具使用。`player/.env` 已被 `.gitignore` 忽略，切勿提交真实值。

## 已知限制

- 手动选择的本地文件仅在本次会话有效；导入的同步文件夹依赖浏览器 IndexedDB 保存副本。
- 纯静态构建不含 `/api/share`，分享链接导入需在 `npm run dev` 或原生应用中使用。
- 本机播放仅支持前台播放与计时，暂不支持后台播放和锁屏控制；关页执行请用 NAS 后台。

## 测试

以下命令均在 `player/` 目录执行。`npm run test:baidu` 保留 3 组后端测试：`tests/baidu-server.test.mjs`、`tests/bdpan-server.test.mjs` 与 `tests/bdpan-profile.test.mjs`，使用 Node 内置 test runner 与 fake 命令 / fetch 拦截上游，**不访问真实网络、不使用真实凭证**。

既有运行时与静态产物测试：

```bash
npm run check:runtime                          # 移动端运行时完整性
npm run test:sites                             # 静态 Worker / Sites 产物
MOBILE_RUNTIME_TEST_PORT=4181 npm run test:runtime   # Playwright 移动端验收（需先安装浏览器）
npm run test:fnos                              # 飞牛 NAS 版服务与计划测试
```

## 目录说明

- `player/src/`：播放器界面与交互。
- `player/server/`：保留的百度网盘同源接口与 `dev:baidu` 入口。
- `player/scripts/baidu-login.mjs`：保留的终端登录向导。
- `player/tests/`：浏览器验收与保留的后端测试。
- `player/fnos/`：飞牛 NAS 版服务、播放输出与播放计划，说明见 [飞牛版说明](player/fnos/README.md)。
