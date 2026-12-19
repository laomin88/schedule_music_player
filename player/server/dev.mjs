#!/usr/bin/env node
/**
 * 百度网盘本地一体化开发入口（仅本机回环）。
 *
 *   npm run dev:baidu
 *     ├─ predev:baidu → npm run check:runtime
 *     └─ 本文件同时启动：
 *        1. Node API：127.0.0.1:8787，复用 server/baidu.mjs 的 createBaiduHandler；
 *        2. Vite 前端：127.0.0.1:5181（strictPort），沿用 vite.share.config.ts
 *           （其继承 vite.config.ts 基础配置并挂载 /api/share），仅覆盖
 *           host/port/cors，并把 /api/baidu 代理到 8787。
 *
 * 凭证只从 player/.env 或 shell 环境变量读取（shell 优先，loadEnvFile 不覆盖
 * 已有变量），仅存在于 Node 服务进程内，绝不注入前端；日志不输出任何请求 URL、
 * query（回调带 code/state）或凭证值。
 *
 * 这些凭证只是可选的开发者 OAuth，按需缓存与导入同步文件夹都不需要配置。
 * 只有 OAuth 会话随本进程结束，bdpan CLI 授权由 CLI 保存在本机。
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { createBaiduHandler, BAIDU_ORIGIN } from "./baidu.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLAYER_ROOT = path.resolve(HERE, "..");
const ENV_FILE = path.join(PLAYER_ROOT, ".env");
const VITE_CONFIG = path.join(PLAYER_ROOT, "vite.share.config.ts");

const API_HOST = "127.0.0.1";
const API_PORT = 8787;
const WEB_HOST = "127.0.0.1";
const WEB_PORT = 5181;
const WEB_ORIGIN = `http://${WEB_HOST}:${WEB_PORT}`;
const ALLOWED_WEB_HOST = `${WEB_HOST}:${WEB_PORT}`;
// 本地私有数据（缓存/profile）只能经 Node API 读取，绝不允许 Vite /@fs/ 静态直出。
const BAIDU_LOCAL_ROOT = path.resolve(PLAYER_ROOT, "..", ".baidu-local");

function isInsideLocalRoot(target) {
  const resolved = path.resolve(target);
  return resolved === BAIDU_LOCAL_ROOT || resolved.startsWith(`${BAIDU_LOCAL_ROOT}${path.sep}`);
}

function log(message) {
  console.log(`[dev:baidu] ${message}`);
}

/** 读取 player/.env（不存在时跳过）；不覆盖 shell 中已有的变量。 */
function loadEnv() {
  try {
    process.loadEnvFile(ENV_FILE);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * /api/baidu 入口的 Host/Origin 白名单（在代理之前执行）：
 * - Host 必须精确为 127.0.0.1:5181，挡住 DNS 重绑定 / 外域 Host；
 * - 若请求带 Origin，必须精确为页面来源 http://127.0.0.1:5181，
 *   外站 Origin 一律 403（无 Origin 的同源 GET 等请求放行）。
 */
function baiduHostGuardPlugin() {
  return {
    name: "baidu-dev-host-guard",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url || "").split("?")[0];
        if (pathname.startsWith("/@fs/")) {
          let target = "";
          try {
            target = decodeURIComponent(pathname.slice("/@fs/".length));
          } catch {
            target = "";
          }
          if (target && isInsideLocalRoot(target)) {
            res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "禁止访问：缓存目录不对外提供静态文件。" }));
            return;
          }
        }
        if (pathname !== "/api/baidu" && !pathname.startsWith("/api/baidu/")) {
          next();
          return;
        }
        if (req.headers.host !== ALLOWED_WEB_HOST) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "禁止访问：主机名不被允许。" }));
          return;
        }
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== WEB_ORIGIN) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "禁止跨站访问该接口。" }));
          return;
        }
        next();
      });
    },
  };
}

function startApiServer() {
  // createBaiduHandler 在创建时读取 BAIDU_APP_KEY / BAIDU_SECRET_KEY，仅影响可选的 OAuth；
  // 按需缓存与导入同步文件夹不依赖这两个变量。
  const handler = createBaiduHandler();
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      // baidu.mjs 内部已有兜底响应；这里仅防止意外 reject 拖垮进程。
      // 不记录 req.url：回调 query 含 code/state，属于敏感参数。
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "百度网盘服务内部错误。" }));
      } else {
        res.destroy();
      }
    });
  });
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    else socket.destroy();
  });
  return server;
}

function listenExclusive(server, port, host, label) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  }).catch((error) => {
    if (error?.code === "EADDRINUSE") {
      console.error(
        `[dev:baidu] ${label}端口 ${host}:${port} 已被占用。请先关闭占用进程：` +
          `lsof -nP -iTCP:${port} -sTCP:LISTEN`,
      );
    } else {
      console.error(`[dev:baidu] ${label}启动失败：${error?.code || error?.message || error}`);
    }
    throw error;
  });
}

async function main() {
  const envLoaded = loadEnv();
  const hasCredentials = Boolean(process.env.BAIDU_APP_KEY && process.env.BAIDU_SECRET_KEY);
  log(
    `可选开发者 OAuth 凭证${hasCredentials ? "已配置" : "未配置"}，` +
      `按需缓存与导入同步文件夹不需要它` +
      (envLoaded ? "（已读取 player/.env，shell 同名变量优先）" : ""),
  );

  // 1) 百度 Node API（固定 8787）。
  const apiServer = startApiServer();
  try {
    await listenExclusive(apiServer, API_PORT, API_HOST, "百度 API ");
  } catch {
    apiServer.close();
    process.exitCode = 1;
    return;
  }
  log(
    `百度网盘 API 已监听 ${BAIDU_ORIGIN}（按需缓存与同步文件夹可用，` +
      `OAuth 为可选入口，回调固定 ${BAIDU_ORIGIN}/api/baidu/callback）`,
  );

  // 2) Vite 前端（固定 5181），沿用 vite.share.config.ts（内含基础配置与分享中间件），仅覆盖监听参数与代理。
  let vite;
  try {
    vite = await createViteServer({
      root: PLAYER_ROOT,
      configFile: VITE_CONFIG,
      plugins: [baiduHostGuardPlugin()],
      server: {
        host: WEB_HOST,
        port: WEB_PORT,
        strictPort: true,
        cors: false,
        fs: {
          strict: true,
          allow: [PLAYER_ROOT],
          // 显式保留 Vite 默认敏感文件保护，并额外拒绝整个本地私有目录。
          deny: [
            "**/.env",
            "**/.env.*",
            "**/*.{crt,pem}",
            "**/.git/**",
            "**/.baidu-local/**",
          ],
        },
        proxy: {
          "/api/baidu": {
            target: BAIDU_ORIGIN,
            // changeOrigin 只把 Host 改写为目标 127.0.0.1:8787；
            // Origin 保持浏览器原值（http://127.0.0.1:5181），由两端白名单校验。
            changeOrigin: true,
            configure(proxy) {
              proxy.on("error", (error, _req, res) => {
                // 只记录错误码，绝不记录 path/query（可能含 code/state）。
                console.error(`[dev:baidu] 代理转发失败：${error?.code || "proxy_error"}`);
                if (res && !res.headersSent) {
                  res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
                  res.end(JSON.stringify({ error: "百度网盘服务暂不可用。" }));
                } else if (res && !res.destroyed) {
                  res.destroy();
                }
              });
            },
          },
        },
      },
    });
    await vite.listen();
  } catch (error) {
    if (error?.code === "EADDRINUSE") {
      console.error(
        `[dev:baidu] 前端端口 ${WEB_HOST}:${WEB_PORT} 已被占用；5181 为固定端口且 strictPort，` +
          `请先关闭占用进程：lsof -nP -iTCP:${WEB_PORT} -sTCP:LISTEN`,
      );
    } else {
      console.error(`[dev:baidu] Vite 启动失败：${error?.code || error?.message || error}`);
    }
    await new Promise((resolve) => apiServer.close(resolve));
    process.exitCode = 1;
    return;
  }

  log(`前端页面已监听 ${WEB_ORIGIN}（请在浏览器访问此地址；8787 仅为内部 API）`);
  log(
    "按 Ctrl+C 停止。OAuth 会话随本进程结束，重启后需重新授权；" +
      "bdpan CLI 授权保存在本机，按需缓存重启后仍可用。",
  );

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`收到 ${signal}，正在关闭...`);
    try {
      await vite.close();
    } catch {
      /* 关闭阶段忽略 */
    }
    apiServer.closeAllConnections?.();
    await new Promise((resolve) => apiServer.close(() => resolve()));
    process.exit(0);
  }
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(`[dev:baidu] 启动失败：${error?.code || error?.message || error}`);
  process.exit(1);
});
