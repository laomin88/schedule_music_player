import { openCatalog } from "./media-fixture";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * 用户端定时任务 / 歌单 UI 验收。
 *
 * 引擎规则（collectDue、重复规则、存储降级、任务优先级）已在
 * schedule-logic.spec.ts 与 schedule-playback.spec.ts 覆盖；本文件只走
 * 用户在手机上真实点按的路径：定时任务编辑器、歌单管理、播放队列范围，
 * 并用真实 <video> 的 paused / currentTime 观察播放结果。
 *
 * 时钟只固定 Date（page.clock.setFixedTime），不冻结 setInterval / 动画。
 */

const START = new Date(2026, 9, 2, 8, 0, 0); // 2026-10-02 08:00，本地时区

test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(START);
  await openCatalog(page);
  await expect(page.getByTestId("device-screen")).toBeVisible();
  await expect(page.getByTestId("track-title")).toBeVisible();
  await waitForMetadata(page);
});

/* ------------------------------- 播放器观测 ------------------------------- */

const media = (page: Page) => page.locator("video");
const isPaused = (page: Page) =>
  media(page).evaluate((el) => (el as HTMLVideoElement).paused);
const mediaTime = (page: Page) =>
  media(page).evaluate((el) => (el as HTMLVideoElement).currentTime);

async function waitForMetadata(page: Page) {
  await expect
    .poll(
      () => media(page).evaluate((el) => (el as HTMLVideoElement).readyState),
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(1);
}

/** 等待真实媒体开始播放，并确认 currentTime 在推进。 */
async function expectPlaying(page: Page, title: string | RegExp) {
  await expect(page.getByTestId("track-title")).toContainText(title);
  await expect
    .poll(() => isPaused(page), { timeout: 10_000 })
    .toBe(false);
  const before = await mediaTime(page);
  await expect
    .poll(() => mediaTime(page), { timeout: 8_000 })
    .toBeGreaterThan(before);
}

/** 先把媒体推进到结尾附近，让 ended 自然触发而不是伪造事件。 */
async function seekNearEnd(page: Page) {
  await media(page).evaluate((el) => {
    const video = el as HTMLVideoElement;
    if (!Number.isFinite(video.duration) || video.duration < 1) {
      throw new Error("media duration is not available yet");
    }
    video.currentTime = video.duration - 0.3;
    void video.play();
  });
}

async function advanceClockTo(page: Page, time: Date) {
  await page.clock.setFixedTime(time);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

/* -------------------------------- 对话框定位 ------------------------------- */

/** 用 Dialog.Title 精确匹配，避免"歌单"/"新建歌单"等重名。 */
const dialog = (page: Page, name: string) =>
  page.getByRole("dialog", { name, exact: true });

async function openTimer(page: Page): Promise<Locator> {
  // 定时入口固定为第二个控制区的第一项。
  await page.locator(".ty-secondary-btn").first().click();
  const sheet = dialog(page, "定时");
  await expect(sheet).toBeVisible();
  return sheet;
}

async function openQueue(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "播放队列" }).click();
  const queue = dialog(page, "播放队列");
  await expect(queue).toBeVisible();
  return queue;
}

/** 从播放队列进入歌单管理（不经过定时编辑器的草稿）。 */
async function openPlaylistsFromQueue(page: Page): Promise<Locator> {
  const queue = await openQueue(page);
  await queue.getByRole("button", { name: /^歌单 \d+$/ }).click();
  const manager = dialog(page, "歌单");
  await expect(manager).toBeVisible();
  await expect(queue).toHaveCount(0);
  return manager;
}

async function dismiss(page: Page, name: string) {
  await page.keyboard.press("Escape");
  await expect(dialog(page, name)).toHaveCount(0);
}

/** 执行动作是一组带 aria-pressed 的切换按钮。 */
async function chooseAction(timer: Locator, label: string) {
  await timer
    .getByRole("group", { name: "执行动作" })
    .getByRole("button", { name: label, exact: true })
    .click();
}

/** select 的 option 使用可见文本定位，避免依赖生成的歌单 id。 */
async function selectByOptionText(select: Locator, text: string) {
  const option = select.locator("option").filter({ hasText: text });
  await expect(option).toHaveCount(1);
  const value = await option.getAttribute("value");
  if (!value) throw new Error(`option "${text}" has no value`);
  await select.selectOption(value);
}

/** 媒体库里的曲目选择按钮；锚定开头避免命中"上移/下移/移除 xx"。 */
const trackPick = (editor: Locator, title: string) =>
  editor.getByRole("button", { name: new RegExp(`^${title}`) });

/* -------------------------------- 设备切换 -------------------------------- */

/**
 * 设备切换只允许在面板关闭时进行：Radix 模态面板会锁住面板外的指针事件，
 * 因此在打开的面板里直接切设备等于绕过可达性。
 */
async function switchDevice(page: Page, device: "iphone" | "pixel-10") {
  await page.getByTestId("device-picker").click();
  await page.getByTestId(`device-option-${device}`).click();
  await expect(page.getByTestId("phone-frame")).toHaveAttribute(
    "data-device",
    device,
  );
}

/* ------------------------------- 歌单 UI 操作 ------------------------------ */

/** 在已打开的歌单管理里新建歌单；tracks 按点击顺序成为初始曲序。 */
async function createPlaylist(
  page: Page,
  manager: Locator,
  name: string,
  tracks: string[],
) {
  await manager.getByRole("button", { name: "新建歌单", exact: true }).click();
  const editor = dialog(page, "新建歌单");
  await expect(editor).toBeVisible();

  await editor.getByLabel("歌单名").fill(name);
  // 收起模拟键盘，避免遮挡下方媒体库。
  await editor.getByLabel("歌单名").blur();
  await expect(page.getByTestId("keyboard-dock")).toHaveAttribute(
    "data-visible",
    "false",
  );

  for (const title of tracks) {
    const pick = trackPick(editor, title);
    await pick.click();
    await expect(pick).toHaveAttribute("aria-pressed", "true");
  }

  await editor.getByRole("button", { name: "保存歌单" }).click();
  await expect(editor).toHaveCount(0);
  await expect(manager).toBeVisible();
  await expect(
    manager.locator(".ty-playlist-card").filter({ hasText: name }),
  ).toBeVisible();
}

/* ================================== 测试 ================================== */

test("从定时编辑器新建歌单任务，保留草稿，刷新后按计划播放整张歌单", async ({
  page,
}) => {
  const timer = await openTimer(page);
  await expect(timer.getByRole("heading", { name: "新增定时任务" })).toBeVisible();

  // 任务动作：播放歌单。新建歌单会保留当前未保存的草稿。
  await chooseAction(timer, "播放歌单");
  await expect(timer.getByLabel("任务目标歌单")).toBeVisible();
  await timer.getByRole("button", { name: "新建歌单" }).click();
  await expect(timer).toHaveCount(0);

  // 从编辑器直接进入新建歌单，保存后仍回到原来的草稿。
  const editor = dialog(page, "新建歌单");
  await expect(editor).toBeVisible();
  await editor.getByLabel("歌单名").fill("晨间");
  await editor.getByLabel("歌单名").blur();
  await expect(page.getByTestId("keyboard-dock")).toHaveAttribute(
    "data-visible",
    "false",
  );

  await trackPick(editor, "潮汐").click();
  await trackPick(editor, "林间来信").click();

  // 调整顺序：林间来信上移后成为第一首。
  await editor.getByRole("button", { name: "上移 林间来信" }).click();
  const items = editor.locator(".ty-playlist-items li");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText("林间来信");
  await expect(items.nth(1)).toContainText("潮汐");

  // 保存并选用 -> 回到仍保持播放歌单动作的定时草稿。
  await editor.getByRole("button", { name: "创建并选用" }).click();
  await expect(editor).toHaveCount(0);
  const timerDraft = dialog(page, "定时");
  await expect(timerDraft).toBeVisible();
  await expect(
    timerDraft
      .getByRole("group", { name: "执行动作" })
      .getByRole("button", { name: "播放歌单", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    timerDraft.getByLabel("任务目标歌单").locator("option:checked"),
  ).toContainText("晨间");
  await expect(timerDraft.getByRole("heading", { name: "新增定时任务" })).toBeVisible();

  // 默认时间为 08:10；保存后回到任务列表。
  await timerDraft.getByRole("button", { name: "保存任务" }).click();
  await expect(timerDraft.getByRole("heading", { name: "新增定时任务" })).toHaveCount(0);
  const card = timerDraft.locator(".ty-sched-card");
  await expect(card).toHaveCount(1);
  await expect(card).toContainText("08:10");
  await expect(card).toContainText("晨间");

  await expect(page.getByTestId("keyboard-dock")).toHaveAttribute(
    "data-visible",
    "false",
  );
  await dismiss(page, "定时");

  // 刷新：歌单与任务都必须从本地存储恢复。
  await page.reload();
  await expect(page.getByTestId("track-title")).toBeVisible();
  await waitForMetadata(page);

  // 真实用户手势先让媒体可自动播放，随后暂停。
  await page.getByTestId("play-toggle").click();
  await expect.poll(() => isPaused(page)).toBe(false);
  await expect.poll(() => mediaTime(page)).toBeGreaterThan(0.2);
  await page.getByTestId("play-toggle").click();
  await expect.poll(() => isPaused(page)).toBe(true);

  // 跳到任务时刻并模拟回到可见标签页。
  await advanceClockTo(page, new Date(2026, 9, 2, 8, 10, 5));
  await expectPlaying(page, "林间来信");

  // 手动下一首：播放歌单范围内的第二首。
  await page.getByRole("button", { name: "下一首" }).click();
  await expectPlaying(page, "潮汐");

  // 上一首按顺序回到第一首。
  await page.getByRole("button", { name: "上一首" }).click();
  await expectPlaying(page, "林间来信");

  // 队列体现歌单范围与真实曲序。
  const queue = await openQueue(page);
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("晨间");
  const rows = queue.locator(".ty-queue-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("林间来信");
  await expect(rows.nth(1)).toContainText("潮汐");

  // 返回全部歌曲：范围切回完整队列，播放不中断。
  await queue.getByRole("button", { name: "返回全部歌曲" }).click();
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("全部歌曲");
  await expect(queue.locator(".ty-queue-row")).toHaveCount(3);
  await expect.poll(() => isPaused(page)).toBe(false);
});

test("多计划新增、编辑、停用、删除，并与定时关闭共存", async ({ page }) => {
  let timer = await openTimer(page);

  // 计划 A：默认 08:10 播放当前曲目。
  await timer.getByRole("button", { name: "保存任务" }).click();
  await expect(timer.locator(".ty-sched-card")).toHaveCount(1);
  await expect(timer.locator(".ty-sched-card")).toContainText("08:10");

  // 计划 B：08:20 暂停播放。
  await timer.getByRole("button", { name: "新增定时任务" }).click();
  await expect(timer.getByRole("heading", { name: "新增定时任务" })).toBeVisible();
  await chooseAction(timer, "暂停播放");
  await timer.getByLabel("分钟").selectOption("20");
  await timer.getByRole("button", { name: "保存任务" }).click();
  await expect(timer.locator(".ty-sched-card")).toHaveCount(2);

  // 编辑 A 的时间。
  const cardA = timer.locator(".ty-sched-card").filter({ hasText: "08:10" });
  await cardA.getByRole("button", { name: "编辑" }).click();
  await expect(timer.getByRole("heading", { name: "编辑定时任务" })).toBeVisible();
  await timer.getByLabel("分钟").selectOption("15");
  await timer.getByRole("button", { name: "保存修改" }).click();
  await expect(timer.locator(".ty-sched-card").filter({ hasText: "08:15" })).toBeVisible();
  await expect(timer.locator(".ty-sched-card").filter({ hasText: "08:10" })).toHaveCount(0);

  // 停用 B。
  const cardB = timer.locator(".ty-sched-card").filter({ hasText: "08:20" });
  const toggle = cardB.getByRole("switch");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(cardB).toContainText("已停用");

  // 重新打开 B 的开关，确认可以恢复启用。
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  // 删除 B，仅保留 A。
  await cardB.getByRole("button", { name: "删除" }).click();
  await cardB.getByRole("button", { name: "确认" }).click();
  await expect(timer.locator(".ty-sched-card")).toHaveCount(1);
  await expect(timer.locator(".ty-sched-card")).toContainText("08:15");

  // 定时关闭：选择 15 分钟后关闭会立即收起面板。
  await timer.getByRole("tab", { name: "定时关闭" }).click();
  await timer.getByRole("button", { name: "15 分钟" }).click();
  await expect(timer).toHaveCount(0);

  // 重新打开：定时关闭与定时任务同时存在。
  timer = await openTimer(page);
  const sleepStatus = timer.locator(".ty-timer-status");
  await expect(sleepStatus).toContainText("定时关闭");
  await expect(sleepStatus).toContainText("剩余");
  await timer.getByRole("tab", { name: "定时任务" }).click();
  await expect(sleepStatus).toBeVisible();
  await expect(timer.locator(".ty-sched-card")).toHaveCount(1);

  // 取消定时关闭，任务保留。
  await sleepStatus.getByRole("button", { name: "取消" }).click();
  await expect(timer.locator(".ty-timer-status")).toHaveCount(0);
  await expect(timer.locator(".ty-sched-card")).toHaveCount(1);
});

test("从播放队列管理重叠歌单：重命名、关联删除提醒、停用与空歌单", async ({
  page,
}) => {
  await switchDevice(page, "pixel-10");

  // 在歌单管理里创建两张有重叠曲目的歌单。
  let manager = await openPlaylistsFromQueue(page);
  await createPlaylist(page, manager, "晨间", ["潮汐", "林间来信"]);
  await createPlaylist(page, manager, "夜行", ["晚风现场", "潮汐"]);

  // 重命名第二张歌单。
  const nightCard = manager.locator(".ty-playlist-card").filter({ hasText: "夜行" });
  await nightCard.getByRole("button", { name: "编辑" }).click();
  const editor = dialog(page, "编辑歌单");
  await expect(editor).toBeVisible();
  await editor.getByLabel("歌单名").fill("夜行改");
  await editor.getByLabel("歌单名").blur();
  await editor.getByRole("button", { name: "保存歌单" }).click();
  await expect(editor).toHaveCount(0);
  await expect(
    manager.locator(".ty-playlist-card").filter({ hasText: "夜行改" }),
  ).toBeVisible();

  await dismiss(page, "歌单");

  // 建立一条引用该歌单的定时任务。
  const timer = await openTimer(page);
  await chooseAction(timer, "播放歌单");
  await selectByOptionText(timer.getByLabel("任务目标歌单"), "夜行改");
  await timer.getByRole("button", { name: "保存任务" }).click();
  await expect(timer.locator(".ty-sched-card")).toHaveCount(1);
  await dismiss(page, "定时");

  // 队列里的歌单入口能看到关联数量，并给出删除提醒。
  manager = await openPlaylistsFromQueue(page);
  const linkedCard = manager
    .locator(".ty-playlist-card")
    .filter({ hasText: "夜行改" });
  await expect(linkedCard).toContainText("1 个定时任务");
  await linkedCard.getByRole("button", { name: "编辑" }).click();
  const linkedEditor = dialog(page, "编辑歌单");
  await expect(linkedEditor).toContainText("1 个定时任务关联此歌单");
  await linkedEditor.getByRole("button", { name: "删除歌单" }).click();
  await expect(linkedEditor).toContainText("确认删除？将停用 1 个关联定时任务。");
  await linkedEditor.getByRole("button", { name: "确认删除" }).click();
  await expect(linkedEditor).toHaveCount(0);
  await expect(manager.locator(".ty-playlist-card")).toHaveCount(1);
  await expect(page.locator(".ty-toast")).toContainText("歌单已删除");
  await expect(page.locator(".ty-toast")).toContainText("已停用 1 个关联定时任务");

  // 关联任务自动停用并提示重选。
  await dismiss(page, "歌单");
  const timerAfterDelete = await openTimer(page);
  const disabledCard = timerAfterDelete.locator(".ty-sched-card");
  await expect(disabledCard).toHaveCount(1);
  await expect(disabledCard).toContainText("已停用");
  await expect(disabledCard).toContainText("歌单已删除，需重选");
  await expect(disabledCard.getByRole("switch")).toHaveAttribute(
    "aria-checked",
    "false",
  );
  await dismiss(page, "定时");

  // 空歌单：可以创建，但播放时给出明确提示。
  manager = await openPlaylistsFromQueue(page);
  await createPlaylist(page, manager, "空歌单", []);
  const emptyCard = manager.locator(".ty-playlist-card").filter({ hasText: "空歌单" });
  await expect(emptyCard).toContainText("0 首");
  await emptyCard.getByRole("button", { name: "播放" }).click();
  await expect(page.locator(".ty-toast")).toContainText("歌单没有可播放的曲目");
  await expect(manager).toBeVisible();
  await dismiss(page, "歌单");

  // 定时编辑器同样拦住空歌单：提示并禁用保存。
  const timerEmpty = await openTimer(page);
  await timerEmpty.getByRole("button", { name: "新增定时任务" }).click();
  await chooseAction(timerEmpty, "播放歌单");
  await selectByOptionText(timerEmpty.getByLabel("任务目标歌单"), "空歌单");
  await expect(timerEmpty.locator(".ty-sched-inline-warn")).toContainText(
    "该歌单没有有效曲目，请先添加。",
  );
  await expect(
    timerEmpty.getByRole("button", { name: "保存任务" }),
  ).toBeDisabled();
});

test("播放队列切换歌单范围，列表循环、随机与自然结束符合预期", async ({
  page,
}) => {
  // 两张歌单用于切换播放范围。
  const manager = await openPlaylistsFromQueue(page);
  await createPlaylist(page, manager, "晨间", ["潮汐", "林间来信"]);
  await createPlaylist(page, manager, "午后", ["晚风现场"]);

  // 播放第一张歌单：范围变为 2 首。
  await manager
    .locator(".ty-playlist-card")
    .filter({ hasText: "晨间" })
    .getByRole("button", { name: "播放" })
    .click();
  await expect(manager).toHaveCount(0);
  await expectPlaying(page, "潮汐");

  let queue = await openQueue(page);
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("晨间");
  await expect(queue.locator(".ty-queue-row")).toHaveCount(2);
  await queue.getByRole("button", { name: /^歌单 \d+$/ }).click();
  await expect(queue).toHaveCount(0);

  // 从队列切到第二张歌单。
  const afternoonManager = dialog(page, "歌单");
  await expect(afternoonManager).toBeVisible();
  await afternoonManager
    .locator(".ty-playlist-card")
    .filter({ hasText: "午后" })
    .getByRole("button", { name: "播放" })
    .click();
  await expect(afternoonManager).toHaveCount(0);
  await expectPlaying(page, "晚风现场");

  queue = await openQueue(page);
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("午后");
  await expect(queue.locator(".ty-queue-row")).toHaveCount(1);
  await queue.getByRole("button", { name: "返回全部歌曲" }).click();
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("全部歌曲");
  await expect(queue.locator(".ty-queue-row")).toHaveCount(3);
  await queue.getByRole("button", { name: /^歌单 \d+$/ }).click();
  await expect(queue).toHaveCount(0);

  // 再切回晨间歌单，准备测试播放模式。
  const morningManager = dialog(page, "歌单");
  await expect(morningManager).toBeVisible();
  await morningManager
    .locator(".ty-playlist-card")
    .filter({ hasText: "晨间" })
    .getByRole("button", { name: "播放" })
    .click();
  await expect(morningManager).toHaveCount(0);
  await expectPlaying(page, "潮汐");

  const modeButton = page.getByRole("button", { name: /点击切换播放模式/ });
  await expect(modeButton).toHaveAttribute("aria-label", /正常播放/);

  // 随机：手动下一首必须避开当前曲目。
  await modeButton.click();
  await expect(modeButton).toHaveAttribute("aria-label", /随机播放/);
  await page.getByRole("button", { name: "下一首" }).click();
  await expect(page.getByTestId("track-title")).not.toContainText("潮汐");
  await expectPlaying(page, "林间来信");

  // 单曲循环：末曲自然结束后回到同一首的开头。
  await modeButton.click();
  await expect(modeButton).toHaveAttribute("aria-label", /单曲循环/);
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
  await seekNearEnd(page);
  await expect
    .poll(() => mediaTime(page), { timeout: 10_000 })
    .toBeLessThan(5);
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
  await expect.poll(() => isPaused(page), { timeout: 8_000 }).toBe(false);

  // 列表循环：末曲自然播放结束后回到首曲并继续播放。
  await modeButton.click();
  await expect(modeButton).toHaveAttribute("aria-label", /列表循环/);
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
  await seekNearEnd(page);
  await expect(page.getByTestId("track-title")).toContainText("潮汐", {
    timeout: 10_000,
  });
  await expect.poll(() => isPaused(page), { timeout: 8_000 }).toBe(false);

  // 正常播放：末曲自然结束后停止，不回到首曲。
  await modeButton.click();
  await expect(modeButton).toHaveAttribute("aria-label", /正常播放/);
  await page.getByRole("button", { name: "下一首" }).click();
  await expectPlaying(page, "林间来信");
  await seekNearEnd(page);
  await expect.poll(() => isPaused(page), { timeout: 10_000 }).toBe(true);
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
});
