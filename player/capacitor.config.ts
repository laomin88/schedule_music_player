import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.tingyu.player',
  appName: '听屿',
  // 分享页内容及签名媒体地址不应进入 Capacitor 的调试日志。
  loggingBehavior: 'none',
  webDir: 'dist-native',
  // 纯离线资源：不配置 server.url，不开放开发服务器 / 全局 HTTP。
  android: {
    // 媒体直链可能为 http 时由前端按需处理；默认保持混合内容禁用，
    // 不做全局 HTTP 放开。
    allowMixedContent: false,
  },
  ios: {
    // 安全区由 Web 端 env(safe-area-inset-*) 自行处理，
    // 避免系统 scroll view 自动叠加 inset。
    contentInset: 'never',
  },
};

export default config;
