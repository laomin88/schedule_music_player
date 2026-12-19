import { openCatalog } from "./media-fixture";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * 定时功能用户验收（二期高级定时 UI）。
 *
 * 运行：
 *   MOBILE_RUNTIME_TEST_PORT=4207 npm run test:runtime -- tests/timer-acceptance.spec.ts
 *
 * 约定：只用 page.clock 固定 Date，不冻结 setInterval / 动画；真实 <video>
 * 的 paused / currentTime / playbackRate 必须实际推进或保持不变，禁止 mock
 * 播放成功路径。计划引擎的纯逻辑与持久化细节由 schedule-logic.spec.ts 和
 * schedule-playback.spec.ts 覆盖，这里只走用户在手机上真实点按的路径。
 */

const DEVICE = { width: 1100, height: 1100 };

const DAY1 = "2026-10-01";
const DAY2 = "2026-10-02";

test.describe.configure({ timeout: 90_000 });

type Screen = "iphone" | "pixel";

/* -------------------------------- 基础操作 -------------------------------- */

async function switchDevice(page: Page, device: "iphone" | "pixel-10") {
  await page.getByTestId("device-picker").click();
  await page.getByTestId(`device-option-${device}`).click();
  await expect(page.getByTestId("phone-frame")).toHaveAttribute(
    "data-device",
    device,
  );
}

async function boot(page: Page, opts?: { device?: Screen }) {
  // 2026-10-01 23:58，本地时区；默认新建草稿会落在次日 00:08。
  await page.clock.setFixedTime(new Date(2026, 9, 1, 23, 58, 0));
  await openCatalog(page);
  await expect(page.getByTestId("device-screen")).toBeVisible();
  await expect(page.getByTestId("track-title")).toBeVisible();
  if (opts?.device === "pixel") {
    await switchDevice(page, "pixel-10");
  }
  const video = page.locator("video");
  await expect
    .poll(async () => video.evaluate((v: HTMLVideoElement) => v.readyState), {
      timeout: 15_000,
    })
    .toBeGreaterThanOrEqual(1);
  return video;
}

/** 定时入口固定为控制区第一项；面板通过 Dialog.Title 精确定位。 */
const timerSheet = (page: Page) =>
  page.getByRole("dialog", { name: "定时", exact: true });

async function openTimer(page: Page): Promise<Locator> {
  await page.locator(".ty-secondary-btn").first().click();
  const sheet = timerSheet(page);
  await expect(sheet).toBeVisible();
  return sheet;
}

/** 面板关闭后等退出动画结束，避免面板外的点击被遮罩吞掉。 */
async function dismissTimer(page: Page) {
  await page.keyboard.press("Escape");
  await expect(timerSheet(page)).toHaveCount(0);
  await page.waitForTimeout(400);
}

/**
 * 二期定时任务为单次计划：日期与时刻分开选择，且必须是未来时间。
 * 先选日期，避免午夜附近的默认日期（次日）影响时间校验。
 */
async function setOnceTime(
  sheet: Locator,
  date: string,
  hour: number,
  minute: number,
) {
  await sheet.getByLabel("单次播放日期").selectOption(date);
  await sheet.getByLabel("小时").selectOption(String(hour));
  await sheet.getByLabel("分钟").selectOption(String(minute));
}

async function expectNextRun(sheet: Locator, pattern: RegExp) {
  await expect(
    sheet.locator('.ty-sched-preview[role="status"]'),
  ).toContainText(/下次执行/);
  await expect(
    sheet.locator('.ty-sched-preview[role="status"]'),
  ).toContainText(pattern);
}

const newTaskHeading = (sheet: Locator) =>
  sheet.getByRole("heading", { name: "新增定时任务" });
const editTaskHeading = (sheet: Locator) =>
  sheet.getByRole("heading", { name: "编辑定时任务" });

/** 保存新任务后不会关闭面板，而是回到任务列表。 */
async function saveNewTask(sheet: Locator) {
  await sheet.getByRole("button", { name: "保存任务" }).click();
  await expect(newTaskHeading(sheet)).toHaveCount(0);
  await expect(sheet.locator(".ty-sched-add")).toBeVisible();
}

async function saveAndClose(page: Page, sheet: Locator) {
  await saveNewTask(sheet);
  await dismissTimer(page);
}

/** 任务卡片用时间文本定位；同一时刻的项目按二期规则只保留一张卡。 */
const scheduleCard = (sheet: Locator, time: string) =>
  sheet.locator(".ty-sched-card").filter({ hasText: time });

async function deleteCard(card: Locator) {
  await card.getByRole("button", { name: "删除", exact: true }).click();
  await card.getByRole("button", { name: "确认", exact: true }).click();
}

async function setRate(page: Page, label: string) {
  // 第二项辅助控制是倍速。
  await page.locator(".ty-secondary-btn").nth(1).click();
  const sheet = page.getByRole("dialog", { name: "播放倍速", exact: true });
  await expect(sheet).toBeVisible();
  await sheet.locator(".ty-speed-row").filter({ hasText: label }).click();
  await expect(sheet).toHaveCount(0);
}

async function videoModeSelected(page: Page) {
  return (
    (await page
      .getByRole("tab", { name: "视频", exact: true })
      .getAttribute("aria-selected")) === "true"
  );
}

/* -------------------------------- 播放观测 -------------------------------- */

async function mediaState(page: Page) {
  return page.locator("video").evaluate((v: HTMLVideoElement) => ({
    paused: v.paused,
    rate: v.playbackRate,
    currentTime: v.currentTime,
    ended: v.ended,
    src: v.currentSrc || v.src,
  }));
}

async function advanceTo(page: Page, date: Date) {
  await page.clock.setFixedTime(date);
  // 模拟回到可见标签页，让引擎立刻检查到点的计划。
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function expectPlayingAndAdvancing(page: Page) {
  // 真实 play() 是异步的，先等播放状态落定再测量进度。
  await expect
    .poll(async () => (await mediaState(page)).paused, { timeout: 8_000 })
    .toBe(false);
  const before = await mediaState(page);
  await expect
    .poll(async () => (await mediaState(page)).currentTime, {
      timeout: 5_000,
    })
    .toBeGreaterThan(before.currentTime);
}

async function expectPaused(page: Page) {
  await expect
    .poll(async () => (await mediaState(page)).paused, { timeout: 5_000 })
    .toBe(true);
}

async function expectProgressStable(page: Page) {
  const a = await mediaState(page);
  await page.waitForTimeout(500);
  const b = await mediaState(page);
  expect(b.paused).toBe(true);
  expect(b.currentTime).toBeCloseTo(a.currentTime, 1);
}

/* ================================== 测试 ================================== */

test.describe("timer acceptance", () => {
  test.use({ viewport: DEVICE });

  test("跨日 00:01 计划：23:59 保持暂停，00:01 恢复且只触发一次", async ({
    page,
  }) => {
    await boot(page);
    await expectPaused(page);

    const sheet = await openTimer(page);
    // 无任何计划时直接进入新增编辑器。
    await expect(newTaskHeading(sheet)).toBeVisible();
    await expect(
      sheet.getByRole("tab", { name: "定时任务", exact: true }),
    ).toBeVisible();
    await setOnceTime(sheet, DAY2, 0, 1); // 次日 00:01
    await expectNextRun(sheet, /明天\s*00:01/);
    await saveAndClose(page, sheet);
    await expect(page.locator(".ty-secondary-badge")).toHaveText("00:01");

    // 23:59 时次日 00:01 的计划尚未到点。
    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expectPaused(page);
    await expectProgressStable(page);

    // 00:01 到点后续播，并确认真实媒体时间在推进。
    await advanceTo(page, new Date(2026, 9, 2, 0, 1, 0));
    await expectPlayingAndAdvancing(page);

    // 手动暂停后，单次计划不得再次触发。
    await page.getByTestId("play-toggle").click();
    await expectPaused(page);
    const pausedAt = (await mediaState(page)).currentTime;
    await advanceTo(page, new Date(2026, 9, 2, 0, 2, 0));
    await page.waitForTimeout(700);
    const after = await mediaState(page);
    expect(after.paused).toBe(true);
    expect(after.currentTime).toBeCloseTo(pausedAt, 1);
  });

  test("同日计划创建、退出未保存编辑、删除后不再触发", async ({ page }) => {
    await boot(page);

    // 23:58 选“今天 23:58”已是过去/当前时刻，二期 UI 明确报错而非静默顺延。
    let sheet = await openTimer(page);
    await setOnceTime(sheet, DAY1, 23, 58);
    await expect(sheet.locator(".ty-sched-preview.is-error")).toContainText(
      "请选择未来的日期与时间。",
    );
    await expect(
      sheet.getByRole("button", { name: "保存任务" }),
    ).toBeDisabled();

    // 改成今天 23:59 后可以保存。
    await setOnceTime(sheet, DAY1, 23, 59);
    await expectNextRun(sheet, /今天\s*23:59/);
    await saveNewTask(sheet);
    await expect(scheduleCard(sheet, "23:59")).toHaveCount(1);
    await dismissTimer(page);

    // 重新打开进入任务列表；编辑时间后按 Esc 退出，不保存。
    sheet = await openTimer(page);
    await scheduleCard(sheet, "23:59")
      .getByRole("button", { name: "编辑" })
      .click();
    await expect(editTaskHeading(sheet)).toBeVisible();
    await setOnceTime(sheet, DAY2, 0, 5);
    await expectNextRun(sheet, /明天\s*00:05/);
    await dismissTimer(page);

    // 再次打开仍显示已保存的 23:59，草稿修改被丢弃。
    sheet = await openTimer(page);
    await expect(scheduleCard(sheet, "23:59")).toHaveCount(1);
    await expect(scheduleCard(sheet, "00:05")).toHaveCount(0);

    // 删除唯一的任务，23:59:30 之后不应再触发。
    await deleteCard(scheduleCard(sheet, "23:59"));
    await expect(sheet.locator(".ty-sched-card")).toHaveCount(0);
    await expect(sheet.getByText("还没有播放计划")).toBeVisible();
    await dismissTimer(page);

    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 30));
    await expectPaused(page);
    await expectProgressStable(page);
  });

  test("编辑同一计划会替换原时间，独立新建的计划可以共存", async ({
    page,
  }) => {
    await boot(page);

    // 计划 A：今天 23:59。
    let sheet = await openTimer(page);
    await setOnceTime(sheet, DAY1, 23, 59);
    await saveNewTask(sheet);
    await expect(sheet.locator(".ty-sched-card")).toHaveCount(1);

    // 计划 B：独立新建，明天 00:01；A 仍保留，两者共存。
    await sheet.getByRole("button", { name: "新增定时任务" }).click();
    await expect(newTaskHeading(sheet)).toBeVisible();
    await setOnceTime(sheet, DAY2, 0, 1);
    await expectNextRun(sheet, /明天\s*00:01/);
    await saveNewTask(sheet);
    await expect(sheet.locator(".ty-sched-card")).toHaveCount(2);
    await expect(scheduleCard(sheet, "23:59")).toHaveCount(1);
    await expect(scheduleCard(sheet, "00:01")).toHaveCount(1);

    // 编辑 A 到明天 00:02：替换的是同一张卡，不新增第三条计划。
    await scheduleCard(sheet, "23:59")
      .getByRole("button", { name: "编辑" })
      .click();
    await expect(editTaskHeading(sheet)).toBeVisible();
    await setOnceTime(sheet, DAY2, 0, 2);
    await expectNextRun(sheet, /明天\s*00:02/);
    await sheet.getByRole("button", { name: "保存修改" }).click();
    await expect(editTaskHeading(sheet)).toHaveCount(0);
    await expect(sheet.locator(".ty-sched-card")).toHaveCount(2);
    await expect(scheduleCard(sheet, "23:59")).toHaveCount(0);
    await expect(scheduleCard(sheet, "00:02")).toHaveCount(1);
    await dismissTimer(page);

    // A 原来的 23:59 已被替换，此时不应播放。
    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expectPaused(page);
    await expectProgressStable(page);

    // 独立创建的 B 到点仍会执行；A 改到 00:02 后也继续生效。
    await advanceTo(page, new Date(2026, 9, 2, 0, 1, 0));
    await expectPlayingAndAdvancing(page);
    await advanceTo(page, new Date(2026, 9, 2, 0, 2, 0));
    await expectPlayingAndAdvancing(page);
  });

  test("15 分钟睡眠定时暂停播放且不回退进度", async ({ page }) => {
    await boot(page);

    // 先真实播放。
    await page.getByTestId("play-toggle").click();
    await expectPlayingAndAdvancing(page);

    const sheet = await openTimer(page);
    await sheet.getByRole("tab", { name: "定时关闭", exact: true }).click();
    await expect(sheet.locator(".ty-option-card").first()).toBeVisible();
    await sheet.getByRole("button", { name: "15 分钟", exact: true }).click();
    // 选择预设后立即生效并收起面板。
    await expect(timerSheet(page)).toHaveCount(0);

    await expectPlayingAndAdvancing(page);

    // 23:58 → 00:13:30，15 分钟到点后暂停且不回到 0。
    const beforePause = await mediaState(page);
    expect(beforePause.paused).toBe(false);
    expect(beforePause.currentTime).toBeGreaterThan(0);
    await advanceTo(page, new Date(2026, 9, 2, 0, 13, 30));
    await expectPaused(page);
    const afterPause = await mediaState(page);
    expect(afterPause.currentTime).toBeGreaterThan(0);
    expect(afterPause.currentTime).toBeGreaterThanOrEqual(
      beforePause.currentTime,
    );
  });

  test("计划后切歌：下一首自动播放，到点恢复当前曲目进度", async ({
    page,
  }) => {
    await boot(page);
    const firstSrc = (await mediaState(page)).src;

    // 先在第一首暂停时安排今天 23:59 的播放当前曲目计划。
    let sheet = await openTimer(page);
    await setOnceTime(sheet, DAY1, 23, 59);
    await saveAndClose(page, sheet);

    // 再切歌；新曲目应自动开始播放（复用同一个 video 元素）。
    await page.getByLabel("下一首").click();
    await expect
      .poll(async () => (await mediaState(page)).src, { timeout: 10_000 })
      .not.toBe(firstSrc);
    await expectPlayingAndAdvancing(page);

    // 在新曲目上暂停，等计划到点后原位续播。
    await page.getByTestId("play-toggle").click();
    await expectPaused(page);
    const pausedState = await mediaState(page);
    expect(pausedState.src).not.toBe(firstSrc);

    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expectPlayingAndAdvancing(page);
    const resumed = await mediaState(page);
    expect(resumed.src).toBe(pausedState.src);
    expect(resumed.currentTime).toBeGreaterThanOrEqual(
      pausedState.currentTime,
    );
  });

  test("到点前已在视频模式播放：保持进度、画面与倍速", async ({ page }) => {
    await boot(page);

    // 到点前已处于视频模式，并使用非默认倍速。
    await page.getByRole("tab", { name: "视频", exact: true }).click();
    expect(await videoModeSelected(page)).toBe(true);
    await setRate(page, "1.50x");
    await expect
      .poll(async () => (await mediaState(page)).rate)
      .toBeCloseTo(1.5, 2);

    await page.getByTestId("play-toggle").click();
    await expectPlayingAndAdvancing(page);

    const sheet = await openTimer(page);
    await setOnceTime(sheet, DAY1, 23, 59);
    await saveAndClose(page, sheet);

    await expectPlayingAndAdvancing(page);
    const before = await mediaState(page);
    expect(before.paused).toBe(false);
    expect(before.rate).toBeCloseTo(1.5, 2);
    expect(await videoModeSelected(page)).toBe(true);

    // 到点时播放已在运行：不得重播或重置，应继续推进。
    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expect
      .poll(async () => (await mediaState(page)).currentTime, {
        timeout: 5_000,
      })
      .toBeGreaterThan(before.currentTime);

    const after = await mediaState(page);
    expect(after.paused).toBe(false);
    expect(after.src).toBe(before.src);
    expect(after.currentTime).toBeGreaterThanOrEqual(before.currentTime);
    expect(after.rate).toBeCloseTo(1.5, 2);
    expect(await videoModeSelected(page)).toBe(true);
  });

  test("自动播放被浏览器拦截时给出明确提示", async ({ page }) => {
    await boot(page);

    // 仅此用例让 play() 以 NotAllowedError 拒绝，其余路径不 mock。
    await page.locator("video").evaluate((v: HTMLVideoElement) => {
      v.play = () =>
        Promise.reject(new DOMException("blocked", "NotAllowedError"));
    });

    const sheet = await openTimer(page);
    await setOnceTime(sheet, DAY1, 23, 59);
    await saveAndClose(page, sheet);

    await advanceTo(page, new Date(2026, 9, 1, 23, 59, 0));
    await expect(page.getByText(/浏览器拦截了自动播放/)).toBeVisible({
      timeout: 10_000,
    });
  });

  test("入口展示已排期状态；iPhone + Pixel 面板截图", async ({ page }) => {
    await boot(page);

    let sheet = await openTimer(page);
    await setOnceTime(sheet, DAY1, 23, 59);
    await saveAndClose(page, sheet);

    // 入口反映最近的计划：徽标时间 + 执行动作。
    await expect(page.getByTestId("track-title")).toBeVisible();
    await expect(page.getByTestId("play-toggle")).toBeVisible();
    await expect(page.getByLabel("下一首")).toBeVisible();
    await expect(page.locator(".ty-secondary-badge")).toHaveText("23:59");
    await expect(page.locator(".ty-secondary-btn").first()).toContainText(
      "播放当前曲目",
    );

    // iPhone：任务列表面板。
    sheet = await openTimer(page);
    await expect(sheet.locator(".ty-sched-card")).toBeVisible();
    await page.waitForTimeout(600);
    await page.getByTestId("device-screen").screenshot({
      path: "test-results/timer-iphone.png",
    });
    await dismissTimer(page);

    // Pixel：同一入口与任务列表。
    await switchDevice(page, "pixel-10");
    sheet = await openTimer(page);
    await expect(sheet.locator(".ty-sched-card")).toBeVisible();
    await page.waitForTimeout(600);
    await page.getByTestId("device-screen").screenshot({
      path: "test-results/timer-pixel.png",
    });
    await expect(sheet).toBeVisible();
  });
});
