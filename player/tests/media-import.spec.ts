import { expect, test } from "@playwright/test";
import { mediaFile } from "./media-fixture";
import {
  ensurePlaying,
  expectEvenColumns,
  installRemovedApiGuard,
  openLibrary,
  readSyncRecordCount,
  seekProgress,
  switchDevice,
} from "./player-helpers";

/**
 * 媒体导入 Web 回归。
 *
 * 媒体库「百度网盘」来源卡片、添加页签、按需缓存与 OAuth 授权面板均已删除。
 * 这里同时验证：
 * - Web 两处（媒体库来源卡片、添加页签）都只剩两个等宽入口，且不出现百度网盘；
 * - 页面加载与浏览各面板时不会请求 /api/baidu、bdpan 接口或 127.0.0.1:8787；
 * - 本地文件、HTTP 直链与空库流程仍然真实可用；
 * - 持久化不可用时，普通文件导入与播放照常工作。
 */

// 与 playwright.config.ts 的 MOBILE_RUNTIME_TEST_PORT 保持一致。
const BASE_URL = process.env.MOBILE_RUNTIME_TEST_PORT
  ? `http://127.0.0.1:${process.env.MOBILE_RUNTIME_TEST_PORT}`
  : "http://127.0.0.1:4174";

for (const device of ["iphone", "pixel-10"] as const) {
  test(`${device}: 媒体库与添加页签不再提供百度网盘入口，也不发起网盘请求`, async ({
    context,
    page,
  }) => {
    test.setTimeout(60_000);
    const calls = await installRemovedApiGuard(context);

    await page.goto("/");
    await switchDevice(page, device);

    const library = await openLibrary(page);
    await expect(library.getByText("百度网盘", { exact: true })).toHaveCount(0);
    await expect(library.getByRole("button", { name: /百度网盘/ })).toHaveCount(0);

    // 两个剩余来源卡片按两列均匀排布。
    await expectEvenColumns(library.locator(".ty-source-grid .ty-source-card"));
    await expect(library.locator(".ty-source-card", { hasText: "本地文件" })).toHaveCount(1);
    await expect(library.locator(".ty-source-card", { hasText: "分享与链接" })).toHaveCount(1);

    // 从本地文件卡片进入添加面板：只有两个页签，且仍承载同步文件夹入口。
    await library.locator(".ty-source-card", { hasText: "本地文件" }).click();
    const addDialog = page.getByRole("dialog", { name: "添加音视频" });
    await expect(addDialog).toBeVisible();
    await expectEvenColumns(addDialog.locator(".ty-tabs .ty-tab"));
    await expect(addDialog.getByText("百度网盘", { exact: true })).toHaveCount(0);
    await expect(addDialog.getByRole("button", { name: "选择本地音视频文件" })).toBeVisible();
    await expect(
      addDialog.getByRole("button", { name: "导入同步文件夹", exact: true }),
    ).toBeVisible();
    await expect(addDialog.getByRole("button", { name: /按需缓存/ })).toHaveCount(0);
    await expect(addDialog.locator(".ty-dev-auth")).toHaveCount(0);

    // 分享与链接页签保持可用。
    await addDialog.getByRole("button", { name: /分享与链接/ }).click();
    await expect(addDialog.getByLabel("音视频直链")).toBeVisible();
    await expect(addDialog.getByText("百度网盘", { exact: true })).toHaveCount(0);

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 5_000 });

    // 浏览完所有入口后依然没有任何网盘请求。
    expect(calls.requests, "界面不应请求 /api/baidu、bdpan 或 8787 服务").toEqual([]);
  });
}

test("本地文件与 HTTP 直链仍可添加并真实播放", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");

  // 本地文件：使用临时生成的 m4a；专用 test id 避开同步目录 input。
  const library = await openLibrary(page);
  await library.locator(".ty-source-card", { hasText: "本地文件" }).click();
  await page.getByTestId("local-file-input").setInputFiles(mediaFile("tide.m4a"));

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

test("持久化不可用时，普通本地文件仍可导入并播放", async ({ page }) => {
  test.setTimeout(60_000);
  // 模拟浏览器不提供 IndexedDB：副本无法长期保存，但会话内导入必须可用。
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { configurable: true, get: () => undefined });
  });
  await page.goto("/");
  expect(await page.evaluate(() => typeof indexedDB)).toBe("undefined");

  const library = await openLibrary(page);
  await library.locator(".ty-source-card", { hasText: "本地文件" }).click();
  const addDialog = page.getByRole("dialog", { name: "添加音视频" });
  await expect(addDialog).toBeVisible();
  // 单次初始化读取已判定为不可用，界面给出降级提示。
  await expect(addDialog.getByText(/当前环境无法长期保存/)).toBeVisible();

  await page.getByTestId("local-file-input").setInputFiles(mediaFile("tide.m4a"));
  await expect(page.getByTestId("track-title")).toHaveText("tide");
  const video = page.locator("video.ty-shared-media");
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);
});

test("同步文件夹数据库可打开但读取失败时只提示降级，本地导入仍可用", async ({ page }) => {
  test.setTimeout(60_000);
  // 只破坏同步文件夹副本库的读取：数据库本身能打开、写入不受影响，
  // 但 files 的 getAll 会让事务中止。
  await page.addInitScript(() => {
    const originalGetAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...args: unknown[]) {
      const request = (
        originalGetAll as unknown as (...a: unknown[]) => IDBRequest
      ).apply(this, args);
      if (this.name === "files" && this.transaction.db.name === "tingyu-sync-folder") {
        this.transaction.abort();
      }
      return request;
    } as typeof IDBObjectStore.prototype.getAll;
  });
  await page.goto("/");

  // 读取失败不能被当成空库：降级提示出现且不再宣称副本会保存在本机。
  const library = await openLibrary(page);
  await library.locator(".ty-source-card", { hasText: "本地文件" }).click();
  const addDialog = page.getByRole("dialog", { name: "添加音视频" });
  await expect(addDialog).toBeVisible();
  const degradedHint = addDialog.locator(".ty-add-hint", { hasText: "当前环境无法长期保存" });
  await expect(degradedHint).toBeVisible();
  await expect(degradedHint).not.toContainText("副本会保存在本机");

  // 测试辅助同样必须把读取错误暴露出来，而不是误判为副本已被清空。
  await expect(readSyncRecordCount(page)).rejects.toThrow(/同步文件夹/);

  // 持久化降级不影响普通本地文件的会话内导入与播放。
  await page.getByTestId("local-file-input").setInputFiles(mediaFile("tide.m4a"));
  await expect(page.getByTestId("track-title")).toHaveText("tide");
  const video = page.locator("video.ty-shared-media");
  await ensurePlaying(page);
  await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);

  // 重新挂载后仍按读取失败处理，提示保持降级且无矛盾。
  await page.reload();
  const reloadedLibrary = await openLibrary(page);
  await reloadedLibrary.locator(".ty-source-card", { hasText: "本地文件" }).click();
  const reloadedDialog = page.getByRole("dialog", { name: "添加音视频" });
  const reloadedHint = reloadedDialog.locator(".ty-add-hint", { hasText: "当前环境无法长期保存" });
  await expect(reloadedHint).toBeVisible();
  await expect(reloadedHint).not.toContainText("副本会保存在本机");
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
  await page.getByTestId("local-file-input").setInputFiles(mediaFile("video.mp4"));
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
