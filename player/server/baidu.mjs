// 百度网盘 directory loopback OAuth + 同源媒体代理。
// 纯 Node http 异步 handler，不依赖框架；fetchImpl 可注入用于测试。
// 安全约束：仅接受固定 Host；state 与一次性浏览器 flow cookie 绑定；
// 私密会话 cookie 与公开 sessionId 分离；token 只存内存、不记日志；
// 媒体只允许播放本次会话列出的文件，跳转只允许可信百度 HTTPS 域。

import { randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BDPAN_PREFIX, createBdpanHandler } from "./bdpan.mjs";

export const BAIDU_HOST = "127.0.0.1:8787";
export const BAIDU_ORIGIN = `http://${BAIDU_HOST}`;
// 开发预览页固定 5181；Vite 同源 /api/baidu 代理（changeOrigin）后 Host 改写为
// 8787，但浏览器 Origin 头仍是 5181，需与 8787 一并放行。
export const WEB_ORIGIN = "http://127.0.0.1:5181";
const ALLOWED_ORIGINS = new Set([BAIDU_ORIGIN, WEB_ORIGIN]);
export const CALLBACK_PATH = "/api/baidu/callback";
export const REDIRECT_URI = `${BAIDU_ORIGIN}${CALLBACK_PATH}`;

const AUTHORIZE_URL = "https://pan.baidu.com/union/oauth/authorize";
const TOKEN_URL = "https://pan.baidu.com/xpan/oauth/get";
const FILE_LIST_URL = "https://pan.baidu.com/rest/2.0/xpan/file";
const FILE_METAS_URL = "https://pan.baidu.com/rest/2.0/xpan/multimedia";
const UPSTREAM_UA = "pan.baidu.com";

const STATE_TTL_MS = 10 * 60_000;
const SESSION_SKEW_MS = 60_000;
const LIST_LIMIT = 100;
const MAX_REDIRECTS = 5;
const JSON_MAX_BYTES = 10 * 1024 * 1024;
const FLOW_COOKIE = "baidu_oauth"; // 一次性授权流程绑定 cookie（私密随机值）
const SESSION_COOKIE = "baidu_session"; // 会话定位 cookie（私密随机值）
// xpan 业务接口（list/filemetas/下载）中表示 access_token 失效的 code：
// -6 为通用鉴权失败；110/111 为百度官方“access token 无效/过期”；其余为令牌类 errno。
const TOKEN_ERRNOS = new Set([-6, 110, 111, 20016, 20017, 31045]);
// OAuth 换码接口中 110/111/2 表示授权码本身失效，语义不同于 xpan 令牌过期。
const TOKEN_BAD_REQUEST = new Set([2, 110, 111]);

const AUDIO_EXTS = new Set([
  "mp3", "m4a", "aac", "flac", "wav", "ogg", "oga", "opus", "wma", "aiff", "aif", "amr",
]);
const VIDEO_EXTS = new Set([
  "mp4", "m4v", "mov", "webm", "mkv", "avi", "wmv", "flv", "ts", "3gp", "rmvb", "rm", "mpeg", "mpg",
]);
const MEDIA_TYPES = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wma: "audio/x-ms-wma",
  aiff: "audio/aiff",
  aif: "audio/aiff",
  amr: "audio/AMR",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
  ts: "video/mp2t",
  "3gp": "video/3gpp",
  rmvb: "application/vnd.rn-realmedia-vbr",
  rm: "application/vnd.rn-realmedia",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
};

// 百度分类：1=视频，2=音频（xpan file 接口 category 约定）。
const CATEGORY_VIDEO = 1;
const CATEGORY_AUDIO = 2;

const TRUSTED_HOST_SUFFIXES = ["baidu.com", "baidupcs.com"];

class BaiduHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function newToken(bytes = 24) {
  return randomBytes(bytes).toString("base64url");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""));
  const bufB = Buffer.from(String(b ?? ""));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// Node 22.12+ 的 JSON.parse reviver 第三参数带 context.source，
// 把 fs_id 这类超过 Number.MAX_SAFE_INTEGER 的 int64 保留为十进制字符串。
function parseJsonPreserveFsId(text) {
  return JSON.parse(text, function revive(key, value, context) {
    if (
      (key === "fs_id" || key === "fsid") &&
      context &&
      typeof context.source === "string" &&
      /^-?\d+$/.test(context.source)
    ) {
      return context.source;
    }
    return value;
  });
}

async function readJsonResponse(response) {
  const text = await response.text();
  if (text.length > JSON_MAX_BYTES) throw new BaiduHttpError(502, "百度返回的数据过大。");
  try {
    return parseJsonPreserveFsId(text);
  } catch {
    throw new BaiduHttpError(502, "百度返回的数据格式无法识别。");
  }
}

function securityHeaders(extra = {}) {
  return {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...extra,
  };
}

function jsonResponse(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...securityHeaders(extraHeaders),
  });
  res.end(payload);
}

function errorResponse(res, status, message, extraHeaders) {
  jsonResponse(res, status, { error: message }, extraHeaders);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function htmlPage(title, message, { ok = false, status = 200 } = {}) {
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f3fb;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#2b2740}
  .card{max-width:26rem;margin:24px;padding:28px 24px;background:#fff;border-radius:18px;box-shadow:0 12px 40px rgba(60,40,120,.12);text-align:center}
  h1{font-size:19px;margin:0 0 12px}
  p{font-size:15px;line-height:1.7;margin:0 0 20px;color:#5c5775}
  a{display:inline-block;padding:10px 22px;border-radius:999px;background:#6c5ce7;color:#fff;text-decoration:none;font-size:14px}
</style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <a href="${WEB_ORIGIN}/">返回播放器</a>
  </main>
</body>
</html>`;
  return {
    status: ok ? 200 : status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      ...securityHeaders({
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      }),
    },
    body,
  };
}

function sendHtml(res, page, extraHeaders = {}) {
  res.writeHead(page.status, { ...page.headers, ...extraHeaders });
  res.end(page.body);
}

function parseCookies(req) {
  const cookies = {};
  const raw = req.headers.cookie;
  if (!raw) return cookies;
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    try {
      cookies[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      cookies[name] = part.slice(index + 1).trim();
    }
  }
  return cookies;
}

function cookieHeader(name, value, maxAgeSeconds) {
  const parts = [`${name}=${value}`, "HttpOnly", "SameSite=Lax", "Path=/api/baidu"];
  if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${maxAgeSeconds}`);
  return parts.join("; ");
}

// searchParams.get 已做过一次百分号解码。若解码后仍残留形如 %2f/%5c/%00/%2e 的
// 百分号转义，说明是双重编码的分隔符、空字节或编码点段攻击（如 %252f -> %2f）。
// 普通百分号（如文件名 "100%喜欢.mp3"、末尾的 "100%"）不是两位十六进制转义，保留。
const ENCODED_DANGEROUS_RE = /%(?:2f|5c|00|2e)/i;

// 规范化绝对路径：词法消解 . / ..，拒绝反斜杠、空字节、编码穿越与逃出根的 ..。
// 返回 null 表示非法。
function normalizePath(input) {
  if (typeof input !== "string" || input.length === 0 || input.length > 4096) return null;
  if (input.includes("\0") || input.includes("\\")) return null;
  if (ENCODED_DANGEROUS_RE.test(input)) return null;
  const stack = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null; // 词法上已越过根，拒绝
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return `/${stack.join("/")}`;
}

// 上游返回路径必须是规范的绝对路径（无尾部斜杠/重复斜杠/点段）。
function canonicalAbsolutePath(input) {
  const normalized = normalizePath(input);
  if (!normalized || normalized !== input) return null;
  return normalized;
}

function isWithinRoot(dir, root) {
  if (dir === root) return true;
  if (root === "/") return true;
  return dir.startsWith(`${root}/`);
}

function assertPathInRoots(path, roots) {
  const canonical = canonicalAbsolutePath(path);
  if (!canonical) throw new BaiduHttpError(400, "百度返回的路径缺失或非法，已拒绝。");
  if (!roots.some((root) => isWithinRoot(canonical, root))) {
    throw new BaiduHttpError(403, "文件路径超出本次授权范围，已拒绝。");
  }
  return canonical;
}

function extOf(name) {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

function mediaKind(name, category) {
  const ext = extOf(name);
  if (category === CATEGORY_VIDEO || VIDEO_EXTS.has(ext)) return { video: true };
  if (category === CATEGORY_AUDIO || AUDIO_EXTS.has(ext)) return { video: false };
  return null;
}

function safeMediaType(name) {
  return MEDIA_TYPES[extOf(name)] ?? "application/octet-stream";
}

function isTrustedBaiduUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  // 禁止 userinfo（如 https://baidu.com@evil.example/）。
  if (url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase();
  return TRUSTED_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

function tokenFailureMessage(payload) {
  const code = payload && (payload.error_code ?? payload.errno);
  if (TOKEN_BAD_REQUEST.has(code) || payload?.error === "invalid_grant") {
    return "百度授权失败：授权链接已失效，请重新发起连接。";
  }
  return "百度授权失败：授权码无效或已过期，请重新连接百度网盘。";
}

function upstreamErrorReason(payload) {
  const errno = payload?.errno ?? payload?.error_code;
  if (TOKEN_ERRNOS.has(errno)) return "百度登录已过期，请重新连接。";
  return `百度网盘服务异常（${errno ?? "unknown"}），请稍后重试。`;
}

export function createBaiduHandler(options = {}) {
  const appKey = options.appKey ?? process.env.BAIDU_APP_KEY ?? "";
  const secretKey = options.secretKey ?? process.env.BAIDU_SECRET_KEY ?? "";
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const configured = Boolean(appKey && secretKey);
  // B 方案（bdpan CLI 按需缓存）在同一 Host/Origin 防护之后挂载，独立于 OAuth。
  const bdpanHandler = options.bdpanHandler ?? createBdpanHandler(options.bdpanOptions);

  // state -> { flow, expiresAt }；flowToken -> 一次性失败原因；
  // 私密 cookie 值 -> 会话。全部只存内存，进程结束即消失。
  const states = new Map();
  const flowErrors = new Map();
  const sessions = new Map();

  function purgeExpired(now = Date.now()) {
    for (const [key, record] of states) {
      if (record.expiresAt <= now) states.delete(key);
    }
    for (const [key, record] of flowErrors) {
      if (record.expiresAt <= now) flowErrors.delete(key);
    }
    for (const [key, session] of sessions) {
      if (session.expiresAt <= now) destroySession(key, session);
    }
  }
  const sweeper = setInterval(purgeExpired, 5 * 60_000);
  if (typeof sweeper.unref === "function") sweeper.unref();

  function getSession(secret) {
    if (!secret) return null;
    const session = sessions.get(secret);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      destroySession(secret, session);
      return null;
    }
    return session;
  }

  function destroySession(secret, session = sessions.get(secret)) {
    if (!session) return;
    for (const controller of session.active) controller.abort();
    session.active.clear();
    sessions.delete(secret);
  }

  function takeFlowError(flowToken) {
    const record = flowErrors.get(flowToken);
    if (!record) return null;
    flowErrors.delete(flowToken); // 只返回一次
    if (record.expiresAt <= Date.now()) return null;
    return record.error;
  }

  function rememberFlowError(flowToken, message) {
    flowErrors.set(flowToken, { error: message, expiresAt: Date.now() + STATE_TTL_MS });
  }

  async function baiduFetch(url, init = {}, timeoutMs = 20_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // token/list/filemetas 均携带 client_secret 或 access_token：
      // 绝不允许 fetch 自动跟随到重定向目标（可能把凭证带离百度域）。
      // 媒体 dlink 由 openUpstreamMedia 用 redirect:"manual" 逐跳手动校验。
      return await fetchImpl(url, { redirect: "error", ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function exchangeCode(code, state) {
    const url = new URL(TOKEN_URL);
    url.searchParams.set("method", "token");
    url.searchParams.set("client_id", appKey);
    url.searchParams.set("client_secret", secretKey);
    url.searchParams.set("code", code);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("state", state);

    const response = await baiduFetch(url, {
      method: "GET",
      headers: { "user-agent": UPSTREAM_UA },
    });
    const payload = await readJsonResponse(response);
    const tokenError = payload.errno !== 0 || payload.error_code || payload.error;
    if (tokenError || !payload.data) {
      throw new BaiduHttpError(400, tokenFailureMessage(payload));
    }
    const data = payload.data;
    if (typeof data.access_token !== "string" || !data.access_token) {
      throw new BaiduHttpError(400, "百度授权失败：未返回访问令牌，请重新连接。");
    }
    const expiresIn = Number(data.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new BaiduHttpError(400, "百度授权失败：令牌有效期异常，请重新连接。");
    }
    const roots = Array.isArray(data.authorized_paths)
      ? data.authorized_paths
          .map(canonicalAbsolutePath)
          .filter(Boolean)
      : [];
    if (roots.length === 0) {
      throw new BaiduHttpError(
        400,
        "百度未授权任何目录，请在授权页选择需要访问的文件夹后重试。",
      );
    }
    return {
      accessToken: data.access_token,
      expiresAt: Date.now() + expiresIn * 1000 - SESSION_SKEW_MS,
      roots,
    };
  }

  function handleStatus(res, cookies) {
    const session = getSession(cookies[SESSION_COOKIE]);
    const flowToken = cookies[FLOW_COOKIE];
    const error = flowToken ? takeFlowError(flowToken) : null;
    const body = {
      configured,
      connected: Boolean(session),
      roots: session ? session.roots : [],
    };
    if (session) body.sessionId = session.publicId;
    if (error) body.error = error;
    jsonResponse(res, 200, body);
  }

  function handleLogin(res) {
    if (!configured) {
      sendHtml(
        res,
        htmlPage(
          "百度网盘尚未配置",
          "服务器未配置 BAIDU_APP_KEY 与 BAIDU_SECRET_KEY，请在 player/.env 中填写凭证并重启 dev:baidu。",
          { status: 503 },
        ),
      );
      return;
    }
    purgeExpired();
    const state = newToken();
    const flowToken = newToken();
    states.set(state, { flow: flowToken, expiresAt: Date.now() + STATE_TTL_MS });

    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", appKey);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("scope", "basic,netdisk");
    url.searchParams.set("authorization_type", "directory");
    url.searchParams.set("state", state);

    res.writeHead(302, {
      location: url.toString(),
      ...securityHeaders(),
      "set-cookie": cookieHeader(FLOW_COOKIE, flowToken, Math.floor(STATE_TTL_MS / 1000)),
    });
    res.end();
  }

  async function handleCallback(req, res, url, cookies) {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const upstreamError = url.searchParams.get("error");
    const flowToken = cookies[FLOW_COOKIE];

    const fail = (message, status = 400) => {
      if (flowToken) rememberFlowError(flowToken, message);
      sendHtml(res, htmlPage("百度网盘授权失败", message, { status }));
    };

    // 无 flow cookie：无法绑定发起浏览器，直接拒绝。
    if (!flowToken || !state) {
      fail("授权状态缺失，请回到播放器重新发起连接。");
      return;
    }
    const record = states.get(state);
    states.delete(state); // 一次性 state：无论成功、失败或拒绝，立即消费，禁止重放。
    if (
      !record ||
      record.expiresAt <= Date.now() ||
      !safeEqual(record.flow, flowToken)
    ) {
      fail("授权状态已过期或与发起浏览器不匹配，请回到播放器重新发起连接。");
      return;
    }

    if (upstreamError || !code) {
      fail(
        upstreamError
          ? "你已取消百度授权或百度拒绝了授权请求，可重新发起连接。"
          : "授权回调缺少授权码，请回到播放器重新发起连接。",
      );
      return;
    }

    let token;
    try {
      token = await exchangeCode(code, state);
    } catch (error) {
      fail(
        error instanceof BaiduHttpError ? error.message : "无法连接百度授权服务，请稍后重试。",
        error instanceof BaiduHttpError && error.status >= 500 ? 502 : 400,
      );
      return;
    }

    // 换号成功：销毁该浏览器上的旧会话并取消其在途媒体。
    const oldSecret = cookies[SESSION_COOKIE];
    if (oldSecret) destroySession(oldSecret);

    const secret = newToken();
    const publicId = newToken();
    sessions.set(secret, {
      secret,
      publicId,
      accessToken: token.accessToken,
      expiresAt: token.expiresAt,
      roots: token.roots,
      // fs_id(十进制字符串) -> { path, name, size, video }，仅本会话列出的媒体可播放。
      media: new Map(),
      active: new Set(),
    });

    sendHtml(res, htmlPage("百度网盘连接成功", "已完成授权，可以返回播放器窗口选择目录并播放其中的音视频。", { ok: true }), {
      "set-cookie": cookieHeader(SESSION_COOKIE, secret, Math.max(0, Math.floor((token.expiresAt - Date.now()) / 1000))),
    });
  }

  function handleLogout(res, cookies) {
    const secret = cookies[SESSION_COOKIE];
    if (secret) destroySession(secret);
    res.writeHead(204, {
      ...securityHeaders(),
      "set-cookie": [
        cookieHeader(SESSION_COOKIE, "", 0),
        cookieHeader(FLOW_COOKIE, "", 0),
      ],
    });
    res.end();
  }

  async function handleList(res, url, cookies) {
    const session = getSession(cookies[SESSION_COOKIE]);
    if (!session) {
      errorResponse(res, 401, "连接已过期或尚未授权，请重新连接百度网盘。");
      return;
    }

    const rawDir = url.searchParams.get("dir") ?? "/";
    // dir 必须是绝对路径（带前导 /），拒绝相对路径被默默补全。
    if (!rawDir.startsWith("/")) {
      errorResponse(res, 400, "目录路径必须以 / 开头。");
      return;
    }
    const dir = normalizePath(rawDir);
    if (!dir) {
      errorResponse(res, 400, "目录路径无效，已拒绝越界访问。");
      return;
    }
    if (!session.roots.some((root) => isWithinRoot(dir, root))) {
      errorResponse(res, 403, "无权访问该目录：超出本次授权范围。");
      return;
    }

    const start = Number(url.searchParams.get("start") ?? "0");
    if (!Number.isInteger(start) || start < 0 || start > 10_000_000) {
      errorResponse(res, 400, "分页参数 start 无效。");
      return;
    }

    const listUrl = new URL(FILE_LIST_URL);
    listUrl.searchParams.set("method", "list");
    listUrl.searchParams.set("dir", dir);
    listUrl.searchParams.set("start", String(start));
    listUrl.searchParams.set("limit", String(LIST_LIMIT));
    listUrl.searchParams.set("access_token", session.accessToken);

    let payload;
    try {
      const response = await baiduFetch(listUrl, { headers: { "user-agent": UPSTREAM_UA } });
      payload = await readJsonResponse(response);
    } catch (error) {
      if (error instanceof BaiduHttpError) throw error;
      throw new BaiduHttpError(502, "无法连接百度网盘目录服务，请稍后重试。");
    }

    const upstreamCode = payload.errno ?? payload.error_code ?? 0;
    if (upstreamCode !== 0) {
      if (TOKEN_ERRNOS.has(upstreamCode)) {
        destroySession(cookies[SESSION_COOKIE]);
        errorResponse(res, 401, "百度登录已过期，请重新连接。", {
          "set-cookie": cookieHeader(SESSION_COOKIE, "", 0),
        });
        return;
      }
      throw new BaiduHttpError(502, upstreamErrorReason(payload));
    }

    const upstreamList = Array.isArray(payload.list) ? payload.list : [];
    const items = [];
    for (const file of upstreamList) {
      if (!file || typeof file !== "object") continue;
      const isDir = file.isdir === 1 || file.isdir === true;
      const name = typeof file.server_filename === "string" ? file.server_filename : "";
      const id = file.fs_id === undefined || file.fs_id === null ? "" : String(file.fs_id);
      // 每个上游返回路径都必须是规范绝对路径且落在授权根内，否则整页拒绝。
      const path = assertPathInRoots(file.path, session.roots);
      if (!/^\d+$/.test(id) || !name) {
        throw new BaiduHttpError(502, "百度返回的文件标识或名称异常。");
      }

      if (isDir) {
        items.push({ id, name, path, isDir: true, size: 0, video: false });
        continue;
      }
      const kind = mediaKind(name, Number(file.category));
      if (!kind) continue; // 只保留音视频；过滤不影响 nextStart 计数。
      const size = Number(file.size);
      const item = {
        id,
        name,
        path,
        isDir: false,
        size: Number.isFinite(size) && size >= 0 ? size : 0,
        video: kind.video,
      };
      items.push(item);
      session.media.set(id, { path, name, size: item.size, video: item.video });
    }

    // nextStart 按上游未过滤数量计算，被过滤的条目同样占用分页位置。
    const nextStart = upstreamList.length === LIST_LIMIT ? start + upstreamList.length : null;
    jsonResponse(res, 200, { items, nextStart });
  }

  async function fetchDlink(session, id) {
    const metaUrl = new URL(FILE_METAS_URL);
    metaUrl.searchParams.set("method", "filemetas");
    // id 已校验为纯十进制数字；直接放入 JSON 数组以保留 int64 原始精度。
    metaUrl.searchParams.set("fsids", `[${id}]`);
    metaUrl.searchParams.set("dlink", "1");
    metaUrl.searchParams.set("access_token", session.accessToken);

    const response = await baiduFetch(metaUrl, { headers: { "user-agent": UPSTREAM_UA } });
    const payload = await readJsonResponse(response);
    const metaCode = payload.errno ?? payload.error_code;
    if (payload.errno !== 0 || payload.error_code) {
      if (TOKEN_ERRNOS.has(metaCode)) {
        // filemetas 明确判定令牌过期：必须真正销毁会话，避免继续用死令牌重试。
        destroySession(session.secret, session);
        throw new BaiduHttpError(401, "百度登录已过期，请重新连接。");
      }
      throw new BaiduHttpError(502, upstreamErrorReason(payload));
    }
    const meta = Array.isArray(payload.list) ? payload.list[0] : null;
    if (!meta || String(meta.fs_id) !== id || typeof meta.dlink !== "string") {
      throw new BaiduHttpError(404, "未找到该文件的播放地址。");
    }
    // filemetas 路径同样必须合法、在授权根内且与列表记录一致。
    const metaPath = assertPathInRoots(meta.path, session.roots);
    const recorded = session.media.get(id);
    if (!recorded || metaPath !== recorded.path) {
      throw new BaiduHttpError(403, "文件路径与本次列表记录不一致，已拒绝播放。");
    }
    if (!isTrustedBaiduUrl(meta.dlink)) {
      throw new BaiduHttpError(502, "百度返回的播放地址不受信任。");
    }
    return meta.dlink;
  }

  // 手动处理有限次跳转，每一跳都必须是可信百度 HTTPS 域；
  // access_token 只附在初始 dlink 上；直链 401/403 时重新取一次。
  async function openUpstreamMedia(session, id, rangeHeader, signal) {
    let dlink = await fetchDlink(session, id);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let target = dlink;
      let retried = false;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const targetUrl = new URL(target);
        if (hop === 0) targetUrl.searchParams.set("access_token", session.accessToken);
        if (!isTrustedBaiduUrl(targetUrl)) {
          throw new BaiduHttpError(403, "播放跳转地址不在可信百度域名内，已拒绝。");
        }
        const headers = { "user-agent": UPSTREAM_UA };
        if (rangeHeader) headers.range = rangeHeader;

        const controller = new AbortController();
        const abortFromClient = () => controller.abort();
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", abortFromClient, { once: true });
        const timer = setTimeout(() => controller.abort(), 60_000);

        let upstream;
        try {
          upstream = await fetchImpl(targetUrl, {
            method: "GET",
            headers,
            redirect: "manual",
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", abortFromClient);
        }

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
          const location = upstream.headers.get("location");
          await upstream.body?.cancel?.().catch(() => {});
          if (!location) throw new BaiduHttpError(502, "百度播放地址跳转缺少目标。");
          const nextUrl = new URL(location, targetUrl);
          if (!isTrustedBaiduUrl(nextUrl)) {
            throw new BaiduHttpError(403, "播放跳转地址不在可信百度域名内，已拒绝。");
          }
          target = nextUrl.toString();
          continue;
        }

        if ((upstream.status === 401 || upstream.status === 403) && attempt === 0 && !retried) {
          await upstream.body?.cancel?.().catch(() => {});
          dlink = await fetchDlink(session, id);
          retried = true;
          break;
        }
        return upstream;
      }
      if (retried) continue;
      throw new BaiduHttpError(502, "百度播放地址跳转次数过多。");
    }
    throw new BaiduHttpError(502, "百度播放地址已失效，请重新打开目录后再试。");
  }

  async function handleMedia(req, res, publicId, id, cookies) {
    const session = getSession(cookies[SESSION_COOKIE]);
    // 必须同时持有私密 cookie 且 URL 公开 sessionId 与该会话匹配。
    if (!session || !safeEqual(session.publicId, publicId)) {
      errorResponse(res, 401, "连接已过期或会话不匹配，请重新连接百度网盘。");
      return;
    }
    if (!/^\d+$/.test(id)) {
      errorResponse(res, 400, "文件标识无效。");
      return;
    }
    const recorded = session.media.get(id);
    if (!recorded) {
      errorResponse(res, 403, "该文件不在本次已加载的目录列表中，请先刷新目录。");
      return;
    }
    if (!session.roots.some((root) => isWithinRoot(recorded.path, root))) {
      errorResponse(res, 403, "该文件超出本次授权范围。");
      return;
    }

    const rangeHeader = /^bytes=\d*-\d*(?:,\d+-\d*)*$/.test(req.headers.range || "")
      ? req.headers.range
      : "";

    const controller = new AbortController();
    session.active.add(controller);
    const onClientClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.on("close", onClientClose);

    let upstream;
    try {
      upstream = await openUpstreamMedia(session, id, rangeHeader, controller.signal);
    } catch (error) {
      res.removeListener("close", onClientClose);
      session.active.delete(controller);
      if (error instanceof BaiduHttpError) {
        // 401 时服务端会话已销毁，同步清掉浏览器里的失效会话 cookie。
        const extra =
          error.status === 401 ? { "set-cookie": cookieHeader(SESSION_COOKIE, "", 0) } : {};
        errorResponse(res, error.status, error.message, extra);
      } else {
        errorResponse(res, 502, "无法连接百度播放服务，请稍后重试。");
      }
      return;
    }

    if (upstream.status === 416) {
      await upstream.body?.cancel?.().catch(() => {});
      res.removeListener("close", onClientClose);
      session.active.delete(controller);
      const contentRange =
        upstream.headers.get("content-range") ||
        (recorded.size > 0 ? `bytes */${recorded.size}` : "bytes */*");
      errorResponse(res, 416, "请求的播放范围超出文件大小。", { "content-range": contentRange });
      return;
    }
    if (upstream.status < 200 || upstream.status >= 300) {
      await upstream.body?.cancel?.().catch(() => {});
      res.removeListener("close", onClientClose);
      session.active.delete(controller);
      errorResponse(res, 502, `百度播放服务返回异常（${upstream.status}）。`);
      return;
    }

    // 强制使用按扩展名映射的安全媒体类型，绝不透传上游 Content-Type，
    // 防止错误页/HTML 等同源可执行内容被当作媒体返回。
    const headers = {
      "content-type": safeMediaType(recorded.name),
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
    };
    const contentLength = upstream.headers.get("content-length");
    if (contentLength && /^\d+$/.test(contentLength)) headers["content-length"] = contentLength;
    const contentRange = upstream.headers.get("content-range");
    if (upstream.status === 206 && contentRange) headers["content-range"] = contentRange;

    res.writeHead(upstream.status === 206 ? 206 : 200, headers);

    if (req.method === "HEAD" || !upstream.body) {
      await upstream.body?.cancel?.().catch(() => {});
      res.removeListener("close", onClientClose);
      session.active.delete(controller);
      res.end();
      return;
    }

    try {
      await pipeline(Readable.fromWeb(upstream.body), res, { signal: controller.signal });
    } catch {
      // 浏览器中断或会话被销毁：pipeline 已取消上游并销毁响应，无需再写错误。
      if (!res.destroyed) res.destroy();
    } finally {
      res.removeListener("close", onClientClose);
      session.active.delete(controller);
    }
  }

  return async function handler(req, res, next) {
    try {
      // DNS rebinding / 跨主机访问防护：只服务固定 loopback Host。
      if (req.headers.host !== BAIDU_HOST) {
        errorResponse(res, 403, "禁止访问：主机名不被允许。");
        return;
      }
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        errorResponse(res, 403, "禁止跨站访问该接口。");
        return;
      }

      // Host/Origin 已校验，B 方案（按需缓存）在同一来源约束下接管其命名空间。
      if (
        (req.url || "").split("?")[0] === BDPAN_PREFIX ||
        (req.url || "").split("?")[0].startsWith(`${BDPAN_PREFIX}/`)
      ) {
        await bdpanHandler(req, res);
        return;
      }

      const url = new URL(req.url || "/", BAIDU_ORIGIN);
      const pathname = url.pathname;
      const cookies = parseCookies(req);

      if (pathname === "/api/baidu/status") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET" });
          return;
        }
        handleStatus(res, cookies);
        return;
      }
      if (pathname === "/api/baidu/login") {
        if (req.method !== "GET") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET" });
          return;
        }
        handleLogin(res);
        return;
      }
      if (pathname === CALLBACK_PATH) {
        if (req.method !== "GET") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET" });
          return;
        }
        await handleCallback(req, res, url, cookies);
        return;
      }
      if (pathname === "/api/baidu/logout") {
        if (req.method !== "POST") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "POST" });
          return;
        }
        handleLogout(res, cookies);
        return;
      }
      if (pathname === "/api/baidu/list") {
        if (req.method !== "GET") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET" });
          return;
        }
        await handleList(res, url, cookies);
        return;
      }
      const mediaMatch = pathname.match(/^\/api\/baidu\/media\/([A-Za-z0-9_-]{16,128})\/(\d+)$/);
      if (mediaMatch) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET, HEAD" });
          return;
        }
        await handleMedia(req, res, mediaMatch[1], mediaMatch[2], cookies);
        return;
      }

      if (pathname.startsWith("/api/baidu")) {
        errorResponse(res, 404, "未找到百度网盘接口。");
        return;
      }
      // 非百度接口路径交给 Vite 后续中间件；直接使用 handler 时返回 404。
      if (typeof next === "function") {
        next();
        return;
      }
      errorResponse(res, 404, "未找到接口。");
    } catch (error) {
      if (error instanceof BaiduHttpError) {
        if (!res.headersSent) errorResponse(res, error.status, error.message);
        else res.destroy();
        return;
      }
      // 不向客户端暴露内部错误细节，避免凭证/URL 泄漏。
      if (!res.headersSent) errorResponse(res, 500, "百度网盘服务内部错误。");
      else res.destroy();
    }
  };
}

export default createBaiduHandler;
