import { expect, test, type Page } from "@playwright/test";

type BleInitOptions = {
  supported?: boolean;
  deviceName?: string;
  reject?: "cancel" | "security" | null;
  connectFail?: boolean;
};

type MediaInitOptions = {
  selectReject?: "denied" | null;
};

async function installBleMock(page: Page, options: BleInitOptions = {}) {
  await page.addInitScript((opts: BleInitOptions) => {
    const w = window as unknown as Record<string, any>;
    const state = {
      requestCount: 0,
      connectCount: 0,
      disconnectCount: 0,
      reject: opts.reject ?? null,
      connectFail: opts.connectFail ?? false,
      deviceName: opts.deviceName ?? "Mock Pixel Buds",
    };

    const makeDevice = (name: string) => {
      const device = new EventTarget() as any;
      const gatt = new EventTarget() as any;
      device.id = "mock-ble-device-1";
      device.name = name;
      device.gatt = gatt;
      gatt.connected = false;
      gatt.connect = async () => {
        state.connectCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (state.connectFail) throw new Error("GATT connect failed");
        gatt.connected = true;
        device.gatt.connected = true;
        return gatt;
      };
      gatt.disconnect = () => {
        state.disconnectCount += 1;
        gatt.connected = false;
        device.gatt.connected = false;
        device.dispatchEvent(new Event("gattserverdisconnected"));
      };
      return device;
    };

    let device = makeDevice(state.deviceName);
    w.__bleMock = {
      state,
      getDevice: () => device,
      emitUnexpectedDisconnect: () =>
        device.dispatchEvent(new Event("gattserverdisconnected")),
      setConnectFail: (value: boolean) => {
        state.connectFail = value;
      },
    };

    if (opts.supported === false) {
      Object.defineProperty(Navigator.prototype, "bluetooth", {
        configurable: true,
        get: () => undefined,
      });
      return;
    }

    Object.defineProperty(navigator, "bluetooth", {
      configurable: true,
      value: {
        requestDevice: async () => {
          state.requestCount += 1;
          if (state.reject === "cancel") {
            throw new DOMException("User cancelled the requestDevice chooser", "NotFoundError");
          }
          if (state.reject === "security") {
            throw new DOMException("Bluetooth permission denied", "SecurityError");
          }
          device = makeDevice(state.deviceName);
          return device;
        },
        getAvailability: async () => true,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
  }, options);
}

async function installMediaMock(page: Page, options: MediaInitOptions = {}) {
  await page.addInitScript((opts: MediaInitOptions) => {
    const w = window as unknown as Record<string, any>;
    const target = new EventTarget();
    const makeDevices = () => [
      { deviceId: "speaker-a", kind: "audiooutput", label: "Mock Speaker A", groupId: "group-a" },
      { deviceId: "speaker-a", kind: "audiooutput", label: "Mock Speaker A", groupId: "group-a" },
      { deviceId: "speaker-b", kind: "audiooutput", label: "Mock Headphones B", groupId: "group-b" },
      { deviceId: "video-1", kind: "videoinput", label: "Mock Camera", groupId: "group-c" },
    ];

    const state = {
      devices: makeDevices(),
      enumerateCount: 0,
      selectCount: 0,
      selectReject: opts.selectReject ?? null,
      sinkCalls: [] as Array<{ id: string | null; element: string }>,
    };

    w.__mediaMock = {
      state,
      setDevices: (devices: any[]) => {
        state.devices = devices;
      },
      emitDeviceChange: () => target.dispatchEvent(new Event("devicechange")),
      sinkCalls: () => state.sinkCalls.slice(),
    };

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: target,
    });
    target.enumerateDevices = async () => {
      state.enumerateCount += 1;
      return state.devices.map((device) => ({ ...device }));
    };
    target.selectAudioOutput = async () => {
      state.selectCount += 1;
      if (state.selectReject === "denied") {
        throw new DOMException("Permission denied", "NotAllowedError");
      }
      const selected = {
        deviceId: "picker-output",
        kind: "audiooutput",
        label: "Picker Selected Speaker",
        groupId: "picker-group",
      };
      state.devices = [
        ...state.devices.filter((d) => d.deviceId !== selected.deviceId),
        selected,
      ];
      return selected;
    };
    target.addEventListener("devicechange", () => undefined);
    target.removeEventListener = () => undefined;

    if (HTMLMediaElement.prototype.setSinkId) {
      Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
        configurable: true,
        value: async function setSinkId(this: HTMLMediaElement, sinkId: string) {
          state.sinkCalls.push({ id: sinkId, element: this.tagName });
          (this as any).__mockSinkId = sinkId;
        },
      });
    }
  }, options);
}

async function openOutputPanel(page: Page) {
  await page.goto("/");
  const entry = page
    .locator(".ty-secondary-btn")
    .filter({ hasText: /音频输出|蓝牙/ })
    .first();
  await expect(entry).toBeVisible();
  await entry.click();

  const sheet = page.locator('[data-testid="bottom-sheet"]').filter({
    hasText: "音频输出",
  }).last();
  await expect(sheet).toBeVisible();
  return sheet;
}

async function closeOutputPanel(page: Page, sheet: ReturnType<typeof page.locator>) {
  const close = sheet.locator('button[aria-label="关闭"], button[aria-label*="关闭"]').first();
  if (await close.count()) {
    await close.click();
  } else {
    await page.keyboard.press("Escape");
  }
  await expect(sheet).toBeHidden();
}

test.describe("Bluetooth discovery and connection", () => {
  test("discovers, connects, persists, and handles active and unexpected disconnect with retry", async ({ page }) => {
    await installBleMock(page, { deviceName: "Mock Pixel Buds" });
    const sheet = await openOutputPanel(page);

    await sheet.locator(".ty-ble-connect").click();
    await expect(sheet.locator(".ty-ble-state.is-connected")).toBeVisible();
    await expect(sheet.locator(".ty-ble-name")).toHaveText("Mock Pixel Buds");
    await expect(sheet.locator(".ty-ble-tag", { hasText: /已连接/ })).toBeVisible();

    const mock = await page.evaluate(() => (window as any).__bleMock.state);
    expect(mock.requestCount).toBe(1);
    expect(mock.connectCount).toBe(1);

    await closeOutputPanel(page, sheet);
    const reopened = await openOutputPanel(page);
    await expect(reopened.locator(".ty-ble-state.is-connected")).toBeVisible();
    await expect(reopened.locator(".ty-ble-name")).toHaveText("Mock Pixel Buds");

    await reopened.locator(".ty-ble-actions .ty-ble-retry", { hasText: /断开/ }).click();
    await expect(reopened.locator(".ty-ble-state.is-disconnected")).toBeVisible();
    await expect(reopened.locator(".ty-ble-name")).toHaveText("Mock Pixel Buds");

    await reopened.locator(".ty-ble-actions .ty-ble-retry", { hasText: /重试/ }).click();
    await expect(reopened.locator(".ty-ble-state.is-connected")).toBeVisible();

    await page.evaluate(() => (window as any).__bleMock.emitUnexpectedDisconnect());
    await expect(reopened.locator(".ty-ble-state.is-disconnected")).toBeVisible();

    await reopened.locator(".ty-ble-actions .ty-ble-retry", { hasText: /重试/ }).click();
    await expect(reopened.locator(".ty-ble-state.is-connected")).toBeVisible();

    const finalState = await page.evaluate(() => (window as any).__bleMock.state);
    expect(finalState.connectCount).toBeGreaterThanOrEqual(3);
  });

  test("shows cancellation and permission rejection without a connected state", async ({ page }) => {
    await installBleMock(page, { reject: "cancel" });
    const sheet = await openOutputPanel(page);

    await sheet.locator(".ty-ble-connect").click();
    await expect(sheet.locator(".ty-ble-message")).toBeVisible();
    await expect(sheet.locator(".ty-ble-state.is-connected")).toHaveCount(0);

    await installBleMock?.(page, { reject: "security" });
  });

  test("reports unsupported Web Bluetooth with system Bluetooth guidance", async ({ page }) => {
    await installBleMock(page, { supported: false });
    const sheet = await openOutputPanel(page);

    await expect(sheet.locator(".ty-ble-help")).toContainText(/系统设置|蓝牙/);
    await sheet.locator(".ty-ble-connect").click();
    await expect(sheet.locator(".ty-ble-state.is-connected")).toHaveCount(0);
  });
});

test.describe("Audio output devices", () => {
  test("deduplicates enumerated devices and keeps system default as empty id", async ({ page }) => {
    await installMediaMock(page);
    const sheet = await openOutputPanel(page);

    const rows = sheet.locator(".ty-output-rows .ty-speed-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(1)).toContainText("Mock Speaker A");
    await expect(rows.nth(2)).toContainText("Mock Headphones B");
    await expect(sheet.locator(".ty-output-rows .ty-speed-row.is-active")).toHaveCount(1);
    await expect(sheet.locator(".ty-output-rows .ty-speed-row.is-active")).toContainText(/系统默认/);

    await rows.nth(1).click();
    await expect(rows.nth(1)).toHaveClass(/is-active/);
    const calls = await page.evaluate(() => (window as any).__mediaMock.sinkCalls());
    expect(calls).toEqual(expect.arrayContaining([expect.objectContaining({ id: "speaker-a" })]));

    await sheet.locator(".ty-output-rows .ty-speed-row", { hasText: /系统默认/ }).click();
    const defaultCalls = await page.evaluate(() => (window as any).__mediaMock.sinkCalls());
    expect(defaultCalls).toEqual(expect.arrayContaining([expect.objectContaining({ id: "" })]));
  });

  test("handles picker authorization and rejection without selecting a device", async ({ page }) => {
    await installMediaMock(page);
    const sheet = await openOutputPanel(page);

    await sheet.locator(".ty-output-pick").click();
    await expect(sheet.locator(".ty-speed-row.is-active", { hasText: "Picker Selected Speaker" })).toBeVisible();

    await installMediaMock?.(page, { selectReject: "denied" });
  });

  test("refreshes when media device changes", async ({ page }) => {
    await installMediaMock(page);
    const sheet = await openOutputPanel(page);
    await expect(sheet.locator(".ty-speed-row", { hasText: "Mock Headphones B" })).toBeVisible();

    await page.evaluate(() => {
      (window as any).__mediaMock.setDevices([
        { deviceId: "new-speaker", kind: "audiooutput", label: "New Speaker", groupId: "new" },
      ]);
      (window as any).__mediaMock.emitDeviceChange();
    });

    await expect(sheet.locator(".ty-speed-row", { hasText: "New Speaker" })).toBeVisible();
    await expect(sheet.locator(".ty-speed-row", { hasText: "Mock Headphones B" })).toHaveCount(0);
  });
});
