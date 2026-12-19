# 听屿 · Android 与 iOS

移动端基于 Capacitor 8，应用 ID `com.tingyu.player`。所有命令均在 `player/` 目录下执行。

## 环境要求

- Node.js 推荐 24+（已验证 26）
- Android：Android Studio、JDK 21+、Android SDK 36（minSdk 24）
- iOS：iOS 15+、完整 Xcode 26+（含 SPM 支持）

## 分享导入

- 在抖音或小红书打开系统分享面板，选择「听屿」。Android 会直接开始导入。iOS 显示「已接收」后，回到听屿即可自动导入。也可以通过系统分享单个音频或视频文件。
- 若来源应用只提供「复制链接」，在听屿打开「媒体库 → 分享与链接」，粘贴整段分享文案或作品链接，点「下载并播放」。
- 支持无需登录或验证即可访问且提供可播放音视频的作品。每个文件最多 200 MB，优先下载视频，视频默认以「只听」模式播放。相同平台的同一作品只保留一份。移除曲目会同时删除下载。
- 手机应用直接下载到本机。电脑用 `npm run dev` 在本机预览时，分享请求经过仅限本机的同源接口 `/api/share`，作品保存在当前浏览器的 IndexedDB 中。纯静态部署不含这个接口。

## 构建与同步

首次在 `player/` 下运行 `npm ci`。仅调试 Android 时，按下节操作即可。若要同时更新 Android 和 iOS，运行 `npm run sync:native`，它会先打包到 `dist-native/` 再同步到双端。

## Android

默认用 `apksim` 调试。需要在 Android Studio 中打开工程时，运行 `npm run open:android`。

### 准备环境

运行 `apksim --help` 检查命令是否可用。若 Android CLI 已包含 apksim，但没有独立的 `apksim` 命令，可在每个调试终端定义以下临时函数。

```bash
apksim() { ANDROID_CLI_APKSIM=1 android --no-metrics apksim -- "$@"; }
```

- Gradle 需要 JDK 21 或更高版本。macOS 已安装 JDK 23 时，可用 `export JAVA_HOME="$(/usr/libexec/java_home -v 23)"` 切换当前终端的 JDK。
- 使用 Node.js 22.17.0 和 TypeScript 7 时，将下方的同步命令换成 `NODE_OPTIONS=--experimental-strip-types npx cap sync android`，让 Capacitor 能读取 `capacitor.config.ts`。

### 构建并启动

```bash
npm run build:native
npx cap sync android
(cd android && ./gradlew assembleDebug)
apksim android/app/build/outputs/apk/debug/app-debug.apk --instance tingyu-debug --debug --renderer software
```

在 Android Studio 中用 Remote JVM Debug 连接 `127.0.0.1:8700`。若端口已被占用，在启动命令末尾加 `--jdwp-port 8701`，并将调试器端口改为 `8701`。

### 验证与排查

本机使用自动渲染时，切歌曾触发 `SIGPIPE` 并导致模拟器退出。上面的启动命令使用软件渲染，已验证连续切歌和暂停。声音输出仍需在真机上验证。

看到听屿主界面后，打开播放队列并切歌。可在另一个终端执行以下命令。

| 操作 | 命令 |
| --- | --- |
| 查看最近 100 条日志 | `apksim logcat tingyu-debug -t 100` |
| 保存截图 | `apksim screenshot tingyu-debug /tmp/tingyu-debug.png` |
| 退出实例 | `apksim ctl tingyu-debug quit` |

修改代码后，先退出实例，再重新构建并启动。

若 WebView 白屏，检查日志中的 `Failed to load module script`。部分模拟器无法读取系统 MIME 表。调试包的 `DebugApplication` 检测到该异常时会启用备用映射，并记录 `TingyuDebug` 日志。发布包不含此处理。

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
