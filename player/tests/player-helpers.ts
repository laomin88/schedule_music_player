import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";

/**
 * Shared helpers for the Web media-import regressions. Native tests reuse the
 * layout assertion; their gestures use tap instead of click.
 */

export interface RemovedApiCalls {
  requests: string[];
}

/**
 * Record and abort any request to the netdisk services that were removed from
 * the player UI. A hit fails the test instead of being mocked as successful,
 * proving the interface no longer depends on them.
 */
export async function installRemovedApiGuard(
  context: BrowserContext,
): Promise<RemovedApiCalls> {
  const calls: RemovedApiCalls = { requests: [] };

  const guard = async (route: Route) => {
    calls.requests.push(route.request().url());
    await route.abort("failed");
  };

  await context.route("**/api/baidu/**", guard);
  await context.route("**/api/bdpan/**", guard);
  await context.route("http://127.0.0.1:8787/**", guard);
  await context.route("http://localhost:8787/**", guard);
  return calls;
}

export async function switchDevice(page: Page, device: "iphone" | "pixel-10") {
  if (device === "iphone") return;
  await page.getByTestId("device-picker").click();
  await page.getByTestId("device-option-pixel-10").click();
  await expect(page.getByTestId("phone-frame")).toHaveAttribute("data-device", "pixel-10");
}

/** Open the media library sheet and return its dialog locator. */
export async function openLibrary(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "打开媒体库" }).click();
  const library = page.getByRole("dialog", { name: "媒体库" });
  await expect(library).toBeVisible();
  return library;
}

/** Close the current sheet and wait until it actually unmounts. */
export async function dismissSheets(page: Page) {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("bottom-sheet")).toHaveCount(0, { timeout: 5_000 });
}

export async function ensurePlaying(page: Page) {
  const video = page.locator("video.ty-shared-media");
  await expect
    .poll(() => video.evaluate((el) => el.readyState), { timeout: 15_000 })
    .toBeGreaterThanOrEqual(1);
  if (await video.evaluate((el) => el.paused)) {
    await page.getByTestId("play-toggle").click();
  }
  await expect.poll(() => video.evaluate((el) => !el.paused), { timeout: 10_000 }).toBe(true);
}

/** Drag the waveform slider to ratio (0–1); callers assert the resulting time. */
export async function seekProgress(page: Page, ratio: number) {
  const slider = page.getByRole("slider", { name: "播放进度" });
  await expect(slider).toBeVisible();
  const box = await slider.boundingBox();
  if (!box) throw new Error("进度条没有可用的 bounding box");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 6, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * ratio, y, { steps: 8 });
  await page.mouse.up();
}

/** Two items share a row and an equal width. */
export async function expectEvenColumns(items: Locator) {
  await expect(items).toHaveCount(2);
  // Measure both boxes in one frame so the sheet's opening animation cannot
  // shift one measurement relative to the other.
  const [first, second] = await items.evaluateAll((nodes) =>
    nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width };
    }),
  );
  expect(Math.abs(first.y - second.y)).toBeLessThan(1.5);
  expect(Math.abs(first.width - second.width)).toBeLessThan(1.5);
  expect(second.x).toBeGreaterThanOrEqual(first.x + first.width);
}

/**
 * Read the persisted sync-folder copies straight from IndexedDB. The upgrade
 * handler mirrors the app so a probe can never create a store-less database.
 * Any open or read failure rejects instead of looking like an empty store, so
 * a storage error can never be mistaken for "copies were removed".
 */
async function readSyncStore(
  page: Page,
): Promise<{ count: number; savedAt: number }> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("tingyu-sync-folder", 1);
      request.onupgradeneeded = () => {
        const upgraded = request.result;
        if (!upgraded.objectStoreNames.contains("files")) {
          upgraded.createObjectStore("files", { keyPath: "path" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("同步文件夹数据库打开失败"));
      request.onblocked = () => reject(new Error("同步文件夹数据库被阻塞"));
    });
    try {
      const records = await new Promise<Array<{ savedAt?: number }>>((resolve, reject) => {
        const tx = db.transaction("files", "readonly");
        const request = tx.objectStore("files").getAll();
        let value: Array<{ savedAt?: number }> | null = null;
        request.onsuccess = () => {
          value = Array.isArray(request.result)
            ? (request.result as Array<{ savedAt?: number }>)
            : null;
        };
        request.onerror = () => {
          value = null;
        };
        tx.oncomplete = () => {
          if (value === null) reject(new Error("同步文件夹读取失败"));
          else resolve(value);
        };
        tx.onerror = () =>
          reject(new Error("同步文件夹读取失败", { cause: tx.error }));
        tx.onabort = () =>
          reject(new Error("同步文件夹读取已中止", { cause: tx.error }));
      });
      return {
        count: records.length,
        savedAt: records.reduce((max, record) => Math.max(max, record.savedAt ?? 0), 0),
      };
    } finally {
      db.close();
    }
  });
}

/** Latest persisted copy write time, used as a "copies were saved" signal. */
export async function readSyncSavedAt(page: Page): Promise<number> {
  return (await readSyncStore(page)).savedAt;
}

/** Number of persisted copies, used to await async removals without sleeps. */
export async function readSyncRecordCount(page: Page): Promise<number> {
  return (await readSyncStore(page)).count;
}
