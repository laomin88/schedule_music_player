// 百度网盘 CLI（bdpan）按需缓存 B 方案：状态/目录/下载缓存/同源媒体。
// 纯 Node http 异步 handler，不依赖框架。所有 CLI 调用只经 execFile 固定参数，
// 使用 bdpan-profile.mjs 提供的独立 profile（bin/cwd/env），绝不读取凭据文件、
// 不拼 shell、不发起登录/授权/更新。缓存只写工作树 .baidu-local/cache，
// 远端文件名不参与本地路径，下载完成后校验大小/摘要并原子发布。

import { execFile as nodeExecFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { findBdpan, getActiveProfile } from "./bdpan-profile.mjs";

export const BDPAN_PREFIX = "/api/baidu/bdpan";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CACHE_ROOT = path.resolve(HERE, "../../.baidu-local/cache");
const REMOTE_ROOT = "/apps/bdpan";
const CACHE_VERSION = 1;

const JSON_BODY_LIMIT = 16 * 1024;
const CLI_JSON_MAX_BYTES = 16 * 1024 * 1024;
const SESSION_TTL_MS = 6 * 60 * 60_000;
const DEFAULT_MAX_CACHE_BYTES = 4 * 1024 * 1024 * 1024;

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

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
// 解码后仍残留 %2f/%5c/%00/%2e 说明是双重编码的分隔符/空字节/点段攻击。
const ENCODED_DANGEROUS_RE = /%(?:2f|5c|00|2e)/i;
const DEFAULT_LIST_LIMIT = 1000;
const MAX_LIST_PAGES = 50;

class BdpanError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------ 通用工具 ------------------------------ */

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""));
  const bufB = Buffer.from(String(b ?? ""));
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

function securityHeaders(extra = {}) {
  return {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...extra,
  };
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...securityHeaders(extraHeaders),
  });
  if (res.req?.method === "HEAD") res.end();
  else res.end(payload);
}

function errorResponse(res, status, message, extraHeaders) {
  sendJson(res, status, { error: message }, extraHeaders);
}

function extOf(name) {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

function mediaKind(name, category) {
  const ext = extOf(name);
  if (category === 1 || VIDEO_EXTS.has(ext)) return { video: true };
  if (category === 2 || AUDIO_EXTS.has(ext)) return { video: false };
  return null;
}

function safeMediaType(name) {
  return MEDIA_TYPES[extOf(name)] ?? "application/octet-stream";
}

// 远端路径必须是规范绝对路径：无反斜杠/空字节/编码穿越/点段，且不越界。
function normalizeRemotePath(input) {
  if (typeof input !== "string" || input.length === 0 || input.length > 4096) return null;
  if (!input.startsWith("/") || input.includes("\0") || input.includes("\\")) return null;
  if (ENCODED_DANGEROUS_RE.test(input)) return null;
  const stack = [];
  for (const segment of input.split("/")) {
    if (segment === "") continue;
    if (segment === "." || segment === "..") return null;
    stack.push(segment);
  }
  const normalized = `/${stack.join("/")}`;
  return normalized === input ? normalized : null;
}

function isWithinRoot(target, root) {
  return target === root || target.startsWith(`${root}/`);
}

// Node 22.12+ reviver 的 context.source 可把超过 Number.MAX_SAFE_INTEGER 的
// int64 fs_id/fsid/id 原样保留为十进制字符串，避免精度损失或 id 冲突。
function parseJson(text) {
  try {
    return JSON.parse(text, function revive(key, value, context) {
      if (
        (key === "fs_id" || key === "fsid" || key === "id") &&
        context &&
        typeof context.source === "string" &&
        /^-?\d+$/.test(context.source)
      ) {
        return context.source;
      }
      return value;
    });
  } catch {
    return null;
  }
}

// CLI 可能以退出码 0 返回业务错误对象；errno/error_code 非零或存在 error 都视为失败。
function cliBusinessError(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (payload.error !== undefined && payload.error !== null && payload.error !== false && payload.error !== "") {
    return true;
  }
  // 兼容 errno / error_code / code；code:0 或 "0" 仍是成功。
  for (const code of [payload.errno, payload.error_code, payload.code]) {
    if (code === undefined || code === null || code === false) continue;
    if (!Number.isFinite(Number(code)) || Number(code) !== 0) return true;
  }
  return false;
}

function pickAccount(payload) {
  const data = payload?.data && typeof payload.data === "object" ? payload.data : {};
  for (const value of [
    payload?.uk, payload?.account, payload?.user_name, payload?.username,
    data.uk, data.account, data.user_name, data.username,
  ]) {
    if (typeof value === "string" && value) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function listFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  const data = payload?.data;
  if (Array.isArray(data)) return data;
  for (const candidate of [data?.list, payload?.list, data?.items, payload?.items]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return null;
}

function parseListEntry(raw, dir) {
  if (!raw || typeof raw !== "object") return null;
  const idValue = raw.fs_id ?? raw.id ?? raw.fsid;
  const id = idValue === undefined || idValue === null ? "" : String(idValue);
  if (!ID_RE.test(id)) return null;

  const rawPath = raw.path ?? raw.server_path ?? raw.remote_path;
  const remotePath = normalizeRemotePath(typeof rawPath === "string" ? rawPath : "");
  if (!remotePath || !isWithinRoot(remotePath, REMOTE_ROOT)) return null;
  // 只收录当前目录的直接子项，拒绝任意深度的越层条目。
  const parent = remotePath.slice(0, remotePath.lastIndexOf("/")) || "/";
  if (parent !== dir) return null;

  const flag = (value) => value === 1 || value === true || value === "1";
  const isDir =
    flag(raw.isdir) || flag(raw.is_dir) || flag(raw.isDir) ||
    raw.type === "folder" || raw.type === "dir";

  let name = typeof raw.server_filename === "string" ? raw.server_filename
    : typeof raw.name === "string" ? raw.name : "";
  if (!name) name = remotePath.slice(remotePath.lastIndexOf("/") + 1);
  if (!name || name.includes("/") || name.includes("\\") || name.includes("\0")) return null;

  const sizeValue = Number(raw.size ?? raw.length ?? 0);
  const size = Number.isFinite(sizeValue) && sizeValue >= 0 ? sizeValue : 0;
  const category = Number(raw.category);
  const kind = isDir ? { video: false } : mediaKind(name, category);
  if (!isDir && !kind) return null;

  const md5 = typeof raw.md5 === "string" && /^[0-9a-fA-F]{32}$/.test(raw.md5)
    ? raw.md5.toLowerCase() : null;
  const mtime = raw.server_mtime ?? raw.mtime;
  const version = md5 ?? (mtime !== undefined && mtime !== null ? String(mtime) : String(size));

  return {
    id,
    path: remotePath,
    name,
    isDir,
    video: kind.video,
    size,
    version,
    md5,
    dir,
  };
}

/* --------------------------- CLI 调用（无 shell） --------------------------- */

function cliErrorMessage(error, action) {
  if (error?.killed || error?.signal || error?.code === "ETIMEDOUT") {
    return new BdpanError(504, `百度网盘${action}超时，请稍后重试。`);
  }
  if (error?.code === "ENOENT") {
    return new BdpanError(503, "未找到 bdpan CLI，请重新安装后再试。");
  }
  return new BdpanError(502, `百度网盘${action}失败，请稍后重试。`);
}

function runCli(execFileImpl, profile, args, timeout) {
  return new Promise((resolve, reject) => {
    try {
      execFileImpl(
        profile.bin,
        args,
        {
          cwd: profile.cwd,
          env: profile.env,
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: CLI_JSON_MAX_BYTES,
          encoding: "utf8",
          windowsHide: true,
        },
        (error, stdout) => {
          // 绝不把 stderr 透出：CLI 输出可能包含路径或凭据。
          if (error) reject(error);
          else resolve(String(stdout ?? ""));
        },
      );
    } catch (error) {
      reject(error);
    }
  });
}

function hashFile(file, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = createHash(algorithm);
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

// 容量检查与发布串行化：未知大小也能在落盘后按实际大小复核上限。
function createMutex() {
  let tail = Promise.resolve();
  return function runLocked(fn) {
    const run = tail.then(fn, fn);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

/* ------------------------------ handler ------------------------------ */

export function createBdpanHandler(options = {}) {
  const findBdpanImpl = options.findBdpan ?? findBdpan;
  const getProfileImpl = options.getActiveProfile ?? getActiveProfile;
  const execFileImpl = options.execFile ?? nodeExecFile;
  const cacheRoot = path.resolve(options.cacheRoot ?? DEFAULT_CACHE_ROOT);
  const maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
  const sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;
  const whoamiTimeoutMs = options.whoamiTimeoutMs ?? 20_000;
  const listTimeoutMs = options.listTimeoutMs ?? 60_000;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? 10 * 60_000;
  const listLimit = options.listLimit ?? DEFAULT_LIST_LIMIT;
  const runLocked = createMutex();

  // 单机自用：同一时刻只有一个活跃 profile/session；登录切换即轮换。
  let session = null;
  const inflight = new Map(); // cacheKey -> Promise

  function now() {
    return Date.now();
  }

  function readProfile() {
    let profile;
    try {
      profile = getProfileImpl();
    } catch {
      return null;
    }
    if (!profile || typeof profile !== "object") return null;
    if (typeof profile.id !== "string" || !profile.id) return null;
    if (typeof profile.bin !== "string" || !profile.bin) return null;
    return profile;
  }

  function available() {
    try {
      return Boolean(findBdpanImpl());
    } catch {
      return false;
    }
  }

  function destroySession() {
    if (!session) return;
    for (const stream of session.streams) {
      try {
        stream.destroy();
      } catch {
        /* 忽略 */
      }
    }
    session = null;
  }

  function createSession(profile, account) {
    session = {
      publicId: randomBytes(24).toString("base64url"),
      profileId: profile.id,
      account: account ?? null,
      items: new Map(), // id -> { id, path, name, size, version, md5, video }
      expiresAt: now() + sessionTtlMs,
      streams: new Set(),
    };
    return session;
  }

  function requireSession(sessionId) {
    const profile = readProfile();
    if (!profile) throw new BdpanError(401, "尚未登录百度网盘，请在 player 目录运行 npm run baidu:login。");
    if (!session) throw new BdpanError(401, "会话不存在或已过期，请重新打开按需缓存。");
    if (!safeEqual(session.profileId, profile.id)) {
      destroySession();
      throw new BdpanError(401, "百度网盘登录已切换，请重新打开按需缓存。");
    }
    if (session.expiresAt <= now()) {
      destroySession();
      throw new BdpanError(401, "会话已过期，请重新打开按需缓存。");
    }
    if (sessionId !== undefined && !safeEqual(session.publicId, sessionId)) {
      throw new BdpanError(401, "会话不匹配，请重新打开按需缓存。");
    }
    session.expiresAt = now() + sessionTtlMs;
    return { session, profile };
  }

  async function whoami(profile) {
    let stdout;
    try {
      stdout = await runCli(
        execFileImpl,
        profile,
        ["whoami", "--json", "--no-check-update"],
        whoamiTimeoutMs,
      );
    } catch (error) {
      throw cliErrorMessage(error, "登录状态检测");
    }
    const payload = parseJson(stdout.trim());
    if (!payload || typeof payload !== "object") {
      throw new BdpanError(502, "无法识别百度网盘登录状态，请重新运行 npm run baidu:login。");
    }
    const ok = payload.authenticated === true && payload.has_valid_token === true;
    return { ok, account: ok ? pickAccount(payload) : null };
  }

  /* ------------------------------ status ------------------------------ */

  async function handleStatus(res) {
    if (!available()) {
      destroySession();
      sendJson(res, 200, {
        available: false,
        connected: false,
        error: "未检测到 bdpan CLI，请先安装后再使用按需缓存。",
      });
      return;
    }
    const profile = readProfile();
    if (!profile) {
      destroySession();
      let hasActiveProfile = false;
      try {
        hasActiveProfile = Boolean(getProfileImpl());
      } catch {
        hasActiveProfile = false;
      }
      sendJson(res, 200, {
        available: !hasActiveProfile,
        connected: false,
        error: hasActiveProfile
          ? "已登录 profile 缺少 bdpan CLI，请重新安装后再使用按需缓存。"
          : "尚未登录百度网盘，请在 player 目录运行 npm run baidu:login。",
      });
      return;
    }
    let auth;
    try {
      auth = await whoami(profile);
    } catch (error) {
      destroySession();
      sendJson(res, 200, {
        available: true,
        connected: false,
        error:
          error instanceof BdpanError && error.status === 504
            ? "检测百度网盘登录状态超时，请稍后重试。"
            : "无法验证百度网盘登录状态，请在 player 目录运行 npm run baidu:login。",
      });
      return;
    }
    if (!auth.ok) {
      destroySession();
      sendJson(res, 200, {
        available: true,
        connected: false,
        error: "百度网盘未登录或登录已过期，请在 player 目录运行 npm run baidu:login。",
      });
      return;
    }
    if (!session || !safeEqual(session.profileId, profile.id) || session.expiresAt <= now()) {
      destroySession();
      createSession(profile, auth.account);
    } else {
      session.account = auth.account ?? session.account;
      session.expiresAt = now() + sessionTtlMs;
    }
    sendJson(res, 200, {
      available: true,
      connected: true,
      sessionId: session.publicId,
    });
  }

  /* ------------------------------- list ------------------------------- */

  async function handleList(res, url) {
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    const { session: current, profile } = requireSession(sessionId);

    const rawDir = url.searchParams.get("dir") ?? REMOTE_ROOT;
    const dir = normalizeRemotePath(rawDir);
    if (!dir) throw new BdpanError(400, "目录路径无效，已拒绝越界访问。");
    if (!isWithinRoot(dir, REMOTE_ROOT)) {
      throw new BdpanError(403, "无权访问该目录：仅支持 /apps/bdpan 内目录。");
    }

    // CLI 默认 limit=1000；内部有界分页，避免大目录被静默截断或无上限循环。
    const upstream = [];
    let start = 0;
    let complete = false;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      let stdout;
      try {
        stdout = await runCli(
          execFileImpl,
          profile,
          [
            "ls", dir, "--json",
            "--start", String(start),
            "--limit", String(listLimit),
            "--no-check-update",
          ],
          listTimeoutMs,
        );
      } catch (error) {
        throw cliErrorMessage(error, "目录读取");
      }
      const payload = parseJson(stdout.trim());
      if (payload === null || cliBusinessError(payload)) {
        throw new BdpanError(502, "百度网盘目录读取失败，请稍后重试。");
      }
      const pageItems = listFromPayload(payload);
      if (!pageItems) throw new BdpanError(502, "百度网盘目录数据格式无法识别。");
      upstream.push(...pageItems);
      if (pageItems.length < listLimit) {
        complete = true;
        break;
      }
      start += pageItems.length;
    }
    if (!complete) throw new BdpanError(502, "目录条目过多，无法完整读取。");

    // 异步 ls 期间若已换号/换会话，旧列表不得返回，也不得覆盖新会话。
    const verified = requireSession(sessionId);
    if (verified.session !== current) {
      throw new BdpanError(401, "会话已切换，请重新打开按需缓存。");
    }

    const seen = new Set();
    const publicItems = [];
    const fileRecords = new Map();
    for (const raw of upstream) {
      const item = parseListEntry(raw, dir);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      if (!item.isDir) {
        fileRecords.set(item.id, {
          id: item.id,
          path: item.path,
          name: item.name,
          size: item.size,
          version: item.version,
          md5: item.md5,
          video: item.video,
        });
      }
      publicItems.push(item);
    }
    // 同一会话内跨目录导航时保留已列出文件，媒体 URL 不因再次列目录失效。
    current.items = new Map([...(current.items ?? []), ...fileRecords]);

    const items = await Promise.all(
      publicItems.map(async (item) => {
        const base = {
          id: item.id,
          path: item.path,
          name: item.name,
          isDir: item.isDir,
          video: item.video,
          size: item.size,
        };
        if (item.isDir) return base;
        const record = fileRecords.get(item.id);
        const cached = await inspectCache(profile, record);
        return { ...base, cached: Boolean(cached) };
      }),
    );

    if (requireSession(sessionId).session !== current) {
      throw new BdpanError(401, "会话已切换，请重新打开按需缓存。");
    }
    sendJson(res, 200, { items, nextStart: null });
  }

  /* ------------------------------ cache ------------------------------ */

  function cacheKey(profile, item) {
    return sha256(
      [profile.id, item.id, item.path, item.size, item.version].join("\n"),
    );
  }

  function entryPaths(profile, key) {
    const dir = path.join(cacheRoot, sha256(profile.id).slice(0, 32));
    return {
      dir,
      bin: path.join(dir, `${key}.bin`),
      meta: path.join(dir, `${key}.json`),
    };
  }

  async function inspectCache(profile, item) {
    if (!item || item.isDir) return null;
    const key = cacheKey(profile, item);
    const { bin, meta } = entryPaths(profile, key);
    try {
      const [stat, rawMeta] = await Promise.all([
        fs.lstat(bin),
        fs.readFile(meta, "utf8"),
      ]);
      if (!stat.isFile()) return null;
      const record = parseJson(rawMeta);
      if (!record || record.version !== CACHE_VERSION) return null;
      if (record.profileId !== profile.id) return null;
      if (record.id !== item.id || record.path !== item.path) return null;
      if (record.size !== item.size || record.itemVersion !== item.version) return null;
      if (item.size > 0 && stat.size !== item.size) return null;
      if (item.size === 0 && (record.actualSize !== stat.size || stat.size <= 0)) return null;
      if (stat.size <= 0) return null;
      return { bin, key, size: stat.size, record };
    } catch {
      return null;
    }
  }

  async function cacheEntries() {
    const entries = [];
    let dirs = [];
    try {
      dirs = await fs.readdir(cacheRoot, { withFileTypes: true });
    } catch {
      return entries;
    }
    for (const dir of dirs) {
      if (!dir.isDirectory() || dir.name === ".staging") continue;
      const dirPath = path.join(cacheRoot, dir.name);
      let files = [];
      try {
        files = await fs.readdir(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith(".bin")) continue;
        const key = file.name.slice(0, -4);
        if (!/^[0-9a-f]{64}$/.test(key)) continue;
        const bin = path.join(dirPath, file.name);
        let stat;
        try {
          stat = await fs.lstat(bin);
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;
        entries.push({ bin, meta: path.join(dirPath, `${key}.json`), key, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
    return entries;
  }

  async function enforceCapacity(incomingSize, keepKey) {
    if (incomingSize > maxCacheBytes) {
      throw new BdpanError(413, "该文件超过本地缓存容量上限，无法缓存。");
    }
    const entries = await cacheEntries();
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (total + incomingSize <= maxCacheBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total + incomingSize <= maxCacheBytes) break;
      if (entry.key === keepKey || inflight.has(entry.key)) continue;
      try {
        await fs.unlink(entry.bin);
        await fs.unlink(entry.meta).catch(() => {});
      } catch {
        continue;
      }
      total -= entry.size;
    }
    if (total + incomingSize > maxCacheBytes) {
      throw new BdpanError(507, "本地缓存空间不足，请先清理后重试。");
    }
  }

  async function downloadOnce(profile, item, key) {
    const stagingRoot = path.join(cacheRoot, ".staging");
    await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    const workDir = await fs.mkdtemp(path.join(stagingRoot, "d-"));
    const target = path.join(workDir, "payload.part");
    let published = false;
    try {
      let stdout;
      try {
        stdout = await runCli(
          execFileImpl,
          profile,
          ["download", item.path, target, "--json", "--no-check-update"],
          downloadTimeoutMs,
        );
      } catch (error) {
        throw cliErrorMessage(error, "下载");
      }
      // 退出码 0 也可能是业务失败（errno/error 非零），此时不得发布文件。
      const output = stdout.trim() ? parseJson(stdout.trim()) : null;
      if (output && cliBusinessError(output)) {
        throw new BdpanError(502, "百度网盘下载失败，请稍后重试。");
      }
      // 换号/登出后丢弃本次下载。
      const latest = readProfile();
      if (!latest || !safeEqual(latest.id, profile.id)) {
        throw new BdpanError(401, "百度网盘登录已切换，请重新打开按需缓存。");
      }

      let stat;
      try {
        stat = await fs.lstat(target);
      } catch {
        throw new BdpanError(502, "百度网盘下载未生成文件，请稍后重试。");
      }
      if (!stat.isFile() || stat.size <= 0) {
        throw new BdpanError(502, "百度网盘下载结果无效，请稍后重试。");
      }
      if (stat.size > maxCacheBytes) {
        throw new BdpanError(413, "该文件超过本地缓存容量上限，无法缓存。");
      }
      if (item.size > 0 && stat.size !== item.size) {
        throw new BdpanError(502, "下载文件大小与目录信息不一致，已丢弃。");
      }
      if (item.md5) {
        const digest = await hashFile(target, "md5");
        if (digest !== item.md5) {
          throw new BdpanError(502, "下载文件校验失败，已丢弃。");
        }
      }
      // 目标必须仍在工作目录内且是普通文件，防止 CLI 写入越界。
      const realTarget = await fs.realpath(target);
      const realWork = await fs.realpath(workDir);
      if (!isWithinRoot(realTarget, realWork)) {
        throw new BdpanError(502, "下载结果路径异常，已丢弃。");
      }
      // 未知大小也按落盘后的实际大小复核容量（调用方已串行化）。
      await enforceCapacity(stat.size, key);

      const { dir, bin, meta } = entryPaths(profile, key);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.rename(realTarget, bin);
      published = true;
      const record = {
        version: CACHE_VERSION,
        profileId: profile.id,
        id: item.id,
        path: item.path,
        name: item.name,
        size: item.size,
        actualSize: stat.size,
        itemVersion: item.version,
        createdAt: now(),
      };
      const metaTmp = path.join(workDir, "entry.json");
      await fs.writeFile(metaTmp, JSON.stringify(record), { mode: 0o600 });
      await fs.rename(metaTmp, meta);
      return { bin, key, size: stat.size, record };
    } catch (error) {
      if (published) {
        const { bin, meta } = entryPaths(profile, key);
        await fs.unlink(bin).catch(() => {});
        await fs.unlink(meta).catch(() => {});
      }
      throw error;
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function ensureCached(profile, item) {
    const existing = await inspectCache(profile, item);
    if (existing) return existing;
    const key = cacheKey(profile, item);
    if (inflight.has(key)) return inflight.get(key);

    const task = runLocked(async () => {
      // 串行容量检查 + 下载，未知大小也不会与其他任务叠加突破上限。
      await enforceCapacity(item.size, key);
      let lastError;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return await downloadOnce(profile, item, key);
        } catch (error) {
          lastError = error;
          if (error instanceof BdpanError && error.status === 401) break;
        }
      }
      throw lastError ?? new BdpanError(502, "百度网盘下载失败，请稍后重试。");
    }).finally(() => inflight.delete(key));

    inflight.set(key, task);
    return task;
  }

  async function readJsonBody(req) {
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      throw new BdpanError(415, "请求必须使用 application/json。");
    }
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > JSON_BODY_LIMIT) {
      throw new BdpanError(413, "请求体过大。");
    }
    const chunks = [];
    let total = 0;
    let tooBig = false;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > JSON_BODY_LIMIT) {
        tooBig = true;
        continue;
      }
      chunks.push(chunk);
    }
    if (tooBig) throw new BdpanError(413, "请求体过大。");
    const payload = parseJson(Buffer.concat(chunks).toString("utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new BdpanError(400, "请求体不是有效的 JSON 对象。");
    }
    return payload;
  }

  async function handleCache(req, res) {
    const payload = await readJsonBody(req);
    const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
    const id = typeof payload.id === "string" ? payload.id : "";
    if (!SESSION_ID_RE.test(sessionId)) throw new BdpanError(400, "会话标识无效。");
    if (!ID_RE.test(id)) throw new BdpanError(400, "文件标识无效。");

    const { session: current, profile } = requireSession(sessionId);
    const item = current.items.get(id);
    if (!item) {
      throw new BdpanError(403, "仅可缓存本次目录中已列出的文件，请先刷新目录。");
    }

    const entry = await ensureCached(profile, item);
    // 异步下载期间换号/轮换会话：旧会话不得拿到缓存 URL。
    if (requireSession(sessionId).session !== current) {
      throw new BdpanError(401, "会话已切换，请重新打开按需缓存。");
    }
    sendJson(res, 200, {
      url: `${BDPAN_PREFIX}/media/${current.publicId}/${encodeURIComponent(item.id)}`,
      size: entry.size,
    });
  }

  /* ------------------------------- media ------------------------------- */

  function parseRange(header, size) {
    if (!header) return null;
    if (typeof header !== "string" || header.includes(",")) return "invalid";
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (!match) return "invalid";
    const [, startText, endText] = match;
    if (startText === "" && endText === "") return "invalid";
    if (size <= 0) return "invalid";
    let start;
    let end;
    if (startText === "") {
      const suffix = Number(endText);
      if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(startText);
      if (!Number.isFinite(start)) return "invalid";
      end = endText === "" ? size - 1 : Math.min(Number(endText), size - 1);
      if (!Number.isFinite(end) || start > end || start >= size) return "invalid";
    }
    return { start, end };
  }

  async function handleMedia(req, res, sessionId, id) {
    if (!SESSION_ID_RE.test(sessionId)) throw new BdpanError(400, "会话标识无效。");
    if (!ID_RE.test(id)) throw new BdpanError(400, "文件标识无效。");

    const { session: current, profile } = requireSession(sessionId);
    const item = current.items.get(id);
    if (!item) throw new BdpanError(404, "该文件未缓存，请先按需缓存。");
    const entry = await inspectCache(profile, item);
    if (!entry) throw new BdpanError(404, "本地缓存已失效，请重新缓存后再播放。");
    // 异步探测缓存后再次核对会话/profile，旧 URL 不得继续访问。
    if (requireSession(sessionId).session !== current) {
      throw new BdpanError(401, "会话已切换，请重新打开按需缓存。");
    }

    const size = entry.size;
    const range = parseRange(req.headers.range, size);
    if (range === "invalid") {
      errorResponse(res, 416, "请求的播放范围无效。", {
        "content-range": `bytes */${size}`,
        "accept-ranges": "bytes",
      });
      return;
    }

    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const status = range ? 206 : 200;
    const headers = {
      "content-type": safeMediaType(item.name),
      "content-length": String(end - start + 1),
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "content-disposition": "inline",
      "x-content-type-options": "nosniff",
    };
    if (range) headers["content-range"] = `bytes ${start}-${end}/${size}`;

    if (req.method === "HEAD") {
      res.writeHead(status, headers);
      res.end();
      return;
    }

    res.writeHead(status, headers);
    const stream = createReadStream(entry.bin, { start, end });
    current.streams.add(stream);
    const release = () => current.streams.delete(stream);
    stream.once("close", release);
    stream.once("error", () => {
      release();
      if (!res.destroyed) res.destroy();
    });
    try {
      await pipeline(stream, res);
    } catch {
      if (!res.destroyed) res.destroy();
    } finally {
      release();
    }
  }

  /* ------------------------------- 路由 ------------------------------- */

  return async function handler(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1:8787");
    const pathname = url.pathname;

    try {
      if (pathname === `${BDPAN_PREFIX}/status`) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET, HEAD" });
          return;
        }
        await handleStatus(res);
        return;
      }
      if (pathname === `${BDPAN_PREFIX}/list`) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET, HEAD" });
          return;
        }
        await handleList(res, url);
        return;
      }
      if (pathname === `${BDPAN_PREFIX}/cache`) {
        if (req.method !== "POST") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "POST" });
          return;
        }
        await handleCache(req, res);
        return;
      }
      const mediaMatch = new RegExp(`^${BDPAN_PREFIX}/media/([^/]+)/([^/]+)$`).exec(pathname);
      if (mediaMatch) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          errorResponse(res, 405, "不支持的请求方法。", { allow: "GET, HEAD" });
          return;
        }
        await handleMedia(req, res, mediaMatch[1], mediaMatch[2]);
        return;
      }
      errorResponse(res, 404, "未找到百度网盘缓存接口。");
    } catch (error) {
      if (error instanceof BdpanError) {
        if (!res.headersSent) errorResponse(res, error.status, error.message);
        else res.destroy();
        return;
      }
      // 不暴露内部细节，避免路径/CLI 输出泄漏。
      if (!res.headersSent) errorResponse(res, 500, "百度网盘缓存服务内部错误。");
      else res.destroy();
    }
  };
}

export default createBdpanHandler;
