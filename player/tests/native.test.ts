import { mediaFile } from "./media-fixture";
import { expectEvenColumns } from "./player-helpers";
import { expect, test, type Locator, type Page } from "@playwright/test";

// Capacitor 独立移动入口（dist-native）触屏回归；由 playwright.native.config.ts 单独匹配。
const MEDIA = "video.ty-shared-media";
async function importLocalFiles(page: Page) {
  const files = ["晚风现场.mp4", "潮汐.m4a", "林间来信.m4a"].map(mediaFile);
  await page.getByTestId("local-file-input").setInputFiles(files);
  await expect(page.getByTestId("play-toggle")).toHaveAttribute("aria-label", "暂停");
  await page.getByTestId("play-toggle").tap();
  await expect(page.getByTestId("play-toggle")).toHaveAttribute("aria-label", "播放");
}

async function waitForMedia(page: Page): Promise<Locator> {
  const el = page.locator(MEDIA).first();
  await expect
    .poll(() => el.evaluate((v: HTMLVideoElement) => v.readyState), {
      timeout: 20_000,
      message: "导入的媒体元数据应加载（readyState >= 1）",
    })
    .toBeGreaterThanOrEqual(1);
  return el;
}

/** 波形使用 Pointer Events + setPointerCapture：分步 mouse.move 模拟拖动。 */
async function dragWaveform(page: Page, locator: Locator, dx: number) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("波形没有布局框");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 12 });
  await page.mouse.up();
}

/** 连续多次轮询 currentTime 均无推进，替代固定 sleep 验证暂停冻结。 */
async function expectTimeFrozen(el: Locator) {
  const at = await el.evaluate((v: HTMLVideoElement) => v.currentTime);
  let stable = 0;
  await expect
    .poll(
      async () => {
        const t = await el.evaluate((v: HTMLVideoElement) => v.currentTime);
        stable = Math.abs(t - at) < 0.25 ? stable + 1 : 0;
        return stable;
      },
      { timeout: 3_000 },
    )
    .toBeGreaterThanOrEqual(3);
}

async function expectReachable(page: Page, locator: Locator) {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  if (!box) throw new Error("控件没有布局框");
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("缺少视口尺寸");
  expect(box.x).toBeGreaterThanOrEqual(-0.5);
  expect(box.y).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(32);
  const hit = await locator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return top !== null && (el === top || el.contains(top));
  });
  expect(hit, "控件中心不应被遮挡").toBe(true);
}

test.describe("Capacitor 原生移动入口", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
  });

  test("无模拟外框/状态栏/设备选择器，核心控件可触达", async ({ page }) => {
    await expect(page.locator(".ty-root")).toBeVisible();
    await expect(page.getByTestId("track-title")).toHaveText("还没有曲目");
    await expect(page.locator(MEDIA)).not.toHaveAttribute("src");
    for (const selector of [
      ".phone-stage", ".phone-device", ".phone-bezel", ".device-picker-trigger",
      ".device-picker-menu", ".status-bar", ".home-indicator", ".keyboard-dock",
      ".android-navigation-bar",
    ]) {
      await expect(page.locator(selector), `${selector} 不应出现`).toHaveCount(0);
    }
    await expect(page.getByText("Pixel 10", { exact: true })).toHaveCount(0);
    for (const target of [
      page.getByTestId("play-toggle"),
      page.getByRole("button", { name: "上一首" }),
      page.getByRole("button", { name: "下一首" }),
      page.getByRole("button", { name: "打开媒体库" }),
      page.getByRole("tab", { name: "只听" }),
      page.getByRole("tab", { name: "视频" }),
      page.getByRole("button", { name: /倍速/ }),
    ]) {
      await expectReachable(page, target);
    }
  });

  test("媒体库弹层：搜索过滤、filechooser 加文件、原生溢出可滚动", async ({ page }) => {
    await importLocalFiles(page);
    const libraryButton = page.getByRole("button", { name: "打开媒体库" });
    await libraryButton.tap();
    const library = page.getByRole("dialog", { name: "媒体库" });
    await expect(library).toBeVisible();

    const search = library.getByLabel("搜索媒体库");
    await search.tap();
    await search.fill("潮汐");
    await expect(library.locator(".ty-track-title")).toHaveText("潮汐");
    await search.fill("");
    await expect(library.locator(".ty-track-title")).toHaveCount(3);

    // 弹层内按钮触发隐藏 input：通过 filechooser 事件交付真实文件，不在弹层里找 input。
    await library.getByRole("button", { name: /^本地文件/ }).tap();
    const addDialog = page.getByRole("dialog", { name: "添加音视频" });
    await expect(addDialog).toBeVisible();
    const chooserPromise = page.waitForEvent("filechooser");
    await addDialog.getByRole("button", { name: /选择本地音视频文件/ }).tap();
    const chooser = await chooserPromise;
    await chooser.setFiles(["a.m4a", "b.m4a", "c.mp4"].map(mediaFile));

    await expect(page.getByRole("dialog")).toHaveCount(0);
    await libraryButton.tap();
    const reopened = page.getByRole("dialog", { name: "媒体库" });
    await expect(reopened).toBeVisible();
    await expect(reopened.locator(".ty-track-row")).toHaveCount(6);

    const scrollArea = reopened.locator(".ty-sheet-scroll");
    await expect
      .poll(() => scrollArea.evaluate((el) => el.scrollHeight - el.clientHeight), { timeout: 5_000 })
      .toBeGreaterThan(60);

    // 原生 overflow:auto 滚动：hover 后用滚轮，禁止用鼠标 drag 模拟滚动。
    await scrollArea.hover();
    await page.mouse.wheel(0, 130);
    await expect
      .poll(() => scrollArea.evaluate((el) => el.scrollTop), { timeout: 5_000 })
      .toBeGreaterThan(40);

    await reopened.getByRole("button", { name: "关闭媒体库" }).tap();
    await expect(reopened).toBeHidden();
    await libraryButton.tap();
    await expect(page.getByRole("dialog", { name: "媒体库" })).toBeVisible();
  });

  test("歌单原生入口：创建、空歌单禁用播放、从媒体库添加", async ({ page }) => {
    await importLocalFiles(page);
    await page.getByRole("button", { name: "打开媒体库" }).tap();
    const library = page.getByRole("dialog", { name: "媒体库" });
    await expect(library).toBeVisible();
    await library.getByTestId("playlists-entry").tap();
    const playlists = page.getByRole("dialog", { name: "我的歌单" });
    await expect(playlists).toBeVisible();

    await playlists.getByLabel("新歌单名称").tap();
    await playlists.getByLabel("新歌单名称").fill("原生歌单");
    await playlists.getByRole("button", { name: "新建歌单" }).tap();
    await playlists.getByRole("button", { name: "打开歌单 原生歌单" }).tap();

    const detail = page.getByRole("dialog", { name: "原生歌单" });
    await expect(detail).toBeVisible();
    await expect(page.getByTestId("playlist-play-all")).toBeDisabled();
    await detail.getByRole("button", { name: "从媒体库添加" }).tap();

    const picker = page.getByRole("dialog", { name: "添加到歌单" });
    await expect(picker).toBeVisible();
    await picker.getByRole("checkbox", { name: "选择 潮汐" }).tap();
    await picker.getByTestId("playlist-add-confirm").tap();

    await expect(detail).toBeVisible();
    await expect(detail.locator(".ty-playlist-member")).toHaveCount(1);
    await expect(detail.getByTestId("playlist-play-all")).toBeEnabled();
  });

  test("真实媒体：进度推进/暂停冻结/波形拖动/倍速/视口切换保状态/切歌", async ({ page }) => {
    await importLocalFiles(page);
    const media = await waitForMedia(page);
    const playButton = page.getByTestId("play-toggle");
    const title = page.getByTestId("track-title");
    await expect(title).toHaveText("晚风现场");

    // 以点击前 currentTime 为基线探测真实推进。
    const startedAt = await media.evaluate((v: HTMLVideoElement) => v.currentTime);
    await playButton.tap();
    await expect(playButton).toHaveAttribute("aria-label", "暂停");
    await expect
      .poll(
        () =>
          media.evaluate(
            (v: HTMLVideoElement, baseline: number) => !v.paused && !v.ended && v.currentTime > baseline + 0.5,
            startedAt
          ),
        { timeout: 20_000, message: "点击后真实媒体进度应从点击前位置继续前进" },
      )
      .toBe(true);

    await playButton.tap();
    await expect.poll(() => media.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    await expect(playButton).toHaveAttribute("aria-label", "播放");
    await expectTimeFrozen(media);

    await playButton.tap();
    await expect.poll(() => media.evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);

    const waveform = page.getByRole("slider", { name: "播放进度" });
    const duration = await media.evaluate((v: HTMLVideoElement) => v.duration);
    expect(duration).toBeGreaterThan(50);
    const waveBox = await waveform.boundingBox();
    if (!waveBox) throw new Error("波形没有布局框");
    await dragWaveform(page, waveform, waveBox.width * 0.22);

    await expect
      .poll(() => media.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 8_000 })
      .toBeGreaterThan(duration * 0.6);
    const sliderNow = Number(await waveform.getAttribute("aria-valuenow"));
    expect(Math.abs(sliderNow - 0.72 * duration)).toBeLessThan(duration * 0.12);

    await page.getByRole("button", { name: /倍速/ }).tap();
    const speedDialog = page.getByRole("dialog", { name: "播放倍速" });
    await expect(speedDialog).toBeVisible();
    await speedDialog.locator(".ty-speed-row").filter({ hasText: "1.50x" }).tap();
    await expect.poll(() => media.evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1.5);

    const beforeVideo = await media.evaluate((v: HTMLVideoElement) => ({
      currentTime: v.currentTime, rate: v.playbackRate, paused: v.paused,
    }));
    await page.getByRole("tab", { name: "视频" }).tap();
    await expect(page.locator("video.ty-shared-media.is-video")).toHaveCount(1);
    await expect(page.locator(".ty-video-frame")).toBeVisible();
    await expect(page.locator("video.ty-shared-media.is-video")).toBeVisible();
    const inVideo = await media.evaluate((v: HTMLVideoElement) => ({
      currentTime: v.currentTime, rate: v.playbackRate, paused: v.paused,
    }));
    expect(inVideo.rate).toBe(1.5);
    expect(inVideo.paused).toBe(beforeVideo.paused);
    expect(inVideo.currentTime).toBeGreaterThanOrEqual(beforeVideo.currentTime - 1);
    expect(inVideo.currentTime - beforeVideo.currentTime).toBeLessThan(6);

    await page.getByRole("tab", { name: "只听" }).tap();
    await expect(page.locator("video.ty-shared-media:not(.is-video)")).toHaveCount(1);
    const backToListen = await media.evaluate((v: HTMLVideoElement) => ({
      currentTime: v.currentTime, rate: v.playbackRate, paused: v.paused,
    }));
    expect(backToListen.rate).toBe(1.5);
    expect(backToListen.paused).toBe(inVideo.paused);
    expect(backToListen.currentTime).toBeGreaterThanOrEqual(inVideo.currentTime - 1);

    await page.getByRole("button", { name: "下一首" }).tap();
    await expect(title).toHaveText("潮汐");
    await expect
      .poll(
        () =>
          media.evaluate(
            (v: HTMLVideoElement) => v.currentSrc.startsWith("blob:") && v.videoWidth === 0 && !v.paused && v.currentTime > 0.2,
          ),
        { timeout: 20_000, message: "切歌后应加载并真实播放本地音频" },
      )
      .toBe(true);
  });
});

test("原生入口不再提供网盘来源，HTTP 直链强制 HTTPS，本地文件页保留同步文件夹", async ({ page }) => {
  // 必须在 page.goto("/") 之前挂监听：页面挂载阶段不应探测任何网盘状态。
  const removedApiRequests: string[] = [];
  const plaintextRequests: string[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url.includes("127.0.0.1:8787") || url.includes("localhost:8787") || url.includes("/api/baidu/")) {
      removedApiRequests.push(url);
    }
    if (url.startsWith("http://example.com/")) {
      plaintextRequests.push(url);
    }
  });

  await page.goto("/");

  await page.getByRole("button", { name: "打开媒体库" }).tap();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await expect(library).toBeVisible();

  // 来源卡片只剩本地文件与分享与链接，两列排布。
  await expectEvenColumns(library.locator(".ty-source-grid .ty-source-card"));
  await expect(library.getByText("百度网盘", { exact: true })).toHaveCount(0);
  await expect(library.getByRole("button", { name: /百度网盘/ })).toHaveCount(0);

  await library.locator(".ty-source-card", { hasText: "本地文件" }).tap();
  const addDialog = page.getByRole("dialog", { name: "添加音视频" });
  await expect(addDialog).toBeVisible();
  await expectEvenColumns(addDialog.locator(".ty-tabs .ty-tab"));
  await expect(addDialog.getByText("百度网盘", { exact: true })).toHaveCount(0);
  await expect(addDialog.getByRole("button", { name: "选择本地音视频文件" })).toBeVisible();
  await expect(addDialog.getByRole("button", { name: "导入同步文件夹", exact: true })).toBeVisible();

  await addDialog.getByRole("button", { name: "HTTPS 链接" }).tap();
  await addDialog.getByLabel("音视频直链").fill("http://example.com/test.mp3");
  await addDialog.getByRole("button", { name: "添加并播放" }).tap();
  await expect(addDialog.locator(".ty-field-error")).toContainText("HTTPS");
  expect(plaintextRequests, "原生端拦截明文链接后不应发起对 example.com 的请求").toHaveLength(0);

  await addDialog.getByRole("button", { name: "本地文件" }).tap();
  await expect(addDialog.getByRole("button", { name: "选择本地音视频文件" })).toBeVisible();
  await expect(addDialog.getByRole("button", { name: "导入同步文件夹", exact: true })).toBeVisible();

  expect(removedApiRequests, "原生入口不应请求 8787 或 /api/baidu/ 网盘服务").toEqual([]);
});

test("模拟系统分享收件箱，自动导入网易云音乐单曲并确认接收", async ({ page }, testInfo) => {
  // Run the real native JS bundle and playback path. Substitute only Capacitor's file/network bridge.
  const config = await (await page.request.get("/share-platforms.json")).json();
  expect(config.netease.media).toContain("music.126.net");
  const file = mediaFile("shared.m4a");
  await page.route("**/imports/shared.m4a", route => route.fulfill({ path: file, contentType: "audio/mp4" }));
  const requests: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/api/share")) requests.push(request.url());
  });
  await page.addInitScript(ios => {
    const calls: string[] = [];
    const methods = ["files", "pending", "request", "ack", "drop"].map(name => ({ name, rtype: "promise" }));
    const listener = { name: "addListener", rtype: "callback" };
    Object.assign(window, {
      ...(ios ? { webkit: { messageHandlers: { bridge: {} } } } : { androidBridge: {} }),
      shareCalls: calls,
      Capacitor: {
        PluginHeaders: [{ name: "ShareImport", methods: [...methods, listener] }, { name: "App", methods: [listener] }],
        nativeCallback: () => "listener",
        nativePromise: async (plugin: string, method: string, args: { url?: string; id?: string }) => {
          if (plugin !== "ShareImport") return;
          switch (method) {
            case "files": return { root: "/imports/", names: [] };
            case "pending": return { items: [{ id: "job", text: "网易云音乐分享 https://163cn.tv/test" }] };
            case "request":
              calls.push(args.url!);
              if (args.url === "https://163cn.tv/test") return { redirect: "https://y.music.163.com/m/song?id=123" };
              if (args.url === "https://y.music.163.com/m/song?id=123") {
                return { html: 'window.REDUX_STATE={"Song":{"id":123,"name":"雨夜","ar":[{"name":"听屿"}]}};' };
              }
              if (args.url === "https://music.163.com/song/media/outer/url?id=123.mp3") {
                return { redirect: "http://m1.music.126.net/song.mp3" };
              }
              if (args.url === "https://m1.music.126.net/song.mp3") return { file: "shared.m4a", bytes: 21112 };
              throw new Error("Unexpected URL");
            case "ack": calls.push("ack " + args.id);
          }
        },
      },
    });
  }, testInfo.project.name === "iphone");
  await page.goto("/");
  await expect(page.getByTestId("track-title")).toHaveText("雨夜");
  await expect(page.getByText("网易云音乐", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "shareCalls"))).toEqual([
    "https://163cn.tv/test", "https://y.music.163.com/m/song?id=123",
    "https://music.163.com/song/media/outer/url?id=123.mp3", "https://m1.music.126.net/song.mp3", "ack job",
  ]);
  expect(requests).toEqual([]);
});
