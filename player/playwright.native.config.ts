import { defineConfig, devices } from "@playwright/test";

// 独立 Capacitor 原生入口（dist-native）触屏回归，仅匹配 native.test.ts。
const PORT = 4186;

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/native.test.ts",
  timeout: 90_000,
  expect: { timeout: 10_000 },
  workers: 1,
  fullyParallel: false,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    actionTimeout: 15_000,
    navigationTimeout: 20_000,
    trace: "on-first-retry",
    // 点击本身即用户手势；仅静音避免外放，不再注入 autoplay 放行参数。
    launchOptions: { args: ["--mute-audio"] },
  },
  projects: [
    {
      // Galaxy S8：360x740 触屏。
      name: "android-small",
      use: { ...devices["Galaxy S8"], browserName: "chromium", channel: "chrome" },
    },
    {
      // iPhone 13：390x844；设备描述 defaultBrowserType=webkit，必须显式覆写。
      name: "iphone",
      use: { ...devices["iPhone 13"], browserName: "chromium", channel: "chrome" },
    },
  ],
  webServer: {
    command: `npx vite preview --outDir dist-native --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
