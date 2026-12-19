import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 百度网盘接入的浏览器验收（Orchestrator 分配给执行者的唯一测试文件）。
 *
 * 所有 /api/baidu/* 都通过 context.route 在浏览器层模拟，绝不访问真实百度或
 * 真实后端；媒体地址被映射到仓库内置的真实音视频（public/assets/player），
 * 因此播放、画面切换与进度拖动都是真实媒体行为。模拟数据只存在于本文件。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const playerRoot = path.resolve(here, "..");
const TIDE_FILE = path.join(playerRoot, "public/assets/player/tide.m4a");

const SESSION = "sess-baidu-accept-0123456789";
const ROOT_NAME = "我的网盘";
const FOLDER_NAME = "演唱会现场";
const SUB_DIR = `/${ROOT_NAME}/${FOLDER_NAME}`;

const VIDEO_NAME = "夏夜晚风现场";
const AUDIO_NAME = "海岸潮汐";
const MORE_AUDIO_NAME = "林间来信";

// 与 playwright.config.ts 中 MOBILE_RUNTIME_TEST_PORT 的默认值保持一致。
const BASE_URL = process.env.MOBILE_RUNTIME_TEST_PORT
  ? `http://127.0.0.1:${process.env.MOBILE_RUNTIME_TEST_PORT}`
  : "http://127.0.0.1:4174";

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
  "2099": "tide.m4a",
};

interface BaiduMockState {
  configured: boolean;
  connected: boolean;
  error?: string;
  sessionId?: string;
}

interface BaiduMockCalls {
  listStarts: number[];
  logins: number;
  logoutMethods: string[];
}

async function installBaiduMock(context: BrowserContext, state: BaiduMockState) {
  const calls: BaiduMockCalls = { listStarts: [], logins: 0, logoutMethods: [] };

  // 同时覆盖硬编码的 http://127.0.0.1:8787/api/baidu/* 与同源 /api/baidu/*。
  await context.route(/\/api\/baidu\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;

    if (path.endsWith("/status")) {
      return route.fulfill({
        status: 200,
        json: {
          configured: state.configured,
          connected: state.connected,
          roots: state.connected ? [`/${ROOT_NAME}`] : [],
          sessionId: state.sessionId,
          error: state.error,
        },
      });
    }

    if (path.endsWith("/login")) {
      calls.logins += 1;
      // 不真实跳转百度；给新标签一个安全中文页即可。
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html lang='zh-CN'><body>正在跳转百度授权，请稍候…</body></html>",
      });
    }

    if (path.endsWith("/callback")) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><html lang='zh-CN'><body>百度网盘授权成功，可以返回原窗口。</body></html>",
      });
    }

    if (path.endsWith("/logout")) {
      calls.logoutMethods.push(request.method());
      state.connected = false;
      state.sessionId = undefined;
      return route.fulfill({ status: 204 });
    }

    if (path.endsWith("/list")) {
      const dir = url.searchParams.get("dir") ?? "";
      const start = Number(url.searchParams.get("start") ?? "0") || 0;
      calls.listStarts.push(start);

      if (dir.includes(FOLDER_NAME)) {
        const slice = UPSTREAM.slice(start, start + PAGE_SIZE);
        const items = slice
          .filter((entry) => entry.media)
          .map((entry) => ({
            id: entry.id,
            name: entry.name,
            path: `${SUB_DIR}/${entry.name}${entry.video ? ".mp4" : ".m4a"}`,
            isDir: false,
            size: entry.size,
            video: entry.video,
          }));
        // nextStart 按上游未过滤总数计算，即使本页已过滤掉非媒体。
        const nextStart = start + PAGE_SIZE < UPSTREAM.length ? start + PAGE_SIZE : null;
        return route.fulfill({ status: 200, json: { items, nextStart } });
      }

      return route.fulfill({
        status: 200,
        json: {
          items: [
            { id: "3001", name: FOLDER_NAME, path: SUB_DIR, isDir: true, size: 0, video: false },
            {
              id: "2099",
              name: "根目录精选",
              path: `/${ROOT_NAME}/根目录精选.m4a`,
              isDir: false,
              size: 2_602_922,
              video: false,
            },
          ],
          nextStart: null,
        },
      });
    }

    const mediaMatch = path.match(/\/media\/([^/]+)\/(\d+)$/);
    if (mediaMatch) {
      const session = decodeURIComponent(mediaMatch[1]);
      const id = mediaMatch[2];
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
      // 转发到同源内置静态媒体，保留 Range，使拖动/metadata 走真实媒体管线。
      const assetUrl = new URL(`/assets/player/${file}`, BASE_URL).toString();
      const range = request.headers().range;
      const upstream = await route.fetch({
        url: assetUrl,
        headers: range ? { Range: range } : undefined,
      });
      return route.fulfill({ response: upstream });
    }

    return route.fulfill({ status: 404, json: { error: "未知的百度网盘接口。" } });
  });

  return calls;
}

function connectedState(): BaiduMockState {
  return { configured: true, connected: true, sessionId: SESSION };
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

/** 进入唯一根下的子目录；若面板已停留在子目录则直接等待媒体。 */
async function openFolder(page: Page) {
  const rootEntry = page.getByRole("button", { name: new RegExp(ROOT_NAME) }).first();
  if (await rootEntry.isVisible().catch(() => false)) {
    await rootEntry.click();
  }
  const folder = page.getByRole("button", { name: new RegExp(FOLDER_NAME) }).first();
  await expect(folder).toBeVisible();
  await folder.click();
  await expect(page.getByRole("button", { name: new RegExp(VIDEO_NAME) }).first()).toBeVisible();
}

async function openBaiduSubfolder(page: Page) {
  await openBaiduPanel(page);
  await openFolder(page);
}

async function dismissSheets(page: Page) {
  await page.keyboard.press("Escape").catch(() => undefined);
  await page.waitForTimeout(180);
  const overlay = page.getByTestId("sheet-overlay").first();
  if (await overlay.isVisible().catch(() => false)) {
    await overlay.click({ position: { x: 8, y: 8 } }).catch(() => undefined);
    await page.waitForTimeout(260);
  }
}

async function ensurePlaying(page: Page) {
  const video = page.locator("video.ty-shared-media");
  await expect.poll(() => video.evaluate((el) => el.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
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
  await page.waitForTimeout(250);
}

async function openQueueCount(page: Page): Promise<number> {
  await page.getByRole("button", { name: "播放队列" }).click();
  const queue = page.locator(".ty-queue-list");
  await expect(queue).toBeVisible();
  const count = await queue.locator("li").count();
  await dismissSheets(page);
  return count;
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

    // 选择视频：默认只听，媒体地址使用 sessionId/fs_id。
    await page.getByRole("button", { name: new RegExp(VIDEO_NAME) }).first().click();
    const video = page.locator("video.ty-shared-media");
    await expect(video).toHaveAttribute("src", /\/api\/baidu\/media\/[^/]+\/2001/);
    await dismissSheets(page);
    await ensurePlaying(page);

    // 真实拖动进度：248s 视频拖到约 72%，应落在中后段。
    await seekProgress(page, 0.72);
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
    await page.waitForTimeout(450);
    await page.getByRole("tab", { name: /只听/ }).click();
    await expect(video).not.toHaveClass(/is-video/);
    const timeAfterSwitch = await video.evaluate((el) => el.currentTime);
    // 同一媒体元素切模式不重载：进度连续，仅自然走了不到数秒。
    expect(Math.abs(timeAfterSwitch - timeBeforeSwitch)).toBeLessThan(6);
    expect(timeAfterSwitch).toBeGreaterThan(120);

    // 选择纯音频：默认只听；切视频显示「纯音频作品 · 暂无画面」，不进入画面。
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
    await page.getByRole("button", { name: "播放队列" }).click();
    await expect(page.locator(".ty-queue-list")).toBeVisible();
    await expect(page.locator(".ty-queue-list li", { hasText: VIDEO_NAME })).toHaveCount(0);
    await expect(page.locator(".ty-queue-list li", { hasText: AUDIO_NAME })).toHaveCount(0);
  });
}

test("未配置百度应用时给出中文配置提示且不破坏面板", async ({ context, page }) => {
  await installBaiduMock(context, { configured: false, connected: false });
  await page.goto("/");
  await openBaiduPanel(page);
  const panel = page.locator(".ty-add-panel").first();
  await expect(panel.getByText(/未配置|尚未配置|暂未配置|缺少配置|BAIDU_APP_KEY/)).toBeVisible();
});

test("百度授权失败时展示可向用户说明的中文错误", async ({ context, page }) => {
  await installBaiduMock(context, {
    configured: true,
    connected: false,
    error: "百度授权已过期，请重新连接百度网盘。",
  });
  await page.goto("/");
  await openBaiduPanel(page);
  await expect(page.getByText("百度授权已过期，请重新连接百度网盘。")).toBeVisible();
});

test("点击「连接百度网盘」会请求 login 且不发生真实联网授权", async ({ context, page }) => {
  const calls = await installBaiduMock(context, { configured: true, connected: false });
  await page.goto("/");
  await openBaiduPanel(page);
  const connect = page.getByRole("button", { name: /连接百度网盘/ }).first();
  await expect(connect).toBeVisible();
  await connect.click();
  await expect.poll(() => calls.logins).toBeGreaterThanOrEqual(1);
});

test("重复选择同一网盘媒体只入队一次", async ({ context, page }) => {
  await installBaiduMock(context, connectedState());
  await page.goto("/");

  const initialCount = await openQueueCount(page);

  await openBaiduSubfolder(page);
  const audioButton = page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first();
  await audioButton.click();
  await dismissSheets(page);

  // 再次进入同一子目录并重复选择。
  await openBaiduSubfolder(page);
  await page.getByRole("button", { name: new RegExp(AUDIO_NAME) }).first().click();
  await dismissSheets(page);

  const queue = page.locator(".ty-queue-list");
  await page.getByRole("button", { name: "播放队列" }).click();
  await expect(queue).toBeVisible();
  await expect(queue.locator("li", { hasText: AUDIO_NAME })).toHaveCount(1);
  await expect(queue.locator("li")).toHaveCount(initialCount + 1);
});

test("本地文件与 HTTP 直链在网盘之外仍可添加并真实播放", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");

  // 本地文件：直接使用仓库内置 m4a。
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await expect(page.getByTestId("bottom-sheet").first()).toBeVisible();
  await page.getByRole("button", { name: /本地文件/ }).first().click();
  await page.locator('input[type="file"]').setInputFiles(TIDE_FILE);

  const title = page.getByTestId("track-title");
  await expect(title).toHaveText("tide");
  const video = page.locator("video.ty-shared-media");
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);

  // HTTP 直链：指向同源内置音频，验证直链入口。
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await page.getByRole("button", { name: /添加资源/ }).first().click();
  await page.getByRole("button", { name: /HTTP 链接/ }).click();
  await page.getByLabel("音视频直链").fill(`${BASE_URL}/assets/player/garden.m4a`);
  await page.getByRole("button", { name: /添加并播放/ }).click();

  await expect(title).toHaveText("garden");
  await expect(video).toHaveAttribute("src", /garden\.m4a/);
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);
});

test("没有 /api/baidu 时默认内置演示仍可播放并拖动", async ({ page }) => {
  // 不安装任何 /api/baidu 模拟：默认 Vite 环境无该 API，原功能必须不受影响。
  await page.goto("/");
  const title = page.getByTestId("track-title");
  await expect(title).toHaveText("晚风现场");

  const video = page.locator("video.ty-shared-media");
  await expect(video).toHaveAttribute("src", /\/assets\/player\/evening\.mp4/);
  await ensurePlaying(page);

  await seekProgress(page, 0.6);
  const currentTime = await video.evaluate((el) => el.currentTime);
  expect(currentTime).toBeGreaterThan(110);
});
