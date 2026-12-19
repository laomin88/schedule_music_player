import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

// Synthetic, silent media for real playback and seeking. Vite serves it only
// during tests, outside public/ and all application packages.
let directory: string;
export function mediaFile(name: string) {
  if (!directory) {
    mkdirSync("test-results", { recursive: true });
    directory = mkdtempSync("test-results/media-");
    process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  }
  const path = join(directory, name);
  if (!existsSync(path)) {
    const video = name.endsWith(".mp4");
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono",
      ...(video ? ["-f", "lavfi", "-i", "color=c=lavender:s=128x72:r=2", "-c:v", "libx264"] : []),
      "-c:a", "aac", "-t", video ? "248" : "161", "-movflags", "+faststart", path,
    ]);
  }
  return path;
}

export const tideId = "nas-" + "b".repeat(64);
export const gardenId = "nas-" + "c".repeat(64);

// A populated library for tests that require stable track IDs across reloads.
export async function openCatalog(page: Page) {
  const catalog = [
    { id: "a".repeat(64), title: "晚风现场", video: true },
    { id: tideId.slice(4), title: "潮汐", video: false },
    { id: gardenId.slice(4), title: "林间来信", video: false },
  ];
  await page.addInitScript((rows) => Object.assign(window, { testCatalog: rows }), catalog);
  for (const track of catalog) {
    const file = mediaFile(track.video ? "video.mp4" : "audio.m4a");
    await page.route("**/app/tingyu/media/" + track.id, async (route) => {
      const url = new URL("/" + file, route.request().url()).href;
      await route.fulfill({ response: await route.fetch({ url }) });
    });
  }
  await page.goto("/tests/catalog.html");
}
