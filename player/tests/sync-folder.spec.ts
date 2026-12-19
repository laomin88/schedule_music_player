import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { mediaFile } from "./media-fixture";
import {
  dismissSheets,
  ensurePlaying,
  installRemovedApiGuard,
  openLibrary,
  readSyncRecordCount,
  readSyncSavedAt,
  switchDevice,
} from "./player-helpers";

/**
 * 「导入同步文件夹」浏览器验收。
 *
 * 该入口归入「媒体库 → 添加音视频 → 本地文件」，无需百度网盘授权：
 * 入口直接打开 webkitdirectory，浏览器持久保留副本，按相对路径去重，
 * 移除后刷新也不再出现，全程不依赖 /api/baidu。
 *
 * Mock 纪律：
 * - 所有 /api/baidu/* 与 8787 请求在浏览器层记录并中止，出现即失败；
 * - 目录选择与 IndexedDB 恢复都使用真实浏览器能力。
 */

test.use({ actionTimeout: 7_000 });

/** 在 testInfo.outputPath 下生成真实媒体 + 嵌套同名 + 非媒体目录树。 */
function writeSyncTree(root: string) {
  const nestedOne = path.join(root, "专辑一");
  const nestedTwo = path.join(root, "专辑二");
  fs.mkdirSync(nestedOne, { recursive: true });
  fs.mkdirSync(nestedTwo, { recursive: true });
  fs.copyFileSync(mediaFile("tide.m4a"), path.join(root, "tide.m4a"));
  fs.copyFileSync(mediaFile("garden.m4a"), path.join(nestedOne, "garden.m4a"));
  // 与根目录同名、相对路径不同：必须作为不同条目保留。
  fs.copyFileSync(mediaFile("tide.m4a"), path.join(nestedTwo, "tide.m4a"));
  fs.writeFileSync(path.join(root, "说明.txt"), "非媒体文件，不应入队。");
  fs.writeFileSync(path.join(nestedTwo, "封面.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
}

/** 打开媒体库 → 本地文件，进入承载同步文件夹入口的添加面板。 */
async function openSyncEntries(page: Page) {
  await page.getByRole("button", { name: "打开媒体库" }).click();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await expect(library).toBeVisible();
  await library.locator(".ty-source-card", { hasText: "本地文件" }).click();
  const addDialog = page.getByRole("dialog", { name: "添加音视频" });
  await expect(addDialog).toBeVisible();
  await expect(addDialog.getByRole("button", { name: "导入同步文件夹", exact: true })).toBeVisible();
}

for (const device of ["iphone", "pixel-10"] as const) {
  test(`${device}: 本地文件页导入同步文件夹、去重、重载恢复、移除后不复现且不依赖 /api`, async ({
    context,
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const calls = await installRemovedApiGuard(context);

    const syncRoot = testInfo.outputPath("sync-root");
    writeSyncTree(syncRoot);

    await page.goto("/");
    await switchDevice(page, device);
    await openSyncEntries(page);

    // 入口即目录选择：本地文件页内挂载带 webkitdirectory 的目录 input，
    // 普通文件 input 有独立 test id，二者不会互相误选。
    const dirEntry = page.getByRole("button", { name: "导入同步文件夹", exact: true });
    await expect(dirEntry).toBeVisible();
    const dirInput = page.locator('input[data-testid="sync-folder-input"]');
    await expect(dirInput).toHaveCount(1);
    await expect(dirInput).toHaveAttribute("webkitdirectory", /.*/);
    await expect(page.getByTestId("local-file-input")).toHaveCount(1);

    // 全程不应触碰已移除的网盘接口。
    expect(calls.requests).toEqual([]);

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
    const title = page.getByTestId("track-title");
    await expect(title).toHaveText("garden");
    await expect.poll(() => video.evaluate((el) => el.currentTime)).toBeGreaterThan(0);
    const beforeRepeat = await video.evaluate((el) => ({
      currentTime: el.currentTime,
      paused: el.paused,
      src: el.currentSrc,
    }));

    // 重复导入同一目录：按相对路径去重，不新增；等副本写盘后再改名源目录。
    await openSyncEntries(page);
    const savedBeforeRepeat = await readSyncSavedAt(page);
    await page.locator('input[data-testid="sync-folder-input"]').setInputFiles(syncRoot);
    await expect
      .poll(() => readSyncSavedAt(page), { timeout: 10_000, intervals: [100, 250] })
      .toBeGreaterThan(savedBeforeRepeat);

    // 未变化的目录不得重置当前曲目或播放：同一 blob 源继续前进。
    await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 5_000 });
    await expect(title).toHaveText("garden");
    await expect
      .poll(() => video.evaluate((el) => el.currentTime), { timeout: 5_000 })
      .toBeGreaterThan(beforeRepeat.currentTime);
    await expect.poll(() => video.evaluate((el) => el.paused)).toBe(beforeRepeat.paused);
    expect(await video.evaluate((el) => el.currentSrc)).toBe(beforeRepeat.src);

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

    // 删除是异步的：等 IndexedDB 副本真正清空，而不是固定 sleep 后刷新。
    await expect
      .poll(() => readSyncRecordCount(page), { timeout: 10_000, intervals: [100, 250] })
      .toBe(0);

    await openLibrary(page);
    await expect(page.locator(".ty-track-row", { hasText: "同步文件夹" })).toHaveCount(0);
    await dismissSheets(page);

    await page.reload();
    await openLibrary(page);
    await expect(page.locator(".ty-track-row", { hasText: "同步文件夹" })).toHaveCount(0);

    // 任何阶段都没有请求已移除的网盘接口。
    expect(calls.requests).toEqual([]);
  });
}
