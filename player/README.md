# 听屿 · Android 与 iOS

移动端基于 Capacitor 8，应用 ID `com.tingyu.player`。所有命令均在 `player/` 目录下执行。

## 环境要求

- Node.js 22+，安装依赖：`npm ci`
- Android：Android Studio、JDK 21、Android SDK 36（minSdk 24）
- iOS：iOS 15+、完整 Xcode 26+（含 SPM 支持）

## 分享导入

- 在抖音或小红书打开系统分享面板，选择「听屿」。Android 会直接开始导入。iOS 显示「已接收」后，回到听屿即可自动导入。也可以通过系统分享单个音频或视频文件。
- 若来源应用只提供「复制链接」，在听屿打开「媒体库 → 分享与链接」，粘贴整段分享文案或作品链接，点「下载并播放」。
- 支持无需登录或验证即可访问且提供可播放音视频的作品。每个文件最多 200 MB，优先下载视频，视频默认以「只听」模式播放。相同平台的同一作品只保留一份。移除曲目会同时删除下载。
- 手机应用直接下载到本机。电脑用 `npm run dev` 在本机预览时，分享请求经过仅限本机的同源接口 `/api/share`，作品保存在当前浏览器的 IndexedDB 中。纯静态部署不含这个接口。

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

系统分享需要给 `App` 和 `Share` 两个 target 选择同一签名团队，在 Signing & Capabilities 中为两者启用同一个 App Group，默认是 `group.com.tingyu.player`。如需替换组名，请同时更新 `App/Share.entitlements`、`App/ShareImportPlugin.swift` 和 `Share/ShareViewController.swift`。扩展的 Bundle Identifier 需以主应用的标识符加一个点开头。

## 测试

```bash
node --test tests/share-resolver.test.mjs  # Node.js 22.18+，直接加载 TypeScript
npm run test:runtime -- tests/share.spec.ts
npm run test:native
```

需本机安装 Chrome；用两种浏览器触屏视口验证，但不能替代真机测试。

## 架构与能力边界

- Web 预览与原生入口分离：原生入口位于 `src/native/`，产物输出到 `dist-native/`。
- 内置示例可离线播放；文件选择仅在本次会话有效。
- 抖音和小红书分享可保存后离线播放。其他网络音源在手机上通过 HTTPS 直链在线播放。电脑端网盘服务不随安装包分发。
- 仅支持前台播放与计时，暂不支持后台播放和锁屏控制。
