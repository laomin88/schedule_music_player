# 听屿 · 计划任务播放器

一个移动端音乐 / 视频播放器原型：支持本地文件、HTTP 音视频直链，以及通过百度网盘开放平台在线浏览与播放网盘内的音频、视频。

## 功能概览

- 移动端唱片播放器界面，支持只听与视频两种模式，音视频共用队列与播放模式（顺序 / 随机 / 单曲循环）。
- 本地文件与 HTTP 直链媒体可直接播放。
- 百度网盘：OAuth 授权后浏览授权目录下的文件夹与音视频，支持在线播放、拖动进度（Range）与分页加载。
- 默认 `npm run dev`（Vite，端口 5173）与静态构建产物不依赖任何后端 API，原有本地 / 直链功能照常使用；未配置百度凭证时网盘入口给出明确提示，不影响其他功能。

## 开发与调试

Android 调试默认使用 apksim，操作步骤见 [移动端开发说明](player/README.md#android)。

## 百度网盘配置

百度网盘能力由 `player` 下的独立同源服务提供（Vite + Node，固定 `http://127.0.0.1:8787`）。

1. 在[百度网盘开放平台](https://pan.baidu.com/union/doc/)创建应用，拿到 **App Key** 与 **Secret Key**，并在应用的回调地址（重定向 URI）中**精确**填写：

   ```
   http://127.0.0.1:8787/api/baidu/callback
   ```

   地址必须与上面完全一致（协议、主机、端口、路径均不可省略或改动），否则授权换 token 会失败。

2. 在 `player/.env` 中写入（该文件已被 `.gitignore` 忽略，不会提交）：

   ```ini
   BAIDU_APP_KEY=你的AppKey
   BAIDU_SECRET_KEY=你的SecretKey
   ```

3. 启动带网盘服务的开发环境：

   ```bash
   cd player
   npm run dev:baidu
   ```

   该命令同时启动 Vite 前端与 8787 端口的 Node 同源接口服务。请使用 `http://127.0.0.1:8787` 访问（而非 5173），这样页面与 `/api/baidu/*` 同源。

> 切勿把真实 App Key / Secret Key 提交到仓库或写入截图、日志。`player/.env` 仅保存在本机。

## 使用百度网盘

1. 打开播放页，进入「添加 / 媒体库」，选择「百度网盘」。
2. 点击连接 / 授权，浏览器会在新标签页打开百度授权页；登录并同意 `basic,netdisk` 权限（目录授权）。
3. 授权完成后，回调页是安全的中文提示页，按提示返回原播放窗口即可；播放器会自动读取可访问的授权目录。
4. 展开文件夹、选择音频或视频即可播放。列表只展示文件夹以及音频 / 视频文件，分页自动加载。
5. 如需断开，在网盘面板中选择断开连接（`POST /api/baidu/logout`），服务端会清除本次会话。

## 授权过期与重新授权

- 百度 access token 有有效期。过期或被撤销后，浏览 / 播放接口会返回 `401` 与中文错误提示，播放器会引导重新授权。
- 重新走一次「连接百度网盘」即可生成新的连接标识与令牌；旧连接随即失效。
- 每次授权成功都会重新生成非敏感的 `sessionId`，它仅用于在服务端定位本次连接的令牌，不能作为鉴权凭证。

## 已知限制

- 仅能访问授权时 `authorized_paths` 范围内的目录，越权路径会被拒绝。
- 网盘播放由本地服务代理转发（下载请求使用 `pan.baidu.com` UA 并附带 access token），不向浏览器暴露 Secret Key 或 dlink 凭证；代理支持 Range 请求以拖动进度。
- 百度 `fs_id` 为 64 位整数，服务端按字符串保真处理，避免大数精度丢失。
- 本项目不持久化 Secret Key，也不做 token 自动刷新；过期后需重新授权。
- 真实网盘授权、公网部署与多用户场景不在本地原型范围内；接口仅监听本机回环地址。

## 测试

后端接口为黑盒集成测试，使用 Node 内置 test runner 与 fake fetch 拦截百度上游，**不访问真实网络、不使用真实凭证**：

```bash
cd player
node --test tests/baidu-server.test.mjs
```

覆盖：未配置、OAuth 拒绝、错误 / 重放 state、会话隔离、授权目录越界、分页（上游每页 100）、超大 `fs_id` 保真、仅已列出媒体可访问、重定向约束、Range 206/416 流式播放、token 失效与断开。

既有运行时与静态产物测试：

```bash
cd player
npm run check:runtime   # 移动端运行时完整性
npm run test:sites      # 静态 Worker / Sites 产物
npm run test:runtime    # Playwright 移动端验收（需先安装浏览器）
```

## 目录说明

- `player/src/`：播放器界面与交互。
- `player/server/baidu.mjs`：百度网盘同源接口（OAuth、列表、媒体代理）。
- `player/tests/baidu-server.test.mjs`：百度后端集成测试。
