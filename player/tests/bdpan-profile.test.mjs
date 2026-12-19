import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildProfileEnv,
  createProfileId,
  findBdpan,
  getActiveProfile,
  prepareProfile,
  profilePaths,
  setActiveProfile,
} from "../server/bdpan-profile.mjs";
import { isAuthenticated, runLoginWizard } from "../scripts/baidu-login.mjs";

const CACHE_ROOT = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));

function tempDir(t) {
  mkdirSync(CACHE_ROOT, { recursive: true });
  const dir = mkdtempSync(join(CACHE_ROOT, "bdpan-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function installFakeBdpan(localDir) {
  const dir = join(localDir, "bin");
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "bdpan");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return bin;
}

function makeOldProfile(localDir) {
  const oldId = createProfileId();
  const paths = prepareProfile(oldId, { localDir });
  setActiveProfile(oldId, { localDir });
  writeFileSync(join(paths.home, "old-session.marker"), "OLD-SESSION");
  return { oldId, paths };
}

function makeAsker(values) {
  const queue = [...values];
  const ask = async () => {
    ask.count += 1;
    return queue.length ? queue.shift() : "q";
  };
  ask.count = 0;
  return ask;
}

function makeFakeExec({ whoami = [], loginCode = 0, loginSignal = null, lsCode = 0 } = {}) {
  const calls = [];
  let whoamiIndex = 0;
  const exec = async (bin, args, options) => {
    calls.push({ bin, args, options });
    if (args[0] === "login") return { code: loginCode, signal: loginSignal, stdout: "", stderr: "" };
    if (args[0] === "ls") return { code: lsCode, stdout: '{"errno":0,"list":[]}', stderr: "" };
    if (args[0] === "whoami") {
      const response =
        whoami[Math.min(whoamiIndex, whoami.length - 1)] ?? { code: 1, stdout: "", stderr: "" };
      whoamiIndex += 1;
      return { code: response.code ?? 0, stdout: response.stdout ?? "", stderr: response.stderr ?? "" };
    }
    throw new Error(`unexpected command: ${args[0]}`);
  };
  return { calls, exec };
}

async function runWizard(localDir, fake, ask, overrides = {}) {
  const printed = [];
  const result = await runLoginWizard({
    localDir,
    bdpan: overrides.bdpan ?? join(localDir, "bin", "bdpan"),
    exec: fake.exec,
    ask,
    createPrompter: overrides.createPrompter,
    interactive: overrides.interactive ?? true,
    print: (line) => printed.push(line),
  });
  return { result, printed };
}

const VALID_WHOAMI =
  '{"authenticated":true,"has_valid_token":true,"access_token":"RAW-SECRET-MARKER"}';
const INVALID_WHOAMI = '{"authenticated":false,"has_valid_token":false}';

test("findBdpan prefers the worktree binary and getActiveProfile returns isolated env", (t) => {
  const localDir = tempDir(t);
  const bin = installFakeBdpan(localDir);
  assert.equal(findBdpan({ localDir, pathEnv: "/nonexistent" }), bin);

  const id = createProfileId();
  assert.match(id, /^[A-Za-z0-9_-]{16,128}$/);
  assert.notEqual(id, createProfileId());

  const paths = prepareProfile(id, { localDir });
  setActiveProfile(id, { localDir });

  const profile = getActiveProfile({
    localDir,
    pathEnv: "/nonexistent",
    baseEnv: {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/not-used",
      BAIDU_SECRET_KEY: "SHOULD-NOT-LEAK",
      TERM: "",
    },
  });

  assert.equal(profile.id, id);
  assert.equal(profile.bin, bin);
  assert.equal(profile.cwd, paths.cwd);
  assert.deepEqual(profile.env, {
    PATH: "/usr/bin:/bin",
    HOME: paths.home,
    TMPDIR: paths.tmp,
    XDG_CONFIG_HOME: paths.xdgConfig,
    BDPAN_CONFIG_DIR: paths.bdpanConfig,
    LANG: "en_US.UTF-8",
  });
  assert.ok(profile.env.HOME.startsWith(join(localDir, "profiles", id)));

  for (const dir of [
    paths.dir,
    paths.home,
    paths.xdgConfig,
    paths.tmp,
    paths.bdpanConfig,
    paths.cwd,
  ]) {
    assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
  }

  const activeFile = join(localDir, "active-profile");
  assert.equal(readFileSync(activeFile, "utf8"), id);
  assert.equal(statSync(activeFile).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(localDir).filter((name) => name.startsWith(".active-profile-")),
    [],
  );
});

test("findBdpan falls back to PATH and returns empty when absent", (t) => {
  const localDir = tempDir(t);
  const pathDir = tempDir(t);
  const pathBin = join(pathDir, "bdpan");
  writeFileSync(pathBin, "#!/bin/sh\n");
  chmodSync(pathBin, 0o755);

  assert.equal(findBdpan({ localDir, pathEnv: pathDir }), pathBin);
  assert.equal(findBdpan({ localDir, pathEnv: "" }), "");
});

test("getActiveProfile returns null for missing, invalid, or stale profiles", (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  assert.equal(getActiveProfile({ localDir, pathEnv: "" }), null);

  const activeFile = join(localDir, "active-profile");
  writeFileSync(activeFile, "../escape");
  assert.equal(getActiveProfile({ localDir, pathEnv: "" }), null);

  writeFileSync(activeFile, createProfileId());
  assert.equal(getActiveProfile({ localDir, pathEnv: "" }), null);
});

test("getActiveProfile keeps an empty bin when the profile exists but CLI is missing", (t) => {
  const localDir = tempDir(t);
  const id = createProfileId();
  prepareProfile(id, { localDir });
  setActiveProfile(id, { localDir });
  const profile = getActiveProfile({ localDir, pathEnv: "" });
  assert.equal(profile.id, id);
  assert.equal(profile.bin, "");
});

test("buildProfileEnv shares only the minimal isolated environment", (t) => {
  const localDir = tempDir(t);
  const id = createProfileId();
  const paths = profilePaths(id, { localDir });
  const env = buildProfileEnv(id, {
    localDir,
    baseEnv: {
      PATH: "/custom/bin",
      LANG: "zh_CN.UTF-8",
      TERM: "xterm-256color",
      HOME: "/home/real",
      BAIDU_ACCESS_TOKEN: "SHOULD-NOT-LEAK",
    },
  });
  assert.deepEqual(env, {
    PATH: "/custom/bin",
    HOME: paths.home,
    TMPDIR: paths.tmp,
    XDG_CONFIG_HOME: paths.xdgConfig,
    BDPAN_CONFIG_DIR: paths.bdpanConfig,
    LANG: "zh_CN.UTF-8",
    TERM: "xterm-256color",
  });
});

test("isAuthenticated requires top-level authenticated and has_valid_token", () => {
  assert.equal(isAuthenticated('{"authenticated":true,"has_valid_token":true}'), true);
  assert.equal(isAuthenticated('{"data":{"authenticated":true,"has_valid_token":true}}'), false);
  assert.equal(isAuthenticated('{"authenticated":true}'), false);
  assert.equal(isAuthenticated("not json"), false);
});

test("login wizard claims the session then atomically switches profiles", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId, paths: oldPaths } = makeOldProfile(localDir);

  const fake = makeFakeExec({ whoami: [{ stdout: VALID_WHOAMI }] });
  const ask = makeAsker([""]);
  const { result, printed } = await runWizard(localDir, fake, ask);

  assert.equal(result.ok, true);
  assert.notEqual(result.id, oldId);
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), result.id);

  // 旧 profile 与会话内容保持原样。
  assert.ok(existsSync(oldPaths.dir));
  assert.equal(readFileSync(join(oldPaths.home, "old-session.marker"), "utf8"), "OLD-SESSION");

  assert.deepEqual(
    fake.calls.map((call) => call.args.join(" ")),
    [
      "login --no-check-update",
      "ls /apps/bdpan/ --json --no-check-update",
      "whoami --json --no-check-update",
    ],
  );
  assert.equal(fake.calls[0].options.inherit, true);
  assert.ok(fake.calls.every((call) => !call.args.includes("--auth-confirmed")));

  const profileDir = dirname(fake.calls[0].options.cwd);
  assert.equal(profileDir, join(localDir, "profiles", result.id));
  assert.equal(result.cwd, join(profileDir, "cwd"));
  assert.equal(fake.calls[0].options.env.HOME, join(profileDir, "home"));
  assert.equal(fake.calls[0].options.env.TMPDIR, join(profileDir, "tmp"));
  assert.equal(fake.calls[0].options.env.XDG_CONFIG_HOME, join(profileDir, "config"));
  assert.equal(fake.calls[0].options.env.BDPAN_CONFIG_DIR, join(profileDir, "bdpan"));
  assert.ok(!("BAIDU_SECRET_KEY" in fake.calls[0].options.env));

  const output = printed.join("\n");
  assert.ok(!output.includes("RAW-SECRET-MARKER"));
  assert.ok(!output.includes("access_token"));
  assert.ok(!output.includes("https://"));
  assert.ok(!output.includes(result.id));
  assert.ok(output.includes("已切换百度网盘配置"));
  assert.deepEqual(
    readdirSync(localDir).filter((name) => name.startsWith(".active-profile-")),
    [],
  );
});

test("login wizard retries after an incomplete session and only then switches", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId } = makeOldProfile(localDir);

  const fake = makeFakeExec({
    whoami: [{ stdout: INVALID_WHOAMI }, { stdout: VALID_WHOAMI }],
  });
  const ask = makeAsker(["", ""]);
  const { result } = await runWizard(localDir, fake, ask);

  assert.equal(result.ok, true);
  assert.notEqual(result.id, oldId);
  assert.equal(ask.count, 2);
  const commands = fake.calls.map((call) => call.args[0]);
  assert.deepEqual(commands, ["login", "ls", "whoami", "ls", "whoami"]);
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), result.id);
});

test("login wizard cancel right after login leaves the old profile active", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId } = makeOldProfile(localDir);
  const oldActive = readFileSync(join(localDir, "active-profile"), "utf8");

  const fake = makeFakeExec();
  const ask = makeAsker(["q"]);
  const { result, printed } = await runWizard(localDir, fake, ask);

  assert.equal(result.ok, false);
  assert.equal(result.reason, "cancelled");
  assert.equal(oldId, oldActive);
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), oldId);
  assert.deepEqual(
    fake.calls.map((call) => call.args[0]),
    ["login"],
  );
  assert.ok(printed.join("\n").includes("旧登录配置保持不变"));
});

test("login wizard cancel after a failed check leaves the old profile active", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId } = makeOldProfile(localDir);

  const fake = makeFakeExec({ whoami: [{ stdout: INVALID_WHOAMI }] });
  const ask = makeAsker(["", "q"]);
  const { result } = await runWizard(localDir, fake, ask);

  assert.equal(result.ok, false);
  assert.equal(result.reason, "cancelled");
  assert.equal(ask.count, 2);
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), oldId);
  assert.deepEqual(
    fake.calls.map((call) => call.args[0]),
    ["login", "ls", "whoami"],
  );
});

test("login wizard does not switch profiles when login fails or is signal-terminated", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId } = makeOldProfile(localDir);

  const failed = makeFakeExec({ loginCode: -1 });
  const failedRun = await runWizard(localDir, failed, makeAsker([]));
  assert.equal(failedRun.result.ok, false);
  assert.equal(failedRun.result.reason, "login-failed");
  assert.deepEqual(
    failed.calls.map((call) => call.args[0]),
    ["login"],
  );
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), oldId);

  const signaled = makeFakeExec({ loginCode: 2, loginSignal: "SIGINT" });
  const signaledRun = await runWizard(localDir, signaled, makeAsker([]));
  assert.equal(signaledRun.result.ok, false);
  assert.equal(signaledRun.result.reason, "login-failed");
  assert.deepEqual(
    signaled.calls.map((call) => call.args[0]),
    ["login"],
  );
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), oldId);
});

test("login wizard only continues a positive pending login after “继续”", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId } = makeOldProfile(localDir);

  const fake = makeFakeExec({ loginCode: 2, whoami: [{ stdout: VALID_WHOAMI }] });
  const ask = makeAsker(["继续"]);
  const { result, printed } = await runWizard(localDir, fake, ask);

  assert.equal(result.ok, true);
  assert.notEqual(result.id, oldId);
  assert.equal(ask.count, 1);
  assert.deepEqual(
    fake.calls.map((call) => call.args.join(" ")),
    [
      "login --no-check-update",
      "ls /apps/bdpan/ --json --no-check-update",
      "whoami --json --no-check-update",
    ],
  );
  assert.equal(fake.calls[0].options.inherit, true);
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), result.id);
  assert.ok(!printed.join("\n").includes(result.id));
});

test("login wizard cancels a positive pending login on empty input", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId } = makeOldProfile(localDir);

  const fake = makeFakeExec({ loginCode: 2 });
  const ask = makeAsker([""]);
  const { result } = await runWizard(localDir, fake, ask);

  assert.equal(result.ok, false);
  assert.equal(result.reason, "cancelled");
  assert.equal(ask.count, 1);
  assert.deepEqual(
    fake.calls.map((call) => call.args[0]),
    ["login"],
  );
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), oldId);
});

test("login wizard checks whoami even when ls fails and switches only when authenticated", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);
  const { oldId } = makeOldProfile(localDir);

  const fake = makeFakeExec({ lsCode: 1, whoami: [{ stdout: VALID_WHOAMI }] });
  const ask = makeAsker([""]);
  const { result } = await runWizard(localDir, fake, ask);

  assert.equal(result.ok, true);
  assert.notEqual(result.id, oldId);
  assert.deepEqual(
    fake.calls.map((call) => call.args[0]),
    ["login", "ls", "whoami"],
  );
  assert.equal(readFileSync(join(localDir, "active-profile"), "utf8"), result.id);
});

test("login wizard creates the terminal prompt only after login exits", async (t) => {
  const localDir = tempDir(t);
  installFakeBdpan(localDir);

  const events = [];
  const base = makeFakeExec({ whoami: [{ stdout: VALID_WHOAMI }] });
  const fake = {
    calls: base.calls,
    exec: async (bin, args, options) => {
      events.push(`exec:${args[0]}:start`);
      const result = await base.exec(bin, args, options);
      events.push(`exec:${args[0]}:end`);
      return result;
    },
  };
  const createPrompter = () => {
    events.push("prompter");
    return {
      ask: async () => {
        events.push("ask");
        return "";
      },
      close: () => events.push("close"),
    };
  };

  const { result } = await runWizard(localDir, fake, undefined, { createPrompter });

  assert.equal(result.ok, true);
  assert.deepEqual(events, [
    "exec:login:start",
    "exec:login:end",
    "prompter",
    "ask",
    "exec:ls:start",
    "exec:ls:end",
    "exec:whoami:start",
    "exec:whoami:end",
    "close",
  ]);
});

test("login wizard refuses to run without a TTY or without bdpan", async (t) => {
  const localDir = tempDir(t);
  const fake = makeFakeExec();

  const noTty = await runWizard(localDir, fake, makeAsker([]), { interactive: false });
  assert.equal(noTty.result.ok, false);
  assert.equal(noTty.result.reason, "not-tty");
  assert.equal(fake.calls.length, 0);
  assert.ok(!existsSync(join(localDir, "profiles")));

  const noBin = await runWizard(localDir, fake, makeAsker([]), { bdpan: "" });
  assert.equal(noBin.result.ok, false);
  assert.equal(noBin.result.reason, "missing-bdpan");
  assert.equal(fake.calls.length, 0);
  assert.ok(!existsSync(join(localDir, "profiles")));
});
