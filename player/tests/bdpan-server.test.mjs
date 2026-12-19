import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBaiduHandler } from "../server/baidu.mjs";
import { createBdpanHandler } from "../server/bdpan.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE = path.resolve(HERE, "../..");
const TMP_ROOT = path.join(WORKTREE, ".baidu-local", "test-tmp");
const HOST = "127.0.0.1:8787";
const ROOT = "/apps/bdpan";

/* ------------------------------ HTTP 客户端 ------------------------------ */

function rawRequest(port, { method = "GET", path: requestPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: requestPath, headers: { Host: HOST, ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function createClient(port) {
  async function request(method, requestPath, opts = {}) {
    const res = await rawRequest(port, { method, path: requestPath, ...opts });
    const text = res.body.toString("utf8");
    return {
      status: res.status,
      headers: res.headers,
      body: res.body,
      text,
      json: () => JSON.parse(text),
    };
  }
  return {
    request,
    get: (p, o) => request("GET", p, o),
    head: (p, o) => request("HEAD", p, o),
    post: (p, o) => request("POST", p, o),
  };
}

/* -------------------------------- 伪 CLI -------------------------------- */

function md5(data) {
  return createHash("md5").update(data).digest("hex");
}

function makeProfile(id, suffix = id) {
  return {
    id,
    bin: `/virtual/bin/bdpan-${suffix}`,
    cwd: `/virtual/home-${suffix}`,
    env: { PATH: "/virtual/bin:/usr/bin", HOME: `/virtual/home-${suffix}` },
  };
}

function createFakeCli() {
  const fake = {
    available: "/virtual/bin/bdpan",
    profile: null,
    calls: [],
    whoami: { authenticated: true, has_valid_token: true, uk: "100" },
    whoamiRaw: null,
    whoamiError: null,
    lists: new Map(),
    listsRaw: new Map(),
    lsErrors: new Map(),
    lsBizErrors: new Set(),
    lsHook: null,
    downloads: new Map(),
    delayMs: 0,
  };

  fake.execFile = (bin, args, opts, callback) => {
    fake.calls.push({ bin, args: [...args], opts });
    const [command, ...rest] = args;
    const finish = (error, stdout) => {
      setTimeout(() => callback(error, stdout ?? "", ""), fake.delayMs);
    };

    if (command === "whoami") {
      if (fake.whoamiError) finish(fake.whoamiError);
      else finish(null, fake.whoamiRaw ?? JSON.stringify(fake.whoami));
      return;
    }
    if (command === "ls") {
      const dir = rest[0];
      if (fake.lsErrors.has(dir)) {
        finish(fake.lsErrors.get(dir));
        return;
      }
      const emit = () => {
        if (fake.lsBizErrors.has(dir)) {
          finish(null, JSON.stringify({ errno: -6, errmsg: "token expired" }));
          return;
        }
        if (fake.listsRaw.has(dir)) {
          finish(null, fake.listsRaw.get(dir));
          return;
        }
        const all = fake.lists.get(dir) ?? [];
        const startIndex = rest.indexOf("--start");
        const limitIndex = rest.indexOf("--limit");
        const start = startIndex >= 0 ? Number(rest[startIndex + 1]) : 0;
        const limit = limitIndex >= 0 ? Number(rest[limitIndex + 1]) : 1000;
        const page = Array.isArray(all) ? all.slice(start, start + limit) : all;
        finish(null, JSON.stringify(page));
      };
      if (fake.lsHook) fake.lsHook().then(emit, (error) => finish(error));
      else emit();
      return;
    }
    if (command === "download") {
      const [remotePath, target] = rest;
      const spec = fake.downloads.get(remotePath);
      if (!spec) {
        finish({ code: "ENOENT" });
        return;
      }
      if (spec.failures > 0) {
        spec.failures -= 1;
        finish(spec.error ?? { code: "EFAIL" });
        return;
      }
      const write = async () => {
        if (spec.hook) await spec.hook({ remotePath, target });
        if (spec.mode === "symlink") await fs.symlink("/etc/hosts", target);
        else await fs.writeFile(target, spec.writeData ?? spec.data);
      };
      write().then(
        () => finish(null, spec.output ?? JSON.stringify({ ok: true })),
        (error) => finish(error),
      );
      return;
    }
    finish({ code: "EUNKNOWN" });
  };

  return fake;
}

function downloadCalls(fake) {
  return fake.calls.filter((call) => call.args[0] === "download");
}

async function collectBinBytes(root) {
  let total = 0;
  let count = 0;
  let dirs = [];
  try {
    dirs = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return { total, count };
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name === ".staging") continue;
    const dirPath = path.join(root, dir.name);
    let files = [];
    try {
      files = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".bin")) continue;
      const stat = await fs.stat(path.join(dirPath, file.name));
      total += stat.size;
      count += 1;
    }
  }
  return { total, count };
}

function addDownload(fake, remotePath, data, extra = {}) {
  const spec = { data, failures: 0, ...extra };
  fake.downloads.set(remotePath, spec);
  return spec;
}

/* -------------------------------- harness -------------------------------- */

async function startHarness(options = {}) {
  await fs.mkdir(TMP_ROOT, { recursive: true, mode: 0o700 });
  const cacheRoot = await fs.mkdtemp(path.join(TMP_ROOT, "cache-"));
  const fake = createFakeCli();
  fake.profile = options.profile ?? makeProfile("profile-a");
  if (options.available !== undefined) fake.available = options.available;

  const handler = createBdpanHandler({
    findBdpan: () => fake.available,
    getActiveProfile: () => fake.profile,
    execFile: fake.execFile,
    cacheRoot,
    maxCacheBytes: options.maxCacheBytes,
    listLimit: options.listLimit,
  });
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "测试处理器异常" }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    fake,
    cacheRoot,
    client: createClient(server.address().port),
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(cacheRoot, { recursive: true, force: true });
    },
  };
}

async function withHarness(options, fn) {
  const harness = await startHarness(options);
  try {
    await fn(harness);
  } finally {
    await harness.close();
  }
}

async function connected(h) {
  const res = await h.client.get("/api/baidu/bdpan/status");
  assert.equal(res.status, 200, res.text);
  const body = res.json();
  assert.equal(body.connected, true, res.text);
  assert.match(body.sessionId, /^[A-Za-z0-9_-]{16,128}$/);
  return body.sessionId;
}

function listEntry({ id, dir = ROOT, name, isDir = false, data, category }) {
  return {
    fs_id: id,
    path: `${dir}/${name}`,
    server_filename: name,
    isdir: isDir ? 1 : 0,
    size: data ? data.length : 0,
    ...(category !== undefined ? { category } : {}),
    ...(data ? { md5: md5(data) } : {}),
  };
}

function assertJsonError(res, status) {
  assert.equal(res.status, status, res.text);
  const body = res.json();
  assert.equal(typeof body.error, "string");
  assert.ok(body.error.length > 0);
  return body;
}

/* -------------------------------- status -------------------------------- */

test("status：无 CLI 时 available=false，不创建会话", async () => {
  await withHarness({ available: "" }, async (h) => {
    const res = await h.client.get("/api/baidu/bdpan/status");
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body.available, false);
    assert.equal(body.connected, false);
    assert.equal(typeof body.error, "string");
    assert.equal(h.fake.calls.length, 0);
  });
});

test("status：已装未登录提示 npm run baidu:login，伪造 profile 只经 execFile 调用", async () => {
  await withHarness({}, async (h) => {
    h.fake.profile = null;
    const res = await h.client.get("/api/baidu/bdpan/status");
    const body = res.json();
    assert.equal(body.available, true);
    assert.equal(body.connected, false);
    assert.match(body.error, /npm run baidu:login/);
    assert.equal(h.fake.calls.length, 0);

    h.fake.profile = makeProfile("profile-a");
    h.fake.whoami = { authenticated: false, has_valid_token: true };
    const denied = await h.client.get("/api/baidu/bdpan/status");
    assert.equal(denied.json().connected, false);
    assert.match(denied.json().error, /npm run baidu:login/);
  });
});

test("status：whoami 顶层 authenticated/has_valid_token 均 true 才连接，同 profile 复用会话", async () => {
  await withHarness({}, async (h) => {
    const first = await h.client.get("/api/baidu/bdpan/status");
    const body = first.json();
    assert.equal(body.available, true);
    assert.equal(body.connected, true);
    assert.equal(body.error, undefined);

    const second = await h.client.get("/api/baidu/bdpan/status");
    assert.equal(second.json().sessionId, body.sessionId);

    const whoamiCalls = h.fake.calls.filter((call) => call.args[0] === "whoami");
    assert.ok(whoamiCalls.length >= 2);
    for (const call of whoamiCalls) {
      assert.deepEqual(call.args, ["whoami", "--json", "--no-check-update"]);
      assert.equal(call.bin, h.fake.profile.bin);
      assert.equal(call.opts.cwd, h.fake.profile.cwd);
      assert.deepEqual(call.opts.env, h.fake.profile.env);
    }
  });
});

test("status：whoami 输出异常/超时按未登录处理，不泄露细节", async () => {
  await withHarness({}, async (h) => {
    h.fake.whoamiRaw = "not json";
    const invalid = await h.client.get("/api/baidu/bdpan/status");
    assert.equal(invalid.json().connected, false);
    assert.equal(typeof invalid.json().error, "string");

    h.fake.whoamiRaw = null;
    h.fake.whoamiError = { killed: true };
    const timeout = await h.client.get("/api/baidu/bdpan/status");
    assert.equal(timeout.json().connected, false);
    assert.match(timeout.json().error, /超时|npm run baidu:login/);
  });
});

/* --------------------------------- list --------------------------------- */

test("list：真实顶层数组、含子目录、过滤非媒体与越权条目、无分页", async () => {
  await withHarness({}, async (h) => {
    const song = Buffer.from("AUDIO-DATA-0123456789");
    const video = Buffer.from("VIDEO-DATA");
    h.fake.lists.set(ROOT, [
      listEntry({ id: "1001", name: "晴天.mp3", data: song, category: 2 }),
      listEntry({ id: "1002", name: "专辑", isDir: true }),
      listEntry({ id: "1003", name: "现场.mp4", data: video, category: 1 }),
      listEntry({ id: "1004", name: "说明.txt", data: Buffer.from("txt") }),
      { fs_id: "bad/id", path: `${ROOT}/坏.mp3`, server_filename: "坏.mp3", isdir: 0, size: 1 },
      { fs_id: 1005, path: "/etc/passwd", server_filename: "passwd", isdir: 0, size: 1 },
      { fs_id: 1006, path: `${ROOT}/../越界.mp3`, server_filename: "越界.mp3", isdir: 0, size: 1 },
    ]);
    const sid = await connected(h);

    const res = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    assert.equal(res.status, 200, res.text);
    const body = res.json();
    assert.deepEqual(body.items.map((item) => item.id), ["1001", "1002", "1003"]);
    assert.equal(body.nextStart, null);

    const byId = new Map(body.items.map((item) => [item.id, item]));
    assert.equal(byId.get("1002").isDir, true);
    assert.equal(byId.get("1001").video, false);
    assert.equal(byId.get("1003").video, true);
    assert.equal(byId.get("1001").cached, false);
    assert.equal(byId.get("1001").size, song.length);

    const lsCall = h.fake.calls.find((call) => call.args[0] === "ls");
    assert.deepEqual(lsCall.args, [
      "ls", ROOT, "--json",
      "--start", "0",
      "--limit", "1000",
      "--no-check-update",
    ]);
  });
});

test("list：兼容 data.list / list 结构，并在同一会话内合并已列出文件", async () => {
  await withHarness({}, async (h) => {
    const first = Buffer.from("FIRST-SONG");
    const second = Buffer.from("SECOND-SONG");
    h.fake.lists.set(ROOT, [
      listEntry({ id: "1001", name: "第一首.mp3", data: first }),
    ]);
    h.fake.lists.set(`${ROOT}/子目录`, {
      data: { list: [listEntry({ id: "2001", dir: `${ROOT}/子目录`, name: "第二首.flac", data: second })] },
    });
    const sid = await connected(h);

    const firstList = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    assert.equal(firstList.json().items.length, 1);
    const secondList = await h.client.get(
      `/api/baidu/bdpan/list?dir=${encodeURIComponent(`${ROOT}/子目录`)}&sessionId=${sid}`,
    );
    assert.equal(secondList.json().items[0].id, "2001");

    h.fake.downloads.set(`${ROOT}/第一首.mp3`, { data: first, failures: 0 });
    const cached = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assert.equal(cached.status, 200, cached.text);
    const media = await h.client.get(cached.json().url);
    assert.equal(media.status, 200, media.text);
    assert.equal(media.text, "FIRST-SONG");
  });
});

test("list：越权目录/穿越拒绝，会话不匹配或未登录 401", async () => {
  await withHarness({}, async (h) => {
    const sid = await connected(h);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent("/其他")}&sessionId=${sid}`), 403);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(`${ROOT}/../x`)}&sessionId=${sid}`), 400);
    assertJsonError(await h.client.get("/api/baidu/bdpan/list?dir=apps/bdpan"), 400);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=wrongwrongwrongwrong`), 401);

    h.fake.lsErrors.set(ROOT, { code: "EFAIL" });
    const failed = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    assertJsonError(failed, 502);
  });
});

test("list：64 位数字 fs_id 原样保真，支持 is_dir:1/boolean，仅收录直接子项", async () => {
  await withHarness({}, async (h) => {
    h.fake.listsRaw.set(
      ROOT,
      `[{"fs_id":76004584239123456789012,"path":"${ROOT}/大文件.mp3","server_filename":"大文件.mp3","isdir":0,"size":10,"category":2},` +
        `{"fs_id":42,"path":"${ROOT}/目录A","server_filename":"目录A","is_dir":1},` +
        `{"fs_id":43,"path":"${ROOT}/目录B","server_filename":"目录B","isdir":true},` +
        `{"fs_id":44,"path":"${ROOT}/子/深.mp3","server_filename":"深.mp3","isdir":0,"size":1,"category":2}]`,
    );
    const sid = await connected(h);
    const res = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    assert.equal(res.status, 200, res.text);
    const body = res.json();
    assert.deepEqual(body.items.map((item) => item.id), [
      "76004584239123456789012",
      "42",
      "43",
    ]);
    assert.equal(body.items[1].isDir, true);
    assert.equal(body.items[2].isDir, true);
    assert.equal(body.items[0].video, false);
  });
});

test("list：CLI 业务错误码非零拒绝；双重编码点/斜杠穿越拒绝", async () => {
  await withHarness({}, async (h) => {
    const sid = await connected(h);
    h.fake.lsBizErrors.add(ROOT);
    assertJsonError(
      await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`),
      502,
    );

    for (const evil of [`${ROOT}/%2e%2e/x`, `${ROOT}/%2fetc`, `${ROOT}/%5cetc`, `${ROOT}/%00`]) {
      const res = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(evil)}&sessionId=${sid}`);
      assertJsonError(res, 400);
    }
    // 普通中文与百分号目录仍合法（空目录）。
    const ok = await h.client.get(
      `/api/baidu/bdpan/list?dir=${encodeURIComponent(`${ROOT}/100% 精选`)}&sessionId=${sid}`,
    );
    assert.equal(ok.status, 200, ok.text);
  });
});

test("CLI 退出码 0 但 JSON code 非零：目录/下载均判失败，code:0 仍成功", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("CODE-CHECK");
    const sid = await connected(h);

    h.fake.listsRaw.set(ROOT, JSON.stringify({ code: 1, message: "permission denied" }));
    assertJsonError(
      await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`),
      502,
    );

    h.fake.listsRaw.set(
      ROOT,
      JSON.stringify({
        code: 0,
        data: { list: [listEntry({ id: "1001", name: "c.mp3", data })] },
      }),
    );
    const okList = await h.client.get(
      `/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`,
    );
    assert.equal(okList.status, 200, okList.text);
    assert.equal(okList.json().items[0].id, "1001");

    addDownload(h.fake, `${ROOT}/c.mp3`, data, {
      output: JSON.stringify({ code: 1, message: "download denied" }),
    });
    assertJsonError(
      await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, id: "1001" }),
      }),
      502,
    );
    assert.equal((await collectBinBytes(h.cacheRoot)).count, 0);
  });
});

test("list：CLI 默认每页 1000，内部按 --start/--limit 有界分页汇总", async () => {
  await withHarness({ listLimit: 2 }, async (h) => {
    const entries = [];
    for (let i = 0; i < 5; i += 1) {
      entries.push(listEntry({ id: String(3000 + i), name: `p${i}.mp3`, data: Buffer.from(`d${i}`) }));
    }
    h.fake.lists.set(ROOT, entries);
    const sid = await connected(h);
    const res = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json().items.length, 5);
    assert.equal(res.json().nextStart, null);

    const starts = h.fake.calls
      .filter((call) => call.args[0] === "ls")
      .map((call) => call.args[call.args.indexOf("--start") + 1]);
    assert.deepEqual(starts, ["0", "2", "4"]);
  });
});

/* ------------------------------ cache/media ------------------------------ */

test("cache：仅允许已列文件，固定 execFile 参数，下载后可 HEAD/Range/416 播放", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("0123456789ABCDEF");
    const remote = `${ROOT}/晴天.mp3`;
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "晴天.mp3", data })]);
    addDownload(h.fake, remote, data);
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const cached = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assert.equal(cached.status, 200, cached.text);
    const { url } = cached.json();
    assert.match(url, new RegExp(`^/api/baidu/bdpan/media/${sid}/1001$`));

    const calls = downloadCalls(h.fake);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(0, 2), ["download", remote]);
    assert.equal(calls[0].args[3], "--json");
    assert.equal(calls[0].args[4], "--no-check-update");
    assert.equal(calls[0].bin, h.fake.profile.bin);
    assert.equal(calls[0].opts.cwd, h.fake.profile.cwd);
    assert.deepEqual(calls[0].opts.env, h.fake.profile.env);
    assert.ok(!calls[0].args[2].includes("晴天"));
    assert.ok(path.isAbsolute(calls[0].args[2]));

    const full = await h.client.get(url);
    assert.equal(full.status, 200);
    assert.equal(full.headers["content-type"], "audio/mpeg");
    assert.equal(full.headers["accept-ranges"], "bytes");
    assert.equal(full.body.toString(), data.toString());

    const head = await h.client.head(url);
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-length"], String(data.length));
    assert.equal(head.body.length, 0);

    const range = await h.client.get(url, { headers: { Range: "bytes=2-5" } });
    assert.equal(range.status, 206);
    assert.equal(range.headers["content-range"], `bytes 2-5/${data.length}`);
    assert.equal(range.headers["content-length"], "4");
    assert.equal(range.text, "2345");

    const suffix = await h.client.get(url, { headers: { Range: "bytes=-4" } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.text, "CDEF");

    for (const bad of ["bytes=9999-", "bytes=0-1,3-4", "bytes=abc", "bytes=-0"]) {
      const rejected = await h.client.get(url, { headers: { Range: bad } });
      assert.equal(rejected.status, 416, bad);
      assert.equal(rejected.headers["content-range"], `bytes */${data.length}`);
      assert.equal(typeof rejected.json().error, "string");
    }
  });
});

test("cache：重复请求复用缓存，不再调用 CLI；list 标记 cached", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("REUSE-ME");
    const remote = `${ROOT}/a.mp3`;
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "a.mp3", data })]);
    addDownload(h.fake, remote, data);
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    for (let i = 0; i < 2; i += 1) {
      const res = await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, id: "1001" }),
      });
      assert.equal(res.status, 200, res.text);
    }
    assert.equal(downloadCalls(h.fake).length, 1);

    const listed = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    assert.equal(listed.json().items[0].cached, true);
  });
});

test("cache：并发同一文件只下载一次", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("CONCURRENT");
    const remote = `${ROOT}/c.mp3`;
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "c.mp3", data })]);
    addDownload(h.fake, remote, data);
    h.fake.delayMs = 30;
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const post = () =>
      h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, id: "1001" }),
      });
    const [a, b] = await Promise.all([post(), post()]);
    assert.equal(a.status, 200, a.text);
    assert.equal(b.status, 200, b.text);
    assert.equal(downloadCalls(h.fake).length, 1);
  });
});

test("cache：未列出/目录/坏请求体/越权吵闹均拒绝且返回 {error}", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("X");
    h.fake.lists.set(ROOT, [
      listEntry({ id: "1001", name: "a.mp3", data }),
      listEntry({ id: "1002", name: "目录", isDir: true }),
    ]);
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    assertJsonError(
      await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, id: "9999" }),
      }),
      403,
    );
    assertJsonError(
      await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, id: "1002" }),
      }),
      403,
    );
    assertJsonError(
      await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, id: "../etc" }),
      }),
      400,
    );
    assertJsonError(
      await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ sessionId: sid, id: "1001" }),
      }),
      415,
    );
    assertJsonError(
      await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: "{oops",
      }),
      400,
    );
    assertJsonError(
      await h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "wrongwrongwrongwrong", id: "1001" }),
      }),
      401,
    );
  });
});

test("media：错误会话/未缓存/坏 id 拒绝，缓存文件与 profile 绑定", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("BOUND");
    const remote = `${ROOT}/b.mp3`;
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "b.mp3", data })]);
    addDownload(h.fake, remote, data);
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/1001`), 404);
    assertJsonError(await h.client.get("/api/baidu/bdpan/media/wrongwrongwrongwrong/1001"), 401);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/..%2Fetc`), 400);
    assertJsonError(await h.client.post(`/api/baidu/bdpan/media/${sid}/1001`), 405);
  });
});

/* ------------------------------- 失败重试 ------------------------------- */

test("下载失败：首次失败自动重试成功，两次失败后不发布半成品，可再次重试", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("RETRY-DATA");
    const remote = `${ROOT}/r.mp3`;
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "r.mp3", data })]);
    const spec = addDownload(h.fake, remote, data, { failures: 1 });
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const ok = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(downloadCalls(h.fake).length, 2);

    spec.failures = 2;
    h.fake.calls.length = 0;
    const failed = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    // 已有缓存仍可直接复用，不会重新下载失败。
    assert.equal(failed.status, 200, failed.text);

    const other = Buffer.from("RETRY-2");
    h.fake.lists.set(ROOT, [
      listEntry({ id: "1001", name: "r.mp3", data }),
      listEntry({ id: "1002", name: "r2.mp3", data: other }),
    ]);
    const remote2 = `${ROOT}/r2.mp3`;
    const spec2 = addDownload(h.fake, remote2, other, { failures: 2 });
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    const twice = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1002" }),
    });
    assertJsonError(twice, 502);
    assert.equal(downloadCalls(h.fake).filter((c) => c.args[1] === remote2).length, 2);

    spec2.failures = 0;
    const retry = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1002" }),
    });
    assert.equal(retry.status, 200, retry.text);
  });
});

test("下载超时返回 504；大小/md5 校验失败不发布", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("SIZE-CHECK");
    const remote = `${ROOT}/s.mp3`;
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "s.mp3", data })]);
    addDownload(h.fake, remote, data, { writeData: Buffer.from("short") });
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const mismatch = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assertJsonError(mismatch, 502);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/1001`), 404);

    h.fake.lists.set(ROOT, [
      listEntry({ id: "1002", name: "t.mp3", data }),
      listEntry({ id: "1003", name: "u.mp3", data }),
    ]);
    addDownload(h.fake, `${ROOT}/t.mp3`, data, { failures: 2, error: { killed: true } });
    addDownload(h.fake, `${ROOT}/u.mp3`, data, { writeData: Buffer.from("SIZE-CHECX") });
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const timeout = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1002" }),
    });
    assertJsonError(timeout, 504);

    const tampered = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1003" }),
    });
    assertJsonError(tampered, 502);
  });
});

test("下载结果若是符号链接或越界路径则拒绝", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("SYMLINK");
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "l.mp3", data })]);
    addDownload(h.fake, `${ROOT}/l.mp3`, data, { mode: "symlink" });
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const res = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assertJsonError(res, 502);
  });
});

test("下载退出码 0 但业务错误：拒绝发布缓存", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("BUSINESS-ERROR");
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "e.mp3", data })]);
    addDownload(h.fake, `${ROOT}/e.mp3`, data, {
      output: JSON.stringify({ errno: -6, errmsg: "token expired" }),
    });
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const res = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assertJsonError(res, 502);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/1001`), 404);
    assert.equal((await collectBinBytes(h.cacheRoot)).count, 0);
  });
});

test("异步 list 期间换号：拒绝返回旧列表并销毁旧会话", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("STALE-LIST");
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "s.mp3", data })]);
    const sid = await connected(h);
    h.fake.lsHook = async () => {
      h.fake.profile = makeProfile("profile-b");
    };
    const res = await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    assertJsonError(res, 401);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/1001`), 401);
  });
});

test("未知大小下载按实际大小复核容量，并发缓存串行且不突破上限", async () => {
  await withHarness({ maxCacheBytes: 20 }, async (h) => {
    const a = Buffer.alloc(12, 97);
    const b = Buffer.alloc(12, 98);
    h.fake.lists.set(ROOT, [
      listEntry({ id: "1001", name: "unknown.mp3", category: 2 }),
      listEntry({ id: "1002", name: "a.mp3", data: a }),
      listEntry({ id: "1003", name: "b.mp3", data: b }),
    ]);
    addDownload(h.fake, `${ROOT}/unknown.mp3`, Buffer.alloc(32, 99));
    addDownload(h.fake, `${ROOT}/a.mp3`, a);
    addDownload(h.fake, `${ROOT}/b.mp3`, b);
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const post = (id) =>
      h.client.post("/api/baidu/bdpan/cache", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid, id }),
      });

    assertJsonError(await post("1001"), 413);
    assert.equal((await collectBinBytes(h.cacheRoot)).count, 0);

    h.fake.delayMs = 15;
    const [first, second] = await Promise.all([post("1002"), post("1003")]);
    assert.equal(first.status, 200, first.text);
    assert.equal(second.status, 200, second.text);
    const usage = await collectBinBytes(h.cacheRoot);
    assert.ok(usage.total <= 20, `缓存总量 ${usage.total} 超过上限`);
    assert.equal(usage.count, 1);
  });
});

test("缓存容量有界：超过上限拒绝且不调用下载", async () => {
  await withHarness({ maxCacheBytes: 8 }, async (h) => {
    const data = Buffer.from("TOO-BIG-FOR-CACHE");
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "big.mp3", data })]);
    addDownload(h.fake, `${ROOT}/big.mp3`, data);
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const res = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assertJsonError(res, 413);
    assert.equal(downloadCalls(h.fake).length, 0);
  });
});

/* ------------------------------- 换号轮换 ------------------------------- */

test("换号：profile 切换后轮换 session，旧媒体 URL 失效，新 profile 重新缓存", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("ACCOUNT-A");
    const remote = `${ROOT}/a.mp3`;
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "a.mp3", data })]);
    addDownload(h.fake, remote, data);
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);
    const cached = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assert.equal(cached.status, 200, cached.text);
    assert.equal((await h.client.get(cached.json().url)).status, 200);

    h.fake.profile = makeProfile("profile-b");
    h.fake.whoami = { authenticated: true, has_valid_token: true, uk: "200" };
    const rotated = await h.client.get("/api/baidu/bdpan/status");
    const newSid = rotated.json().sessionId;
    assert.notEqual(newSid, sid);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/1001`), 401);

    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${newSid}`);
    const recached = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: newSid, id: "1001" }),
    });
    assert.equal(recached.status, 200, recached.text);
    assert.equal(downloadCalls(h.fake).length, 2, "缓存按 profile 隔离");
  });
});

test("换号：下载过程中切换 profile 则丢弃结果并失效会话", async () => {
  await withHarness({}, async (h) => {
    const data = Buffer.from("MID-SWITCH");
    h.fake.lists.set(ROOT, [listEntry({ id: "1001", name: "m.mp3", data })]);
    addDownload(h.fake, `${ROOT}/m.mp3`, data, {
      hook: () => {
        h.fake.profile = makeProfile("profile-b");
      },
    });
    const sid = await connected(h);
    await h.client.get(`/api/baidu/bdpan/list?dir=${encodeURIComponent(ROOT)}&sessionId=${sid}`);

    const res = await h.client.post("/api/baidu/bdpan/cache", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, id: "1001" }),
    });
    assertJsonError(res, 401);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/1001`), 401);
  });
});

test("登出：profile 消失或 whoami 失效时 status 断开并销毁会话", async () => {
  await withHarness({}, async (h) => {
    const sid = await connected(h);
    h.fake.profile = null;
    const loggedOut = await h.client.get("/api/baidu/bdpan/status");
    assert.equal(loggedOut.json().connected, false);
    assertJsonError(await h.client.get(`/api/baidu/bdpan/media/${sid}/1001`), 401);
  });
});

/* ------------------------------ 挂载与防护 ------------------------------ */

test("baidu.mjs 在 Host/Origin 校验之后挂载 bdpan，5173/外域被拒", async () => {
  const fake = createFakeCli();
  fake.profile = makeProfile("profile-a");
  const cacheRoot = await fs.mkdtemp(path.join(TMP_ROOT, "cache-mount-"));
  const handler = createBaiduHandler({
    appKey: "ak",
    secretKey: "sk",
    fetchImpl: async () => new Response("{}"),
    bdpanOptions: {
      findBdpan: () => fake.available,
      getActiveProfile: () => fake.profile,
      execFile: fake.execFile,
      cacheRoot,
    },
  });
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const client = createClient(server.address().port);
  try {
    for (const bad of ["http://127.0.0.1:5173", "http://evil.example"]) {
      const res = await client.get("/api/baidu/bdpan/status", { headers: { Origin: bad } });
      assertJsonError(res, 403);
      assert.equal(fake.calls.length, 0);
    }
    const good = await client.get("/api/baidu/bdpan/status", {
      headers: { Origin: "http://127.0.0.1:5181" },
    });
    assert.equal(good.status, 200, good.text);
    assert.equal(good.json().connected, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(cacheRoot, { recursive: true, force: true });
  }
});
