import { expect, test, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPersistablePlaylistUrl, toPersistedTrack } from "../src/playlists";
import { SCHEDULE_STORE_KEY, localDateKey, type PlaySchedule } from "../src/schedule";

/**
 * 自定义歌单的浏览器验收（统一主键 `ty-playlists-v1`）。
 *
 * 全部状态都发生在本机：歌单写入主线的 `ty-playlists-v1`；HTTP 直链复用仓库
 * 内置媒体（同源地址），因此播放、刷新恢复、旧数据导入与损坏存储都能真实验证，
 * 不会访问外部服务。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const playerRoot = path.resolve(here, "..");
const TIDE_FILE = path.join(playerRoot, "public/assets/player/tide.m4a");

const PORT = process.env.MOBILE_RUNTIME_TEST_PORT ?? "4174";
const BASE_URL = `http://127.0.0.1:${PORT}`;
const STORAGE_KEY = "ty-playlists-v1";
/** 旧自定义歌单构建使用的一次性导入来源。 */
const LEGACY_STORAGE_KEY = "tingyu.playlists.v1";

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
  // A sheet opened from another sheet can briefly coexist with the one that is
  // still animating out, so only the topmost open sheet is actionable.
  const openSheets = page.locator('[data-testid="bottom-sheet"][data-state="open"]');
  if ((await openSheets.count()) > 0) {
    const top = openSheets.last();
    const close = top.getByRole("button", { name: /^关闭/ });
    if ((await close.count()) > 0) {
      await close.first().click();
    } else {
      // The in-sheet close also dismisses the simulated keyboard; Escape is
      // the fallback for sheets without an explicit close button.
      await page.keyboard.press("Escape");
    }
  }
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 5000 });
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

async function readPlaylistStore(page: Page) {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, STORAGE_KEY);
}

/** Wait until the async save effect has persisted the expected playlist count. */
async function expectStoredPlaylists(page: Page, count: number) {
  await expect
    .poll(async () => (await readPlaylistStore(page))?.playlists?.length ?? -1)
    .toBe(count);
}

/** 主线歌单存储的成员只以 `items[].trackId` 表达，没有旧 `trackIds`。 */
function storedItemIds(store: {
  playlists?: { items?: { trackId?: string }[] }[];
} | null): string[] {
  return (store?.playlists?.[0]?.items ?? []).map((item) => item.trackId ?? "");
}

async function primeGesture(page: Page) {
  await page.getByTestId("play-toggle").click();
  await expect
    .poll(() => page.locator("video").evaluate((el) => (el as HTMLVideoElement).currentTime))
    .toBeGreaterThan(92.2);
  await page.getByTestId("play-toggle").click();
  await expect
    .poll(() => page.locator("video").evaluate((el) => (el as HTMLVideoElement).paused))
    .toBe(true);
}

/* --------------------------------- 用例 ---------------------------------- */

test("歌单新建：首尾空白过滤、空名与重名被阻止并写入统一主键", async ({ page }) => {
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

  const stored = await readPlaylistStore(page);
  expect(stored?.version).toBe(1);
  expect(stored?.playlists).toHaveLength(1);
  expect(stored?.playlists[0].name).toBe("夜行歌单");
  // 统一主键使用 `items: { trackId, title }[]`，不再写旧自定义的 trackIds。
  expect(stored?.playlists[0].items).toEqual([]);
  expect(stored?.playlists[0].trackIds).toBeUndefined();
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

  const stored = await readPlaylistStore(page);
  expect(stored?.playlists).toEqual([]);
});

test("歌单队列：点播、上下首、自然结束、三种循环/随机与返回全部歌曲", async ({ page }) => {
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

  // 队列来源保持歌单，并可返回全部歌曲。
  const queue = await openQueue(page);
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(2);
  await expect(queue.locator(".ty-queue-list .ty-track-title")).toHaveText([
    "林间来信",
    "潮汐",
  ]);
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("队列顺序");
  await queue.getByRole("button", { name: "返回全部歌曲" }).click();
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(3);
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("全部歌曲");
  await expect(queue.getByRole("button", { name: "返回全部歌曲" })).toHaveCount(0);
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

  const stored = await readPlaylistStore(page);
  expect(stored?.tracks).toHaveLength(1);
  expect(stored?.tracks[0].src).toBe(`${BASE_URL}/assets/player/garden.m4a`);
  expect(stored?.tracks[0].src).not.toMatch(/blob:|[?#]/);
  // Session-only members (blob: local file) are not written as playlist items.
  const itemIds = storedItemIds(stored);
  expect(itemIds).toHaveLength(2);
  expect(itemIds).toContain(stored.tracks[0].id);
  expect(itemIds).toContain("demo-tide");
  expect(itemIds.some((id) => id.startsWith("local-"))).toBe(false);
  // 统一主键只保留 items，不写旧自定义的 trackIds。
  expect(stored?.playlists[0].trackIds).toBeUndefined();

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
    playlists: [{ id: "x", name: "x", items: [] }],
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
  const during = await media.evaluate((el: HTMLVideoElement) => el.currentTime);
  expect(during).toBeGreaterThan(before);
  await dismissSheets(page);

  // The playlist now differs from the playing snapshot: the queue source
  // reports the detached current queue rather than claiming the new order.
  const detached = await openQueue(page);
  await expect(detached.locator(".ty-queue-scope-name")).toContainText("当前队列");
  await expect(detached.locator(".ty-queue-list li")).toHaveCount(2);
  await expect(detached.locator(".ty-queue-list .ty-track-title")).toHaveText([
    "garden",
    "潮汐",
  ]);
  await dismissSheets(page);

  // 从媒体库删除正在播放的曲目：优先回到有效队列的邻项，并清理引用。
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
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("当前队列");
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
  // 歌单定义已删除，但播放中的队列快照仍作为“当前队列”保留。
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("当前队列");
  await expect(queue.getByRole("button", { name: "返回全部歌曲" })).toBeVisible();
  await queue.getByRole("button", { name: "返回全部歌曲" }).click();
  // 三首内置演示 + 本次添加的 garden 直链。
  await expect(queue.locator(".ty-queue-list li")).toHaveCount(4);
  await expect(queue.locator(".ty-queue-scope-name")).toContainText("全部歌曲");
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

test("旧自定义数据一次性导入：主线歌单可见、改名刷新不重复且定时播放主线歌单", async ({
  context,
}) => {
  test.setTimeout(120_000);

  // 迁移与刷新必须走真实时钟，否则提前注入的固定时间会让 Motion 退场
  // 卡在屏外。目标时间取本地当前时间 10 分钟后并清掉秒与毫秒，
  // 定时任务按目标的本地小时与分钟触发。
  const startedAt = Date.now();
  const target = new Date(startedAt + 10 * 60_000);
  target.setSeconds(0, 0);
  const EARLY = startedAt - 60_000;

  const mainStore = {
    version: 1,
    playlists: [
      {
        id: "pl-main",
        name: "主线歌单",
        items: [
          { trackId: "demo-tide", title: "潮汐" },
          { trackId: "demo-garden", title: "林间来信" },
        ],
        createdAt: EARLY,
        updatedAt: EARLY,
      },
    ],
    tracks: [],
  };
  const schedule: PlaySchedule = {
    id: "plan-main-playlist",
    hour: target.getHours(),
    minute: target.getMinutes(),
    repeat: "daily",
    action: "play-playlist",
    target: { kind: "playlist", playlistId: "pl-main", playlistName: "主线歌单" },
    durationMinutes: null,
    enabled: true,
    createdAt: EARLY,
    updatedAt: EARLY,
  };
  const legacyStore = {
    version: 1,
    playlists: [
      // 来自旧自定义的普通歌单：应导入并可见。
      { id: "pl-legacy-night", name: "夜行歌单", trackIds: ["demo-evening", "garden-http"] },
      // 与主线歌单同 ID 但内容不同：冲突双方都保留，旧歌单改用新的非冲突 ID。
      { id: "pl-main", name: "旧版同名", trackIds: ["demo-tide"] },
    ],
    tracks: [
      {
        id: "garden-http",
        title: "garden",
        artist: "HTTP 链接",
        sourceLabel: "HTTP 直链",
        src: `${BASE_URL}/assets/player/garden.m4a`,
        duration: 0,
        video: false,
      },
      // 带查询参数（签名）的旧记录不是“安全直链”，导入时必须过滤。
      {
        id: "tide-signed",
        title: "签名链接",
        artist: "HTTP 链接",
        sourceLabel: "HTTP 直链",
        src: `${BASE_URL}/assets/player/tide.m4a?signature=secret`,
        duration: 0,
        video: false,
      },
    ],
  };

  await context.addInitScript(
    ({ entries }: { entries: { key: string; value: string }[] }) => {
      try {
        entries.forEach(({ key, value }) => {
          if (!window.localStorage.getItem(key)) window.localStorage.setItem(key, value);
        });
      } catch {
        /* about:blank 没有可用存储 */
      }
    },
    {
      entries: [
        { key: STORAGE_KEY, value: JSON.stringify(mainStore) },
        { key: LEGACY_STORAGE_KEY, value: JSON.stringify(legacyStore) },
        {
          key: SCHEDULE_STORE_KEY,
          value: JSON.stringify({ version: 1, schedules: [schedule], fired: {}, sleep: null }),
        },
      ],
    },
  );

  const page = await context.newPage();
  await page.goto("/");
  await expect(page.getByTestId("track-title")).toHaveText("晚风现场");

  // 两张旧自定义歌单都出现在统一的“我的歌单”中；与主线同 ID 的旧歌单
  // 不是被丢弃，而是换成新的非冲突 ID 与主线歌单并存。
  const dialog = await openPlaylists(page);
  await expect(dialog.getByRole("button", { name: "打开歌单 主线歌单" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "打开歌单 夜行歌单" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "打开歌单 旧版同名" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^打开歌单/ })).toHaveCount(3);

  // 旧格式的 trackIds 与安全直链 tracks 记录都映射成新 items。
  const imported = await openPlaylistDetail(page, "夜行歌单");
  await expect(imported.locator(".sheet-description")).toContainText("2 首");
  expect(await memberTitles(page)).toEqual(["晚风现场", "garden"]);

  // 冲突的旧歌单保留自己的成员（demo-tide），主线歌单不受影响。
  await backToPlaylists(page);
  const conflicted = await openPlaylistDetail(page, "旧版同名");
  await expect(conflicted.locator(".sheet-description")).toContainText("1 首");
  expect(await memberTitles(page)).toEqual(["潮汐"]);

  await backToPlaylists(page);
  await page.getByRole("button", { name: "重命名歌单 夜行歌单" }).click();
  await page.getByLabel("歌单名称", { exact: true }).fill("夜行改名");
  await page.getByRole("button", { name: "保存名称" }).click();
  await expect(page.getByRole("button", { name: "打开歌单 夜行改名" })).toBeVisible();

  // 改名触发了真实用户编辑：导入标记随统一存储一起持久化，旧 key 不被重复导入。
  await expectStoredPlaylists(page, 3);
  const stored = await readPlaylistStore(page);
  expect(stored?.playlists).toHaveLength(3);
  expect(
    stored?.playlists
      .map((playlist: { name: string }) => playlist.name)
      .sort(),
  ).toEqual(["主线歌单", "夜行改名", "旧版同名"].sort());

  const mainPlaylist = stored?.playlists.find(
    (playlist: { id: string }) => playlist.id === "pl-main",
  );
  expect(mainPlaylist?.name).toBe("主线歌单");
  expect((mainPlaylist?.items ?? []).map((item: { trackId: string }) => item.trackId)).toEqual([
    "demo-tide",
    "demo-garden",
  ]);

  // 冲突的旧歌单获得新的非冲突 ID，成员与名称保持不变。
  const conflictedPlaylist = stored?.playlists.find(
    (playlist: { name: string }) => playlist.name === "旧版同名",
  );
  expect(conflictedPlaylist?.id).not.toBe("pl-main");
  expect(conflictedPlaylist?.id).toMatch(/^pl-main-import/);
  expect(
    (conflictedPlaylist?.items ?? []).map((item: { trackId: string }) => item.trackId),
  ).toEqual(["demo-tide"]);
  expect(stored?.playlists.map((playlist: { id: string }) => playlist.id).sort()).toEqual(
    ["pl-legacy-night", "pl-main", conflictedPlaylist?.id].sort(),
  );
  expect(stored?.legacyImport?.ids).toEqual(
    expect.arrayContaining(["pl-legacy-night", "pl-main"]),
  );

  // 刷新后旧数据不再重复导入：仍精确保持主线 + 两张旧歌单（改名后共 3 张）。
  await page.reload();
  const reloaded = await openPlaylists(page);
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(1);
  await expect(reloaded.getByRole("button", { name: "打开歌单 主线歌单" })).toBeVisible();
  await expect(reloaded.getByRole("button", { name: "打开歌单 夜行改名" })).toBeVisible();
  await expect(reloaded.getByRole("button", { name: "打开歌单 旧版同名" })).toBeVisible();
  await expect(reloaded.getByRole("button", { name: "打开歌单 夜行歌单" })).toHaveCount(0);
  await expect(reloaded.getByRole("button", { name: /^打开歌单/ })).toHaveCount(3);
  expect(await readPlaylistStore(page)).toEqual(stored);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0);

  // 定时任务仍绑定原主线歌单 ID，按主线歌单顺序开始播放。
  await primeGesture(page);
  await page.clock.setFixedTime(new Date(target.getTime() + 5000));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
  await expect
    .poll(() => page.locator("video").evaluate((el) => (el as HTMLVideoElement).paused))
    .toBe(false);

  const scheduleRaw = await page.evaluate(
    (key) =>
      JSON.parse(window.localStorage.getItem(key) ?? "{}") as {
        target?: { playlistId?: string };
        fired?: Record<string, string>;
        schedules?: { id: string; target: { playlistId?: string } }[];
      },
    SCHEDULE_STORE_KEY,
  );
  expect(scheduleRaw.schedules?.[0]?.target.playlistId).toBe("pl-main");
  expect(scheduleRaw.fired?.["plan-main-playlist"]).toBe(localDateKey(target));
});

test("直链持久化过滤 query、userinfo、签名片段，并在原生环境只接受 HTTPS", () => {
  // 普通 HTTP(S) 直链可以恢复。
  expect(isPersistablePlaylistUrl("https://cdn.example.com/song.m4a", false)).toBe(true);
  expect(isPersistablePlaylistUrl(`${BASE_URL}/assets/player/tide.m4a`, false)).toBe(true);
  expect(isPersistablePlaylistUrl("https://cdn.example.com/song.m4a", true)).toBe(true);

  // 原生只接受 HTTPS。
  expect(isPersistablePlaylistUrl("http://cdn.example.com/song.m4a", true)).toBe(false);

  // 查询参数/片段可能含签名，用户信息可能含凭证：一律不写存储。
  expect(isPersistablePlaylistUrl("https://cdn.example.com/song.m4a?token=1", false)).toBe(false);
  expect(isPersistablePlaylistUrl("https://cdn.example.com/song.m4a#sig=abc", false)).toBe(false);
  expect(
    isPersistablePlaylistUrl("https://user:pass@cdn.example.com/song.m4a", false),
  ).toBe(false);

  // 普通歌名/路径里出现 session、baidu 只是名称，不应误伤。
  expect(isPersistablePlaylistUrl("https://cdn.example.com/summer-session.mp3", false)).toBe(
    true,
  );
  expect(isPersistablePlaylistUrl("https://cdn.example.com/a-baidu-song.mp3", false)).toBe(
    true,
  );

  // 真正的网盘接口、本地 blob 与内联 data 来源仍被过滤。
  expect(isPersistablePlaylistUrl("https://example.com/api/baidu/stream/1", false)).toBe(false);
  expect(isPersistablePlaylistUrl("https://example.com/api/bdpan/file/1", false)).toBe(false);
  expect(isPersistablePlaylistUrl("blob:http://127.0.0.1/session-id", false)).toBe(false);
  expect(isPersistablePlaylistUrl("data:audio/mp4;base64,AAAA", false)).toBe(false);
  expect(isPersistablePlaylistUrl("not a url", false)).toBe(false);

  // 曲目 ID 只拦截来源前缀，普通含 session 的 ID 仍可持久化。
  const safeHttpTrack = {
    id: "song-summer-session",
    title: "Summer Session",
    artist: "HTTP 链接",
    sourceLabel: "HTTP 直链",
    kind: "http" as const,
    src: "https://cdn.example.com/summer-session.mp3",
    duration: 0,
  };
  expect(toPersistedTrack(safeHttpTrack, false)?.id).toBe("song-summer-session");
  expect(toPersistedTrack({ ...safeHttpTrack, id: "session-1" }, false)).toBeNull();
  expect(
    toPersistedTrack({ ...safeHttpTrack, src: "https://example.com/api/baidu/stream/1" }, false),
  ).toBeNull();
});
