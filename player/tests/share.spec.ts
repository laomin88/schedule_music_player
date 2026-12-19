import { expect, test, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";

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
      path: fileURLToPath(new URL("../public/assets/player/tide.m4a", import.meta.url)),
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
