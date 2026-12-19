import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 自用听歌的两种百度网盘方案（B / C）浏览器验收。
 *
 * B「按需缓存」：只有点击入口后才请求 GET /api/baidu/bdpan/status，已连接时
 * 用 GET /api/baidu/bdpan/list?dir=... 浏览（首次 dir=/apps/bdpan，无分页），
 * 点歌才 POST /api/baidu/bdpan/cache，媒体走 /api/baidu/bdpan/media/<s>/<id>。
 * C「导入同步文件夹」：入口直接打开 webkitdirectory，浏览器持久保留副本，
 * 按相对路径去重，移除后刷新也不再出现，全程不依赖 /api/baidu。
 *
 * Mock 纪律：
 * - /api/baidu/* 全部在浏览器层模拟，绝不访问真实百度或 8787 服务；
 * - 只接受与页面严格同源的请求，跨源一律 abort；
 * - 端点必须完整路径相等，重复前缀 /api/baidu/api/baidu/... 一律 404；
 * - 媒体转发保留 Range/HEAD，播放与拖动走真实媒体管线；
 * - C 用例不安装任何 bdpan mock，用 404 + 记录证明没有 /api 依赖。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const playerRoot = path.resolve(here, "..");
const PLAYER_ASSETS = path.join(playerRoot, "public/assets/player");
const TIDE_FILE = path.join(PLAYER_ASSETS, "tide.m4a");
const GARDEN_FILE = path.join(PLAYER_ASSETS, "garden.m4a");

// 与 playwright.config.ts 的 MOBILE_RUNTIME_TEST_PORT 保持一致。
const BASE_URL = process.env.MOBILE_RUNTIME_TEST_PORT
  ? `http://127.0.0.1:${process.env.MOBILE_RUNTIME_TEST_PORT}`
  : "http://127.0.0.1:4174";
const PAGE_ORIGIN = new URL(BASE_URL).origin;

// 联调期限制单次 click/填表动作，避免真实界面卡住时长时间挂起。
test.use({ actionTimeout: 7_000 });

const API_PREFIX = "/api/baidu";
const BDPAN = `${API_PREFIX}/bdpan`;

const SESSION = "bdpan-session-a-0123456789";
const ROTATED_SESSION = "bdpan-session-b-9876543210";

const BDPAN_ROOT = "/apps/bdpan";
const BDPAN_FOLDER = "/apps/bdpan/录音室";
const FOLDER_NAME = "录音室";
const FOLDER_SONG = "潮汐现场";
const ROOT_SONG = "海风";

interface BdpanItem {
  id: string;
  path: string;
  name: string;
  isDir: boolean;
  video: boolean;
  size: number;
  cached?: boolean;
}

const ROOT_ITEMS: BdpanItem[] = [
  { id: "d100", path: BDPAN_FOLDER, name: FOLDER_NAME, isDir: true, video: false, size: 0 },
  {
    id: "f101",
    path: `${BDPAN_ROOT}/${ROOT_SONG}.m4a`,
    name: ROOT_SONG,
    isDir: false,
    video: false,
    size: 2_602_922,
  },
  {
    id: "f102",
    path: `${BDPAN_ROOT}/夜航.mp4`,
    name: "夜航",
    isDir: false,
    video: true,
    size: 16_285_200,
  },
];

const FOLDER_ITEMS: BdpanItem[] = [
  {
    id: "f201",
    path: `${BDPAN_FOLDER}/${FOLDER_SONG}.m4a`,
    name: FOLDER_SONG,
    isDir: false,
    video: false,
    size: 2_602_922,
  },
  {
    id: "f202",
    path: `${BDPAN_FOLDER}/林间.m4a`,
    name: "林间",
    isDir: false,
    video: false,
    size: 2_994_754,
  },
];

const MEDIA_FILES: Record<string, string> = {
  f101: "tide.m4a",
  f102: "evening.mp4",
  f201: "tide.m4a",
  f202: "garden.m4a",
};

function listFor(dir: string): BdpanItem[] | null {
  if (dir === BDPAN_ROOT) return ROOT_ITEMS;
  if (dir === BDPAN_FOLDER) return FOLDER_ITEMS;
  return null;
}

/* ------------------------------- B mock ---------------------------------- */

interface BdpanState {
  available: boolean;
  connected: boolean;
  sessionId: string;
  error?: string;
  /** 大于 0 时，接下来这么多次 cache POST 返回 500，用于验证重试。 */
  cacheFailures: number;
}

function connectedState(): BdpanState {
  return { available: true, connected: true, sessionId: SESSION, cacheFailures: 0 };
}

interface BdpanCalls {
  status: number;
  listDirs: string[];
  cacheMethods: string[];
  cacheContentTypes: string[];
  cacheBodies: Array<{ sessionId?: string; id?: string }>;
  mediaMethods: string[];
  rangeHeaders: string[];
  /** 命中 /api/baidu/* 但不是已知完整端点的请求（含重复前缀）。 */
  unknown: string[];
  /** 登录/授权类请求：用于证明未发生自动登录。 */
  loginish: string[];
  /** 严格同源纪律的负向记录。 */
  external: string[];
}

function statusPayload(state: BdpanState) {
  return {
    available: state.available,
    connected: state.connected,
    sessionId: state.connected ? state.sessionId : undefined,
    error: state.error,
  };
}

async function installBdpanMock(context: BrowserContext, state: BdpanState): Promise<BdpanCalls> {
  const calls: BdpanCalls = {
    status: 0,
    listDirs: [],
    cacheMethods: [],
    cacheContentTypes: [],
    cacheBodies: [],
    mediaMethods: [],
    rangeHeaders: [],
    unknown: [],
    loginish: [],
    external: [],
  };

  await context.route("**/api/baidu/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.origin !== PAGE_ORIGIN) {
      calls.external.push(request.url());
      return route.abort("failed");
    }

    const endpoint = url.pathname;

    if (endpoint === `${BDPAN}/status`) {
      calls.status += 1;
      return route.fulfill({ status: 200, json: statusPayload(state) });
    }

    if (endpoint === `${BDPAN}/list`) {
      const dir = url.searchParams.get("dir") ?? "";
      calls.listDirs.push(dir);

      if (!state.connected) {
        return route.fulfill({ status: 401, json: { error: "尚未登录百度网盘，请先登录。" } });
      }
      const items = listFor(dir);
      if (!items) {
        return route.fulfill({ status: 404, json: { error: "网盘目录不存在或已被移除。" } });
      }
      // 无分页：一次性返回全部条目。
      return route.fulfill({ status: 200, json: { items, nextStart: null } });
    }

    if (endpoint === `${BDPAN}/cache`) {
      calls.cacheMethods.push(request.method());
      calls.cacheContentTypes.push(request.headers()["content-type"] ?? "");
      let body: { sessionId?: string; id?: string } = {};
      try {
        body = (request.postDataJSON() ?? {}) as typeof body;
      } catch {
        return route.fulfill({ status: 400, json: { error: "请求格式无法识别。" } });
      }
      calls.cacheBodies.push(body);

      if (request.method() !== "POST") {
        return route.fulfill({ status: 405, json: { error: "请求方法不被允许。" } });
      }
      if (!state.connected || body.sessionId !== state.sessionId) {
        return route.fulfill({ status: 401, json: { error: "百度网盘连接已过期，请重新连接。" } });
      }
      if (typeof body.id !== "string" || !(body.id in MEDIA_FILES)) {
        return route.fulfill({ status: 404, json: { error: "网盘文件不存在或已被移除。" } });
      }
      if (state.cacheFailures > 0) {
        state.cacheFailures -= 1;
        return route.fulfill({ status: 500, json: { error: "缓存失败，请稍后重试。" } });
      }
      return route.fulfill({
        status: 200,
        json: { url: `${BDPAN}/media/${state.sessionId}/${body.id}` },
      });
    }

    const media = endpoint.match(
      /^\/api\/baidu\/bdpan\/media\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,64})$/,
    );
    if (media) {
      calls.mediaMethods.push(request.method());
      const session = media[1];
      const id = media[2];
      const range = request.headers().range;
      if (range) calls.rangeHeaders.push(range);

      if (!state.connected || session !== state.sessionId) {
        return route.fulfill({ status: 401, json: { error: "百度网盘连接已过期，请重新连接。" } });
      }
      const file = MEDIA_FILES[id];
      if (!file) {
        return route.fulfill({ status: 404, json: { error: "网盘文件不存在或已被移除。" } });
      }
      const assetUrl = new URL(`/assets/player/${file}`, PAGE_ORIGIN).toString();
      const upstream = await route.fetch({
        url: assetUrl,
        method: request.method(),
        headers: range ? { Range: range } : undefined,
      });
      // 原样转发同源内置媒体，保留 Range / HEAD 语义。
      return route.fulfill({ response: upstream });
    }

    // 旧的 OAuth 面板可能仍会在打开页签时探测 /status；给出惰性响应，
    // 避免它产生与本方案无关的错误提示，但不记录为 B 的调用。
    if (endpoint === `${API_PREFIX}/status`) {
      return route.fulfill({
        status: 200,
        json: { configured: false, connected: false, roots: [] },
      });
    }

    if (/login|logout|authorize|oauth|callback|qrcode/i.test(endpoint)) {
      calls.loginish.push(`${request.method()} ${endpoint}`);
      return route.fulfill({ status: 404, json: { error: "测试中不提供登录接口。" } });
    }

    calls.unknown.push(endpoint);
    return route.fulfill({ status: 404, json: { error: "未知的百度网盘接口。" } });
  });

  return calls;
}

/* ------------------------------- C mock ---------------------------------- */

interface NoApiCalls {
  bdpan: string[];
  external: string[];
}

/** 无 /api 环境：所有 /api/baidu/* 返回 404，仅记录是否被触碰。 */
async function installNoApi(context: BrowserContext): Promise<NoApiCalls> {
  const calls: NoApiCalls = { bdpan: [], external: [] };
  await context.route("**/api/baidu/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== PAGE_ORIGIN) {
      calls.external.push(request.url());
      return route.abort("failed");
    }
    if (url.pathname.startsWith(`${BDPAN}/`)) {
      calls.bdpan.push(`${request.method()} ${url.pathname}${url.search}`);
    }
    return route.fulfill({ status: 404, json: { error: "测试环境没有本机网盘服务。" } });
  });
  return calls;
}

/** 读取 IndexedDB 里同步副本的最新写入时间，作为「副本已落盘」信号。 */
async function readSyncSavedAt(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase | null>((resolve) => {
      const request = indexedDB.open("tingyu-sync-folder", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    });
    if (!db) return 0;
    try {
      const records = await new Promise<Array<{ savedAt?: number }>>((resolve) => {
        const tx = db.transaction("files", "readonly");
        const request = tx.objectStore("files").getAll();
        request.onsuccess = () => resolve((request.result ?? []) as Array<{ savedAt?: number }>);
        request.onerror = () => resolve([]);
      });
      return records.reduce((max, record) => Math.max(max, record.savedAt ?? 0), 0);
    } finally {
      db.close();
    }
  });
}

/** 在 testInfo.outputPath 下生成真实媒体 + 嵌套同名 + 非媒体目录树。 */
function writeSyncTree(root: string) {
  const nestedOne = path.join(root, "专辑一");
  const nestedTwo = path.join(root, "专辑二");
  fs.mkdirSync(nestedOne, { recursive: true });
  fs.mkdirSync(nestedTwo, { recursive: true });
  fs.copyFileSync(TIDE_FILE, path.join(root, "tide.m4a"));
  fs.copyFileSync(GARDEN_FILE, path.join(nestedOne, "garden.m4a"));
  // 与根目录同名、相对路径不同：必须作为不同条目保留。
  fs.copyFileSync(TIDE_FILE, path.join(nestedTwo, "tide.m4a"));
  fs.writeFileSync(path.join(root, "说明.txt"), "非媒体文件，不应入队。");
  fs.writeFileSync(path.join(nestedTwo, "封面.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
}

/* --------------------------------- 交互助手 -------------------------------- */

async function switchDevice(page: Page, device: "iphone" | "pixel-10") {
  if (device === "iphone") return;
  await page.getByTestId("device-picker").click();
  await page.getByTestId("device-option-pixel-10").click();
  await expect(page.getByTestId("phone-frame")).toHaveAttribute("data-device", "pixel-10");
}

/** 打开媒体库 → 百度网盘，并确认两个首选入口。 */
async function openBaiduEntries(page: Page) {
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await expect(page.getByTestId("bottom-sheet").first()).toBeVisible();
  await page.getByRole("button", { name: /百度网盘/ }).first().click();

  // 面板可能在重新打开时仍停留在 B 子页；先回到入口，再断言两个入口。
  const bdpanBack = page.getByRole("button", { name: "返回百度网盘入口" });
  if (await bdpanBack.isVisible().catch(() => false)) {
    await bdpanBack.click();
  }
  await expect(page.getByRole("button", { name: /^按需缓存/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^导入同步文件夹/ })).toBeVisible();
}

/** 关闭底部面板：Escape 后等待面板真正卸载。 */
async function dismissSheets(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 5_000 });
}

async function openLibrary(page: Page) {
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await expect(page.getByTestId("bottom-sheet").first()).toBeVisible();
}

async function queueItems(page: Page) {
  await page.getByRole("button", { name: "播放队列" }).first().click();
  const queue = page.locator(".ty-queue-list");
  await expect(queue).toBeVisible();
  return queue.locator("li");
}

async function queueCount(page: Page): Promise<number> {
  const items = await queueItems(page);
  const count = await items.count();
  await dismissSheets(page);
  return count;
}

async function ensurePlaying(page: Page) {
  const video = page.locator("video.ty-shared-media");
  await expect
    .poll(() => video.evaluate((el) => el.readyState), { timeout: 15_000 })
    .toBeGreaterThanOrEqual(1);
  if (await video.evaluate((el) => el.paused)) {
    await page.getByTestId("play-toggle").click();
  }
  await expect.poll(() => video.evaluate((el) => !el.paused), { timeout: 10_000 }).toBe(true);
}

async function seekProgress(page: Page, ratio: number) {
  const slider = page.getByRole("slider", { name: "播放进度" });
  await expect(slider).toBeVisible();
  const box = await slider.boundingBox();
  if (!box) throw new Error("进度条没有可用的 bounding box");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 6, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * ratio, y, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(150);
}

/** 根据 B 当前停留的目录，进入子目录并点选目标歌曲（面板可能已缓存路径）。 */
async function chooseBdpanSong(page: Page, name: string) {
  await page.getByRole("button", { name: /^按需缓存/ }).click();

  const song = page.getByRole("button", { name: new RegExp(name) }).first();
  const folder = page.getByRole("button", { name: new RegExp(FOLDER_NAME) }).first();

  await expect
    .poll(
      async () => {
        if (await song.isVisible().catch(() => false)) return "song";
        if (await folder.isVisible().catch(() => false)) return "folder";
        return "";
      },
      { timeout: 10_000, intervals: [100, 250] },
    )
    .not.toBe("");

  if (!(await song.isVisible().catch(() => false))) {
    await folder.click();
  }
  await expect(song).toBeVisible({ timeout: 10_000 });
  await song.click();
}

/** 从媒体库点选指定标题并开始播放（兼容选歌后自动播放或仅入队）。 */
async function playFromLibrary(page: Page, title: string) {
  await dismissSheets(page);
  await openLibrary(page);
  const row = page.locator(".ty-track-row", { hasText: title }).first();
  await expect(row).toBeVisible({ timeout: 10_000 });
  await row.getByRole("button").first().click();
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 5_000 });
}

/* --------------------------------- B 用例 -------------------------------- */

for (const device of ["iphone", "pixel-10"] as const) {
  test(`${device}: B 服务未安装时给出指引，点击入口前不自动探测`, async ({ context, page }) => {
    const state: BdpanState = {
      available: false,
      connected: false,
      sessionId: "",
      error: "未检测到本机百度网盘服务，请先安装并启动。",
      cacheFailures: 0,
    };
    const calls = await installBdpanMock(context, state);

    await page.goto("/");
    await switchDevice(page, device);
    await openBaiduEntries(page);

    // 打开面板本身不触发 B 的登录检测。
    await page.waitForTimeout(300);
    expect(calls.status).toBe(0);
    expect(calls.listDirs).toEqual([]);
    expect(calls.cacheBodies).toEqual([]);
    expect(calls.loginish).toEqual([]);

    await page.getByRole("button", { name: /^按需缓存/ }).click();
    await expect.poll(() => calls.status).toBeGreaterThan(0);
    await expect(
      page
        .getByText("未检测到本机百度网盘服务，请先安装并启动。")
        .or(page.getByText(/未安装|未运行|未启动|未检测到|不可用|请先(安装|启动|运行)/))
        .first(),
    ).toBeVisible();

    // 仅检测，不自动登录、不自动列目录、不自动缓存。
    expect(calls.listDirs).toEqual([]);
    expect(calls.cacheBodies).toEqual([]);
    expect(calls.loginish).toEqual([]);
    expect(calls.external).toEqual([]);
  });

  test(`${device}: B 未登录时给出指引且不自动登录`, async ({ context, page }) => {
    const state: BdpanState = {
      available: true,
      connected: false,
      sessionId: "",
      error: "尚未登录百度网盘，请先登录。",
      cacheFailures: 0,
    };
    const calls = await installBdpanMock(context, state);

    await page.goto("/");
    await switchDevice(page, device);
    await openBaiduEntries(page);

    await page.waitForTimeout(300);
    expect(calls.status).toBe(0);

    await page.getByRole("button", { name: /^按需缓存/ }).click();
    await expect.poll(() => calls.status).toBeGreaterThan(0);
    await expect(
      page
        .getByText("尚未登录百度网盘，请先登录。")
        .or(page.getByText(/未登录|尚未登录|请先登录|登录百度网盘/))
        .first(),
    ).toBeVisible();

    expect(calls.listDirs).toEqual([]);
    expect(calls.cacheBodies).toEqual([]);
    expect(calls.loginish).toEqual([]);
    expect(calls.external).toEqual([]);
  });

  test(`${device}: B 已连接浏览子目录、点击才缓存、失败重试后真实播放并去重`, async ({
    context,
    page,
  }) => {
    test.setTimeout(90_000);
    const state = connectedState();
    // 第一次缓存故意失败，验证「重试」入口。
    state.cacheFailures = 1;
    const calls = await installBdpanMock(context, state);

    await page.goto("/");
    await switchDevice(page, device);
    const initialCount = await queueCount(page);

    await openBaiduEntries(page);
    await page.waitForTimeout(300);
    expect(calls.status).toBe(0);

    // 点击入口才开始检测，并列出固定根目录。
    await page.getByRole("button", { name: /^按需缓存/ }).click();
    await expect.poll(() => calls.status).toBeGreaterThan(0);
    await expect.poll(() => calls.listDirs).toContain(BDPAN_ROOT);
    const rootFolder = page.getByRole("button", { name: new RegExp(FOLDER_NAME) }).first();
    await expect(rootFolder).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(ROOT_SONG) }).first()).toBeVisible();

    // 子目录浏览 + 返回可用。
    await rootFolder.click();
    await expect.poll(() => calls.listDirs).toContain(BDPAN_FOLDER);
    await expect(page.getByRole("button", { name: new RegExp(FOLDER_SONG) }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: new RegExp(ROOT_SONG) })).toHaveCount(0);

    await page.getByRole("button", { name: /^(返回|返回上级目录|返回上一级)$/ }).first().click();
    await expect(page.getByRole("button", { name: new RegExp(ROOT_SONG) }).first()).toBeVisible();

    // 重新进入子目录；点歌之前绝不 POST cache。
    await page.getByRole("button", { name: new RegExp(FOLDER_NAME) }).first().click();
    const song = page.getByRole("button", { name: new RegExp(FOLDER_SONG) }).first();
    await expect(song).toBeVisible();
    expect(calls.cacheBodies).toHaveLength(0);

    await song.click();
    await expect.poll(() => calls.cacheBodies.length).toBe(1);
    expect(calls.cacheMethods).toEqual(["POST"]);
    expect(calls.cacheContentTypes[0]).toMatch(/application\/json/i);
    expect(calls.cacheBodies[0]).toEqual({ sessionId: SESSION, id: "f201" });

    // 首次缓存失败：错误来自服务端 {error}，且提供重试。
    await expect(page.getByText("缓存失败，请稍后重试。", { exact: true })).toBeVisible();
    const retry = page.getByRole("button", { name: /^(重试|重试缓存|重新缓存)$/ }).first();
    await expect(retry).toBeVisible();
    await retry.click();
    await expect.poll(() => calls.cacheBodies.length).toBe(2);
    expect(calls.cacheBodies[1]).toEqual({ sessionId: SESSION, id: "f201" });

    // 成功后媒体地址使用返回的 session/id，并真实播放、拖动触发 Range。
    await playFromLibrary(page, FOLDER_SONG);
    const video = page.locator("video.ty-shared-media");
    await expect(video).toHaveAttribute(
      "src",
      new RegExp(`${BDPAN}/media/${SESSION}/f201`),
    );
    await ensurePlaying(page);
    await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);
    await seekProgress(page, 0.5);
    await expect.poll(() => calls.rangeHeaders.length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(calls.mediaMethods.some((m) => m === "GET")).toBe(true);

    // 重复选择同一文件只入队一次（已缓存时允许不再 POST）。
    await openBaiduEntries(page);
    await chooseBdpanSong(page, FOLDER_SONG);
    await dismissSheets(page);

    const queue = await queueItems(page);
    await expect(queue.filter({ hasText: FOLDER_SONG })).toHaveCount(1);
    expect(await queue.count()).toBe(initialCount + 1);
    await dismissSheets(page);

    expect(calls.unknown).toEqual([]);
    expect(calls.external).toEqual([]);
    expect(calls.loginish).toEqual([]);
  });
}

test("B 会话轮换后清理旧的按需缓存项，新会话可重新缓存播放", async ({ context, page }) => {
  test.setTimeout(90_000);
  const state = connectedState();
  await installBdpanMock(context, state);

  await page.goto("/");
  const initialCount = await queueCount(page);

  await openBaiduEntries(page);
  await chooseBdpanSong(page, FOLDER_SONG);
  await playFromLibrary(page, FOLDER_SONG);
  await expect(page.locator("video.ty-shared-media")).toHaveAttribute(
    "src",
    new RegExp(`${BDPAN}/media/${SESSION}/f201`),
  );

  // 服务端重新授权：sessionId 轮换，旧缓存项必须被清理。
  state.sessionId = ROTATED_SESSION;
  await openBaiduEntries(page);
  await page.getByRole("button", { name: /^按需缓存/ }).click();
  await dismissSheets(page);

  const queueAfterRotate = await queueItems(page);
  await expect(queueAfterRotate.filter({ hasText: FOLDER_SONG })).toHaveCount(0);
  expect(await queueAfterRotate.count()).toBe(initialCount);
  await dismissSheets(page);

  // 新会话下重新选择并播放：媒体地址携带新 sessionId。
  await openBaiduEntries(page);
  await chooseBdpanSong(page, FOLDER_SONG);
  await playFromLibrary(page, FOLDER_SONG);
  const video = page.locator("video.ty-shared-media");
  await expect(video).toHaveAttribute(
    "src",
    new RegExp(`${BDPAN}/media/${ROTATED_SESSION}/f201`),
  );
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);
});

/* --------------------------------- C 用例 -------------------------------- */

for (const device of ["iphone", "pixel-10"] as const) {
  test(`${device}: C 导入同步文件夹、去重、重载恢复、移除后不复现且不依赖 /api`, async ({
    context,
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const calls = await installNoApi(context);

    const syncRoot = testInfo.outputPath("sync-root");
    writeSyncTree(syncRoot);

    await page.goto("/");
    await switchDevice(page, device);
    await openBaiduEntries(page);

    // 入口即目录选择：页面内挂载带 webkitdirectory 的目录 input。
    const dirEntry = page.getByRole("button", { name: "导入同步文件夹", exact: true });
    await expect(dirEntry).toBeVisible();
    const dirInput = page.locator('input[data-testid="sync-folder-input"]');
    await expect(dirInput).toHaveCount(1);
    await expect(dirInput).toHaveAttribute("webkitdirectory", /.*/);

    // 全程不应触碰 B 的接口。
    expect(calls.bdpan).toEqual([]);

    await dirInput.setInputFiles(syncRoot);
    // 初次导入时先等实际选歌并落到副本（导入成功会关闭面板并自动播放首曲），
    // 再打开媒体库，避免与异步写入竞争。
    await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId("track-title")).toHaveText(/^(tide|garden)$/);
    await openLibrary(page);

    const syncRows = page.locator(".ty-track-row", { hasText: "同步文件夹" });
    await expect(syncRows).toHaveCount(3, { timeout: 10_000 });
    await expect(syncRows.first()).toContainText("同步文件夹");
    // 根目录与嵌套目录的同名 tide 是两条相对路径，必须都在。
    await expect(page.locator(".ty-track-row", { hasText: "tide" })).toHaveCount(2);
    await expect(page.locator(".ty-track-row", { hasText: "garden" })).toHaveCount(1);
    await expect(page.locator(".ty-track-row", { hasText: "说明" })).toHaveCount(0);
    await expect(page.locator(".ty-track-row", { hasText: "封面" })).toHaveCount(0);

    // 导入内容真实播放。
    const gardenRow = page.locator(".ty-track-row", { hasText: "garden" }).first();
    await gardenRow.getByRole("button").first().click();
    await ensurePlaying(page);
    const video = page.locator("video.ty-shared-media");
    await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);

    // 重复导入同一目录：按相对路径去重，不新增；等副本写盘后再改名源目录。
    await openBaiduEntries(page);
    const savedBeforeRepeat = await readSyncSavedAt(page);
    await page.locator('input[data-testid="sync-folder-input"]').setInputFiles(syncRoot);
    await expect
      .poll(() => readSyncSavedAt(page), { timeout: 10_000, intervals: [100, 250] })
      .toBeGreaterThan(savedBeforeRepeat);
    await dismissSheets(page);
    await openLibrary(page);
    await expect(page.locator(".ty-track-row", { hasText: "同步文件夹" })).toHaveCount(3);

    // 源目录改名后重载：播放只能来自浏览器持久副本，不能回读源文件。
    const movedRoot = testInfo.outputPath("sync-root-moved");
    fs.renameSync(syncRoot, movedRoot);
    expect(fs.existsSync(syncRoot)).toBe(false);

    // 不刷新页面：源文件已移走，点击此前未选过的 tide 仍应直接由独立副本播放。
    const tideBeforeReload = page.locator(".ty-track-row", { hasText: "tide" }).first();
    await tideBeforeReload.getByRole("button").first().click();
    await ensurePlaying(page);
    await expect
      .poll(() => page.locator("video.ty-shared-media").evaluate((el) => el.currentTime))
      .toBeGreaterThan(0);

    await page.reload();
    await openLibrary(page);
    await expect(page.locator(".ty-track-row", { hasText: "同步文件夹" })).toHaveCount(3, {
      timeout: 10_000,
    });
    await expect(page.locator(".ty-track-row", { hasText: "tide" })).toHaveCount(2);

    const gardenAfterReload = page.locator(".ty-track-row", { hasText: "garden" }).first();
    await gardenAfterReload.getByRole("button").first().click();
    await ensurePlaying(page);
    await expect
      .poll(() => page.locator("video.ty-shared-media").evaluate((el) => el.currentTime))
      .toBeGreaterThan(0);

    // 移除同步文件夹曲目：关闭重开、刷新后都不再复现。
    await openLibrary(page);
    for (let i = 0; i < 3; i += 1) {
      const row = page.locator(".ty-track-row", { hasText: "同步文件夹" }).first();
      await row.getByRole("button", { name: /^(移除|删除|取消同步)/ }).click();
    }
    await expect(page.locator(".ty-track-row", { hasText: "同步文件夹" })).toHaveCount(0);
    await dismissSheets(page);

    await openLibrary(page);
    await expect(page.locator(".ty-track-row", { hasText: "同步文件夹" })).toHaveCount(0);
    await dismissSheets(page);

    await page.waitForTimeout(400);
    await page.reload();
    await openLibrary(page);
    await expect(page.locator(".ty-track-row", { hasText: "同步文件夹" })).toHaveCount(0);

    // 任何阶段都没有请求按需缓存接口。
    expect(calls.bdpan).toEqual([]);
    expect(calls.external).toEqual([]);
  });
}
