import { expect, test, type Page } from "@playwright/test";

type BleMode = "connect" | "cancel" | "deny";
type SelectMode = "grant" | "deny" | "cancel";
type OutputSpec = { deviceId: string; kind: "audiooutput"; label: string; groupId: string };
type MockCalls = { requestDevice: number; acceptAllDevices: boolean[]; gattConnect: number; setSinkId: string[]; selectAudioOutput: number; pause: number };
interface MockController {
  bleMode: BleMode; failNextConnect: boolean; selectMode: SelectMode; selectDeviceId: string; failSinkId: string | null;
  outputs: OutputSpec[]; calls: MockCalls; dropBle: () => boolean; removeOutput: (id: string) => void;
}
declare global { interface Window { __btMock: MockController } }

/** 仅在浏览器内模拟 Web Bluetooth GATT 与音频输出，不接触真实硬件。 */
function installMocks(options: { bluetooth?: boolean }) {
  let lastDevice: MockDevice | null = null;
  let mediaDevices: EventTarget & { enumerateDevices: () => Promise<MediaDeviceInfo[]>; selectAudioOutput: () => Promise<MediaDeviceInfo> };
  const calls: MockCalls = { requestDevice: 0, acceptAllDevices: [], gattConnect: 0, setSinkId: [], selectAudioOutput: 0, pause: 0 };
  const ctl: MockController = {
    bleMode: "connect", failNextConnect: false, selectMode: "grant", selectDeviceId: "spk-b", failSinkId: null,
    calls,
    outputs: [
      { deviceId: "default", kind: "audiooutput", label: "系统默认", groupId: "g" },
      { deviceId: "spk-a", kind: "audiooutput", label: "客厅音箱", groupId: "g" },
      { deviceId: "spk-a", kind: "audiooutput", label: "客厅音箱", groupId: "g" },
      { deviceId: "spk-b", kind: "audiooutput", label: "蓝牙耳机", groupId: "g" },
    ],
    dropBle() {
      if (!lastDevice) return false;
      lastDevice.gatt.connected = false;
      lastDevice.dispatchEvent(new Event("gattserverdisconnected"));
      return true;
    },
    removeOutput(id) {
      ctl.outputs = ctl.outputs.filter((device) => device.deviceId !== id);
      mediaDevices.dispatchEvent(new Event("devicechange"));
    },
  };
  class MockGatt {
    connected = false;
    device: EventTarget;
    constructor(device: EventTarget) { this.device = device; }
    async connect() {
      calls.gattConnect += 1;
      if (ctl.failNextConnect) {
        ctl.failNextConnect = false;
        throw new DOMException("mock connect failure", "NetworkError");
      }
      this.connected = true;
      return this;
    }
    disconnect() {
      this.connected = false;
      this.device.dispatchEvent(new Event("gattserverdisconnected"));
    }
  }
  class MockDevice extends EventTarget {
    id = `mock-${Math.random().toString(36).slice(2)}`;
    name: string;
    gatt: MockGatt;
    constructor(name: string) { super(); this.name = name; this.gatt = new MockGatt(this); }
  }
  Object.defineProperty(navigator, "bluetooth", {
    configurable: true,
    value: options.bluetooth === false ? undefined : {
      async requestDevice(requestOptions: { acceptAllDevices?: boolean }) {
        calls.requestDevice += 1;
        calls.acceptAllDevices.push(requestOptions.acceptAllDevices === true);
        if (ctl.bleMode === "cancel") throw new DOMException("mock cancel", "NotFoundError");
        if (ctl.bleMode === "deny") throw new DOMException("mock deny", "SecurityError");
        lastDevice = new MockDevice("演示蓝牙音箱");
        return lastDevice;
      },
    },
  });
  mediaDevices = Object.assign(new EventTarget(), {
    enumerateDevices: async () => ctl.outputs.map((device) => ({ ...device, toJSON: () => device }) as unknown as MediaDeviceInfo),
    selectAudioOutput: async () => {
      calls.selectAudioOutput += 1;
      if (ctl.selectMode === "deny") throw new DOMException("mock denied", "NotAllowedError");
      if (ctl.selectMode === "cancel") throw new DOMException("mock abort", "AbortError");
      const device = ctl.outputs.find((item) => item.deviceId === ctl.selectDeviceId);
      if (!device) throw new DOMException("mock missing", "NotFoundError");
      return { ...device, toJSON: () => device } as unknown as MediaDeviceInfo;
    },
  });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices });
  const sinks = new WeakMap<HTMLMediaElement, string>();
  Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
    configurable: true,
    value: async function (this: HTMLMediaElement, sinkId: string) {
      calls.setSinkId.push(sinkId);
      await Promise.resolve();
      if (ctl.failSinkId !== null && ctl.failSinkId === sinkId) throw new DOMException("mock sink failure", "NotSupportedError");
      sinks.set(this, sinkId);
    },
  });
  Object.defineProperty(HTMLMediaElement.prototype, "sinkId", {
    configurable: true,
    get(this: HTMLMediaElement) { return sinks.get(this) ?? ""; },
  });
  // 记录应用在设备掉线时的暂停动作，用于验证不会自动恢复外放。
  const nativePause = HTMLMediaElement.prototype.pause;
  Object.defineProperty(HTMLMediaElement.prototype, "pause", {
    configurable: true,
    value: function (this: HTMLMediaElement) {
      calls.pause += 1;
      return nativePause.call(this);
    },
  });
  window.__btMock = ctl;
}

const outputButton = (page: Page) => page.locator('button[aria-label="音频输出与蓝牙设备"]');
const sheet = (page: Page) => page.getByTestId("bottom-sheet");
const activeOutput = (page: Page) => page.locator(".ty-output-rows .ty-speed-row.is-active");
const sinkId = (page: Page) => page.evaluate(() => (document.querySelector("video") as (HTMLVideoElement & { sinkId?: string }) | null)?.sinkId ?? "");

async function launch(page: Page, bluetooth = true) {
  await page.addInitScript(installMocks, { bluetooth });
  await page.goto("/");
  await expect(outputButton(page)).toBeVisible();
}
async function openOutputSheet(page: Page) {
  await outputButton(page).click();
  await expect(sheet(page)).toBeVisible();
}
async function closeOutputSheet(page: Page) {
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toBeHidden();
}
const playbackTime = (page: Page) => page.evaluate(() => {
  const video = document.querySelector("video");
  return video ? video.currentTime : Number.NaN;
});

/**
 * 播放进度不依赖首帧具体秒数：始终给媒体元素装上合成播放头并派发
 * timeupdate，让进度仍可被应用读取和渲染（不依赖真实解码或 seek）。
 */
async function setPlaybackPosition(page: Page, seconds: number) {
  await page.evaluate((target) => {
    const video = document.querySelector("video") as HTMLVideoElement | null;
    if (!video) throw new Error("media element missing");
    if (!Object.prototype.hasOwnProperty.call(video, "currentTime")) {
      let value = video.readyState >= 1 && Number.isFinite(video.currentTime) ? video.currentTime : 0;
      Object.defineProperty(video, "currentTime", {
        configurable: true,
        get: () => value,
        set: (next: number) => {
          value = next;
          video.dispatchEvent(new Event("timeupdate"));
        },
      });
    }
    video.currentTime = target;
  }, seconds);
  await expect.poll(async () => Math.abs((await playbackTime(page)) - seconds) < 0.01, { timeout: 5_000 }).toBe(true);
}

test("BLE 生命周期：失败重试、重开保留、掉线重连、主动断开与选择拒绝", async ({ page }) => {
  await launch(page);
  await openOutputSheet(page);
  await page.evaluate(() => { window.__btMock.failNextConnect = true; });
  await page.locator(".ty-ble-connect").click();
  await expect(page.locator(".ty-ble-message")).toContainText("连接失败");
  await page.locator(".ty-ble-retry").click();
  await expect(page.locator(".ty-ble-state.is-connected")).toContainText("演示蓝牙音箱");
  await closeOutputSheet(page);
  await openOutputSheet(page);
  await expect(page.locator(".ty-ble-state.is-connected")).toContainText("演示蓝牙音箱");
  await expect(activeOutput(page)).toContainText("系统默认");
  expect(await sinkId(page)).toBe("");
  await page.evaluate(() => window.__btMock.dropBle());
  await expect(page.locator(".ty-ble-state.is-disconnected")).toContainText("演示蓝牙音箱");
  await page.locator(".ty-ble-retry").click();
  await expect(page.locator(".ty-ble-state.is-connected")).toContainText("演示蓝牙音箱");
  await page.locator(".ty-ble-retry").click();
  await expect(page.locator(".ty-ble-state.is-disconnected")).toContainText("演示蓝牙音箱");
  await page.evaluate(() => { window.__btMock.bleMode = "cancel"; });
  await page.locator(".ty-ble-connect").click();
  await expect(page.locator(".ty-ble-message")).toContainText("已取消选择");
  await page.evaluate(() => { window.__btMock.bleMode = "deny"; });
  await page.locator(".ty-ble-connect").click();
  await expect(page.locator(".ty-ble-message")).toContainText(/安全上下文|权限/);
  const calls = await page.evaluate(() => window.__btMock.calls);
  expect(calls.requestDevice).toBe(3);
  expect(calls.acceptAllDevices).toEqual([true, true, true]);
  expect(calls.gattConnect).toBe(3);
  expect(calls.setSinkId).toEqual([]);
  expect(calls.selectAudioOutput).toBe(0);
});

test("无 Web Bluetooth 时引导到系统蓝牙配对", async ({ page }) => {
  await launch(page, false);
  await openOutputSheet(page);
  await expect(page.locator(".ty-ble-help")).toContainText("系统蓝牙设置中配对设备");
  await expect(page.locator(".ty-ble-connect")).toHaveCount(0);
  await expect(page.locator(".ty-ble-retry")).toHaveCount(0);
});

test("首帧暂停、输出枚举去重、选择器授权且切换保留进度与模式", async ({ page }) => {
  await launch(page);
  await expect.poll(() => page.evaluate(() => Boolean(document.querySelector("video")?.paused)), { timeout: 10_000 }).toBe(true);
  await expect(page.getByTestId("play-toggle")).toHaveAttribute("aria-label", "播放");
  await openOutputSheet(page);
  const rows = page.locator(".ty-output-rows .ty-speed-row");
  await expect(rows).toHaveCount(3);
  await expect(activeOutput(page)).toContainText("系统默认");
  await expect(rows.filter({ hasText: "客厅音箱" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "蓝牙耳机" })).toHaveCount(1);
  await closeOutputSheet(page);
  const modeButton = page.locator('button[aria-label*="点击切换播放模式"]');
  const modeBefore = (await modeButton.getAttribute("aria-label")) ?? "";
  await modeButton.click();
  await expect(modeButton).not.toHaveAttribute("aria-label", modeBefore);
  const modeAfter = (await modeButton.getAttribute("aria-label")) ?? "";
  expect(modeAfter).not.toBe(modeBefore);
  await setPlaybackPosition(page, 41.5);
  await expect(page.locator(".ty-time-current")).toHaveText("00:41");
  await openOutputSheet(page);
  await page.evaluate(() => { window.__btMock.selectMode = "grant"; window.__btMock.selectDeviceId = "spk-b"; });
  await page.locator(".ty-output-pick").click();
  await expect(activeOutput(page)).toContainText("蓝牙耳机");
  expect(await sinkId(page)).toBe("spk-b");
  await closeOutputSheet(page);
  await expect(modeButton).toHaveAttribute("aria-label", modeAfter);
  await expect.poll(async () => Math.abs((await playbackTime(page)) - 41.5), { timeout: 5_000 }).toBeLessThan(1);
  await expect(page.locator(".ty-time-current")).toHaveText("00:41");
});

test("延时补刷新不吞掉新的切换错误，主动刷新才清除", async ({ page }) => {
  await launch(page);
  await openOutputSheet(page);
  // 选择器返回列表中尚不存在的新设备，才会安排 600ms 补刷新。
  await page.evaluate(() => {
    window.__btMock.outputs.push({ deviceId: "spk-new", kind: "audiooutput", label: "新蓝牙音箱", groupId: "g" });
    window.__btMock.selectMode = "grant";
    window.__btMock.selectDeviceId = "spk-new";
  });
  await page.locator(".ty-output-pick").click();
  await expect(activeOutput(page)).toContainText("新蓝牙音箱");
  // 补刷新前快速切换失败，错误提示必须保留到延时刷新之后。
  await page.evaluate(() => { window.__btMock.failSinkId = "spk-a"; });
  await page.locator(".ty-output-rows .ty-speed-row", { hasText: "客厅音箱" }).click();
  await expect(page.locator(".ty-sheet-note")).toContainText("切换失败");
  await page.waitForTimeout(1_000);
  await expect(page.locator(".ty-sheet-note")).toContainText("切换失败");
  await expect(activeOutput(page)).toContainText("新蓝牙音箱");
  // 主动刷新成功后清除旧的操作错误。
  await page.locator('button[aria-label="刷新音频输出设备"]').click();
  await expect(page.locator(".ty-sheet-note")).toHaveCount(0);
  await expect(activeOutput(page)).toContainText("新蓝牙音箱");
});

test("选择器拒绝与切换失败不误勾选，设备消失不自动外放", async ({ page }) => {
  await launch(page);
  await openOutputSheet(page);
  await page.evaluate(() => { window.__btMock.selectMode = "grant"; window.__btMock.selectDeviceId = "spk-b"; });
  await page.locator(".ty-output-pick").click();
  await expect(activeOutput(page)).toContainText("蓝牙耳机");
  expect(await sinkId(page)).toBe("spk-b");
  await page.evaluate(() => { window.__btMock.failSinkId = "spk-a"; });
  await page.locator(".ty-output-rows .ty-speed-row", { hasText: "客厅音箱" }).click();
  await expect(page.locator(".ty-sheet-note")).toContainText("切换失败");
  await expect(activeOutput(page)).toContainText("蓝牙耳机");
  expect(await sinkId(page)).toBe("spk-b");

  // failSinkId 不再命中默认空串：实际点击“系统默认输出”应成功切回默认。
  await page.locator(".ty-output-rows .ty-speed-row", { hasText: "系统默认输出" }).click();
  await expect(activeOutput(page)).toContainText("系统默认输出");
  expect(await sinkId(page)).toBe("");
  expect(await page.evaluate(() => window.__btMock.calls.setSinkId)).toContain("");

  // 重新选中蓝牙耳机，再验证选择器拒绝不会改动当前勾选。
  await page.evaluate(() => { window.__btMock.selectMode = "grant"; window.__btMock.selectDeviceId = "spk-b"; });
  await page.locator(".ty-output-pick").click();
  await expect(activeOutput(page)).toContainText("蓝牙耳机");
  expect(await sinkId(page)).toBe("spk-b");
  await page.evaluate(() => { window.__btMock.selectMode = "deny"; });
  await page.locator(".ty-output-pick").click();
  await expect(page.locator(".ty-sheet-note")).toContainText("未授权选择输出设备");
  await expect(activeOutput(page)).toContainText("蓝牙耳机");
  expect(await sinkId(page)).toBe("spk-b");

  const rows = page.locator(".ty-output-rows .ty-speed-row");
  const beforeFirstRemoval = await page.evaluate(() => ({ pauses: window.__btMock.calls.pause, sinks: window.__btMock.calls.setSinkId.length }));

  // 先移除未选中的 spk-a：不应暂停，也不应改动当前输出。
  await page.evaluate(() => window.__btMock.removeOutput("spk-a"));
  await expect(rows.filter({ hasText: "客厅音箱" })).toHaveCount(0);
  await expect(activeOutput(page)).toContainText("蓝牙耳机");
  expect(await sinkId(page)).toBe("spk-b");
  const afterFirstRemoval = await page.evaluate(() => ({ pauses: window.__btMock.calls.pause, sinks: window.__btMock.calls.setSinkId.length }));
  expect(afterFirstRemoval.pauses).toBe(beforeFirstRemoval.pauses);
  expect(afterFirstRemoval.sinks).toBe(beforeFirstRemoval.sinks);

  // 再移除最后一项 spk-b：应用暂停，但保留原非默认选择，绝不自动切回外放。
  await page.evaluate(() => window.__btMock.removeOutput("spk-b"));
  await expect(page.locator(".ty-sheet-note")).toContainText("所选输出设备已断开", { timeout: 8_000 });
  await expect(page.locator(".ty-sheet-note")).toContainText("已暂停播放");
  await expect(rows.filter({ hasText: "蓝牙耳机" })).toHaveCount(0);
  await expect(activeOutput(page)).toHaveCount(0);
  expect(await sinkId(page)).toBe("spk-b");
  const afterLastRemoval = await page.evaluate(() => ({ pauses: window.__btMock.calls.pause, sinks: window.__btMock.calls.setSinkId.length }));
  expect(afterLastRemoval.pauses).toBeGreaterThan(afterFirstRemoval.pauses);
  expect(afterLastRemoval.sinks).toBe(afterFirstRemoval.sinks);
});

test("communications 作为独立输出可选，主动刷新后仍保持", async ({ page }) => {
  await launch(page);
  await openOutputSheet(page);
  await page.evaluate(() => {
    window.__btMock.outputs.push({ deviceId: "communications", kind: "audiooutput", label: "通讯默认", groupId: "g" });
    window.__btMock.selectMode = "grant";
    window.__btMock.selectDeviceId = "communications";
  });
  await page.locator('button[aria-label="刷新音频输出设备"]').click();
  await page.locator(".ty-output-pick").click();
  await expect(activeOutput(page)).toContainText("通讯默认");
  await expect(activeOutput(page)).toHaveAttribute("aria-pressed", "true");
  expect(await sinkId(page)).toBe("communications");
  await page.locator('button[aria-label="刷新音频输出设备"]').click();
  await expect(activeOutput(page)).toHaveAttribute("aria-pressed", "true");
  await expect(activeOutput(page)).toContainText("通讯默认");
  expect(await sinkId(page)).toBe("communications");
});
