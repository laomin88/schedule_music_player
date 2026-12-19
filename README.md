# 听屿 · 计划任务播放器

一个移动端音乐 / 视频播放器原型：支持本地文件、HTTP 音视频直链，以及通过百度网盘开放平台在线浏览与播放网盘内的音频、视频。

## 功能概览

- 移动端唱片播放器界面，支持只听与视频两种模式，音视频共用队列与播放模式（顺序 / 随机 / 单曲循环）。
- 本地文件与 HTTP 直链媒体可直接播放。
- 百度网盘：OAuth 授权后浏览授权目录下的文件夹与音视频，支持在线播放、拖动进度（Range）与分页加载（列表底部点击「加载更多」）。
- 默认 `npm run dev`（Vite，端口 5173）与静态构建产物不依赖任何后端 API，原有本地 / 直链功能照常使用；未配置百度凭证时网盘入口给出明确提示，不影响其他功能。

## 开发与调试

Android 调试默认使用 apksim，操作步骤见 [移动端开发说明](player/README.md#android)。

## 百度网盘配置

接入真实网盘需要两个前提：在[百度网盘开放平台](https://pan.baidu.com/union/doc/)创建**真实应用**取得 App Key / Secret Key，以及网盘账号本人在 OAuth 页完成授权；二者缺一不可。环境要求 **Node.js 22.12+**。

在仓库根目录进入一次 `player/`，之后的配置与启动都在该目录完成：

```bash
cd player
npm ci
cp -n .env.example .env   # -n：若 .env 已存在则不覆盖
```

1. 在百度开放平台应用的回调地址（重定向 URI）中**精确**填写（协议、主机、端口、路径均不可改动）：

   ```
   http://127.0.0.1:8787/api/baidu/callback
   ```

2. 编辑 `player/.env`（即当前目录的 `.env`）填入凭证；该文件已被 `.gitignore` 忽略，切勿提交真实值。也可以用 shell 环境变量提供，shell 变量优先于 `.env`：

   ```ini
   BAIDU_APP_KEY=你的AppKey
   BAIDU_SECRET_KEY=你的SecretKey
   ```

3. 在同一 `player/` 目录启动：

   ```bash
   npm run dev:baidu
   ```

   该命令先运行 `check:runtime`，随后同时启动 Vite 前端（`127.0.0.1:5181`，`--strictPort`）与百度 Node API（固定 `127.0.0.1:8787`），前端通过同源代理 `/api/baidu` 转发到 API；OAuth 回调固定落在 8787。

4. 浏览器打开 **http://127.0.0.1:5181** 使用（不要直接访问 8787，也不要使用 5173）。页面与 `/api/baidu/*` 经代理同源，cookie 可在两端口同主机下正常使用。

> 切勿把真实 App Key / Secret Key 提交到仓库或写入截图、日志；`.env` 仅保存在本机，且只被 Node 服务读取，不会注入前端，启动日志也不输出凭证与回调参数。

## 使用百度网盘

1. 打开播放页，进入「添加 / 媒体库」，选择「百度网盘」。
2. 点击连接 / 授权，浏览器会在新标签页打开百度授权页；登录并同意 `basic,netdisk` 权限（**目录授权**，只能访问授权范围内的目录）。
3. 授权完成后，回调页是安全的中文提示页，按提示返回原播放窗口即可；播放器会自动读取可访问的授权目录。
4. 展开文件夹、选择音频或视频即可播放。列表只展示文件夹以及音频 / 视频文件；文件夹与文件较多时，点击列表底部的**「加载更多」**继续分页加载（每页 100 条）。
5. 如需断开，在网盘面板中选择断开连接（`POST /api/baidu/logout`），服务端会清除本次会话。

## 授权过期与重新授权

- 百度 access token 有有效期。过期或被撤销后，浏览 / 播放接口会返回 `401` 与中文错误提示，播放器会引导重新授权。
- 重新走一次「连接百度网盘」即可生成新的连接标识与令牌；旧连接随即失效。
- 每次授权成功都会重新生成非敏感的 `sessionId`，它仅用于在服务端定位本次连接的令牌，不能作为鉴权凭证。
- **会话（令牌、state、已列媒体索引）只保存在 Node 服务进程内存中**：不写磁盘、不持久化；重启 `dev:baidu` 后需重新授权。服务也不做 token 自动刷新，过期后请重新授权。

## 已知限制

- 仅能访问授权时 `authorized_paths` 范围内的目录，越权路径会被拒绝；服务端对路径前缀伪装与路径穿越均有防护。
- 网盘播放由本地服务代理转发（下载请求使用 `pan.baidu.com` UA 并附带 access token），不向浏览器暴露 Secret Key 或 dlink 凭证；代理支持 Range 请求以拖动进度。
- 百度 `fs_id` 为 64 位整数，服务端按字符串保真处理，避免大数精度丢失。
- 接口仅监听本机回环地址，并校验 Host / Origin（防 DNS 重绑定与跨站访问）；5181 代理层同样只接受 `127.0.0.1:5181` 来源。
- **原生 App（Capacitor）与静态构建（`npm run build` / Sites Worker）不包含此 Node 服务**：这些形态下没有 8787 接口与同源代理，百度网盘功能不可用，本地文件与 HTTP 直链等其余功能不受影响；网盘打通仅适用于 `npm run dev:baidu` 的本机开发预览。

## 测试

以下命令均在 `player/` 目录执行。百度后端接口为黑盒集成测试，使用 Node 内置 test runner 与 fake fetch 拦截百度上游，**不访问真实网络、不使用真实凭证**：

```bash
npm run test:baidu        # 等价于 node --test tests/baidu-server.test.mjs
```

覆盖：未配置、OAuth 拒绝、错误 / 重放 state、会话隔离、授权目录越界、分页（上游每页 100）、超大 `fs_id` 保真、仅已列出媒体可访问、重定向约束、Range 206/416 流式播放、token 失效与断开。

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
- `player/.env.example`：百度凭证模板（复制为 `player/.env` 后填写）。
- `player/tests/baidu-server.test.mjs`：百度后端集成测试。
