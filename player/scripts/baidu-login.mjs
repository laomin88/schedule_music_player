// 百度网盘 CLI 登录向导（npm run baidu:login）。
// 在真实 TTY 中由用户亲自完成 CLI 授权；向导只透传终端输出，
// 不捕获/打印授权链接与凭据，也不向网页回传任何内容。
// 授权完成后用只读命令领取会话并校验，通过后才原子切换 active-profile。

import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCAL_DIR,
  buildProfileEnv,
  createProfileId,
  findBdpan,
  prepareProfile,
  setActiveProfile,
} from "../server/bdpan-profile.mjs";

const LOGIN_ARGS = ["login", "--no-check-update"];
const LS_ARGS = ["ls", "/apps/bdpan/", "--json", "--no-check-update"];
const WHOAMI_ARGS = ["whoami", "--json", "--no-check-update"];
const MAX_CAPTURE = 4 * 1024 * 1024;

export function execBdpan(bin, args, options = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolvePromise({ code: -1, signal: null, stdout: "", stderr: "" });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    const collect = (current, chunk) =>
      current.length >= MAX_CAPTURE ? current : (current + chunk).slice(0, MAX_CAPTURE);

    child.stdout?.on("data", (chunk) => {
      stdout = collect(stdout, chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk) => {
      stderr = collect(stderr, chunk.toString("utf8"));
    });

    const finish = (code, signal = null) => {
      if (settled) return;
      settled = true;
      resolvePromise({ code, signal, stdout, stderr });
    };
    child.on("error", () => finish(-1));
    child.on("close", (code, signal) => {
      finish(typeof code === "number" ? code : signal ? -1 : 0, signal ?? null);
    });
  });
}

function parseJsonObject(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    // 某些 CLI 版本可能在 JSON 前后附带提示行，逐行回退解析。
  }
  const lines = trimmed.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // ignore
    }
  }
  return null;
}

export function isAuthenticated(stdout) {
  const data = parseJsonObject(stdout);
  return Boolean(data && data.authenticated === true && data.has_valid_token === true);
}

function createPrompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return {
    ask: (question) => rl.question(question),
    close: () => rl.close(),
  };
}

function isCancel(answer) {
  const value = String(answer ?? "").trim().toLowerCase();
  return value === "q" || value === "quit" || value === "取消";
}

export async function runLoginWizard(options = {}) {
  const localDir = options.localDir ?? LOCAL_DIR;
  const bdpan = options.bdpan ?? findBdpan({ localDir });
  const exec = options.exec ?? execBdpan;
  const print = options.print ?? ((line) => process.stdout.write(`${line}\n`));
  const interactive =
    options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (!interactive) {
    print("请在真实终端中运行 npm run baidu:login，以便由你本人确认百度授权。");
    return { ok: false, reason: "not-tty" };
  }
  if (!bdpan) {
    print("未找到 bdpan CLI，请先完成项目内官方安装（.baidu-local/bin/bdpan 或 PATH）。");
    return { ok: false, reason: "missing-bdpan" };
  }

  const id = createProfileId();
  const paths = prepareProfile(id, { localDir });
  const env = buildProfileEnv(id, { localDir });
  let prompter = null;

  try {
    print("开始新的百度网盘登录（隔离配置，不会影响现有登录）。");
    print("请在终端按提示确认授权，并在浏览器打开 CLI 给出的链接。");
    print("授权链接只会显示在本终端；本向导不会记录或上传链接与凭据。");

    const login = await exec(bdpan, LOGIN_ARGS, { cwd: paths.cwd, env, inherit: true });
    // 官方 3.9 在给出待用户处理的网页授权链接时可能以正数状态退出。
    // 只有正数退出且没有信号终止，才允许用户手动确认后继续。
    const pending = login.code > 0 && !login.signal;
    if (login.code !== 0 && !pending) {
      print("登录命令未完成，旧登录配置保持不变。");
      return { ok: false, reason: "login-failed" };
    }

    // login 子进程退出后才创建 readline，避免抢占它的 stdin / 破坏 TTY 模式。
    prompter = options.ask ? null : (options.createPrompter ?? createPrompter)();
    const ask = options.ask ?? prompter.ask;

    if (pending) {
      print(
        "CLI 以非零状态返回待处理登录。仅当你刚刚拿到授权链接并已在浏览器完成授权时，输入“继续”尝试领取；直接回车、q 或其他内容都会取消。",
      );
      let answer;
      try {
        answer = await ask("> ");
      } catch {
        answer = "";
      }
      if (String(answer).trim() !== "继续") {
        print("已取消，旧登录配置保持不变。");
        return { ok: false, reason: "cancelled" };
      }
    } else {
      print("网页授权完成后，回到此终端按回车继续；输入 q 取消。");
    }

    let skipPrompt = pending;
    for (;;) {
      if (!skipPrompt) {
        let answer;
        try {
          answer = await ask("> ");
        } catch {
          answer = "q";
        }
        if (isCancel(answer)) {
          print("已取消，旧登录配置保持不变。");
          return { ok: false, reason: "cancelled" };
        }
      }
      skipPrompt = false;

      // 只读业务命令：领取网页授权结果，原始输出不打印。
      const claim = await exec(bdpan, LS_ARGS, { cwd: paths.cwd, env });
      // ls 可能因目录为空等原因失败；最终是否成功只以 whoami 为准。
      const whoami = await exec(bdpan, WHOAMI_ARGS, { cwd: paths.cwd, env });
      if (whoami.code === 0 && isAuthenticated(whoami.stdout)) {
        setActiveProfile(id, { localDir });
        print("登录校验通过，已切换百度网盘配置。");
        return { ok: true, id, bin: bdpan, cwd: paths.cwd, env };
      }

      if (claim.code !== 0) {
        print("尚未领取到有效会话，请确认网页授权已完成。按回车重试，输入 q 取消。");
      } else {
        print("登录校验尚未通过。按回车重试，输入 q 取消。");
      }
    }
  } finally {
    prompter?.close();
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath && resolve(modulePath) === invokedPath) {
  runLoginWizard()
    .then((result) => {
      if (!result.ok) process.exitCode = 1;
    })
    .catch(() => {
      process.stderr.write("登录向导未完成，请重试。\n");
      process.exitCode = 1;
    });
}
