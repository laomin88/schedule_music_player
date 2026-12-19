import { expect, test, type Page } from "@playwright/test";
import { mediaFile } from "./media-fixture";

const note = "https://www.xiaohongshu.com/explore/abcdef0123456789abcdef01";
const title = "听力练习";
const audio = "https://cdn.xhscdn.com/lesson.m4a";
const library = (page: Page) => page.getByRole("button", { name: "打开媒体库" }).click();

async function submit(page: Page, text: string) {
  await library(page);
  await page.getByRole("button", { name: /分享与链接/ }).first().click();
  const input = page.getByLabel("分享文案或音视频直链");
  await input.click();
  await input.fill(text);
  await page.getByRole("button", { name: "下载并播放" }).click();
}

test("小红书分享文案可重试，下载去重，刷新后可离线播放和移除", async ({ page, context }) => {
  let attempts = 0;
  let downloads = 0;
  await page.route("**/api/share", async route => {
    const { url, media } = route.request().postDataJSON();
    if (url === "https://xhslink.com/o/Test") return route.fulfill({ json: { redirect: note } });
    if (!media) {
      expect(url).toBe(note);
      return route.fulfill({
        contentType: "text/plain",
        body: ++attempts === 1 ? "请先登录" :
          '<meta property="og:title" content="' + title + '"><meta property="og:audio" content="' + audio + '">',
      });
    }
    expect(url).toBe(audio);
    downloads++;
    return route.fulfill({
      contentType: "application/octet-stream",
      headers: { "X-Media-Type": "audio/mp4" },
      path: mediaFile("audio.m4a"),
    });
  });

  await page.goto("/");
  await submit(page, "听听这首歌 https://xhslink.com/o/Test 存好口令，直达【小红书】");
  await expect(page.getByRole("alert")).toContainText("登录");
  expect(downloads).toBe(0);
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.locator("h1")).toHaveText(title);
  await submit(page, note);
  await expect(page.getByText("已在媒体库中")).toBeVisible();
  expect(downloads).toBe(1);
  await page.reload();
  await library(page);
  const row = page.locator(".ty-track-main").filter({ hasText: title });
  await expect(row).toHaveCount(1);
  await context.setOffline(true);
  try {
    await row.click();
    await expect.poll(() => page.locator("video.ty-shared-media").evaluate((el: HTMLVideoElement) =>
      el.src.startsWith("blob:") && !el.paused && el.currentTime > 0)).toBe(true);
  } finally {
    await context.setOffline(false);
  }
  await library(page);
  await page.getByRole("button", { name: "移除 " + title }).click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await library(page);
  await expect(row).toHaveCount(0);
});

test("Pixel 上取消解析后不入库，可以重新编辑链接", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/share", async route => {
    await gate;
    await route.fulfill({ status: 502 });
  });
  await page.goto("/");
  await page.getByTestId("device-picker").click();
  await page.getByTestId("device-option-pixel-10").click();
  const request = page.waitForRequest("**/api/share");
  await submit(page, "打开抖音 https://v.douyin.com/Test/");
  await request;
  try {
    await page.getByRole("button", { name: "取消", exact: true }).click();
  } finally {
    release();
  }
  await expect(page.getByLabel("分享文案或音视频直链")).toBeEditable();
  await expect(page.getByRole("button", { name: "下载并播放" })).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("B站短链下载备用视频，离线重复导入长链时保留自定义标题", async ({ page, context }) => {
  const bvid = "BV1GJ411x7h7";
  const target = "https://m.bilibili.com/video/" + bvid;
  const video = "https://cn.bilivideo.com/song.mp4";
  const seen: string[] = [];
  let pageRequests = 0;
  await page.route("**/api/share", async route => {
    const { url, media } = route.request().postDataJSON();
    if (url === "https://b23.tv/Test") return route.fulfill({ json: { redirect: target } });
    if (!media) {
      pageRequests++;
      expect(url).toBe(target);
      return route.fulfill({
        contentType: "text/plain",
        body: "window.__INITIAL_STATE__=" + JSON.stringify({ video: {
          viewInfo: { bvid, title: "原始标题", owner: { name: "乐队" } },
          playUrlInfo: [{ url: video, backup_url: [video + "?backup"] }],
        } }),
      });
    }
    seen.push(url);
    if (url === video) return route.fulfill({ status: 502 });
    return route.fulfill({
      contentType: "application/octet-stream", headers: { "X-Media-Type": "video/mp4" }, path: mediaFile("concert.mp4"),
    });
  });
  await page.goto("/");
  await library(page);
  await page.getByRole("button", { name: /分享与链接/ }).first().click();
  const input = page.getByLabel("分享文案或音视频直链");
  await input.fill("https://example.org/recording.m4a");
  await expect(page.getByRole("button", { name: "添加并播放" })).toBeEnabled();
  await input.evaluate((el: HTMLInputElement) => {
    el.select();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "【音乐会】\nb23.tv/Test\r\n复制打开");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(input).toHaveValue("【音乐会】 b23.tv/Test 复制打开");
  await expect(page.getByText(/已识别B站/)).toBeVisible();
  await page.getByLabel("资源名称").fill("春日音乐会");
  await page.getByRole("button", { name: "下载并播放" }).click();
  await expect(page.locator("h1")).toHaveText("春日音乐会");
  await expect.poll(() => page.locator("video.ty-shared-media").evaluate((el: HTMLVideoElement) =>
    el.src.startsWith("blob:") && el.videoWidth > 0 && !el.paused)).toBe(true);
  await context.setOffline(true);
  try {
    await submit(page, target + "?p=1&from=share");
    await expect(page.getByText("已在媒体库中")).toBeVisible();
    expect(pageRequests).toBe(1);
  } finally {
    await context.setOffline(false);
  }
  expect(seen).toEqual([video, video + "?backup"]);
  await page.reload();
  await library(page);
  const row = page.locator(".ty-track-main").filter({ hasText: "春日音乐会" });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("B站");
  await expect(row).toContainText("乐队");
  await page.getByRole("button", { name: "移除 春日音乐会" }).click();
  await expect(row).toHaveCount(0);
});

test("歌单页不会作为音视频直链入库，改成单曲链接后可以下载", async ({ page }) => {
  await page.goto("/");
  await library(page);
  await page.getByRole("button", { name: /分享与链接/ }).first().click();
  const input = page.getByLabel("分享文案或音视频直链");
  await input.fill("https://music.163.com/#/playlist?id=123");
  await page.getByRole("button", { name: "添加并播放" }).click();
  await expect(page.getByRole("alert")).toContainText("单曲");
  await expect(page.locator("video.ty-shared-media")).not.toHaveAttribute("src");
  await input.fill("https://music.163.com/#/song?id=123");
  await expect(page.getByText(/已识别网易云音乐/)).toBeVisible();
  await expect(page.getByRole("button", { name: "下载并播放" })).toBeEnabled();
});

test("小宇宙单集不跟随跨平台下载跳转，重试后正常保存音频", async ({ page }) => {
  const podcast = "https://www.xiaoyuzhoufm.com/episode/abcdef0123456789abcdef01";
  const episode = "https://media.xyzcdn.net/episode.m4a";
  let tries = 0;
  await page.route("**/api/share", async route => {
    const { url, media } = route.request().postDataJSON();
    if (!media) return route.fulfill({
      contentType: "text/plain", body: '<meta property="og:title" content="周末电台"><meta property="og:audio" content="' + episode + '">',
    });
    expect(url).toBe(episode);
    if (!tries++) return route.fulfill({ json: { redirect: audio } });
    return route.fulfill({
      contentType: "application/octet-stream", headers: { "X-Media-Type": "audio/mp4" }, path: mediaFile("audio.m4a"),
    });
  });
  await page.goto("/");
  await submit(page, podcast);
  await expect(page.getByRole("alert")).toContainText("跳转");
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.locator("h1")).toHaveText("周末电台");
  expect(tries).toBe(2);
});
