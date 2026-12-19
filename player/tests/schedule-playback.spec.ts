import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  SCHEDULE_STORE_KEY,
  type PlaySchedule,
  type SleepTimer,
} from "../src/schedule";
import { PLAYLIST_STORE_KEY, type Playlist } from "../src/playlists";

/**
 * 真实播放器上的计划执行回归：不 mock play，靠 page.clock 固定本地时钟，
 * 再派发 visibilitychange 或等待真实的 1s setInterval，观察 <video> 的真实
 * paused / currentTime 与当前曲名。
 */

const START = new Date(2026, 9, 2, 8, 0, 0); // 2026-10-02 08:00，本地时区
const EARLY = new Date(2026, 9, 2, 7, 0, 0).getTime(); // 早于任何触发点
const DAY_KEY = "2026-10-02";

const clock = (hour: number, minute: number, second = 5) =>
  new Date(2026, 9, 2, hour, minute, second, 0);

function plan(
  overrides: Partial<PlaySchedule> & Pick<PlaySchedule, "id" | "hour" | "minute">,
): PlaySchedule {
  return {
    repeat: "daily",
    target: { kind: "current" },
    durationMinutes: null,
    enabled: true,
    createdAt: EARLY,
    updatedAt: EARLY,
    ...overrides,
  };
}

async function openPlayer(
  context: BrowserContext,
  schedules: PlaySchedule[],
  sleep: SleepTimer | null = null,
  playlists: Playlist[] = [],
): Promise<Page> {
  const store = [
    {
      key: SCHEDULE_STORE_KEY,
      value: JSON.stringify({ version: 1, schedules, fired: {}, sleep }),
    },
    { key: PLAYLIST_STORE_KEY, value: JSON.stringify({ version: 1, playlists }) },
  ];
  // 只在存储缺失时注入一次，刷新后保留引擎写入的 fired 数据。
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
    { entries: store },
  );
  const page = await context.newPage();
  await page.clock.setFixedTime(START);
  await page.goto("/");
  return page;
}

const video = (page: Page) => page.locator("video");
const paused = (page: Page) =>
  video(page).evaluate((el) => (el as HTMLVideoElement).paused);
const position = (page: Page) =>
  video(page).evaluate((el) => (el as HTMLVideoElement).currentTime);

async function tickAt(page: Page, time: Date) {
  await page.clock.setFixedTime(time);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
}

async function readStore(page: Page) {
  return page.evaluate(
    (key) =>
      JSON.parse(window.localStorage.getItem(key) ?? "{}") as {
        schedules: PlaySchedule[];
        fired: Record<string, string>;
        sleep: SleepTimer | null;
      },
    SCHEDULE_STORE_KEY,
  );
}

/** 先做一次真实用户播放/暂停，既确认初始停在 92s，也满足后续自动播放的媒体手势要求。 */
async function primeGesture(page: Page) {
  await page.getByTestId("play-toggle").click();
  await expect.poll(() => position(page)).toBeGreaterThan(92.2);
  await page.getByTestId("play-toggle").click();
  await expect.poll(() => paused(page)).toBe(true);
}

function makePlaylist(id: string, name: string, items: Playlist["items"]): Playlist {
  return { id, name, items, createdAt: EARLY, updatedAt: EARLY };
}

function playlistPlan(
  overrides: Partial<PlaySchedule> & Pick<PlaySchedule, "id" | "minute">,
  playlistId: string,
  playlistName: string,
): PlaySchedule {
  return plan({
    hour: 8,
    action: "play-playlist",
    target: { kind: "playlist", playlistId, playlistName },
    ...overrides,
  });
}

const mediaDuration = (page: Page) =>
  video(page).evaluate((el) => (el as HTMLVideoElement).duration);

test("到点续播后，next、prev 与 pause 依次作用于真实播放器", async ({ context }) => {
  const page = await openPlayer(context, [
    plan({ id: "plan-next", hour: 8, minute: 1, action: "next" }),
    plan({ id: "plan-prev", hour: 8, minute: 2, action: "prev" }),
    plan({ id: "plan-pause", hour: 8, minute: 3, action: "pause" }),
  ]);
  await primeGesture(page);

  await tickAt(page, clock(8, 1));
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
  await expect.poll(() => paused(page)).toBe(false);
  await expect.poll(() => position(page)).toBeGreaterThan(0.3);

  await tickAt(page, clock(8, 2));
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");
  await expect.poll(() => paused(page)).toBe(false);

  await tickAt(page, clock(8, 3));
  await expect.poll(() => paused(page)).toBe(true);
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");
});

test("指定切到潮汐，一分钟限时结束后暂停并保留每日重复", async ({ context }) => {
  const page = await openPlayer(context, [
    plan({
      id: "plan-tide",
      hour: 8,
      minute: 1,
      action: "play-track",
      target: { kind: "track", trackId: "demo-tide", trackTitle: "潮汐" },
      durationMinutes: 1,
    }),
  ]);
  await primeGesture(page);

  await tickAt(page, clock(8, 1));
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
  await expect.poll(() => paused(page)).toBe(false);

  await tickAt(page, clock(8, 2, 10)); // 限时在 08:02:05 到期
  await expect.poll(() => paused(page)).toBe(true);
  await expect(page.getByTestId("track-title")).toContainText("潮汐");

  const store = await readStore(page);
  const saved = store.schedules.find((item) => item.id === "plan-tide");
  expect(store.fired["plan-tide"]).toBe(DAY_KEY);
  expect(saved?.enabled).toBe(true);
  expect(saved?.repeat).toBe("daily");
});

test("定时关闭与播放同刻到点，关闭优先且本次播放被消费", async ({ context }) => {
  const page = await openPlayer(
    context,
    [plan({ id: "plan-morning", hour: 8, minute: 1 })],
    { deadline: clock(8, 1, 0).getTime(), presetMinutes: 1 },
  );

  await tickAt(page, clock(8, 1, 5));
  await expect.poll(() => paused(page)).toBe(true);
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");
  await expect.poll(async () => (await readStore(page)).sleep).toBeNull();
  await expect
    .poll(async () => (await readStore(page)).fired["plan-morning"])
    .toBe(DAY_KEY);
});

test("多个播放同刻到点，只执行最近编辑的计划", async ({ context }) => {
  const page = await openPlayer(context, [
    plan({
      id: "plan-garden",
      hour: 8,
      minute: 1,
      action: "play-track",
      target: { kind: "track", trackId: "demo-garden", trackTitle: "林间来信" },
      updatedAt: EARLY + 5 * 60_000,
    }),
    plan({
      id: "plan-tide",
      hour: 8,
      minute: 1,
      action: "play-track",
      target: { kind: "track", trackId: "demo-tide", trackTitle: "潮汐" },
      updatedAt: EARLY + 10 * 60_000,
    }),
  ]);
  await primeGesture(page);

  await tickAt(page, clock(8, 1));
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
  await expect.poll(() => paused(page)).toBe(false);

  const store = await readStore(page);
  expect(store.fired["plan-tide"]).toBe(DAY_KEY);
  expect(store.fired["plan-garden"]).toBe(DAY_KEY);
});

test("同一分钟多次可见性与刷新都不重播已消费的计划", async ({ context }) => {
  const page = await openPlayer(context, [
    plan({
      id: "plan-garden",
      hour: 8,
      minute: 1,
      action: "play-track",
      target: { kind: "track", trackId: "demo-garden", trackTitle: "林间来信" },
    }),
  ]);
  await primeGesture(page);

  await tickAt(page, clock(8, 1));
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
  await expect.poll(() => position(page)).toBeGreaterThan(0.5);
  const before = await position(page);

  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(250);
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
  expect(await position(page)).toBeGreaterThan(before - 0.1);

  await page.reload();
  await tickAt(page, clock(8, 1, 40));
  await page.waitForTimeout(1200);
  await expect.poll(() => paused(page)).toBe(true);
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");
});

test("错过超过六十秒的计划只被消费，不补播", async ({ context }) => {
  const page = await openPlayer(context, [
    plan({
      id: "plan-tide",
      hour: 8,
      minute: 1,
      action: "play-track",
      target: { kind: "track", trackId: "demo-tide", trackTitle: "潮汐" },
    }),
  ]);

  // 不派发事件，只依赖真实的 1s setInterval 发现已经错过的时间点。
  await page.clock.setFixedTime(clock(8, 3, 0));
  await expect
    .poll(async () => (await readStore(page)).fired["plan-tide"])
    .toBe(DAY_KEY);
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");
  await expect.poll(() => paused(page)).toBe(true);
});

test("目标曲目缺失时不误播并提示重选", async ({ context }) => {
  const page = await openPlayer(context, [
    plan({
      id: "plan-lost",
      hour: 8,
      minute: 1,
      action: "play-track",
      target: { kind: "track", trackId: "demo-removed", trackTitle: "旧曲目" },
      durationMinutes: 5,
    }),
  ]);

  await tickAt(page, clock(8, 1));
  await expect(page.getByRole("status").first()).toContainText("重选");
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");
  await expect.poll(() => paused(page)).toBe(true);
  expect((await readStore(page)).fired["plan-lost"]).toBe(DAY_KEY);
});

test("歌单调度跳过首个失效条目，从首个有效曲目开始播放", async ({ context }) => {
  const page = await openPlayer(
    context,
    [playlistPlan({ id: "plan-playlist", minute: 1 }, "pl-morning", "晨间")],
    null,
    [
      makePlaylist("pl-morning", "晨间", [
        { trackId: "", title: "已失效的本地音频" },
        { trackId: "demo-tide", title: "潮汐" },
        { trackId: "demo-garden", title: "林间来信" },
      ]),
    ],
  );
  await primeGesture(page);

  await tickAt(page, clock(8, 1));
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
  await expect.poll(() => paused(page)).toBe(false);
  await expect.poll(() => position(page)).toBeGreaterThan(0.3);
});

test("歌单自然切歌后播放限时继续生效", async ({ context }) => {
  const page = await openPlayer(
    context,
    [
      playlistPlan(
        { id: "plan-playlist", minute: 1, durationMinutes: 1 },
        "pl-morning",
        "晨间",
      ),
    ],
    null,
    [
      makePlaylist("pl-morning", "晨间", [
        { trackId: "demo-tide", title: "潮汐" },
        { trackId: "demo-garden", title: "林间来信" },
      ]),
    ],
  );
  await primeGesture(page);

  await tickAt(page, clock(8, 1));
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
  await expect.poll(() => paused(page)).toBe(false);

  // 用真实媒体自然结束（而不是 mock）触发歌单内自动切歌。
  await expect.poll(async () => Number.isFinite(await mediaDuration(page))).toBe(true);
  const total = await mediaDuration(page);
  await video(page).evaluate((el, nearEnd) => {
    (el as HTMLVideoElement).currentTime = nearEnd;
  }, total - 0.25);
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
  await expect.poll(() => paused(page)).toBe(false);
  await expect.poll(() => position(page)).toBeGreaterThan(0.1);

  await tickAt(page, clock(8, 2, 10)); // 限时在 08:02:05 到期
  await expect.poll(() => paused(page)).toBe(true);
  await expect(page.getByTestId("track-title")).toContainText("林间来信");
});

test("歌单全部失效时不打断正在播放的曲目", async ({ context }) => {
  const page = await openPlayer(
    context,
    [
      playlistPlan(
        { id: "plan-playlist", minute: 1, durationMinutes: 5 },
        "pl-empty",
        "空歌单",
      ),
    ],
    null,
    [
      makePlaylist("pl-empty", "空歌单", [
        { trackId: "", title: "已失效的本地音频" },
        { trackId: "demo-removed", title: "已移除的曲目" },
      ]),
    ],
  );

  await page.getByTestId("play-toggle").click(); // 本来就有一首曲目在播
  await expect.poll(() => position(page)).toBeGreaterThan(92.2);
  await tickAt(page, clock(8, 1));
  await expect(page.getByRole("status").first()).toContainText("无可播放曲目");
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");

  const atFire = await position(page);
  await expect.poll(() => position(page)).toBeGreaterThan(atFire + 0.2);
  await expect.poll(() => paused(page)).toBe(false);
});

test("同刻暂停优先于播放歌单", async ({ context }) => {
  const page = await openPlayer(
    context,
    [
      plan({
        id: "plan-pause",
        hour: 8,
        minute: 1,
        action: "pause",
        updatedAt: EARLY + 5 * 60_000,
      }),
      playlistPlan(
        { id: "plan-playlist", minute: 1, updatedAt: EARLY + 10 * 60_000 },
        "pl-morning",
        "晨间",
      ),
    ],
    null,
    [makePlaylist("pl-morning", "晨间", [{ trackId: "demo-tide", title: "潮汐" }])],
  );

  await page.getByTestId("play-toggle").click();
  await expect.poll(() => position(page)).toBeGreaterThan(92.2);
  await tickAt(page, clock(8, 1));
  await expect.poll(() => paused(page)).toBe(true);
  await expect(page.getByTestId("track-title")).toContainText("晚风现场");

  const store = await readStore(page);
  expect(store.fired["plan-pause"]).toBe(DAY_KEY);
  expect(store.fired["plan-playlist"]).toBe(DAY_KEY);
});

test("自动播放被拦截时不显示成功且不残留限时", async ({ context }) => {
  // 仅此负例拦截一次真实 play()，其余路径不 mock。
  await context.addInitScript(() => {
    const original = HTMLMediaElement.prototype.play;
    let blocked = false;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (!blocked) {
        blocked = true;
        return Promise.reject(new DOMException("blocked", "NotAllowedError"));
      }
      return original.call(this);
    };
  });
  const page = await openPlayer(
    context,
    [
      playlistPlan(
        { id: "plan-playlist", minute: 1, durationMinutes: 1 },
        "pl-morning",
        "晨间",
      ),
    ],
    null,
    [makePlaylist("pl-morning", "晨间", [{ trackId: "demo-tide", title: "潮汐" }])],
  );

  await tickAt(page, clock(8, 1));
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
  await expect.poll(() => paused(page)).toBe(true);
  const status = page.getByRole("status").first();
  await expect(status).toContainText("自动播放");
  await expect(status).not.toContainText("定时播放已开始");

  // 用户手动恢复播放后，越过原定的限时时刻仍不被暂停，说明没有残留限时。
  await page.getByTestId("play-toggle").click();
  await expect.poll(() => position(page)).toBeGreaterThan(0.2);
  await tickAt(page, clock(8, 2, 10));
  await expect.poll(() => paused(page)).toBe(false);
  await expect(page.getByTestId("track-title")).toContainText("潮汐");
});
