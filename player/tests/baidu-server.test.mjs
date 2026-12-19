import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createBaiduHandler } from "../server/baidu.mjs";

const HOST = "127.0.0.1:8787";
const ORIGIN = "http://127.0.0.1:8787";
const CALLBACK = `${ORIGIN}/api/baidu/callback`;
const BIG_FSID = "76004584239123456789012"; // > Number.MAX_SAFE_INTEGER，必须字符串保真
const HAN = /[一-鿿]/;

/* ---------------- 极简 HTTP 客户端（固定 Host，维护 cookie） ---------------- */

function rawRequest(port, { method = "GET", path = "/", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path, headers: { Host: HOST, ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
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
  const cookies = new Map();
  async function request(method, path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    const cookie = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookie) headers.Cookie = cookie;
    const res = await rawRequest(port, { method, path, headers, body: opts.body });
    const setCookie = res.headers["set-cookie"];
    if (setCookie) {
      for (const item of [].concat(setCookie)) {
        const pair = item.split(";")[0];
        const eq = pair.indexOf("=");
        cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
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
    cookies,
  };
}

async function startHarness(options = {}) {
  const upstream = options.mock || createMockUpstream();
  const credentials = options.credentials ?? { appKey: "ak-test", secretKey: "sk-test" };
  const handler = createBaiduHandler({ ...credentials, fetchImpl: upstream.fetchImpl });
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      console.error("[baidu handler rejected]", err);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "服务器内部错误" }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const client = createClient(port);
  const clientB = createClient(port);
  return {
    upstream,
    client,
    clientA: client,
    clientB,
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withHarness(options, fn) {
  const h = await startHarness(options);
  try {
    await fn(h);
  } finally {
    await h.close();
  }
}

/* ---------------- fake 百度上游（无真实网络） ---------------- */

class RawNumber {
  constructor(text) {
    this.text = text;
  }
}

function stringifyLossless(value) {
  const tokens = [];
  const json = JSON.stringify(value, (_k, v) => {
    if (v instanceof RawNumber) {
      const token = `__RAW_BIG_${tokens.length}__`;
      tokens.push(v.text);
      return token;
    }
    return v;
  });
  return json.replace(/"__RAW_BIG_(\d+)__"/g, (_m, i) => tokens[Number(i)]);
}

function jsonResponse(body, init = {}) {
  const text = typeof body === "string" ? body : stringifyLossless(body);
  return new Response(text, {
    ...init,
    headers: { "content-type": "application/json; charset=utf-8", ...(init.headers || {}) },
  });
}

function createMockUpstream() {
  const calls = [];
  const mock = {
    calls,
    // OAuth token：默认成功；可按 code 覆盖，或整体失败
    tokenResponse: {
      errno: 0,
      data: {
        access_token: "atk-default",
        expires_in: 2592000,
        authorized_paths: ["/音乐", "/视频"],
      },
    },
    tokenResponsesByCode: new Map(),
    // dir -> 原始条目数组（fs_id 可用 RawNumber 保留超大整数）
    lists: new Map(),
    listError: null, // 例如 { errno: -6, errmsg: "token expired" }
    metaError: null,
    // fsid(string) -> meta
    metas: new Map(),
    // fsid(string) -> { data: Buffer, contentType }
    files: new Map(),
    // 需要先 302 到 CDN 的 fsid 集合
    redirectIds: new Set(),
    // 302 到不可信外域的 fsid 集合
    evilRedirectIds: new Set(),
    // dlink 直链首次返回 403（模拟过期签名）的 fsid 集合
    dlinkFailOnceIds: new Set(),
  };

  mock.addFile = ({ fsid, path: p, data = Buffer.from("ID3fake-audio-bytes"), contentType = "audio/mpeg" }) => {
    const id = String(fsid);
    const dlink = `https://d.pcs.baidu.com/file/${id}?fid=${id}&time=1700000000&sign=sign${id}`;
    mock.metas.set(id, { fs_id: fsid instanceof RawNumber ? fsid : new RawNumber(String(fsid)), path: p, dlink, size: data.length });
    mock.files.set(id, { data, contentType });
    return dlink;
  };

  mock.fetchImpl = async (input, init = {}) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(rawUrl);
    const headers = new Headers(init.headers || (typeof input !== "string" ? input.headers : undefined));
    const record = {
      method: init.method || "GET",
      url: rawUrl,
      hostname: u.hostname,
      pathname: u.pathname,
      query: Object.fromEntries(u.searchParams.entries()),
      headers: Object.fromEntries(headers),
    };
    calls.push(record);

    // 1) OAuth 换 token
    if (u.pathname === "/xpan/oauth/get" && u.searchParams.get("method") === "token") {
      const code = u.searchParams.get("code");
      const body = mock.tokenResponsesByCode.get(code) || mock.tokenResponse;
      return jsonResponse(body);
    }

    // 2) 目录列表
    if (u.pathname === "/rest/2.0/xpan/file" && u.searchParams.get("method") === "list") {
      if (mock.listError) return jsonResponse(mock.listError);
      const dir = u.searchParams.get("dir") || "/";
      const start = Number(u.searchParams.get("start") || 0);
      const limit = Number(u.searchParams.get("limit") || 100);
      const all = mock.lists.get(dir) || [];
      return jsonResponse({ errno: 0, list: all.slice(start, start + limit) });
    }

    // 3) filemetas（dlink）
    if (u.pathname === "/rest/2.0/xpan/multimedia" && u.searchParams.get("method") === "filemetas") {
      if (mock.metaError) return jsonResponse(mock.metaError);
      const rawFsids = u.searchParams.get("fsids") || "";
      const ids = [...rawFsids.matchAll(/\d+/g)].map((m) => m[0]);
      const list = ids.map((id) => mock.metas.get(id)).filter(Boolean);
      return jsonResponse({ errno: 0, list });
    }

    // 4) dlink 下载（强制 pan.baidu.com UA 与 access_token）
    if (u.hostname === "d.pcs.baidu.com" && u.pathname.startsWith("/file/")) {
      const id = decodeURIComponent(u.pathname.split("/").pop());
      if (headers.get("user-agent") !== "pan.baidu.com") {
        return jsonResponse({ errno: -6, errmsg: "UA 不合法" }, { status: 403 });
      }
      if (!u.searchParams.get("access_token")) {
        return jsonResponse({ errno: -6, errmsg: "缺少 access_token" }, { status: 403 });
      }
      if (mock.redirectIds.has(id)) {
        const target = mock.evilRedirectIds.has(id)
          ? "https://evil.example.com/steal?from=dlink"
          : `https://cdn.baidupcs.com/media/${id}?sig=cdn-signature`;
        return new Response(null, { status: 302, headers: { location: target } });
      }
      if (mock.dlinkFailOnceIds.has(id)) {
        mock.dlinkFailOnceIds.delete(id);
        return jsonResponse({ errno: -6, errmsg: "dlink 已过期" }, { status: 403 });
      }
      const file = mock.files.get(id);
      if (!file) return jsonResponse({ errno: -9, errmsg: "文件不存在" }, { status: 404 });
      return serveRange(file.data, headers, file.contentType);
    }

    // 5) 可信百度 CDN 重定向落点（不得携带 access_token）
    if (u.hostname === "cdn.baidupcs.com") {
      const id = u.pathname.split("/").pop();
      const file = mock.files.get(id);
      if (!file) return new Response("not found", { status: 404 });
      return serveRange(file.data, headers, file.contentType);
    }

    return jsonResponse({ errno: -1, errmsg: `mock 未路由: ${u.pathname}` }, { status: 599 });
  };

  return mock;
}

function serveRange(data, headers, contentType) {
  const base = { "content-type": contentType, "accept-ranges": "bytes" };
  const range = headers.get("range");
  if (!range) {
    return new Response(data, { status: 200, headers: { ...base, "content-length": String(data.length) } });
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  let start = 0;
  let end = data.length - 1;
  if (m) {
    if (m[1] === "") {
      const suffix = Number(m[2]);
      start = Math.max(0, data.length - suffix);
    } else {
      start = Number(m[1]);
      if (m[2] !== "") end = Number(m[2]);
    }
  }
  if (start >= data.length || start > end || end >= data.length) {
    return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${data.length}` } });
  }
  end = Math.min(end, data.length - 1);
  return new Response(data.subarray(start, end + 1), {
    status: 206,
    headers: {
      ...base,
      "content-length": String(end - start + 1),
      "content-range": `bytes ${start}-${end}/${data.length}`,
    },
  });
}

/* ---------------- OAuth 流程辅助 ---------------- */

async function beginLogin(client, query = "") {
  const res = await client.get(`/api/baidu/login${query}`);
  assert.equal(res.status, 302, `login 应 302，实际 ${res.status}: ${res.text}`);
  const location = new URL(res.headers.location);
  return { res, location, state: location.searchParams.get("state") };
}

async function finishCallback(client, { state, code, error } = {}) {
  const q = new URLSearchParams();
  if (state) q.set("state", state);
  if (code) q.set("code", code);
  if (error) q.set("error", error);
  return client.get(`/api/baidu/callback?${q.toString()}`);
}

async function connectSession(client, upstream, { code = "code-1", token } = {}) {
  const { state } = await beginLogin(client);
  if (token) upstream.tokenResponsesByCode.set(code, token);
  const cb = await finishCallback(client, { state, code });
  const status = await client.get("/api/baidu/status");
  return { state, callback: cb, statusJson: status.json(), statusRes: status };
}

/* ---------------- 固定媒体夹具 ---------------- */

function standardListEntries() {
  return [
    { fs_id: 1001, path: "/音乐/专辑A", server_filename: "专辑A", isdir: 1, size: 0 },
    { fs_id: 2001, path: "/音乐/晴天.mp3", server_filename: "晴天.mp3", isdir: 0, size: 4200000 },
    { fs_id: 3001, path: "/音乐/现场.mp4", server_filename: "现场.mp4", isdir: 0, size: 12300000 },
    { fs_id: 4001, path: "/音乐/歌词.txt", server_filename: "歌词.txt", isdir: 0, size: 128 },
    { fs_id: 5001, path: "/音乐/封面.jpg", server_filename: "封面.jpg", isdir: 0, size: 9000 },
    { fs_id: 6001, path: "/音乐/album.flac", server_filename: "album.flac", isdir: 0, size: 30000000 },
  ];
}

/* ================= 1. 未配置 ================= */

test("未配置凭证时 status 报告 configured:false，登录给出中文错误", async () => {
  await withHarness({ credentials: { appKey: "", secretKey: "" } }, async ({ client }) => {
    const status = await client.get("/api/baidu/status");
    assert.equal(status.status, 200);
    assert.deepEqual(status.json(), { configured: false, connected: false, roots: [] });

    const login = await client.get("/api/baidu/login");
    assert.ok([400, 503].includes(login.status), `login 未配置应报错，实际 ${login.status}`);
    assert.match(login.text, HAN);

    const list = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐"));
    assert.equal(list.status, 401);
    assert.match(list.json().error, HAN);
  });
});

test("只配置 AppKey 也算未完整配置", async () => {
  await withHarness({ credentials: { appKey: "ak", secretKey: "" } }, async ({ client }) => {
    const s = await client.get("/api/baidu/status");
    assert.equal(s.json().configured, false);
    assert.equal(s.json().connected, false);
  });
});

/* ================= 2. OAuth 授权跳转与 state 防护 ================= */

test("login 跳转官方授权页，参数齐全且回调地址精确为 8787", async () => {
  await withHarness({}, async ({ client }) => {
    const { location, state } = await beginLogin(client);
    assert.equal(location.origin + location.pathname, "https://pan.baidu.com/union/oauth/authorize");
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.equal(location.searchParams.get("client_id"), "ak-test");
    assert.equal(location.searchParams.get("scope"), "basic,netdisk");
    assert.equal(location.searchParams.get("authorization_type"), "directory");
    assert.equal(location.searchParams.get("redirect_uri"), CALLBACK);
    assert.ok(state && state.length >= 16, "state 应为足够随机的字符串");
  });
});

test("OAuth 用户拒绝：回调展示安全中文失败页且不建立会话", async () => {
  await withHarness({}, async ({ client, upstream }) => {
    const { state } = await beginLogin(client);
    const cb = await finishCallback(client, { state, error: "access_denied" });
    assert.ok([400, 403].includes(cb.status));
    assert.match(cb.text, HAN);
    assert.ok(!/access_denied/.test(cb.text) || /拒绝|失败|取消/.test(cb.text), "不应直接暴露原始错误码为唯一内容");
    assert.equal(upstream.calls.filter((c) => c.pathname === "/xpan/oauth/get").length, 0);

    const statusWithError = await client.get("/api/baidu/status");
    assert.match(statusWithError.json().error || "", HAN, "拒绝原因应可经 status.error 取一次");
    const status = await client.get("/api/baidu/status");
    assert.deepEqual(status.json(), { configured: true, connected: false, roots: [] });
  });
});

test("state 错误、缺失或重放均被拒绝", async () => {
  await withHarness({}, async ({ client, upstream }) => {
    const first = await beginLogin(client);
    const bad = await finishCallback(client, { state: "forged-state", code: "c1" });
    assert.equal(bad.status, 400);
    assert.match(bad.text, HAN);

    const missing = await finishCallback(client, { code: "c2" });
    assert.equal(missing.status, 400);

    const ok1 = await finishCallback(client, { state: first.state, code: "c3" });
    assert.equal(ok1.status, 200);

    // 同一 state 再次提交（重放）必须失败
    const replay = await finishCallback(client, { state: first.state, code: "c4" });
    assert.ok([400, 403].includes(replay.status));
    assert.equal(upstream.calls.filter((c) => c.query.code === "c4").length, 0, "重放不得再次换取 token");
  });
});

test("换 token 失败（errno 非 0）回调为中文安全页面，status.error 可展示", async () => {
  await withHarness(
    {
      mock: (() => {
        const m = createMockUpstream();
        m.tokenResponse = { errno: 110, errmsg: "Invalid access token" };
        return m;
      })(),
    },
    async ({ client }) => {
      const { state } = await beginLogin(client);
      const cb = await finishCallback(client, { state, code: "bad-code" });
      assert.ok([400, 502].includes(cb.status));
      assert.match(cb.text, HAN);
      const status = await client.get("/api/baidu/status");
      assert.equal(status.json().connected, false);
      assert.match(status.json().error || "", HAN);
    },
  );
});

/* ================= 3. 会话标识与隔离 ================= */

test("授权成功后 status 返回 connected/roots/sessionId，且 sessionId 每次重新生成", async () => {
  await withHarness({}, async ({ client }) => {
    const r1 = await connectSession(client, null);
    assert.equal(r1.callback.status, 200);
    assert.match(r1.callback.text, HAN);
    const s1 = r1.statusJson;
    assert.equal(s1.configured, true);
    assert.equal(s1.connected, true);
    assert.deepEqual(s1.roots, ["/音乐", "/视频"]);
    assert.ok(s1.sessionId && /^[A-Za-z0-9_-]{8,}$/.test(s1.sessionId), "sessionId 应为 URL 安全标识");
    // sessionId 不得是 token 本身
    assert.ok(!String(s1.sessionId).includes("atk-default"));

    // 断开后重新授权，sessionId 必须变化
    const logout = await client.post("/api/baidu/logout", { headers: { Origin: ORIGIN } });
    assert.equal(logout.status, 204);
    const sOff = await client.get("/api/baidu/status");
    assert.equal(sOff.json().connected, false);
    assert.equal(sOff.json().sessionId, undefined);

    const r2 = await connectSession(client, null);
    assert.notEqual(r2.statusJson.sessionId, s1.sessionId);
  });
});

test("不同客户端会话相互隔离：A 的 cookie 不能访问 B 的媒体", async () => {
  await withHarness({}, async ({ clientA, clientB, upstream }) => {
    upstream.addFile({ fsid: 2001, path: "/音乐/晴天.mp3" });
    upstream.lists.set("/音乐", standardListEntries());
    const a = await connectSession(clientA, upstream);
    await connectSession(clientB, upstream);
    await clientA.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐"));
    const idA = a.statusJson.sessionId;
    const idB = (await clientB.get("/api/baidu/status")).json().sessionId;
    assert.notEqual(idA, idB);

    // B 未持有 A 的会话 cookie；用 A 的 sessionId 路径参数也不能借用 A 的令牌
    const stray = await clientB.get(`/api/baidu/media/${idA}/2001`);
    assert.equal(stray.status, 401);
    assert.match(stray.json().error, HAN);

    // A 自己可访问
    const ok = await clientA.get(`/api/baidu/media/${idA}/2001`);
    assert.equal(ok.status, 200);
  });
});

test("logout 要求同源 Origin，跨站 POST 被拒绝", async () => {
  await withHarness({}, async ({ client }) => {
    await connectSession(client, null);
    const cross = await client.post("/api/baidu/logout", {
      headers: { Origin: "http://evil.example" },
    });
    assert.ok([403].includes(cross.status), `跨源 logout 应 403，实际 ${cross.status}`);
    const still = await client.get("/api/baidu/status");
    assert.equal(still.json().connected, true);

    const good = await client.post("/api/baidu/logout", { headers: { Origin: ORIGIN } });
    assert.equal(good.status, 204);
  });
});

/* ================= 4. 列表：过滤、分页、字段契约 ================= */

test("list 只返回文件夹与音视频，字段符合契约，隐藏非媒体", async () => {
  await withHarness({}, async ({ client, upstream }) => {
    upstream.lists.set("/音乐", standardListEntries());
    await connectSession(client, upstream);
    const res = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐") + "&start=0");
    assert.equal(res.status, 200, res.text);
    const data = res.json();
    assert.equal(data.nextStart, null);
    const names = data.items.map((i) => i.name);
    assert.deepEqual(names, ["专辑A", "晴天.mp3", "现场.mp4", "album.flac"]);
    const dir = data.items.find((i) => i.isDir);
    assert.deepEqual(
      { id: dir.id, name: dir.name, path: dir.path, isDir: dir.isDir, size: dir.size, video: dir.video },
      { id: "1001", name: "专辑A", path: "/音乐/专辑A", isDir: true, size: 0, video: false },
    );
    const mp3 = data.items.find((i) => i.id === "2001");
    assert.equal(mp3.video, false);
    const mp4 = data.items.find((i) => i.id === "3001");
    assert.equal(mp4.video, true);
    assert.equal(mp4.size, 12300000);
    for (const item of data.items) {
      assert.match(item.id, /^\d+$/);
      assert.equal(typeof item.path, "string");
    }
  });
});

test("分页按上游未过滤数量计算 nextStart，上游 limit 固定 100", async () => {
  await withHarness({}, async ({ client, upstream }) => {
    const entries = [];
    for (let i = 0; i < 150; i += 1) {
      entries.push({ fs_id: 1000 + i, path: `/音乐/track${i}.mp3`, server_filename: `track${i}.mp3`, isdir: 0, size: 100 });
    }
    // 另有 60 个被过滤项（txt/jpg），未过滤总数 210
    for (let i = 0; i < 60; i += 1) {
      entries.push({ fs_id: 9000 + i, path: `/音乐/note${i}.txt`, server_filename: `note${i}.txt`, isdir: 0, size: 10 });
    }
    upstream.lists.set("/音乐", entries);
    await connectSession(client, upstream);

    const p1 = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐") + "&start=0");
    assert.equal(p1.status, 200);
    const j1 = p1.json();
    assert.equal(j1.items.length, 100); // 上游第一页 100 条全部是 mp3
    assert.equal(j1.nextStart, 100, "nextStart 必须按上游未过滤偏移计算");

    const p2 = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐") + "&start=100");
    const j2 = p2.json();
    // 上游 start=100 起 100 条：50 mp3 + 50 txt，过滤后剩 50
    assert.equal(j2.items.length, 50);
    assert.equal(j2.nextStart, 200);

    const p3 = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐") + "&start=200");
    const j3 = p3.json();
    // 上游 200..209：10 个 txt，过滤后为空，但仍应报告 nextStart=null（已到末尾）
    assert.equal(j3.items.length, 0);
    assert.equal(j3.nextStart, null);

    // 上游请求确实带着固定 limit=100 与各页 start
    const listCalls = upstream.calls.filter((c) => c.pathname === "/rest/2.0/xpan/file");
    assert.equal(listCalls[0].query.limit, "100");
    assert.equal(listCalls[0].query.start, "0");
    assert.equal(listCalls[1].query.start, "100");
    assert.equal(listCalls[2].query.start, "200");
  });
});

test("超大 fs_id 以十进制字符串保真，不经过 Number 精度损失", async () => {
  await withHarness({}, async ({ client, upstream }) => {
    const big = new RawNumber(BIG_FSID);
    upstream.lists.set("/音乐", [
      { fs_id: big, path: "/音乐/超大.mp4", server_filename: "超大.mp4", isdir: 0, size: 999 },
    ]);
    upstream.addFile({ fsid: BIG_FSID, path: "/音乐/超大.mp4", data: Buffer.from("big"), contentType: "video/mp4" });
    await connectSession(client, upstream);

    const list = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐"));
    const item = list.json().items[0];
    assert.equal(item.id, BIG_FSID);
    assert.notEqual(Number(item.id), Number(item.id) === 0 ? 0 : item.id); // 仅占位确保可转字符串
    assert.ok(item.id.length > 16);

    const media = await client.get(`/api/baidu/media/${(await client.get("/api/baidu/status")).json().sessionId}/${BIG_FSID}`);
    assert.equal(media.status, 200);
    assert.equal(media.text, "big");
    const metaCall = upstream.calls.find((c) => c.pathname === "/rest/2.0/xpan/multimedia");
    assert.ok(metaCall.query.fsids.includes(BIG_FSID), "filemetas fsids 必须含完整大整数文本");
  });
});

/* ================= 5. 授权目录越界 ================= */

test("list 严格限制在 authorized_paths 内，拒绝前缀伪装与路径穿越", async () => {
  await withHarness({}, async ({ client, upstream }) => {
    upstream.lists.set("/音乐", []);
    upstream.lists.set("/视频", []);
    await connectSession(client, upstream);

    const allowed = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/视频"));
    assert.equal(allowed.status, 200);

    const sub = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐/演唱会"));
    assert.equal(sub.status, 200);
    assert.equal(upstream.calls.at(-1).query.dir, "/音乐/演唱会");

    for (const evil of ["/", "/音乐2", "/音乐备份", "/视频../音乐", "/音乐/../../etc", "/etc", "/音乐/..%2f..%2fetc"]) {
      const res = await client.get(`/api/baidu/list?dir=${encodeURIComponent(evil)}`);
      assert.ok([400, 403].includes(res.status), `越界 dir=${evil} 应拒绝，实际 ${res.status}`);
      assert.match(res.json().error, HAN);
    }

    // 合法的规范化穿越应落在授权根内并放行
    const norm = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐/../视频"));
    assert.equal(norm.status, 200);
    assert.equal(upstream.calls.at(-1).query.dir, "/视频");
  });
});

test("未连接时 list 一律 401 中文", async () => {
  await withHarness({}, async ({ client }) => {
    const res = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐"));
    assert.equal(res.status, 401);
    assert.match(res.json().error, HAN);
  });
});

/* ================= 6. 媒体访问白名单与代理流 ================= */

async function connectedWithMedia(h) {
  h.upstream.addFile({ fsid: 2001, path: "/音乐/晴天.mp3", data: Buffer.from("AUDIO-PAYLOAD-0123456789"), contentType: "audio/mpeg" });
  h.upstream.addFile({ fsid: 3001, path: "/音乐/现场.mp4", data: Buffer.from("VIDEO-PAYLOAD"), contentType: "video/mp4" });
  h.upstream.lists.set("/音乐", standardListEntries());
  const s = await connectSession(h.client, h.upstream);
  await h.client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐"));
  return s.statusJson.sessionId;
}

test("未经过 list 列出的 fs_id 不允许播放（防止枚举），且不触达 dlink", async () => {
  await withHarness({}, async (h) => {
    const sid = await connectedWithMedia(h);
    h.upstream.addFile({ fsid: 7777, path: "/音乐/秘密.mp3" }); // 元数据/文件存在，但从未列出

    const res = await h.client.get(`/api/baidu/media/${sid}/7777`);
    assert.ok([403, 404].includes(res.status), `未列出媒体应拒绝，实际 ${res.status}`);
    assert.match(res.json().error, HAN);
    assert.equal(h.upstream.calls.some((c) => c.pathname === "/rest/2.0/xpan/multimedia"), false, "未列出不应请求 dlink 元数据");
  });
});

test("已列出媒体可 GET/HEAD 播放，上游使用 pan.baidu.com UA 且 dlink 带 access_token", async () => {
  await withHarness({}, async (h) => {
    const sid = await connectedWithMedia(h);
    const res = await h.client.get(`/api/baidu/media/${sid}/2001`);
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "audio/mpeg");
    assert.equal(res.headers["accept-ranges"], "bytes");
    assert.equal(res.text, "AUDIO-PAYLOAD-0123456789");

    const meta = h.upstream.calls.find((c) => c.pathname === "/rest/2.0/xpan/multimedia");
    assert.ok(meta);
    assert.match(meta.query.fsids, /2001/);
    const download = h.upstream.calls.find((c) => c.hostname === "d.pcs.baidu.com");
    assert.ok(download, "应请求 dlink 下载地址");
    assert.equal(download.headers["user-agent"], "pan.baidu.com");
    assert.ok(download.query.access_token, "dlink 必须附带 access_token");
    assert.equal(download.query.access_token, "atk-default");

    const head = await h.client.head(`/api/baidu/media/${sid}/2001`);
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0, "HEAD 不应有响应体");
    assert.equal(Number(head.headers["content-length"]), Buffer.byteLength("AUDIO-PAYLOAD-0123456789"));
  });
});

test("Range 请求返回 206 与正确分片，非法范围返回 416", async () => {
  await withHarness({}, async (h) => {
    const sid = await connectedWithMedia(h);
    const url = `/api/baidu/media/${sid}/2001`;

    const part = await h.client.get(url, { headers: { Range: "bytes=0-9" } });
    assert.equal(part.status, 206);
    assert.equal(part.body.toString(), "AUDIO-PAYL");
    assert.equal(part.headers["content-range"], `bytes 0-9/${Buffer.byteLength("AUDIO-PAYLOAD-0123456789")}`);
    assert.equal(Number(part.headers["content-length"]), 10);

    const suffix = await h.client.get(url, { headers: { Range: "bytes=-4" } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.body.toString(), "6789");

    const bad = await h.client.get(url, { headers: { Range: "bytes=99999-" } });
    assert.equal(bad.status, 416);
    assert.match(bad.headers["content-range"] || "", /^bytes \*/);

    // HEAD + Range 也应给出 206 头
    const headPart = await h.client.head(url, { headers: { Range: "bytes=2-5" } });
    assert.equal(headPart.status, 206);
    assert.equal(Number(headPart.headers["content-length"]), 4);
  });
});

test("dlink 302 跳转被代理跟随为流式响应，access_token 不泄露给 CDN 目标", async () => {
  await withHarness({}, async (h) => {
    h.upstream.redirectIds.add("3001");
    const sid = await connectedWithMedia(h);
    const res = await h.client.get(`/api/baidu/media/${sid}/3001`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.text, "VIDEO-PAYLOAD");

    const cdnCall = h.upstream.calls.find((c) => c.hostname === "cdn.baidupcs.com");
    assert.ok(cdnCall, "应跟随到 CDN");
    assert.equal(cdnCall.query.access_token, undefined, "重定向目标不得携带 access_token");
  });
});

test("重定向到外部主机时不得跟随，且不向浏览器透出上游 302", async () => {
  await withHarness({}, async (h) => {
    h.upstream.redirectIds.add("2001");
    h.upstream.evilRedirectIds.add("2001");
    const sid = await connectedWithMedia(h);

    const res = await h.client.get(`/api/baidu/media/${sid}/2001`);
    assert.notEqual(res.status, 302, "不应把上游重定向直接透传给浏览器");
    assert.ok([403, 502, 504].includes(res.status), `应拒绝外域跳转，实际 ${res.status}`);
    assert.match(res.json().error, HAN);
    assert.equal(
      h.upstream.calls.some((c) => c.hostname === "evil.example.com"),
      false,
      "代理在跟随前就必须拒绝不可信外域，不得发起请求",
    );
  });
});
test("sessionId 与 cookie 会话不匹配时拒绝媒体访问", async () => {
  await withHarness({}, async (h) => {
    const sidA = await connectedWithMedia(h);
    const other = "aaaaaaaaaaaaaaaaaaaaaaaa";
    const res = await h.client.get(`/api/baidu/media/${other}/2001`);
    assert.equal(res.status, 401);
    // 正确 sid 可访问
    const ok = await h.client.get(`/api/baidu/media/${sidA}/2001`);
    assert.equal(ok.status, 200);
  });
});


/* ================= 7. 契约补充：登出失效 / 错浏览器回调 / 过期重授权 / dlink 重取 / Origin ================= */

test("logout 后会话立即不可用：status/list/media 全部拒绝", async () => {
  await withHarness({}, async (h) => {
    const sid = await connectedWithMedia(h);
    const logout = await h.client.post("/api/baidu/logout", { headers: { Origin: ORIGIN } });
    assert.equal(logout.status, 204);
    const st = await h.client.get("/api/baidu/status");
    assert.equal(st.json().connected, false);
    assert.equal(st.json().sessionId, undefined);

    const list = await h.client.get(
      "/api/baidu/list?dir=" + encodeURIComponent("/音乐"),
    );
    assert.equal(list.status, 401);
    const media = await h.client.get(`/api/baidu/media/${sid}/2001`);
    assert.equal(media.status, 401);
  });
});

test("回调 state 与发起浏览器的 flow cookie 绑定：其他浏览器持 state 被拒绝", async () => {
  await withHarness({}, async ({ clientA, clientB }) => {
    const a = await beginLogin(clientA);
    await beginLogin(clientB); // B 有自己的 flow cookie
    const cb = await finishCallback(clientB, { state: a.state, code: "c1" });
    assert.equal(cb.status, 400);
    assert.match(cb.text, HAN);
    const statusB = await clientB.get("/api/baidu/status");
    assert.equal(statusB.json().connected, false);
  });
});

test("目录令牌过期 errno 110/111/-6 均返回 401 并真正销毁会话，重新授权后恢复", async () => {
  for (const code of [-6, 110, 111]) {
    await withHarness({}, async ({ client, upstream }) => {
      upstream.listError = { errno: code, errmsg: "token expired" };
      await connectSession(client, upstream);

      const expired = await client.get(
        "/api/baidu/list?dir=" + encodeURIComponent("/音乐"),
      );
      assert.equal(expired.status, 401, `errno=${code} 应映射 401`);
      assert.match(expired.json().error, HAN);
      const st = await client.get("/api/baidu/status");
      assert.equal(st.json().connected, false, `errno=${code} 必须销毁服务端会话`);

      upstream.listError = null;
      upstream.lists.set("/音乐", standardListEntries());
      await connectSession(client, upstream);
      const again = await client.get(
        "/api/baidu/list?dir=" + encodeURIComponent("/音乐"),
      );
      assert.equal(again.status, 200, again.text);
      assert.equal(again.json().items.length, 4);
    });
  }
});

test("filemetas 返回 error_code 111/-6 时媒体 401 且会话真正销毁", async () => {
  await withHarness({}, async (h) => {
    const sid = await connectedWithMedia(h);
    h.upstream.metaError = { error_code: 111, error_msg: "access token expired" };
    const res = await h.client.get(`/api/baidu/media/${sid}/2001`);
    assert.equal(res.status, 401);
    assert.match(res.json().error, HAN);
    const st = await h.client.get("/api/baidu/status");
    assert.equal(st.json().connected, false);
  });
});

test("dlink 直链首次 403 时重新获取 filemetas/dlink 并重试成功", async () => {
  await withHarness({}, async (h) => {
    const sid = await connectedWithMedia(h);
    h.upstream.dlinkFailOnceIds.add("2001");
    const res = await h.client.get(`/api/baidu/media/${sid}/2001`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.text, "AUDIO-PAYLOAD-0123456789");
    const metas = h.upstream.calls.filter(
      (c) => c.pathname === "/rest/2.0/xpan/multimedia",
    );
    assert.ok(metas.length >= 2, "应重新请求 filemetas 换取新 dlink");
    const downloads = h.upstream.calls.filter((c) => c.hostname === "d.pcs.baidu.com");
    assert.ok(downloads.length >= 2, "应重新请求 dlink 下载地址");
  });
});

test("Origin 白名单：开发页 5181 与同源 8787 放行，其余来源（含 5173）拒绝", async () => {
  await withHarness({}, async ({ client }) => {
    const dev = await client.get("/api/baidu/status", {
      headers: { Origin: "http://127.0.0.1:5181" },
    });
    assert.equal(dev.status, 200);
    const same = await client.get("/api/baidu/status", {
      headers: { Origin: ORIGIN },
    });
    assert.equal(same.status, 200);
    for (const bad of [
      "http://127.0.0.1:5173",
      "http://localhost:5181",
      "http://evil.example",
    ]) {
      const res = await client.get("/api/baidu/status", { headers: { Origin: bad } });
      assert.equal(res.status, 403, `Origin ${bad} 应被拒绝`);
    }
  });
});

test("合法中文/空格/百分号文件夹与文件可列出并播放，普通百分号不被误杀", async () => {
  await withHarness({}, async (h) => {
    const dir = "/音乐/流行 精选";
    const filePath = `${dir}/100%喜欢.mp3`;
    const payload = Buffer.from("PERCENT-SPACE-PAYLOAD");
    h.upstream.lists.set(dir, [
      { fs_id: 2002, path: filePath, server_filename: "100%喜欢.mp3", isdir: 0, size: payload.length },
    ]);
    h.upstream.addFile({ fsid: 2002, path: filePath, data: payload, contentType: "audio/mpeg" });
    const sid = await connectedWithMedia(h);

    const list = await h.client.get("/api/baidu/list?dir=" + encodeURIComponent(dir));
    assert.equal(list.status, 200, list.text);
    const item = list.json().items[0];
    assert.equal(item.path, filePath);
    assert.equal(item.name, "100%喜欢.mp3");
    assert.equal(item.id, "2002");

    const media = await h.client.get(`/api/baidu/media/${sid}/2002`);
    assert.equal(media.status, 200, media.text);
    assert.equal(media.text, "PERCENT-SPACE-PAYLOAD");
    assert.equal(media.headers["content-type"], "audio/mpeg");
  });
});

test("编码的分隔符/空字节/点段穿越与相对 dir 一律拒绝，合法编码的普通字符放行", async () => {
  await withHarness({}, async ({ client }) => {
    await connectSession(client, null);
    for (const evil of [
      "/音乐/%2fetc",
      "/音乐/%5cetc",
      "/音乐/%00",
      "/音乐/%2e%2e/etc",
      "/音乐/..%2f..%2fetc",
      "/%2e%2e/%2e%2e/etc",
    ]) {
      const res = await client.get("/api/baidu/list?dir=" + encodeURIComponent(evil));
      assert.ok([400, 403].includes(res.status), `编码穿越 ${evil} 应拒绝，实际 ${res.status}`);
      assert.match(res.json().error, HAN);
    }
    const relative = await client.get("/api/baidu/list?dir=" + encodeURIComponent("音乐"));
    assert.equal(relative.status, 400);

    // 正常百分号文本（非转义）与空格仍可访问授权根内目录。
    const ok = await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐/100% 精选"));
    assert.equal(ok.status, 200, ok.text);
  });
});

test("带凭证的 token/list/filemetas 请求显式 redirect:error，不自动跟随", async () => {
  const mock = createMockUpstream();
  const seen = [];
  const origFetch = mock.fetchImpl;
  mock.fetchImpl = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (
      u.pathname === "/xpan/oauth/get" ||
      u.pathname === "/rest/2.0/xpan/file" ||
      u.pathname === "/rest/2.0/xpan/multimedia"
    ) {
      seen.push({ pathname: u.pathname, redirect: init.redirect });
    }
    return origFetch(input, init);
  };
  await withHarness({ mock }, async ({ client, upstream }) => {
    upstream.addFile({ fsid: 2001, path: "/音乐/晴天.mp3" });
    upstream.lists.set("/音乐", standardListEntries());
    const connected = await connectSession(client, upstream);
    const sid = connected.statusJson.sessionId;
    await client.get("/api/baidu/list?dir=" + encodeURIComponent("/音乐"));
    await client.get(`/api/baidu/media/${sid}/2001`);

    assert.ok(seen.length >= 3, `应覆盖 token/list/meta，实际 ${seen.length}`);
    for (const call of seen) {
      assert.equal(call.redirect, "error", `${call.pathname} 必须禁止自动重定向`);
    }
  });
});
