import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mediaFile } from "./media-fixture";

/**
 * 百度网盘接入的浏览器验收（只维护本测试文件）。
 *
 * 所有 /api/baidu/* 都通过 context.route 在浏览器层模拟，绝不访问真实百度；
 * 媒体地址被映射到临时生成的测试音视频，因此播放、
 * 拖动、画面切换与 Range 请求都是真实媒体行为。模拟数据只存在于本文件。
 *
 * Mock 纪律：
 * - 只接受与页面严格同源（http://127.0.0.1:<port>）的请求，跨源一律 abort；
 * - 路径必须与 /api/baidu/<endpoint> 完整相等，不用 endsWith，重复前缀
 *   （/api/baidu/api/baidu/status）一律 404；
 * - 媒体转发保留 Range 头，验证真实拖动/元数据管线。
 */

const SESSION = "sess-baidu-accept-0123456789";
const NEW_SESSION = "sess-baidu-reauth-9876543210";

const ROOT_NAME = "我的网盘";
const ROOT_PATH = `/${ROOT_NAME}`;
const FOLDER_NAME = "演唱会现场";
const FOLDER_PATH = `${ROOT_PATH}/${FOLDER_NAME}`;

const VIDEO_NAME = "夏夜晚风现场";
const AUDIO_NAME = "海岸潮汐";
const MORE_AUDIO_NAME = "林间来信";

// 多授权根切换用例。
const ROOT_A = "/授权音乐库";
const ROOT_B = "/授权影像库";
const ROOT_A_FILE = "晨光序曲";
const ROOT_B_FILE = "山海印象";

// 与 playwright.config.ts 中 MOBILE_RUNTIME_TEST_PORT 的默认值保持一致。
const BASE_URL = process.env.MOBILE_RUNTIME_TEST_PORT
  ? `http://127.0.0.1:${process.env.MOBILE_RUNTIME_TEST_PORT}`
  : "http://127.0.0.1:4174";
const PAGE_ORIGIN = new URL(BASE_URL).origin;
const API_PREFIX = "/api/baidu";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/* ------------------------------- mock 数据 ------------------------------- */

interface UpstreamEntry {
  id: string;
  name: string;
  file?: string;
  video: boolean;
  size: number;
  media: boolean;
}

/** 上游未过滤条目：夹杂 .txt/.zip/.jpg 等非音视频，用于校验过滤与 nextStart。 */
const UPSTREAM: UpstreamEntry[] = [
  { id: "2001", name: VIDEO_NAME, file: "evening.mp4", video: true, size: 16_285_200, media: true },
  { id: "2002", name: AUDIO_NAME, file: "tide.m4a", video: false, size: 2_602_922, media: true },
  { id: "9001", name: "演出说明", video: false, size: 1200, media: false },
  { id: "2004", name: "安可曲现场", file: "evening.mp4", video: true, size: 16_285_200, media: true },
  { id: "2005", name: "月光伴奏", file: "tide.m4a", video: false, size: 2_602_922, media: true },
  { id: "9002", name: "花絮包", video: false, size: 8_400_000, media: false },
  { id: "2003", name: MORE_AUDIO_NAME, file: "garden.m4a", video: false, size: 2_994_754, media: true },
  { id: "2006", name: "晚风小样", file: "garden.m4a", video: false, size: 2_994_754, media: true },
  { id: "9003", name: "现场封面", video: false, size: 420_000, media: false },
  { id: "2007", name: "返场大合唱", file: "evening.mp4", video: true, size: 16_285_200, media: true },
  { id: "2008", name: "尾奏", file: "tide.m4a", video: false, size: 2_602_922, media: true },
  { id: "9004", name: "曲目备注", video: false, size: 800, media: false },
];

const PAGE_SIZE = 5;
const MEDIA_FILES: Record<string, string> = {
  "2001": "evening.mp4",
  "2002": "tide.m4a",
  "2003": "garden.m4a",
  "2004": "evening.mp4",
  "2005": "tide.m4a",
  "2006": "garden.m4a",
  "2007": "evening.mp4",
  "2008": "tide.m4a",
  "4001": "tide.m4a",
  "4002": "evening.mp4",
  "4003": "garden.m4a",
  "2099": "tide.m4a",
};

interface BaiduMockState {
  configured: boolean;
  connected: boolean;
  error?: string;
  sessionId?: string;
  roots: string[];
  /** 为 true 时 /list 一律返回 401，模拟原授权在浏览目录时失效。 */
  list401?: boolean;
}

interface BaiduMockCalls {
  listStarts: number[];
  listDirs: string[];
  logins: number;
  loginPaths: string[];
  logoutMethods: string[];
  rangeHeaders: string[];
  /** 非同源请求（严格同源纪律的负向记录）。 */
  external: string[];
  /** 命中路由但路径不是已知完整端点的请求（重复前缀等）。 */
  unknownPaths: string[];
}

function connectedState(): BaiduMockState {
  return { configured: true, connected: true, sessionId: SESSION, roots: [ROOT_PATH] };
}

function multiRootState(): BaiduMockState {
  return { configured: true, connected: true, sessionId: SESSION, roots: [ROOT_A, ROOT_B] };
}

/** 构造某个目录的列表响应；未知目录返回 null，由调用方决定 404。 */
function listItemsFor(dir: string, start: number): { items: unknown[]; nextStart: number | null } | null {
  if (dir === FOLDER_PATH) {
    const slice = UPSTREAM.slice(start, start + PAGE_SIZE);
    const items = slice
      .filter((entry) => entry.media)
      .map((entry) => ({
        id: entry.id,
        name: entry.name,
        path: `${FOLDER_PATH}/${entry.name}${entry.video ? ".mp4" : ".m4a"}`,
        isDir: false,
        size: entry.size,
        video: entry.video,
      }));
    // nextStart 按上游未过滤总数计算，即使本页已过滤掉非媒体。
    const nextStart = start + PAGE_SIZE < UPSTREAM.length ? start + PAGE_SIZE : null;
    return { items, nextStart };
  }

  if (dir === ROOT_PATH) {
    return {
      items: [
        { id: "3001", name: FOLDER_NAME, path: FOLDER_PATH, isDir: true, size: 0, video: false },
        {
          id: "2099",
          name: "根目录精选",
          path: `${ROOT_PATH}/根目录精选.m4a`,
          isDir: false,
          size: 2_602_922,
          video: false,
        },
      ],
      nextStart: null,
    };
  }

  if (dir === ROOT_A) {
    return {
      items: [
        { id: "5001", name: "古典现场", path: `${ROOT_A}/古典现场`, isDir: true, size: 0, video: false },
        {
          id: "4001",
          name: ROOT_A_FILE,
          path: `${ROOT_A}/${ROOT_A_FILE}.m4a`,
          isDir: false,
          size: 2_602_922,
          video: false,
        },
      ],
      nextStart: null,
    };
  }

  if (dir === `${ROOT_A}/古典现场`) {
    return {
      items: [
        {
          id: "4003",
          name: "雨夜钢琴",
          path: `${ROOT_A}/古典现场/雨夜钢琴.m4a`,
          isDir: false,
          size: 2_994_754,
          video: false,
        },
      ],
      nextStart: null,
    };
  }

  if (dir === ROOT_B) {
    return {
      items: [
        {
          id: "4002",
          name: ROOT_B_FILE,
          path: `${ROOT_B}/${ROOT_B_FILE}.mp4`,
          isDir: false,
          size: 16_285_200,
          video: true,
        },
      ],
      nextStart: null,
    };
  }

  return null;
}

async function installBaiduMock(context: BrowserContext, state: BaiduMockState) {
  const calls: BaiduMockCalls = {
    listStarts: [],
    listDirs: [],
    logins: 0,
    loginPaths: [],
    logoutMethods: [],
    rangeHeaders: [],
    external: [],
    unknownPaths: [],
  };

  await context.route(/\/api\/baidu(?:\/|$)/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    // 严格同源：页面只允许访问自身来源的 /api/baidu；任何跨源（含固定
    // 8787 服务地址的直接访问）都在浏览器层中止，绝不转发到外部。
    if (url.origin !== PAGE_ORIGIN) {
      calls.external.push(request.url());
      return route.abort("failed");
    }

    const path = url.pathname;

    if (path === `${API_PREFIX}/status`) {
      return route.fulfill({
        status: 200,
        json: {
          configured: state.configured,
          connected: state.connected,
          roots: state.connected ? state.roots : [],
          sessionId: state.sessionId,
          error: state.error,
        },
      });
    }

    if (path === `${API_PREFIX}/login`) {
      calls.logins += 1;
      calls.loginPaths.push(path);
      // 模拟用户在新标签完成授权：登录请求返回时服务端会话已建立，
      // 主窗口轮询 /status 随即拿到 connected（session 沿用当前 mock 会话）。
      state.configured = true;
      state.connected = true;
      state.sessionId = state.sessionId ?? SESSION;
      state.roots = state.roots.length > 0 ? state.roots : [ROOT_PATH];
      state.list401 = false;
      // 不真实跳转百度；给新标签一个安全中文页即可。
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html lang='zh-CN'><body>正在跳转百度授权，请稍候…</body></html>",
      });
    }

    if (path === `${API_PREFIX}/callback`) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html lang='zh-CN'><body>百度网盘授权成功，可以返回原窗口。</body></html>",
      });
    }

    if (path === `${API_PREFIX}/logout`) {
      calls.logoutMethods.push(request.method());
      state.connected = false;
      state.sessionId = undefined;
      return route.fulfill({ status: 204 });
    }

    if (path === `${API_PREFIX}/list`) {
      const dir = url.searchParams.get("dir") ?? "";
      const start = Number(url.searchParams.get("start") ?? "0") || 0;
      calls.listStarts.push(start);
      calls.listDirs.push(dir);

      if (state.list401) {
        // 服务端会话确已失效：后续 /status 也返回未连接，与前端清理一致。
        state.connected = false;
        state.sessionId = undefined;
        return route.fulfill({
          status: 401,
          json: { error: "百度网盘登录已过期，请重新连接。" },
        });
      }

      const result = listItemsFor(dir, start);
      if (!result) {
        return route.fulfill({ status: 404, json: { error: "网盘目录不存在或已被移除。" } });
      }
      return route.fulfill({ status: 200, json: result });
    }

    // 完整路径 + 锚定：/api/baidu/media/<session>/<fsId>，session 字符集与服务端一致。
    const mediaMatch = path.match(/^\/api\/baidu\/media\/([A-Za-z0-9_-]{1,128})\/(\d+)$/);
    if (mediaMatch) {
      const session = decodeURIComponent(mediaMatch[1]);
      const id = mediaMatch[2];
      const range = request.headers().range;
      if (range) calls.rangeHeaders.push(range);

      if (!state.connected || !state.sessionId || session !== state.sessionId) {
        return route.fulfill({
          status: 401,
          json: { error: "百度网盘登录已过期，请重新连接。" },
        });
      }
      const file = MEDIA_FILES[id];
      if (!file) {
        return route.fulfill({ status: 404, json: { error: "网盘文件不存在或已被移除。" } });
      }
      // 转发到同源测试媒体，保留 Range，使拖动/metadata 走真实媒体管线。
      const assetUrl = new URL(`/${mediaFile(file)}`, PAGE_ORIGIN).toString();
      const upstream = await route.fetch({
        url: assetUrl,
        headers: range ? { Range: range } : undefined,
      });
      return route.fulfill({ response: upstream });
    }

    // 任何其它形态（含重复 /api/baidu 前缀、多余尾斜杠）都不是已知端点。
    calls.unknownPaths.push(path);
    return route.fulfill({ status: 404, json: { error: "未知的百度网盘接口。" } });
  });

  return calls;
}

/* --------------------------------- 交互助手 -------------------------------- */

async function switchDevice(page: Page, device: "iphone" | "pixel-10") {
  if (device === "iphone") return;
  await page.getByTestId("device-picker").click();
  await page.getByTestId("device-option-pixel-10").click();
  await expect(page.getByTestId("phone-frame")).toHaveAttribute("data-device", "pixel-10");
}

/** 打开媒体库 → 点击「百度网盘」卡片，进入网盘面板。 */
async function openBaiduPanel(page: Page) {
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await expect(page.getByTestId("bottom-sheet").first()).toBeVisible();
  await page.getByRole("button", { name: /百度网盘/ }).first().click();
  // 添加面板内的「百度网盘」页签是普通 button.ty-tab（无 role=tab）。
  await expect(page.locator(".ty-tab.is-active", { hasText: "百度网盘" })).toBeVisible();
}

/**
 * 进入主根下的子目录。重开面板时路径栈与目录缓存可能仍停留在子目录，
 * 此时不再强求「演唱会现场」文件夹行，而是等待文件夹或已展开的视频其一出现。
 */
async function browseMainFolder(page: Page) {
  const folderRow = page.locator(".ty-baidu-dir-row", { hasText: FOLDER_NAME }).first();
  const videoEntry = page
    .getByRole("button", { name: new RegExp(escapeRegExp(VIDEO_NAME)) })
    .first();

  await expect
    .poll(
      async () => {
        if (await folderRow.isVisible().catch(() => false)) return "folder";
        if (await videoEntry.isVisible().catch(() => false)) return "video";
        return "";
      },
      { timeout: 10_000, intervals: [100, 250] },
    )
    .not.toBe("");

  if (await folderRow.isVisible().catch(() => false)) {
    await folderRow.click();
  }
  await expect(videoEntry).toBeVisible({ timeout: 10_000 });
}

async function openBaiduSubfolder(page: Page) {
  await openBaiduPanel(page);
  await browseMainFolder(page);
}

/** 关闭底部面板：Escape 后等待面板真正卸载，不对退场中的 overlay 做点击。 */
async function dismissSheets(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 5_000 });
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

/** 在波形进度条上把播放位置拖到 ratio（0–1）。 */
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
  // 给指针 seek 与媒体 seek 一个短窗口；后续断言用 poll 等待真实进度。
  await page.waitForTimeout(150);
}

/** 打开播放队列并返回条目数，随后关闭面板。 */
async function openQueueCount(page: Page): Promise<number> {
  await page.getByRole("button", { name: "播放队列" }).first().click();
  const queue = page.locator(".ty-queue-list");
  await expect(queue).toBeVisible();
  const count = await queue.locator(".ty-queue-row").count();
  await dismissSheets(page);
  return count;
}

async function openQueue(page: Page) {
  await page.getByRole("button", { name: "播放队列" }).first().click();
  const queue = page.locator(".ty-queue-list");
  await expect(queue).toBeVisible();
  return queue;
}

/* --------------------------------- 验收用例 -------------------------------- */

for (const device of ["iphone", "pixel-10"] as const) {
  test(`${device}: 网盘单根进入子目录、分页、真实播放拖动、画面切换与断开清理`, async ({ context, page }) => {
    test.setTimeout(90_000);
    const calls = await installBaiduMock(context, connectedState());

    await page.goto("/");
    await switchDevice(page, device);

    // 单根 → 子目录，第一页即含视频与音频。
    await openBaiduSubfolder(page);

    // 加载更多：首屏 nextStart=5，点击后请求 start=5 并出现第二页文件。
    const loadMore = page.getByRole("button", { name: /加载更多/ }).first();
    await expect(loadMore).toBeVisible();
    await loadMore.click();
    await expect(page.getByRole("button", { name: new RegExp(MORE_AUDIO_NAME) }).first()).toBeVisible();
    expect(calls.listStarts).toContain(5);
    expect(calls.listDirs).toContain(FOLDER_PATH);

    // 选择视频：默认只听，媒体地址使用 sessionId/fs_id。
    await page.getByRole("button", { name: new RegExp(VIDEO_NAME) }).first().click();
    const video = page.locator("video.ty-shared-media");
    await expect(video).toHaveAttribute("src", /\/api\/baidu\/media\/[^/]+\/2001/);
    await dismissSheets(page);
    await ensurePlaying(page);

    // 真实拖动进度：248s 视频拖到约 72%，应落在中后段；拖动必须触发 Range 请求。
    await seekProgress(page, 0.72);
    await expect.poll(() => calls.rangeHeaders.length, { timeout: 10_000 }).toBeGreaterThan(0);
    const draggedTime = await video.evaluate((el) => el.currentTime);
    expect(draggedTime).toBeGreaterThan(120);
    expect(draggedTime).toBeLessThan(230);

    // 视频默认只听（无 is-video 画面），切到「视频」出现画面且不重载。
    await expect(page.getByRole("tab", { name: /只听/ })).toHaveAttribute("aria-selected", "true");
    await expect(video).not.toHaveClass(/is-video/);
    await page.getByRole("tab", { name: /视频/ }).click();
    await expect(video).toHaveClass(/is-video/);
    await expect(page.locator(".ty-video-frame").first()).toBeVisible();

    const timeBeforeSwitch = await video.evaluate((el) => el.currentTime);
    await page.waitForTimeout(300);
    await page.getByRole("tab", { name: /只听/ }).click();
    await expect(video).not.toHaveClass(/is-video/);
    const timeAfterSwitch = await video.evaluate((el) => el.currentTime);
    // 同一媒体元素切模式不重载：进度连续，仅自然走了不到数秒。
    expect(Math.abs(timeAfterSwitch - timeBeforeSwitch)).toBeLessThan(6);
    expect(timeAfterSwitch).toBeGreaterThan(120);

    // 选择纯音频：默认只听；切视频显示「纯音频作品 · 暂无画面」，不进入画面。
    // 重开面板时可能仍停留在子目录，browseMainFolder 兼容这种状态。
    await openBaiduSubfolder(page);
    await page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first().click();
    await expect(video).toHaveAttribute("src", /\/api\/baidu\/media\/[^/]+\/2002/);
    await dismissSheets(page);
    await ensurePlaying(page);
    await page.getByRole("tab", { name: /视频/ }).click();
    await expect(page.getByText("纯音频作品 · 暂无画面")).toBeVisible();
    await expect(video).not.toHaveClass(/is-video/);
    await page.getByRole("tab", { name: /只听/ }).click();

    // 断开：POST /logout，面板回到未连接，并清理网盘导入的曲目。
    await openBaiduPanel(page);
    const disconnect = page.getByRole("button", { name: /断开/ }).first();
    await expect(disconnect).toBeVisible();
    await disconnect.click();
    await expect.poll(() => calls.logoutMethods).toContain("POST");
    await expect(page.getByRole("button", { name: /连接百度网盘/ }).first()).toBeVisible();

    await dismissSheets(page);
    const queue = await openQueue(page);
    await expect(queue.locator("li", { hasText: VIDEO_NAME })).toHaveCount(0);
    await expect(queue.locator("li", { hasText: AUDIO_NAME })).toHaveCount(0);

    // 严格同源/完整路径纪律：正常流程没有跨源或畸形路径请求。
    expect(calls.external).toEqual([]);
    expect(calls.unknownPaths).toEqual([]);
  });
}

test("未配置百度应用时给出唯一中文配置提示且不破坏面板", async ({ context, page }) => {
  await installBaiduMock(context, { configured: false, connected: false, roots: [] });
  await page.goto("/");
  await openBaiduPanel(page);

  // 未配置时 OAuth 面板收在「开发者授权」详情里，显式展开后断言隐藏提示。
  const devAuth = page.locator("details.ty-dev-auth").first();
  await expect(devAuth).toBeVisible();
  const expanded = await devAuth.evaluate((el) => (el as HTMLDetailsElement).open);
  // 打开开发者授权说明。
  if (!expanded) await devAuth.locator("summary").first().click();

  const panel = page.locator(".ty-add-panel").first();
  // 标题与 <code>BAIDU_APP_KEY</code> 是两个节点，必须断言唯一标题本身。
  await expect(panel.getByText("尚未配置百度网盘应用", { exact: true })).toBeVisible();
  await expect(panel.locator("code", { hasText: "BAIDU_APP_KEY" })).toBeVisible();
});

test("百度授权失败时展示可向用户说明的中文错误", async ({ context, page }) => {
  await installBaiduMock(context, {
    configured: true,
    connected: false,
    roots: [],
    error: "百度授权已过期，请重新连接百度网盘。",
  });
  await page.goto("/");
  await openBaiduPanel(page);
  await expect(page.getByText("百度授权已过期，请重新连接百度网盘。")).toBeVisible();
});

test("点击「连接百度网盘」会请求 login 且不发生真实联网授权", async ({ context, page }) => {
  const calls = await installBaiduMock(context, { configured: true, connected: false, roots: [] });
  await page.goto("/");
  await openBaiduPanel(page);
  const connect = page.getByRole("button", { name: /连接百度网盘/ }).first();
  await expect(connect).toBeVisible();
  await connect.click();
  await expect.poll(() => calls.logins).toBeGreaterThanOrEqual(1);
  expect(calls.loginPaths).toContain("/api/baidu/login");
});

test("重复选择同一网盘媒体只入队一次", async ({ context, page }) => {
  await installBaiduMock(context, connectedState());
  await page.goto("/");

  const initialCount = await openQueueCount(page);

  await openBaiduSubfolder(page);
  const audioButton = page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first();
  await audioButton.click();
  await dismissSheets(page);

  // 再次进入同一子目录并重复选择（面板可能直接停留在子目录）。
  await openBaiduSubfolder(page);
  await page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first().click();
  await dismissSheets(page);

  const queue = await openQueue(page);
  await expect(queue.locator("li", { hasText: AUDIO_NAME })).toHaveCount(1);
  await expect(queue.locator(".ty-queue-row")).toHaveCount(initialCount + 1);
});

test("多授权根可切换：根列表返回、各根目录内容与媒体互不串扰", async ({ context, page }) => {
  test.setTimeout(60_000);
  const calls = await installBaiduMock(context, multiRootState());
  await page.goto("/");
  await openBaiduPanel(page);

  await expect(page.getByText("选择授权目录（2）")).toBeVisible();
  const rootAButton = page.getByRole("button", { name: new RegExp(escapeRegExp(ROOT_A)) }).first();
  const rootBButton = page.getByRole("button", { name: new RegExp(escapeRegExp(ROOT_B)) }).first();
  await expect(rootAButton).toBeVisible();
  await expect(rootBButton).toBeVisible();

  // 进入根 A：只看到 A 的文件，且请求的 dir 严格等于 ROOT_A。
  await rootAButton.click();
  await expect(page.getByRole("button", { name: new RegExp(ROOT_A_FILE) }).first()).toBeVisible();
  expect(calls.listDirs).toContain(ROOT_A);

  // 首层返回按钮的可访问名是「返回授权目录列表」，回到根选择。
  await page.getByRole("button", { name: "返回授权目录列表" }).click();
  await expect(page.getByText("选择授权目录（2）")).toBeVisible();

  // 进入根 B：内容切换为 B 的视频，A 的文件不再出现。
  await rootBButton.click();
  await expect(page.getByRole("button", { name: new RegExp(ROOT_B_FILE) }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(ROOT_A_FILE) })).toHaveCount(0);
  expect(calls.listDirs).toContain(ROOT_B);

  // 播放 B 的视频，媒体地址携带当前 session 与 B 的 fs_id。
  await page.getByRole("button", { name: new RegExp(ROOT_B_FILE) }).first().click();
  const video = page.locator("video.ty-shared-media");
  await expect(video).toHaveAttribute("src", new RegExp(`/api/baidu/media/${SESSION}/4002$`));
  await dismissSheets(page);
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);

  // 重开面板仍在 B 根，用同一个首层返回入口切回 A 并播放 A 的音频。
  await openBaiduPanel(page);
  await page.getByRole("button", { name: "返回授权目录列表" }).click();
  await expect(page.getByText("选择授权目录（2）")).toBeVisible();
  await page.getByRole("button", { name: new RegExp(escapeRegExp(ROOT_A)) }).first().click();
  await expect(page.getByRole("button", { name: new RegExp(ROOT_A_FILE) }).first()).toBeVisible();
  await page.getByRole("button", { name: new RegExp(ROOT_A_FILE) }).first().click();
  await expect(video).toHaveAttribute("src", new RegExp(`/api/baidu/media/${SESSION}/4001$`));
  await dismissSheets(page);
  await ensurePlaying(page);

  expect(calls.external).toEqual([]);
  expect(calls.unknownPaths).toEqual([]);
});

test("目录 401 清理旧网盘数据，重新连接后可再次浏览与播放", async ({ context, page }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(6500);
  const state = connectedState();
  const calls = await installBaiduMock(context, state);
  await page.goto("/");

  const initialCount = await openQueueCount(page);

  // 先正常进入子目录并添加一首音频，建立旧会话数据。
  await openBaiduSubfolder(page);
  await page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first().click();
  const video = page.locator("video.ty-shared-media");
  await expect(video).toHaveAttribute("src", new RegExp(`/api/baidu/media/${SESSION}/2002$`));
  await dismissSheets(page);
  await ensurePlaying(page);

  const queueBefore = await openQueue(page);
  await expect(queueBefore.locator("li", { hasText: AUDIO_NAME })).toHaveCount(1);
  await dismissSheets(page);

  // 原授权在浏览目录时失效：刷新目录返回 401，应用必须清理旧网盘曲目并提示。
  state.list401 = true;
  await openBaiduPanel(page);
  await page.getByRole("button", { name: "刷新目录" }).first().click();
  await expect(page.locator(".ty-baidu-alert").first()).toContainText("网盘授权已过期，请重新连接。");
  await expect(page.getByRole("button", { name: /连接百度网盘/ }).first()).toBeVisible();

  await dismissSheets(page);
  const queueAfter401 = await openQueue(page);
  await expect(queueAfter401.locator("li", { hasText: AUDIO_NAME })).toHaveCount(0);
  // 非网盘曲目保留。
  await expect(queueAfter401.locator(".ty-queue-row")).toHaveCount(initialCount);
  await dismissSheets(page);

  // 重新连接：重新打开网盘面板，login 被请求；mock 状态恢复后轮询回到已连接态。
  state.list401 = false;
  await openBaiduPanel(page);
  await page.getByRole("button", { name: /连接百度网盘/ }).first().click();
  await expect.poll(() => calls.logins).toBeGreaterThanOrEqual(1);
  await expect(page.locator(".ty-baidu-connected-state").first()).toBeVisible({ timeout: 15_000 });

  // 重连后重新进入子目录、重新添加同一音频：旧数据已清空，队列只多一首且可播放。
  await browseMainFolder(page);
  await page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first().click();
  await expect(video).toHaveAttribute("src", new RegExp(`/api/baidu/media/${SESSION}/2002$`));
  await dismissSheets(page);
  await ensurePlaying(page);

  const queueFinal = await openQueue(page);
  await expect(queueFinal.locator("li", { hasText: AUDIO_NAME })).toHaveCount(1);
  await expect(queueFinal.locator(".ty-queue-row")).toHaveCount(initialCount + 1);
  await dismissSheets(page);
});

test("授权会话轮换（原连接失效后重连）清理旧会话曲目，新会话媒体可播放", async ({ context, page }) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(6500);
  const state = connectedState();
  await installBaiduMock(context, state);
  await page.goto("/");

  const initialCount = await openQueueCount(page);

  await openBaiduSubfolder(page);
  await page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first().click();
  const video = page.locator("video.ty-shared-media");
  await expect(video).toHaveAttribute("src", new RegExp(`/api/baidu/media/${SESSION}/2002$`));
  await dismissSheets(page);
  await ensurePlaying(page);

  // 服务端完成重新授权：sessionId 轮换为新值（旧连接失效）。
  state.sessionId = NEW_SESSION;

  // 重开面板触发 /status 探测；检测到会话轮换后必须清空旧会话目录与曲目。
  await openBaiduPanel(page);
  await expect(page.locator(".ty-baidu-connected-state").first()).toBeVisible();

  await dismissSheets(page);
  const queueAfterRotate = await openQueue(page);
  await expect(queueAfterRotate.locator("li", { hasText: AUDIO_NAME })).toHaveCount(0);
  await expect(queueAfterRotate.locator(".ty-queue-row")).toHaveCount(initialCount);
  await dismissSheets(page);

  // 新会话下重新打开面板（可能已停留在子目录）并播放同一文件：URL 必须携带新 sessionId。
  await openBaiduSubfolder(page);
  await page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first().click();
  await expect(video).toHaveAttribute("src", new RegExp(`/api/baidu/media/${NEW_SESSION}/2002$`));
  await dismissSheets(page);
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);

  const queueFinal = await openQueue(page);
  await expect(queueFinal.locator("li", { hasText: AUDIO_NAME })).toHaveCount(1);
  await expect(queueFinal.locator(".ty-queue-row")).toHaveCount(initialCount + 1);
});

test("mock 严格匹配同源完整路径：重复 /api/baidu 前缀返回 404", async ({ context, page }) => {
  const calls = await installBaiduMock(context, connectedState());
  await page.goto("/");

  const duplicate = await page.evaluate(async () => {
    const res = await fetch("/api/baidu/api/baidu/status");
    return { status: res.status, body: await res.json().catch(() => null) };
  });
  expect(duplicate.status).toBe(404);
  expect(calls.unknownPaths).toContain("/api/baidu/api/baidu/status");

  // 跨源（固定 8787）请求被 mock 在浏览器层中止，不产生真实网络访问。
  const external = await page.evaluate(async () => {
    try {
      const res = await fetch("http://127.0.0.1:8787/api/baidu/status");
      return { aborted: false, status: res.status };
    } catch {
      return { aborted: true };
    }
  });
  expect(external.aborted).toBe(true);
  expect(calls.external.some((u) => u.includes("127.0.0.1:8787"))).toBe(true);
});

test("本地文件与 HTTP 直链在网盘之外仍可添加并真实播放", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");

  // 本地文件：使用临时生成的 m4a。
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await expect(page.getByTestId("bottom-sheet").first()).toBeVisible();
  await page.getByRole("button", { name: /本地文件/ }).first().click();
  await page.locator('input[type="file"]').setInputFiles(mediaFile("tide.m4a"));

  const title = page.getByTestId("track-title");
  await expect(title).toHaveText("tide");
  const video = page.locator("video.ty-shared-media");
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);

  // HTTP 直链：指向同源测试音频，验证直链入口。
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await page.getByRole("button", { name: /添加资源/ }).first().click();
  await page.getByRole("button", { name: /HTTP 链接/ }).click();
  await page.getByLabel("音视频直链").fill(`${BASE_URL}/${mediaFile("garden.m4a")}`);
  await page.getByRole("button", { name: /添加并播放/ }).click();

  await expect(title).toHaveText("garden");
  await expect(video).toHaveAttribute("src", /garden\.m4a/);
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);
});

test("空库无预置媒体，添加后可播放和拖动，移除最后一首后恢复空库", async ({ page }) => {
  const mediaRequests: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "media") mediaRequests.push(request.url());
  });
  await page.goto("/");
  const title = page.getByTestId("track-title");
  const video = page.locator("video.ty-shared-media");
  await expect(title).toHaveText("还没有曲目");
  await expect(video).not.toHaveAttribute("src");
  await expect(page.locator(".ty-heart")).toHaveCount(0);
  await expect(page.getByLabel("下一首")).toBeDisabled();
  await expect(page.locator(".ty-time-total")).toHaveText("00:00");
  await page.getByTestId("play-toggle").click();
  await expect(page.getByRole("dialog", { name: "添加音视频" })).toBeVisible();
  expect(mediaRequests).toEqual([]);
  await page.locator('input[type="file"]').setInputFiles(mediaFile("video.mp4"));
  await expect(title).toHaveText("video");
  await ensurePlaying(page);
  await seekProgress(page, 0.6);
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeGreaterThan(110);
  await page.locator(".ty-heart").click();
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await page.getByRole("button", { name: "移除 video" }).click();
  await expect(page.getByText("全部 0", { exact: true })).toBeVisible();
  await expect(page.getByText("收藏 0", { exact: true })).toBeVisible();
  await expect(title).toHaveText("还没有曲目");
  await expect(video).not.toHaveAttribute("src");
  await expect(page.locator(".ty-time-current")).toHaveText("00:00");
  await expect(page.locator(".ty-time-total")).toHaveText("00:00");
  await expect(page.getByRole("alert")).toHaveCount(0);
});
