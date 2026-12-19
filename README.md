# 听屿 · 计划任务播放器

一个自用的移动端音乐 / 视频播放器原型，支持本地文件、跨平台分享下载、HTTP 音视频直链，以及百度网盘的按需缓存与同步文件夹两种用法。

## 功能概览

- 移动端唱片播放器界面，支持只听与视频两种模式，音视频共用队列与播放模式（顺序 / 随机 / 单曲循环）。
- 本地文件与 HTTP 直链媒体可直接播放。
- 在「媒体库 → 分享与链接」粘贴完整分享文案或作品链接，点「下载并播放」。支持抖音、小红书、B站、快手、TikTok、小宇宙单集和网易云音乐单曲。手机也可通过系统分享发送给听屿。详见[分享导入与限制](player/README.md#分享导入)。
- 百度网盘入口在「媒体库 → 百度网盘」，提供「按需缓存」与「导入同步文件夹」两种方式，原来的 OAuth 授权入口保留为可选。
- 本地文件和直链播放无需后端。电脑用 `npm run dev`（Vite，默认端口 5173）时通过本机同源接口下载分享作品。纯静态构建不含下载服务。

## 飞牛 NAS 版

[听屿 fnOS 版](player/fnos/README.md) 支持在「本机播放」和「NAS 后台」之间切换。手机或电脑可以直接播放 NAS 曲库，使用移动端的只听、视频、收藏、队列、歌单、倍速与定时功能。NAS 后台可以在关闭页面后执行播放计划。应用适用于 x86_64，依赖 Node.js v24。只有 NAS 蓝牙输出需要适配器、BlueZ、BlueALSA 和带 ALSA 输出的 FFmpeg。

## 开发与调试

Android 调试默认使用 apksim，操作步骤见 [移动端开发说明](player/README.md#android)。

## 百度网盘用法

两种方式都不需要自己创建百度开放应用。环境要求 Node.js 22.12+，命令都在 `player/` 目录执行。

### 方式 B · 按需缓存

- 在播放器进入「媒体库 → 百度网盘 → 按需缓存」。
- 需要官方 `bdpan` CLI 3.9.0 及以上。本机隔离版在 `.baidu-local/bin/bdpan`，新机器可按[官方安装说明](https://github.com/baidu-netdisk/bdpan-storage)装到 PATH。
- `bdpan` 只访问「我的应用数据/bdpan」（`/apps/bdpan/`），把自己可播放的音乐放进去。
- 在 `player/` 运行 `npm run dev:baidu`，浏览器打开 http://127.0.0.1:5181/。
- 首次使用可双击工作树根的「登录百度网盘.command」，或在 `player/` 运行 `npm run baidu:login`。请本人阅读终端实际提示并在浏览器完成授权，按提示确认并领取，再回播放器重新检测。
- 只有选中过的歌曲才按需缓存到项目根下已被忽略的 `.baidu-local/`，不同授权 profile 相互隔离。总缓存默认上限 4 GiB，写满时会自动清理最早写入的缓存，单个文件超过上限则无法缓存。
- 不要把自己的授权链接和凭据发给他人。

### 方式 C · 导入同步文件夹

- 在播放器进入「媒体库 → 百度网盘 → 导入同步文件夹」。
- 用百度网盘客户端自行同步或下载，目录中放完整可播放的文件。
- 在播放器中选择该目录，浏览器同源 IndexedDB 保留副本，会占用额外浏览器存储空间。
- 移除只会删除副本。更新内容后需要手动重新选择文件夹，副本才会更新。
- 这里的离线指本地播放器仍在运行但没有互联网，不是离线安装 PWA。

## 百度网盘 OAuth（可选）

原有授权方式仍然可用，适合想直接浏览授权目录的场景。需要自建百度开放平台应用，回调地址精确填写 `http://127.0.0.1:8787/api/baidu/callback`。

在仓库根目录进入一次 `player/`：

```bash
cd player
npm ci
cp -n .env.example .env   # -n：若 .env 已存在则不覆盖
```

编辑 `player/.env` 填入凭证，也可以用 shell 环境变量提供，shell 变量优先。该文件已被 `.gitignore` 忽略，切勿提交真实值。

```ini
BAIDU_APP_KEY=你的AppKey
BAIDU_SECRET_KEY=你的SecretKey
```

之后运行 `npm run dev:baidu`，浏览器打开 http://127.0.0.1:5181 使用。该命令先运行 `check:runtime`，再启动 Vite 前端（`127.0.0.1:5181`）与百度 Node API（`127.0.0.1:8787`），前端通过同源代理 `/api/baidu` 转发。不要直接访问 8787，也不要使用 5173。

授权过期或被撤销后重新连接一次即可，旧会话随即失效。会话只保存在 Node 服务进程内存中，重启 `dev:baidu` 后需重新授权，服务不做 token 自动刷新。

## 已知限制

- 方式 B 与 OAuth 依赖本机 Node 服务，原生 App 与静态构建不含 8787 接口与同源代理，这两种方式不可用。方式 C 不依赖该服务，但仍取决于运行环境的目录选择与 IndexedDB 支持。
- OAuth 仅能访问授权时 `authorized_paths` 范围内的目录，越权路径会被拒绝，服务端对路径前缀伪装与路径穿越均有防护。
- 网盘播放由本地服务代理转发（下载请求使用 `pan.baidu.com` UA 并附带 access token），不向浏览器暴露 Secret Key 或 dlink 凭证，代理支持 Range 请求以拖动进度。
- 百度 `fs_id` 为 64 位整数，服务端按字符串保真处理，避免大数精度丢失。
- 接口仅监听本机回环地址，并校验 Host / Origin（防 DNS 重绑定与跨站访问），5181 代理层同样只接受 `127.0.0.1:5181` 来源。

## 测试

以下命令均在 `player/` 目录执行。`npm run test:baidu` 运行 3 组测试，分别是 `tests/baidu-server.test.mjs`、`tests/bdpan-server.test.mjs` 与 `tests/bdpan-profile.test.mjs`。测试使用 Node 内置 test runner 与 fake 命令 / fetch 拦截上游，**不访问真实网络、不使用真实凭证**。

覆盖 OAuth 授权与播放代理、B 按需缓存的会话与容量逻辑、bdpan profile 与环境隔离。

既有运行时与静态产物测试：

```bash
npm run check:runtime                          # 移动端运行时完整性（dev:baidu 前置钩子也会运行）
npm run test:sites                             # 静态 Worker / Sites 产物
MOBILE_RUNTIME_TEST_PORT=4181 npm run test:runtime   # Playwright 移动端验收（需先安装浏览器）
```

## 目录说明

- `player/src/`：播放器界面与交互。
- `player/server/baidu.mjs`：百度网盘同源接口（OAuth、列表、媒体代理）。
- `player/server/dev.mjs`：`dev:baidu` 一体化入口（8787 API + 5181 Vite 代理）。
- `player/scripts/baidu-login.mjs`：终端登录向导（`npm run baidu:login`）。
- `登录百度网盘.command`：双击运行上面的登录向导。
- `.baidu-local/`：本机隔离的 bdpan 与按需缓存，已被 `.gitignore` 忽略。
- `player/.env.example`：百度凭证模板（复制为 `player/.env` 后填写）。
- `player/tests/baidu-server.test.mjs`：百度后端集成测试。
