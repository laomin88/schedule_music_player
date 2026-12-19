import { expect, test, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 自定义歌单的浏览器验收。
 *
 * 全部状态都发生在本机：歌单写入 localStorage；HTTP 直链复用仓库内置媒体
 * （同源地址），因此播放、刷新恢复与损坏存储都能真实验证，不会访问外部服务。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const playerRoot = path.resolve(here, "..");
const TIDE_FILE = path.join(playerRoot, "public/assets/player/tide.m4a");

const PORT = process.env.MOBILE_RUNTIME_TEST_PORT ?? "4174";
const BASE_URL = `http://127.0.0.1:${PORT}`;
const STORAGE_KEY = "tingyu.playlists.v1";

const MEDIA = "video.ty-shared-media";

/* --------------------------------- 助手 ---------------------------------- */

async function openPlaylists(page: Page) {
  await page.getByRole("button", { name: "打开媒体库" }).click();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await expect(library).toBeVisible();
  await library.getByTestId("playlists-entry").click();
  const dialog = page.getByRole("dialog", { name: "我的歌单" });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function createPlaylist(page: Page, name: string) {
  const dialog = page.getByRole("dialog", { name: "我的歌单" });
  await dialog.getByLabel("新歌单名称").fill(name);
  await dialog.getByRole("button", { name: "新建歌单" }).click();
  await expect(dialog.getByRole("button", { name: `打开歌单 ${name.trim()}` })).toBeVisible();
}

async function openPlaylistDetail(page: Page, name: string) {
  await page.getByRole("button", { name: `打开歌单 ${name}` }).click();
  const dialog = page.getByRole("dialog", { name });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function backToPlaylists(page: Page) {
  await page.getByRole("button", { name: "返回我的歌单" }).click();
  await expect(page.getByRole("dialog", { name: "我的歌单" })).toBeVisible();
}

async function addTracksToPlaylist(page: Page, titles: string[]) {
  await page.getByRole("button", { name: "添加曲目" }).click();
  const dialog = page.getByRole("dialog", { name: "添加到歌单" });
  await expect(dialog).toBeVisible();
  for (const title of titles) {
    await dialog.getByRole("checkbox", { name: `选择 ${title}` }).click();
  }
  await dialog.getByTestId("playlist-add-confirm").click();
  await expect(page.getByRole("dialog", { name: "添加到歌单" })).toBeHidden();
}

async function dismissSheets(page: Page) {
  const sheets = page.getByTestId("bottom-sheet");
  if ((await sheets.count()) === 0) return;
  // Prefer the in-sheet close button: it also dismisses the simulated keyboard.
  const close = page.getByRole("button", { name: /^关闭/ });
  if ((await close.count()) === 1) {
    await close.click();
  } else {
    await page.keyboard.press("Escape");
  }
  await expect(sheets).toHaveCount(0);
}

async function addHttpTrack(page: Page, url: string) {
  await page.getByRole("button", { name: "打开媒体库" }).click();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await expect(library).toBeVisible();
  await library.getByRole("button", { name: /添加资源/ }).click();
  const add = page.getByRole("dialog", { name: "添加音视频" });
  await expect(add).toBeVisible();
  await add.getByRole("button", { name: /HTTP 链接/ }).click();
  await add.getByLabel("音视频直链").fill(url);
  await add.getByRole("button", { name: /添加并播放/ }).click();
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0);
}

async function waitForMedia(page: Page): Promise<Locator> {
  const media = page.locator(MEDIA).first();
  await expect
    .poll(() => media.evaluate((el: HTMLVideoElement) => el.readyState), {
      timeout: 20_000,
      message: "媒体元数据应加载完成",
    })
    .toBeGreaterThanOrEqual(1);
  return media;
}

async function ensurePlaying(page: Page): Promise<Locator> {
  const media = await waitForMedia(page);
  if (await media.evaluate((el: HTMLVideoElement) => el.paused)) {
    await page.getByTestId("play-toggle").click();
  }
  await expect
    .poll(() => media.evaluate((el: HTMLVideoElement) => !el.paused), { timeout: 10_000 })
    .toBe(true);
  return media;
}

async function openQueue(page: Page) {
  await page.locator("button.ty-queue").click();
  const dialog = page.getByRole("dialog", { name: "播放队列" });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function setPlayMode(page: Page, label: string) {
  const button = page.getByRole("button", { name: /点击切换播放模式/ });
  for (let i = 0; i < 5; i += 1) {
    const aria = (await button.getAttribute("aria-label")) ?? "";
    if (aria.startsWith(label)) return;
    await button.click();
    await page.waitForTimeout(60);
  }
  throw new Error(`未能切换到播放模式：${label}`);
}

async function fireEnded(page: Page) {
  await page
    .locator(MEDIA)
    .first()
    .evaluate((el) => el.dispatchEvent(new Event("ended")));
  await page.waitForTimeout(120);
}

async function memberTitles(page: Page) {
  return page.locator(".ty-playlist-member .ty-track-title").allTextContents();
}

/* --------------------------------- 用例 ---------------------------------- */

test("歌单新建：首尾空白过滤、空名与重名被阻止并写入版本化存储", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");

  const dialog = await openPlaylists(page);
  await dialog.getByLabel("新歌单名称").fill("   ");
  await dialog.getByRole("button", { name: "新建歌单" }).click();
  await expect(dialog.getByRole("alert")).toContainText("请输入歌单名称");

  await dialog.getByLabel("新歌单名称").fill("  夜行歌单  ");
  await dialog.getByRole("button", { name: "新建歌单" }).click();
  await expect(dialog.getByRole("button", { name: "打开歌单 夜行歌单" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^打开歌单/ })).toHaveCount(1);

  await dialog.getByLabel("新歌单名称").fill(" 夜行歌单 ");
  await dialog.getByRole("button", { name: "新建歌单" }).click();
  await expect(dialog.getByRole("alert")).toContainText("已有同名歌单");
  await expect(dialog.getByRole("button", { name: /^打开歌单/ })).toHaveCount(1);

  const stored = await page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, STORAGE_KEY);
  expect(stored?.version).toBe(1);
  expect(stored?.playlists).toHaveLength(1);
  expect(stored?.playlists[0].name).toBe("夜行歌单");
  expect(stored?.playlists[0].trackIds).toEqual([]);
});

test("歌单详情：多选添加去重、上下移、移除、改名、确认删除且媒体库与收藏保留", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/");

  await openPlaylists(page);
  await createPlaylist(page, "顺序测试");
  const detail = await openPlaylistDetail(page, "顺序测试");

  await expect(detail.getByText("歌单还是空的")).toBeVisible();
  await expect(page.getByTestId("playlist-play-all")).toBeDisabled();

  await addTracksToPlaylist(page, ["潮汐", "林间来信"]);
  await expect(detail).toBeVisible();
  expect(await memberTitles(page)).toEqual(["潮汐", "林间来信"]);

  // 重复添加：已在歌单中的曲目不可选中，确认按钮保持禁用。
  await page.getByRole("button", { name: "添加曲目" }).click();
  const picker = page.getByRole("dialog", { name: "添加到歌单" });
  await expect(picker).toBeVisible();
  await expect(picker.getByRole("checkbox", { name: "已在歌单：潮汐" })).toBeDisabled();
  await expect(picker.getByTestId("playlist-add-confirm")).toBeDisabled();
  await picker.getByRole("button", { name: "返回歌单详情" }).click();
  await expect(detail).toBeVisible();
  expect(await memberTitles(page)).toEqual(["潮汐", "林间来信"]);

  // 排序
  await page.getByRole("button", { name: "上移 林间来信" }).click();
  expect(await memberTitles(page)).toEqual(["林间来信", "潮汐"]);
  await page.getByRole("button", { name: "下移 林间来信" }).click();
  expect(await memberTitles(page)).toEqual(["潮汐", "林间来信"]);

  // 移除成员，不影响媒体库
  await page.getByRole("button", { name: "从歌单移除 潮汐" }).click();
  expect(await memberTitles(page)).toEqual(["林间来信"]);

  // 改名
  await backToPlaylists(page);
  await page.getByRole("button", { name: "重命名歌单 顺序测试" }).click();
  await page.getByLabel("歌单名称", { exact: true }).fill("  改名歌单  ");
  await page.getByRole("button", { name: "保存名称" }).click();
  await expect(page.getByRole("button", { name: "打开歌单 改名歌单" })).toBeVisible();

  // 确认删除
  await page.getByRole("button", { name: "删除歌单 改名歌单" }).click();
  const confirm = page.getByRole("alertdialog", { name: "确认删除歌单 改名歌单" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "确认删除歌单 改名歌单" }).click();
  await expect(page.getByRole("button", { name: /^打开歌单/ })).toHaveCount(0);
  await expect(page.getByText("还没有歌单，先新建一个")).toBeVisible();

  // 媒体库的三首内置曲目与默认收藏都还在
  await page.getByRole("button", { name: "关闭我的歌单" }).click();
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0);
  await page.getByRole("button", { name: "打开媒体库" }).click();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await expect(library).toBeVisible();
  await expect(library.locator(".ty-track-row")).toHaveCount(3);
  await expect(library.locator(".ty-row-fav.is-fav")).toHaveCount(1);
  await expect(page.getByTestId("track-title")).toHaveText("晚风现场");

  const stored = await page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, STORAGE_KEY);
  expect(stored?.playlists).toEqual([]);
});

test("歌单队列：点播、上下首、自然结束、三种循环/随机与返回全库", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");

  await openPlaylists(page);
  await createPlaylist(page, "队列顺序");
  await openPlaylistDetail(page, "队列顺序");
  // 与全库顺序（晚风现场 → 潮汐 → 林间来信）相反：林间来信在前。
  await addTracksToPlaylist(page, ["林间来信", "潮汐"]);
  await page.getByTestId("playlist-play-all").click();
  await expect(page.getByTestId("track-title")).toHaveText("林间来信");
  await dismissSheets(page);

  // 上下首使用歌单队列，而不是全库顺序。
  await page.getByRole("button", { name: "下一首" }).click();
  await expect(page.getByTestId("track-title")).toHaveText("潮汐");
  await page.getByRole("button", { name: "上一首" }).click();
  await expect(page.getByTestId("track-title")).toHaveText("林间来信");

  // 点选歌单中的第二首，从该项开始播放。
  await page.getByRole("button", { name: "打开媒体库" }).click();
  await page.getByTestId("playlists-entry").click();
  await openPlaylistDetail(page, "队列顺序");
  await page.getByRole("button", { name: "从歌单播放 潮汐" }).click();
  await expect(page.getByTestId("track-title")).toHaveText("潮汐");
  await expect(page.getByText(/正在播放此歌单 · 2 首/)).toBeVisible();
  await dismissSheets(page);

  // 正常播放在末曲自然结束：停在原处，不回到全库续播。
  await setPlayMode(page, "正常播放");
  await fireEnded(page);
  await expect(page.getByTestId("track-title")).toHaveText("潮汐");

  // 列表循环：末曲结束后回到歌单首曲。
  await setPlayMode(page, "列表循环");
  await fireEnded(page);
  await expect(page.getByTestId("track-title")).toHaveText("林间来信");

  // 单曲循环：自然结束仍在原曲。
  await setPlayMode(page, "单曲循环");
  await fireEnded(page);
  await expect(page.getByTestId("track-title")).toHaveText("林间来信");

  // 随机：手动下一首避开当前曲。
  await setPlayMode(page, "随机播放");
  await page.getByRole("button", { name: "下一首" }).click();
  await expect(page.getByTestId("track-title")).toHaveText("潮汐");

  // “更多”里的队列数量使用有效歌单队列。
  await page.getByRole("button", { name: "更多选项" }).click();
  const more = page.getByRole("dialog", { name: "更多" });
  await expect(more).toBeVisible();
  await expect(more.locator(".ty-action-row", { hasText: "播放队列" }).locator("small")).toHaveText(
    "2 首作品",
  );
  await dismissSheets(page);

  // 队列来源保持歌单，并可返回全库。
  const queue = await openQueue(page);
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(2);
  await expect(queue.locator(".ty-queue-list .ty-track-title")).toHaveText([
    "林间来信",
    "潮汐",
  ]);
  await expect(queue.getByText("来源：")).toBeVisible();
  await expect(queue.getByText("歌单「队列顺序」")).toBeVisible();
  await expect(queue.locator(".ty-queue-source-back")).toBeVisible();
  await queue.getByRole("button", { name: "返回全库播放" }).click();
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(3);
  await expect(queue.locator(".ty-queue-source")).toHaveCount(0);
  await expect(page.getByTestId("track-title")).toHaveText("潮汐");
});

test("刷新恢复：歌单与 HTTPS 直链保留，本地文件成员被过滤；损坏存储安全回退", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await addHttpTrack(page, `${BASE_URL}/assets/player/garden.m4a`);
  await expect(page.getByTestId("track-title")).toHaveText("garden");

  await openPlaylists(page);
  await createPlaylist(page, "直链歌单");
  await openPlaylistDetail(page, "直链歌单");
  await addTracksToPlaylist(page, ["garden", "潮汐"]);
  expect(await memberTitles(page)).toEqual(["garden", "潮汐"]);
  await dismissSheets(page);

  // 本地文件只本次有效：加入同一歌单后刷新应被过滤。
  await page.getByRole("button", { name: "打开媒体库" }).click();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await library.getByRole("button", { name: /本地文件/ }).click();
  const add = page.getByRole("dialog", { name: "添加音视频" });
  await expect(add).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles(TIDE_FILE);
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0);
  await expect(page.getByTestId("track-title")).toHaveText("tide");

  await openPlaylists(page);
  await openPlaylistDetail(page, "直链歌单");
  await page.getByRole("button", { name: "添加曲目" }).click();
  const picker = page.getByRole("dialog", { name: "添加到歌单" });
  await expect(picker).toBeVisible();
  const localRow = picker.getByRole("checkbox", { name: "选择 tide" });
  await expect(localRow.locator(".ty-pick-tag.is-session")).toHaveText("仅本次");
  await localRow.click();
  await picker.getByTestId("playlist-add-confirm").click();
  await expect(picker).toBeHidden();
  expect(await memberTitles(page)).toEqual(["garden", "潮汐", "tide"]);
  await dismissSheets(page);

  await page.reload();
  await expect(page.getByTestId("track-title")).toHaveText("晚风现场");

  const restored = await openPlaylists(page);
  await expect(restored.getByRole("button", { name: "打开歌单 直链歌单" })).toBeVisible();
  const detail = await openPlaylistDetail(page, "直链歌单");
  await expect(detail.locator(".sheet-description")).toContainText("2 首");
  expect(await memberTitles(page)).toEqual(["garden", "潮汐"]);

  // 恢复的直链仍可播放，且存储中没有 blob: 或敏感参数。
  await page.getByTestId("playlist-play-all").click();
  await expect(page.getByTestId("track-title")).toHaveText("garden");
  await expect(page.locator(MEDIA)).toHaveAttribute("src", /garden\.m4a/);
  await dismissSheets(page);

  const stored = await page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, STORAGE_KEY);
  expect(stored?.tracks).toHaveLength(1);
  expect(stored?.tracks[0].src).toBe(`${BASE_URL}/assets/player/garden.m4a`);
  expect(stored?.tracks[0].src).not.toMatch(/blob:|[?#]/);
  // Session-only members (blob: local file) are not written as playlist IDs.
  expect(stored?.playlists[0].trackIds).toHaveLength(2);
  expect(stored?.playlists[0].trackIds).toContain(stored.tracks[0].id);
  expect(stored?.playlists[0].trackIds).toContain("demo-tide");
  expect(stored?.playlists[0].trackIds.some((id: string) => id.startsWith("local-"))).toBe(false);

  // 损坏 JSON 与错误版本都应安全回退为空歌单，不影响默认播放；仅加载页面
  // 不得改写存储。
  await page.evaluate((key) => window.localStorage.setItem(key, "{not-json"), STORAGE_KEY);
  await page.reload();
  await expect(page.getByTestId("track-title")).toHaveText("晚风现场");
  const afterCorrupt = await openPlaylists(page);
  await expect(afterCorrupt.getByText("还没有歌单，先新建一个")).toBeVisible();
  expect(await page.evaluate((key) => window.localStorage.getItem(key), STORAGE_KEY)).toBe(
    "{not-json",
  );

  const unknownRaw = JSON.stringify({
    version: 99,
    playlists: [{ id: "x", name: "x", trackIds: [] }],
    tracks: [],
  });
  await page.evaluate(
    ({ key, raw }) => window.localStorage.setItem(key, raw),
    { key: STORAGE_KEY, raw: unknownRaw },
  );
  await page.reload();
  const afterVersion = await openPlaylists(page);
  await expect(afterVersion.getByText("还没有歌单，先新建一个")).toBeVisible();
  expect(await page.evaluate((key) => window.localStorage.getItem(key), STORAGE_KEY)).toBe(
    unknownRaw,
  );

  // A user edit must not clobber data from a newer/unknown store version.
  await afterVersion.getByLabel("新歌单名称").fill("不应覆盖");
  await afterVersion.getByRole("button", { name: "新建歌单" }).click();
  await expect(afterVersion.getByRole("button", { name: "打开歌单 不应覆盖" })).toBeVisible();
  await expect(page.getByText("歌单数据格式已更新")).toBeVisible();
  expect(await page.evaluate((key) => window.localStorage.getItem(key), STORAGE_KEY)).toBe(
    unknownRaw,
  );
});

test("编辑歌单不打断播放；媒体库删除清理歌单/队列；原收藏、搜索、音视频与倍速可用", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await addHttpTrack(page, `${BASE_URL}/assets/player/garden.m4a`);
  await expect(page.getByTestId("track-title")).toHaveText("garden");

  await openPlaylists(page);
  await createPlaylist(page, "直播歌单");
  await openPlaylistDetail(page, "直播歌单");
  await addTracksToPlaylist(page, ["garden", "潮汐"]);
  await page.getByTestId("playlist-play-all").click();
  await expect(page.getByTestId("track-title")).toHaveText("garden");
  await dismissSheets(page);

  const media = await ensurePlaying(page);
  const before = await media.evaluate((el: HTMLVideoElement) => el.currentTime);
  await expect
    .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 8_000 })
    .toBeGreaterThan(before + 0.2);

  // 播放中编辑歌单：添加一首、调整顺序，播放与队列快照都不变。
  await openPlaylists(page);
  await openPlaylistDetail(page, "直播歌单");
  await addTracksToPlaylist(page, ["晚风现场"]);
  expect(await memberTitles(page)).toEqual(["garden", "潮汐", "晚风现场"]);
  await page.getByRole("button", { name: "上移 晚风现场" }).click();
  expect(await memberTitles(page)).toEqual(["garden", "晚风现场", "潮汐"]);
  await expect(page.getByTestId("track-title")).toHaveText("garden");
  // The playlist now differs from the playing snapshot: label avoids claiming
  // the new order is already playing.
  await expect(page.getByText(/当前队列 · 2 首/)).toBeVisible();
  const during = await media.evaluate((el: HTMLVideoElement) => el.currentTime);
  expect(during).toBeGreaterThan(before);

  // 从媒体库删除正在播放的曲目：优先回到有效队列的邻项，并清理引用。
  await dismissSheets(page);
  await page.getByRole("button", { name: "打开媒体库" }).click();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await expect(library).toBeVisible();
  await library.getByLabel("搜索媒体库").fill("garden");
  await expect(library.locator(".ty-track-row")).toHaveCount(1);
  await library.getByRole("button", { name: "移除 garden" }).click();
  await expect(page.getByTestId("track-title")).toHaveText("潮汐");
  await expect(library.locator(".ty-track-row", { hasText: "garden" })).toHaveCount(0);

  // 歌单与队列都不再保留失效项。
  await library.getByTestId("playlists-entry").click();
  await openPlaylistDetail(page, "直播歌单");
  await expect(page.locator(".ty-playlist-member")).toHaveCount(2);
  expect(await memberTitles(page)).toEqual(["晚风现场", "潮汐"]);
  await dismissSheets(page);

  const queue = await openQueue(page);
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(1);
  await expect(queue.locator(".ty-queue-list .ty-track-title")).toHaveText(["潮汐"]);
  await dismissSheets(page);

  // 原有收藏、搜索、音视频切换与倍速仍可用。
  const heart = page.locator(".ty-heart");
  await heart.click();
  await expect(heart).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "打开媒体库" }).click();
  const reopened = page.getByRole("dialog", { name: "媒体库" });
  await reopened.getByLabel("搜索媒体库").fill("潮汐");
  await expect(reopened.locator(".ty-track-row")).toHaveCount(1);
  await expect(reopened.locator(".ty-track-title")).toHaveText("潮汐");
  await reopened.getByLabel("搜索媒体库").fill("");
  await expect(reopened.locator(".ty-track-row")).toHaveCount(3);
  await reopened.getByRole("button", { name: "关闭媒体库" }).click();
  await expect(reopened).toBeHidden();
  await expect(page.getByTestId("keyboard-dock")).toHaveAttribute("data-visible", "false");

  await page.getByRole("tab", { name: "视频" }).click();
  await expect(page.getByText("纯音频作品 · 暂无画面")).toBeVisible();
  await page.getByRole("tab", { name: "只听" }).click();

  await page.getByRole("button", { name: /倍速/ }).click();
  const speed = page.getByRole("dialog", { name: "播放倍速" });
  await expect(speed).toBeVisible();
  await speed.locator(".ty-speed-row").filter({ hasText: "1.50x" }).click();
  await expect
    .poll(() => page.locator(MEDIA).evaluate((el: HTMLVideoElement) => el.playbackRate))
    .toBe(1.5);
});

test("删除当前歌单只删除定义：队列、进度与播放模式保持不变", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await addHttpTrack(page, `${BASE_URL}/assets/player/garden.m4a`);
  await expect(page.getByTestId("track-title")).toHaveText("garden");

  await openPlaylists(page);
  await createPlaylist(page, "待删除歌单");
  await openPlaylistDetail(page, "待删除歌单");
  await addTracksToPlaylist(page, ["garden", "潮汐"]);
  await page.getByTestId("playlist-play-all").click();
  await expect(page.getByTestId("track-title")).toHaveText("garden");
  await dismissSheets(page);

  const media = await ensurePlaying(page);
  await setPlayMode(page, "列表循环");
  const before = await media.evaluate((el: HTMLVideoElement) => el.currentTime);
  await expect
    .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 8_000 })
    .toBeGreaterThan(before + 0.2);

  await openPlaylists(page);
  await page.getByRole("button", { name: "删除歌单 待删除歌单" }).click();
  await page.getByRole("button", { name: "确认删除歌单 待删除歌单" }).click();
  await expect(page.getByRole("button", { name: /^打开歌单/ })).toHaveCount(0);
  await expect(page.getByTestId("track-title")).toHaveText("garden");
  await expect
    .poll(() => media.evaluate((el: HTMLVideoElement) => !el.paused), { timeout: 8_000 })
    .toBe(true);
  await expect
    .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime), { timeout: 8_000 })
    .toBeGreaterThan(before + 0.2);
  await dismissSheets(page);
  await expect(page.getByRole("button", { name: /点击切换播放模式/ })).toHaveAttribute(
    "aria-label",
    /^列表循环/,
  );

  const queue = await openQueue(page);
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(2);
  await expect(queue.locator(".ty-queue-list .ty-track-title")).toHaveText([
    "garden",
    "潮汐",
  ]);
  await expect(queue.getByText("当前队列", { exact: true })).toBeVisible();
  await expect(queue.getByRole("button", { name: "返回全库播放" })).toBeVisible();
  await queue.getByRole("button", { name: "返回全库播放" }).click();
  // 三首内置演示 + 本次添加的 garden 直链。
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(4);
  await expect(page.getByTestId("track-title")).toHaveText("garden");
});

test("Escape 关闭我的歌单时同步收起模拟键盘", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");
  await openPlaylists(page);
  const input = page.getByLabel("新歌单名称");
  await input.click();
  await input.fill("键盘测试");
  await expect(page.getByTestId("keyboard-dock")).toHaveAttribute("data-visible", "true");

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0);
  await expect(page.getByTestId("keyboard-dock")).toHaveAttribute("data-visible", "false");
});
