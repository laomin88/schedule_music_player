# 听屿 · 飞牛 NAS 蓝牙定时播放

适用于 x86_64 的 fnOS。网页是遥控器。曲库、计划、音箱选择和最近 20 条执行记录由 NAS 上的服务管理。关闭网页或电脑后仍可执行，只要 NAS 没有关机或休眠、听屿仍在运行、音箱开机且可连接。应用无法唤醒已自动关机的音箱。

## 安装与第一次试听

1. 在飞牛应用中心安装 Node.js v24。通过「手动安装」选择 `tingyu-0.1.0-x86.fpk`。这是自用的未签名测试包，仅在确认来源和校验值后继续。最低网关版本为 fnOS 1.1.3100。
2. 用管理员账号从桌面打开听屿，点「设置蓝牙音箱」。检测会列出 NAS 上已配对的 A2DP 音频设备及缺失组件。听屿不会自行安装系统包、打开 SSH 或修改系统蓝牙设置。
3. 让音箱进入配对模式，先在 NAS 上完成配对。如果手机已连接音箱，先断开手机。点「重新检测」，按名称和地址末尾选择设备。将音箱硬件音量调低，再点「保存并试听」。内置《潮汐》试听 5 秒，软件音量不超过 15%。实际响度仍受音箱硬件音量影响。
4. 把完整音乐文件放进「文件管理 → 应用共享 → tingyu → Music」，再点「NAS 曲库 → 刷新曲库」。也可以在应用设置里仅授权需要的音乐目录，重启听屿后读取。支持 MP3、M4A、FLAC、WAV、OGG、Opus、AAC、WMA 及部分视频的音轨，具体取决于 FFmpeg。跳过隐藏项、以 @ 开头的目录和软链接，最多加载 5000 个外部文件。
5. 在「播放计划 → 新建计划」设置执行时间和重复周期，按顺序勾选曲目。留空时长表示顺序播一遍，填写 1 至 1440 分钟表示循环到时停止。也可以单独安排停止时间。建议先设两分钟后的单次计划，关闭页面，听到播放后再查看「执行记录」。

## 定时行为

- 使用 NAS 的系统时区。工作日为周一至周五。计划只在保存或启用之后触发。相同计划每天至多执行一次。错过超过 60 秒会记为跳过，重启不会重播当天已执行的计划。
- 新播放会替换旧播放。同一分钟出现多项任务时执行列表中最后一项。播放前会尝试重连选定的蓝牙设备，失败会记录原因。断开或换设备后请重新试听。
- 点击「停止播放」会结束本次播放。停用或删除计划只取消未来安排。改名、移动文件或撤销授权后，刷新曲库并重新选择失效的曲目。
- 内置音频和 NAS 目录独立于原手机版。同一台 NAS 的管理员共用配置。不会导入浏览器的本地文件、网盘凭证或原有手机计划。

## 蓝牙排查

NAS 需要可用的经典蓝牙适配器及驱动、BlueZ、BlueALSA 的 A2DP 发送端、ALSA 蓝牙插件、支持 ALSA 输出的 FFmpeg。手机或电脑已配对、NAS 支持蓝牙配网，都不能说明 NAS 已经能向音箱发送音频。

在已有的 NAS 管理终端中可先做只读检查。

```sh
ls /sys/class/bluetooth
bluetoothctl show
bluetoothctl devices Paired
bluealsa-aplay -L
ffmpeg -hide_banner -devices | grep alsa
id tingyu
```

- 没有 hci 控制器时先核对蓝牙硬件、驱动和固件。无线网卡未必同时提供蓝牙。
- Debian 12 软件源对应的软件包为 `bluez`、`bluez-alsa-utils`、`libasound2-plugin-bluez` 和 `ffmpeg`。请先核对本机系统版本、软件源、依赖变更及既有音频服务。已有 PipeWire 或 PulseAudio 在管理蓝牙时，需避免争抢同一设备。无需运行第二个音频接收服务 `bluealsa-aplay.service`。
- 在已有 BlueZ 和 BlueALSA 的 NAS 上，使用 `bluetoothctl` 进入交互模式。输入 `power on`、`agent on`、`default-agent`、`scan on`，核对目标音箱名称与地址后输入 `pair 音箱地址`。确认配对成功后使用 `trust 音箱地址`、`connect 音箱地址`，最后 `scan off` 和 `quit`。只信任自己的音箱。
- 若已连接却无声，检查 `bluealsa-aplay -L` 中是否有对应地址的 A2DP playback 输出，确认应用用户在 audio 组中。错误日志位于 `/var/apps/tingyu/var/tingyu.log`，计划在同目录的 `state.json`。

参考 [飞牛统一网关](https://developer.fnnas.com/docs/core-concepts/gateway-registration/)、[BlueALSA](https://github.com/arkq/bluez-alsa)、[Debian 蓝牙音频工具](https://packages.debian.org/bookworm/bluez-alsa-utils) 和 [FFmpeg 音频输出](https://ffmpeg.org/ffmpeg-devices.html#alsa-1)。

## 开发与打包

在 `player/` 下使用 Node.js 24+。构建机需要 FFmpeg 生成图标，打包需要 [fnpack](https://developer.fnnas.com/docs/cli/fnpack/) 1.3.4，可用环境变量 `FNPACK` 指定绝对路径。

```sh
npm ci
npm run test:fnos
npm run preview:fnos
npm run build:fnos
```

预览只监听本机 4179，使用独立临时目录且禁用真实蓝牙。打包产物放在 `dist-fnos/`。生产服务仅使用 fnOS 统一网关下的 `/app/tingyu`，要求管理员身份，不在局域网开放额外端口。
