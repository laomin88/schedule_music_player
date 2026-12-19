# 听屿 · Android 与 iOS

移动端基于 Capacitor 8，应用 ID `com.tingyu.player`。所有命令均在 `player/` 目录下执行。

## 环境要求

- Node.js 22+，安装依赖：`npm ci`
- Android：Android Studio、JDK 21、Android SDK 36（minSdk 24）
- iOS：iOS 15+、完整 Xcode 26+（含 SPM 支持）

## 构建与同步

```bash
npm ci
npm run sync:native   # 先 build:native 打包到 dist-native，再执行 cap sync
```

前端代码或原生插件更新后，需重新运行 `npm run sync:native`。

## Android

```bash
npm run open:android          # 用 Android Studio 打开 android/
cd android && ./gradlew assembleDebug
# APK 路径：android/app/build/outputs/apk/debug/app-debug.apk
```

## iOS

```bash
npm run open:ios               # 打开 ios/App/App.xcodeproj
```

在 Xcode 中选择模拟器或真机运行，签名需选择自己的 Team。分发前将 Bundle Identifier 替换为自己的唯一 ID；签名凭据与描述文件不得签入仓库。

## 测试

```bash
npm run test:native
```

需本机安装 Chrome；用两种浏览器触屏视口验证，但不能替代真机测试。

## 架构与能力边界

- Web 预览与原生入口分离：原生入口位于 `src/native/`，产物输出到 `dist-native/`。
- 内置示例可离线播放；文件选择仅在本次会话有效。
- 网络音源仅支持 HTTPS 直链；电脑端网盘服务不随安装包分发。
- 仅支持前台播放与计时，暂不支持后台播放和锁屏控制。
