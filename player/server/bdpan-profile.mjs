// 百度网盘 CLI 的隔离 profile 管理。
// 每个 profile 拥有独立的 HOME / XDG_CONFIG_HOME / TMPDIR / BDPAN_CONFIG_DIR / cwd；
// active-profile 只保存随机 id，并通过临时文件 + rename 原子切换。
// 本模块不读取任何 token 或登录配置，只负责定位当前 CLI 会话。

import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PLAYER_DIR = dirname(SERVER_DIR);
const WORKTREE_DIR = dirname(PLAYER_DIR);

export const LOCAL_DIR = join(WORKTREE_DIR, ".baidu-local");
export const ACTIVE_PROFILE_FILE = join(LOCAL_DIR, "active-profile");

const PROFILE_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const DEFAULT_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const PRIVATE_MODE = 0o700;
const ACTIVE_MODE = 0o600;

function isExecutableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(pathValue) {
  for (const entry of String(pathValue ?? "").split(delimiter)) {
    if (!entry) continue;
    const candidate = resolve(entry, "bdpan");
    if (isExecutableFile(candidate)) return candidate;
  }
  return "";
}

export function createProfileId() {
  // 24 字节随机数，base64url 后为 32 个不可猜测字符。
  return randomBytes(24).toString("base64url");
}

export function findBdpan(options = {}) {
  const localDir = options.localDir ?? LOCAL_DIR;
  const local = resolve(join(localDir, "bin", "bdpan"));
  if (isExecutableFile(local)) return local;
  const pathValue = options.pathEnv ?? options.baseEnv?.PATH ?? process.env.PATH ?? "";
  return findOnPath(pathValue);
}

export function profilePaths(profileId, options = {}) {
  if (typeof profileId !== "string" || !PROFILE_ID_RE.test(profileId)) {
    throw new TypeError("非法的百度网盘 profile id。");
  }
  const localDir = options.localDir ?? LOCAL_DIR;
  const dir = join(localDir, "profiles", profileId);
  return {
    id: profileId,
    dir,
    home: join(dir, "home"),
    xdgConfig: join(dir, "config"),
    tmp: join(dir, "tmp"),
    bdpanConfig: join(dir, "bdpan"),
    cwd: join(dir, "cwd"),
  };
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_MODE });
  chmodSync(dir, PRIVATE_MODE);
}

export function prepareProfile(profileId, options = {}) {
  const paths = profilePaths(profileId, options);
  for (const dir of [paths.dir, paths.home, paths.xdgConfig, paths.tmp, paths.bdpanConfig, paths.cwd]) {
    ensurePrivateDir(dir);
  }
  return paths;
}

export function buildProfileEnv(profileId, options = {}) {
  const baseEnv = options.baseEnv ?? process.env;
  const paths = profilePaths(profileId, options);
  const env = {
    PATH: baseEnv.PATH || DEFAULT_PATH,
    HOME: paths.home,
    TMPDIR: paths.tmp,
    XDG_CONFIG_HOME: paths.xdgConfig,
    BDPAN_CONFIG_DIR: paths.bdpanConfig,
    LANG: baseEnv.LANG || "en_US.UTF-8",
  };
  // 仅透传终端类型，便于 CLI 在交互终端正常显示；不传递其他环境变量。
  if (baseEnv.TERM) env.TERM = baseEnv.TERM;
  return env;
}

export function getActiveProfile(options = {}) {
  const localDir = options.localDir ?? LOCAL_DIR;
  let id;
  try {
    id = readFileSync(join(localDir, "active-profile"), "utf8").trim();
  } catch {
    return null;
  }
  if (!PROFILE_ID_RE.test(id)) return null;

  const paths = profilePaths(id, { localDir });
  try {
    if (!statSync(paths.dir).isDirectory() || !statSync(paths.cwd).isDirectory()) return null;
  } catch {
    return null;
  }

  return {
    id,
    bin: findBdpan({ ...options, localDir }),
    cwd: paths.cwd,
    env: buildProfileEnv(id, { ...options, localDir }),
  };
}

function writeActiveProfile(localDir, profileId) {
  mkdirSync(localDir, { recursive: true, mode: PRIVATE_MODE });
  const target = join(localDir, "active-profile");
  const temp = join(localDir, `.active-profile-${randomBytes(8).toString("hex")}`);
  let fd;
  try {
    fd = openSync(temp, "wx", ACTIVE_MODE);
    writeSync(fd, profileId);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
    chmodSync(target, ACTIVE_MODE);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // ignore
    }
    throw error;
  }
}

export function setActiveProfile(profileId, options = {}) {
  const localDir = options.localDir ?? LOCAL_DIR;
  const paths = profilePaths(profileId, { localDir });
  if (!statSync(paths.dir).isDirectory()) {
    throw new Error("百度网盘 profile 不存在。");
  }
  writeActiveProfile(localDir, profileId);
  return profileId;
}
