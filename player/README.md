# 听屿 · Android 与 iOS

移动端基于 Capacitor 8，应用 ID `com.tingyu.player`。所有命令均在 `player/` 目录下执行。

## 环境要求

- Node.js 推荐 24+（已验证 26）
- Android：Android Studio、JDK 21+、Android SDK 36（minSdk 24）
- iOS：iOS 15+、完整 Xcode 26+（含 SPM 支持）

## 蓝牙音频

从「输出与蓝牙」进入。只有主动搜索时才会请求蓝牙权限，配对需在系统弹窗中确认。关闭面板会停止搜索，已建立的音频连接继续由系统管理。

- Android 轻点「搜索附近设备」，再对目标耳机或音箱点「配对并连接」。Android 12 起请求附近设备权限，更早的系统可能还需要位置权限与定位服务。配对后系统通常会自动建立音频连接。Android 14 起可在应用内打开「选择音频输出」，更早的版本可从通知栏选择媒体输出。已有配对的设备不会被重新配对。
- iOS 使用[系统配件选择器](https://developer.apple.com/documentation/externalaccessory/eaaccessorymanager/showbluetoothaccessorypicker(withnamefilter:completion:))搜索广播 iAP 标识的蓝牙配件。「选择音频输出」打开系统播放目标选择器，当前输出随系统更新。普通蓝牙耳机首次配对可能需要进入系统蓝牙设置。
- 普通网页仅能选择浏览器允许访问的音频输出。低功耗蓝牙配件的连接与音乐播放分开管理。[飞牛 NAS 版](fnos/README.md)使用 NAS 的蓝牙适配器。

Android 和 iPhone 安装版打开「音频输出」时显示当前系统媒体音量。滑块调节系统音量，左侧扬声器只静音听屿。网页版和飞牛的「本机播放」只能读取播放器音量，默认不额外衰减。

## 分享导入

在「媒体库 → 分享与链接」粘贴整段分享文案或作品链接。看到识别出的平台后，可自定名称，再点「下载并播放」。一段文案只导入第一个识别到的作品。普通音视频直链仍在线播放。

也可以从来源应用的系统分享面板选择「听屿」，发送作品链接或单个音视频文件。Android 直接开始导入。iOS 显示「已接收」后，回到听屿即可自动导入。

| 平台 | 支持的公开内容 |
| --- | --- |
| 抖音、小红书、快手、TikTok | 作品链接或短链，需能在公开页面读到可播放的音视频 |
| B站 | BV、av 视频及短链，按分 P 分别保存。优先完整音视频，只有 DASH 分轨时只下载音轨 |
| 小宇宙 | 单集页面提供的公开音频 |
| 网易云音乐 | 提供公开播放外链的单曲，含短链与网页版单曲链接 |

每个文件最多 200 MB。视频默认以「只听」模式播放。同一平台的同一作品只保留一份。再次分享带有作品 ID 的相同链接时，优先检查本机曲库，短链仍需联网展开。移除曲目会同时删除下载。仅导入有权保存的公开内容。登录、验证、付费、失效链接或平台未提供可直接下载的媒体时可能无法导入。不导入整张歌单、合集或直播流。

手机应用直接下载到本机。电脑用 `npm run dev` 或 `npm run dev:baidu` 在本机预览时，分享请求经过仅限本机的同源接口 `/api/share`。飞牛版通过 NAS 的分享接口获取内容。两种网页入口均保存在当前浏览器的 IndexedDB 中，不写入 NAS 音乐目录。纯静态部署不包含下载接口。

解析器参考 [yt-dlp 的平台提取器](https://github.com/yt-dlp/yt-dlp/tree/master/yt_dlp/extractor)，使用 TypeScript 解析公开页面，无需安装 Python 或 yt-dlp。新增平台时，在 [platforms.json](src/share/platforms.json) 声明页面、媒体域名和 Referer，在 [extractors.ts](src/share/extractors.ts) 注册作品识别和解析逻辑。更新配置后需重新构建并同步原生应用。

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

验证音量时，先在 Android 上调低媒体音量，再打开「输出与蓝牙」。确认百分比与系统档位一致，例如第 5 档、满档 15 档时显示 33%。分别用侧键和滑块调节，检查两边同步。关闭面板或切到后台后改变系统媒体音量，返回时应显示最新值。点静音不应改动系统档位。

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

iPhone 安装版在「输出与蓝牙」中使用系统媒体音量。点左侧扬声器只会静音或取消静音听屿，手机的媒体音量保持不变。

音量回归需在真机进行，模拟器和浏览器的 iPhone 视口都无法验证系统音量。导入并播放一首歌曲，打开「输出与蓝牙」，分别拖动滑块、按侧边音量键，确认滑块位置、右侧百分比和声音同步变化。在控制中心调整音量后返回，再检查一次。切歌或重新打开面板时，音量应保持当前系统值。

```bash
npm run open:ios               # 打开 ios/App/App.xcodeproj
```

在 Xcode 中选择模拟器或真机运行，签名需选择自己的 Team。分发前将 Bundle Identifier 替换为自己的唯一 ID；签名凭据与描述文件不得签入仓库。

系统分享需要给 `App` 和 `Share` 两个 target 选择同一签名团队，在 Signing & Capabilities 中为两者启用同一个 App Group，默认是 `group.com.tingyu.player`。如需替换组名，请同时更新 `App/Share.entitlements`、`App/ShareImportPlugin.swift` 和 `Share/ShareViewController.swift`。扩展的 Bundle Identifier 需以主应用的标识符加一个点开头。

## 自定义歌单

入口：播放器 → 打开媒体库 → 我的歌单，也可从媒体库的「歌单」入口统一管理。

- 新建：输入名称后点「新建」。首尾空白会被忽略，空名和重名会被阻止。
- 详情：从媒体库多选添加（自动去重）、上移/下移排序、移除成员、播放全部，或点按某一首从该位置开始播放。
- 重命名与删除：在我的歌单列表操作。重命名保留歌单 ID，已绑定的定时任务继续有效。删除只删除歌单定义，并停用关联的定时任务；当前播放队列、进度和播放模式保持不变，歌曲、媒体库与收藏都保留。
- 队列：播放歌单时会复制一份有序队列快照，之后编辑或删除歌单都不会打断当前播放。队列弹层可看到来源并「返回全部歌曲」；歌单顺序与快照不一致时来源显示为「当前队列」。

保存边界：

- 歌单按版本统一写入本机 `localStorage`（键 `ty-playlists-v1`），首次加载时兼容导入旧版 `tingyu.playlists.v1`；只保存歌单名称、有序曲目 ID，以及可恢复直链的最小信息。
- 刷新后保留可恢复的安全直链和 NAS 曲目 ID。网页端允许 HTTP(S)，原生端仅允许 HTTPS。含用户密码、查询参数或 `#` 片段的直链会保守跳过，避免保存敏感签名。
- 仅本次有效：本地文件（`blob:`）、百度网盘会话曲目，以及选择器中标记「仅本次」的直链。刷新后这些成员会从歌单移除，歌单和其余成员保留。
- 不持久化媒体库、播放队列或播放进度。页面加载时不会改写已有存储；存储不可写或遇到未知版本时会给出提示，且不会覆盖其他版本的歌单数据。

## 测试

```bash
node --test tests/share-resolver.test.mjs  # Node.js 22.18+，直接加载 TypeScript
npm run test:runtime -- tests/share.spec.ts
npm run test:native
```

触屏测试需本机安装 Chrome。播放测试通过 FFmpeg 临时生成静音音视频，测试结束后清理。两种浏览器触屏视口不能替代真机测试。

## 架构与能力边界

- Web 预览与原生入口分离：原生入口位于 `src/native/`，产物输出到 `dist-native/`。
- 首次打开时可点「＋」添加音视频。手动选择的本地文件仅在本次会话有效。
- 成功导入的分享作品可离线播放。其他网络音源在手机上通过 HTTPS 直链在线播放。电脑端网盘服务不随安装包分发。
- 仅支持前台播放与计时，暂不支持后台播放和锁屏控制。
