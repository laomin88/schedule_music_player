import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function installedAudio(t, system, bundled) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tingyu-audio-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(dir, 'fnos'));
  for (const name of ['audio.mjs', 'media.mjs']) {
    copyFileSync(join(import.meta.dirname, '..', name), join(dir, 'fnos', name));
  }
  const tool = (name, body) => writeFileSync(join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  tool('bluetoothctl', 'if [ "$1" = show ]; then echo "Controller test"; echo "Powered: yes"; fi');
  tool('bluealsa-aplay', 'exit 0');
  if (system) tool('ffmpeg', system);
  tool('bin/ffmpeg', bundled);
  writeFileSync(join(bin, 'silence.wav'), '');
  const track = { path: join(dir, 'music.mp3') };
  writeFileSync(track.path, 'music\n');
  const load = async () => {
    const previous = process.env.PATH;
    process.env.PATH = dir;
    try { return await import(join(dir, 'fnos/audio.mjs') + '?' + Math.random()); }
    finally { process.env.PATH = previous; }
  };
  return { dir, track, load };
}

const decoderStub = [
  'printf "%s\\n" "$*" >> "$0.calls"',
  'case "$*" in',
  '  *"/bin/silence.wav"*" -f alsa null") exit 0 ;;',
  '  *"/proc/self/fd/3"*" -f alsa bluealsa:DEV=12:34:56:78:9A:BC,PROFILE=a2dp")',
  '    read -r line <&3 && test "$line" = music ;;',
  '  *) exit 1 ;;',
  'esac',
].join('\n');

test('系统 FFmpeg 无 ALSA 输出时自动选内置版本，静默检测与实际音箱独立，保留进度、音量、倍速和试听限制', async t => {
  const { dir, track, load } = await installedAudio(t, 'echo " DE alsa"; exit 1', decoderStub);
  const audio = await load();
  const result = await audio.inspect();
  assert.deepEqual(result.issues, []);
  assert.equal(result.decoder, 'bundled');
  const calls = () => readFileSync(join(dir, 'bin/ffmpeg.calls'), 'utf8').trim().split('\n');
  assert.equal(calls().length, 1);
  assert.match(calls()[0], /silence\.wav .* -f alsa null$/);
  await audio.play(track, '12:34:56:78:9A:BC', 15, new AbortController().signal, 5, 11, 1.5);
  assert.equal(calls().length, 2);
  assert.match(calls()[1], /-ss 11 -i \/proc\/self\/fd\/3 .*volume=0\.15,atempo=1\.5 -t 5 -f alsa bluealsa:DEV=/);
});

test('无系统 FFmpeg、未打开页面的定时播放也能启用内置解码器，取消后不启动播放', async t => {
  const { dir, track, load } = await installedAudio(t, null, decoderStub);
  const audio = await load();
  const controller = new AbortController();
  await audio.play(track, '12:34:56:78:9A:BC', 40, controller.signal);
  controller.abort();
  await assert.rejects(audio.play(track, '12:34:56:78:9A:BC', 40, controller.signal), { name: 'AbortError' });
  assert.equal(readFileSync(join(dir, 'bin/ffmpeg.calls'), 'utf8').trim().split('\n').length, 2);
});

test('支持 ALSA 的系统 FFmpeg 优先，两个解码器都失败时不虚报就绪', async t => {
  const { dir, load } = await installedAudio(t, decoderStub, 'echo "libasound.so.2 missing" >&2; exit 127');
  const audio = await load();
  assert.equal((await audio.inspect()).decoder, 'system');
  rmSync(join(dir, 'ffmpeg'));
  const error = await audio.inspect();
  assert.equal(error.decoder, null);
  assert.match(error.issues.join(), /libasound2/);
  assert.equal(error.canSearch, true);
});

// Exercise the CLI contract with disconnected Bluetooth hardware, without making any radio calls.
test('仅列出已配对的音频接收设备，断开后重连并等待 A2DP 输出', async t => {
  const bin = mkdtempSync(join(tmpdir(), 'tingyu-bt-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const tool = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body, { mode: 0o700 });
  tool('ffmpeg', 'echo " DE alsa            ALSA audio output"');
  tool('bluealsa-aplay', 'echo "bluealsa:SRV=org.bluealsa,DEV=12:34:56:78:9A:BC,PROFILE=a2dp"');
  tool('bluetoothctl', [
    'case "$1" in',
    'show) echo "Controller 01:02:03:04:05:06"; echo "Powered: yes" ;;',
    'devices) echo "Device 12:34:56:78:9A:BC Speaker"; echo "Device 01:02:03:04:05:06 Mouse" ;;',
    'connect) echo yes > "$0.connected" ;;',
    'info) echo "Paired: yes"; if [ -f "$0.connected" ]; then echo "Connected: yes"; else echo "Connected: no"; fi',
    '  if [ "$2" = "12:34:56:78:9A:BC" ]; then echo "UUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)"; fi ;;',
    'esac',
  ].join('\n'));
  const previous = process.env.PATH;
  process.env.PATH = bin;
  const audio = await import('../audio.mjs').finally(() => { process.env.PATH = previous; });
  const result = await audio.inspect();
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.speakers, [{ address: '12:34:56:78:9A:BC', name: 'Speaker', connected: false }]);
  const { signal } = new AbortController();
  await assert.rejects(audio.connect('01:02:03:04:05:06', signal), /A2DP/);
  assert.equal(existsSync(join(bin, 'bluetoothctl.connected')), false);
  await audio.connect('12:34:56:78:9A:BC', signal);
  assert.equal(existsSync(join(bin, 'bluetoothctl.connected')), true);
  assert.equal((await audio.inspect()).speakers[0].connected, true);
});

test('搜索区分本轮音箱、其他设备和已配对设备，配对后复核状态并避免重复配对', async t => {
  const bin = mkdtempSync(join(tmpdir(), 'tingyu-discovery-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const tool = join(bin, 'bluetoothctl');
  const address = '12:34:56:78:9A:BC';
  writeFileSync(tool, `#!/bin/sh
case "$1" in
  --timeout)
    test "$*" = "--timeout 15 scan on" || exit 1
    echo '[NEW] Device 44:44:44:44:44:44 Cached'
    echo 'Discovery started'
    echo '[NEW] Device 12:34:56:78:9A:BC 音箱'
    echo '[CHG] Device 12:34:56:78:9A:BC RSSI: -50'
    echo '[NEW] Device 00:00:00:00:00:00 Keyboard'
    echo '[NEW] Device 11:11:11:11:11:11 Paired'
    echo '[NEW] Device 22:22:22:22:22:22 Gone'
    echo '[DEL] Device 22:22:22:22:22:22 Gone'
    echo '[NEW] Device invalid Unknown' ;;
  info)
    case "$2" in
      00:*) echo 'Class: 0x000540'; echo 'Paired: no'; exit 0 ;;
      11:*) echo 'Class: 0x240414'; echo 'Paired: yes'; exit 0 ;;
    esac
    echo 'Name: 客厅音箱'
    echo 'Class: 0x240414'
    if [ -f "$0.bond" ]; then
      echo 'Paired: yes'; echo 'UUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)'
    else echo 'Paired: no'; fi ;;
  --agent)
    test "$*" = "--agent NoInputNoOutput pair 12:34:56:78:9A:BC" || exit 1
    if [ -f "$0.bond" ]; then echo repeated > "$0.repeated"; fi
    if [ -f "$0.allow" ]; then echo yes > "$0.bond"; fi ;;
esac
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = bin;
  const audio = await import('../audio.mjs?discovery').finally(() => { process.env.PATH = previous; });
  const signal = new AbortController().signal;
  assert.deepEqual(await audio.discover(signal), [
    { address, name: '客厅音箱', kind: 'audio' },
    { address: '00:00:00:00:00:00', name: 'Keyboard', kind: 'other' },
    { address: '11:11:11:11:11:11', name: 'Paired', kind: 'paired' },
  ]);
  await assert.rejects(audio.pair('invalid', signal), /重新搜索/);
  await assert.rejects(audio.pair('00:00:00:00:00:00', signal), /重新搜索/);
  await assert.rejects(audio.pair(address, signal), /配对失败/);
  writeFileSync(tool + '.allow', '');
  await audio.pair(address, signal);
  assert.ok(existsSync(tool + '.bond'));
  await audio.pair(address, signal);
  assert.equal(existsSync(tool + '.repeated'), false);
});

async function mockBluetooth(t, script) {
  const bin = mkdtempSync(join(tmpdir(), 'tingyu-bluez-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'bluetoothctl'), '#!/bin/sh\n' + script, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = bin;
  return import('../audio.mjs?' + bin).finally(() => { process.env.PATH = previous; });
}

test('保留类型不明和详情读取失败的设备，补齐本次新增地址，不混入缓存或已消失设备', async t => {
  const audio = await mockBluetooth(t, String.raw`
case "$1" in
  devices)
    echo 'Device 01:02:03:04:05:06 旧音箱'
    echo 'Device 01:02:03:04:05:07 曾经见过'
    if [ -f "$0.started" ]; then
      echo 'Device 01:02:03:04:05:08 新音箱'
      echo 'Device 01:02:03:04:05:09 已离开'
    fi ;;
  --timeout)
    echo yes > "$0.started"
    echo '[NEW] Device 01:02:03:04:05:06 旧音箱'
    echo '[CHG] Controller 11:22:33:44:55:66 Discovering: yes'
    printf '\033[2K[bluetooth]# [\033[0;93mCHG\033[0m] Device 01:02:03:04:05:07 RSSI: -65\r\n'
    echo '[CHG] Device 01:02:03:04:05:07 Alias: 未知型号'
    echo '[DEL] Device 01:02:03:04:05:09 已离开'
    echo '[NEW] Device aa:bb:cc:dd:ee:ff 读取失败'
    echo '[CHG] Device AA:BB:CC:DD:EE:FF RSSI: -48'
    echo 'Device 10:20:30:40:50:60 手环' ;;
  info)
    case "$2" in
      AA:*) exit 1 ;;
      *:08) echo 'Icon: audio-card' ;;
      *:60) echo "Device $2 (random)" ;;
    esac
    echo 'Paired: no' ;;
esac`);
  assert.deepEqual(await audio.discover(new AbortController().signal), [
    { address: '01:02:03:04:05:07', name: '未知型号', kind: 'unknown' },
    { address: 'AA:BB:CC:DD:EE:FF', name: '读取失败', kind: 'unavailable' },
    { address: '10:20:30:40:50:60', name: '手环', kind: 'other' },
    { address: '01:02:03:04:05:08', name: '新音箱', kind: 'audio' },
  ]);
});

test('飞牛 BlueZ 5.66 的彩色事件含 Readline 控制符，能识别缓存设备的新信号并排除离场设备', async t => {
  const audio = await mockBluetooth(t, String.raw`
case "$1" in
  devices) echo 'Device 12:34:56:78:9A:BC 客厅音箱' ;;
  --timeout)
    printf '[\001\033[0;92m\002NEW\001\033[0m\002] Device 22:22:22:22:22:22 Cached\n'
    echo 'Discovery started'
    printf '[\001\033[0;93m\002CHG\001\033[0m\002] Device 12:34:56:78:9A:BC RSSI: -48\r\n'
    printf '[\001\033[0;92m\002NEW\001\033[0m\002] Device 11:11:11:11:11:11 Gone\n'
    printf '[\001\033[0;91m\002DEL\001\033[0m\002] Device 11:11:11:11:11:11 Gone\n' ;;
  info) echo 'Class: 0x240414'; echo 'Paired: no' ;;
esac`);
  assert.deepEqual(await audio.discover(new AbortController().signal), [
    { address: '12:34:56:78:9A:BC', name: '客厅音箱', kind: 'audio' },
  ]);
});

test('区分搜索失败、未确认启动和真正空结果，快照失败时不把已有设备当作新发现', async t => {
  for (const [output, error] of [
    ['Failed to start discovery: org.bluez.Error.NotReady', /无法开始搜索/],
    ['[NEW] Device AA:BB:CC:DD:EE:FF Cached', /未能确认/],
    ['Discovery started', null],
  ]) {
    const audio = await mockBluetooth(t, `
case "$1" in
  devices) [ -f "$0.started" ] || exit 1; echo 'Device AA:BB:CC:DD:EE:FF Cached' ;;
  --timeout) echo yes > "$0.started"; echo '${output}' ;;
esac`);
    const result = audio.discover(new AbortController().signal);
    if (error) await assert.rejects(result, error);
    else assert.deepEqual(await result, []);
  }
});

test('配对前未上报类型的音箱可以尝试配对，只有配对后提供 Audio Sink 的设备能播放', async t => {
  const audio = await mockBluetooth(t, `
case "$1" in
  --timeout)
    echo 'Discovery started'
    echo '[NEW] Device AA:BB:CC:DD:EE:01 Mini' ;;
  --agent) echo yes > "$0.bond" ;;
  info)
    if [ ! -f "$0.bond" ]; then echo 'Paired: no'; exit 0; fi
    echo 'Paired: yes'
    case "$2" in
      *:01) echo 'UUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)' ;;
      *:02) echo 'Name: 0000110b-0000-1000-8000-00805f9b34fb' ;;
    esac ;;
esac`);
  const signal = new AbortController().signal;
  const address = 'AA:BB:CC:DD:EE:01';
  assert.deepEqual(await audio.discover(signal), [{ address, name: 'Mini', kind: 'unknown' }]);
  await audio.pair(address, signal);
  await assert.rejects(audio.connect('AA:BB:CC:DD:EE:02', signal), /A2DP/);
});

test('已配对列表读取失败时明确提示，仍可尝试搜索', async t => {
  const audio = await mockBluetooth(t, `
case "$1" in
  show) echo 'Controller 11:22:33:44:55:66'; echo 'Powered: yes' ;;
  devices|paired-devices) exit 1 ;;
esac`);
  const result = await audio.inspect();
  assert.ok(result.canSearch);
  assert.ok(result.issues.includes('无法查询已配对音箱。'));
});

test('经典蓝牙独立查询使用 BR/EDR，缺少 busctl 时仍读取设备及本机音频发送能力', async t => {
  const audio = await mockBluetooth(t, `
case "$1" in
  show) echo 'Controller AA:BB:CC:DD:EE:FF'; echo 'Powered: yes'
        echo 'UUID: Audio Source (0000110a-0000-1000-8000-00805f9b34fb)' ;;
  --timeout) test "$*" = "--timeout 38 scan bredr" || exit 1
             echo 'Discovery started'; echo '[NEW] Device 11:22:33:44:55:66 Speaker' ;;
  info) echo 'Class: 0x240414'; echo 'Paired: no'; echo 'Name: 新音箱' ;;
esac`);
  const result = await audio.inspect();
  assert.equal(result.audioSource, true);
  assert.deepEqual(await audio.discover(new AbortController().signal, true), [
    { address: '11:22:33:44:55:66', name: '新音箱', kind: 'audio' },
  ]);
  const unsupported = await mockBluetooth(t, 'echo "Failed to start discovery: org.bluez.Error.NotSupported"');
  await assert.rejects(unsupported.discover(new AbortController().signal, true), /BR\/EDR/);
});

test('BlueZ 5.66 在同一进程先选 BR/EDR 再开始搜索，必须确认过滤器生效', async t => {
  for (const confirmed of [true, false]) {
    const audio = await mockBluetooth(t, `
case "$1" in
  --version) echo 'bluetoothctl: 5.66' ;;
  "") for step in 'menu scan' 'transport bredr' 'back' 'scan on'; do
        read -r cmd && test "$cmd" = "$step" || exit 2
      done
      echo '[bluetooth]# scan on'
      ${confirmed ? "echo 'SetDiscoveryFilter success'" : ''}
      echo 'Discovery started'
      echo '[NEW] Device 12:34:56:78:9A:BC 无线音箱' ;;
  info) echo 'Class: 0x200418'; echo 'Paired: no' ;;
esac`);
    const result = audio.discover(new AbortController().signal, true);
    if (confirmed) assert.deepEqual(await result, [
      { address:'12:34:56:78:9A:BC', name:'无线音箱', kind:'audio' },
    ]);
    else await assert.rejects(result, /未确认经典蓝牙搜索模式/);
  }
});

test('只对本轮无名称的经典音频设备单独读名，读名失败不自动配对', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tingyu-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'bluetoothctl'), `#!/bin/sh
case "$1" in
  --timeout)
    echo 'Discovery started'
    echo '[NEW] Device 11:22:33:44:55:01 11-22-33-44-55-01'
    echo '[NEW] Device 11:22:33:44:55:02 11-22-33-44-55-02'
    echo '[NEW] Device 11:22:33:44:55:03 原有名称' ;;
  info)
    echo 'Paired: no'
    case "$2" in
      *:02) echo 'Class: 0x000540' ;;
      *) echo 'Class: 0x200418' ;;
    esac ;;
  --agent) echo yes > "$0.paired" ;;
esac`, { mode: 0o700 });
  writeFileSync(join(dir, 'hcitool'), `#!/bin/sh
echo "$*" >> "$0.called"
if test -f "$0.retry"; then echo '客厅音箱'; else echo 1 > "$0.retry"; fi
`, {mode:0o700});
  const previous = process.env.PATH;
  process.env.PATH = dir;
  const audio = await import('../audio.mjs?' + dir).finally(() => { process.env.PATH = previous; });
  const result = await audio.discover(new AbortController().signal, true);
  assert.deepEqual(result.map(d => d.name), ['客厅音箱', '11-22-33-44-55-02', '原有名称']);
  assert.equal(readFileSync(join(dir, 'hcitool.called'), 'utf8'), 'name 11:22:33:44:55:01\n'.repeat(2));
  assert.equal(existsSync(join(dir, 'bluetoothctl.paired')), false);
});

test('经典蓝牙扫描中读取新信号，跳过未变的缓存和已离开设备', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tingyu-bredr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snap = scanning => {
    const path = '/org/bluez/hci0';
    const objects = { [path]: { 'org.bluez.Adapter1': { Discovering: { data: scanning } } } };
    for (const tail of ['01','02','03']) {
      const addr = 'AA:BB:CC:DD:EE:' + tail;
      objects[path + '/dev_' + addr.replaceAll(':', '_')] = { 'org.bluez.Device1': {
        Address: { data: addr }, Name: { data: '音箱 ' + tail },
        RSSI: { data: scanning && tail !== '02' ? -55 : -75 },
      } };
    }
    return JSON.stringify({ type: 'a{oa{sa{sv}}}', data: [objects] });
  };
  writeFileSync(join(dir, 'busctl'), `#!/bin/sh
if [ -f "$0.ready" ]; then echo '${snap(true)}'; else echo '${snap(false)}'; fi
`, {mode:0o700});
  writeFileSync(join(dir, 'bluetoothctl'), `#!/bin/sh
case "$1" in
  --timeout) echo 'Discovery started'
             echo yes > '${dir}/busctl.ready'
             /bin/sleep 6
             echo '[DEL] Device AA:BB:CC:DD:EE:03' ;;
  info) echo 'Class: 0x240414'; echo 'Paired: no' ;;
esac
`, {mode:0o700});
  const previous = process.env.PATH;
  process.env.PATH = dir;
  const audio = await import('../audio.mjs?' + dir).finally(() => { process.env.PATH = previous; });
  assert.deepEqual(await audio.discover(new AbortController().signal, true), [
    { address:'AA:BB:CC:DD:EE:01', name:'音箱 01', kind:'audio' },
  ]);
});

test('5.66 先等待代理注册再向同一会话写入唯一目标，确认保存配对', async t => {
  const audio = await mockBluetooth(t, `
case "$1" in
  --version) echo 'bluetoothctl: 5.66' ;;
  --agent)
    test "$*" = '--agent NoInputNoOutput' || exit 1
    echo 'Agent registered'
    read -r cmd && test "$cmd" = 'pair 12:34:56:78:9A:BC' || exit 2
    echo 'Pairing successful'
    read -r cmd && test "$cmd" = quit || exit 3
    echo paired > "$0.bond" ;;
  info)
    if test -f "$0.bond"; then
      echo 'Paired: yes'; echo 'Bonded: yes'
      echo 'UUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)'
    else echo 'Paired: no'; echo 'Class: 0x002c0414'; fi ;;
esac`);
  await audio.pair('12:34:56:78:9A:BC', new AbortController().signal);
});

test('已保存配对且无 UUID 的音箱要手动验证，只有真的建立 A2DP 才显示已连接', async t => {
  const { dir, load } = await installedAudio(t, decoderStub, decoderStub);
  const tool = (name, commands) => writeFileSync(join(dir, name), '#!/bin/sh\n' + commands, { mode:0o700 });
  tool('bluetoothctl', `
case "$1" in
  show) echo 'Controller test'; echo 'Powered: yes' ;;
  devices) echo 'Device 12:34:56:78:9A:BC Speaker' ;;
  info)
    echo 'Paired: yes'; echo 'Bonded: yes'; echo 'Class: 0x002c0414'
    if test -f "$0.link"; then echo 'Connected: yes'; else echo 'Connected: no'; fi
    if test -f "$0.link"; then echo 'UUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)'; fi ;;
  connect) echo link > "$0.link" ;;
esac`);
  tool('busctl', `
case "$*" in
  '--system tree --list org.bluez') echo '/org/bluez/hci2/dev_12_34_56_78_9A_BC' ;;
  '--system --timeout=12s call org.bluez /org/bluez/hci2/dev_12_34_56_78_9A_BC org.bluez.Device1 ConnectProfile s 0000110b-0000-1000-8000-00805f9b34fb')
    test -f '${dir}/bluetoothctl.link' || { echo 'Call failed: br-connection-profile-unavailable' >&2; exit 1; }
    echo audio > "$0.pcm" ;;
esac`);
  tool('bluealsa-aplay', `if test -f '${dir}/busctl.pcm'; then echo 'bluealsa:DEV=12:34:56:78:9A:BC,PROFILE=a2dp'; fi`);
  const audio = await load();
  const device = { address:'12:34:56:78:9A:BC', name:'Speaker' };
  const initial = await audio.inspect();
  assert.deepEqual(initial.pendingSpeakers, [device]);
  assert.deepEqual(initial.speakers, []);
  assert.equal(existsSync(join(dir, 'bluetoothctl.link')), false);
  writeFileSync(join(dir, 'bluetoothctl.link'), '');
  assert.deepEqual((await audio.inspect()).speakers, [{ ...device, connected:false }]);
  rmSync(join(dir, 'bluetoothctl.link'));
  await audio.connect(device.address, new AbortController().signal);
  assert.deepEqual((await audio.inspect()).speakers, [{ ...device, connected:true }]);
  assert.deepEqual((await audio.inspect()).pendingSpeakers, []);
});

async function pairedSpeaker(t, profile) {
  const { dir, load } = await installedAudio(t, decoderStub, decoderStub);
  const address = '12:34:56:78:9A:BC';
  const device = '/org/bluez/hci0/dev_12_34_56_78_9A_BC';
  const tool = (name, body) => writeFileSync(join(dir, name), '#!/bin/sh\n' + body, { mode: 0o700 });
  const flag = name => join(dir, name);
  tool('bluetoothctl', `
case "$1" in
  show) echo 'Controller test'; echo 'Powered: yes'; echo 'UUID: Audio Source (0000110a-0000-1000-8000-00805f9b34fb)' ;;
  devices) echo 'Device ${address} Speaker' ;;
  info) echo 'Paired: yes'; echo 'Bonded: yes'
    echo 'Class: 0x002c0414'
    test -f '${flag('unresolved')}' || echo 'UUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)'
    if test -f '${flag('link')}'; then echo 'Connected: yes'; else echo 'Connected: no'; fi ;;
  *) echo "$*" >> '${flag('unexpected')}'; exit 1 ;;
esac`);
  tool('busctl', `
case "$*" in
  '--system tree --list org.bluez') echo '${device}'; echo '${device}/sep1' ;;
  '--system --timeout=12s call org.bluez ${device} org.bluez.Device1 ConnectProfile s 0000110b-0000-1000-8000-00805f9b34fb')
    echo profile >> '${flag('calls')}'
    cd '${dir}'
    ${profile} ;;
  *) exit 1 ;;
esac`);
  tool('bluealsa-aplay', `test "$1" = -L || exit 1
if test -f '${flag('pcm')}'; then /bin/cat '${flag('pcm')}'; fi`);
  const audio = await load();
  const connect = () => audio.connect(address, new AbortController().signal).finally(() => {
    assert.equal(existsSync(flag('unexpected')), false);
  });
  return { flag, audio, connect };
}

const playbackPCM = `bluealsa:SRV=org.bluealsa,DEV=12:34:56:78:9A:BC,PROFILE=a2dp
    Speaker, audio-card, playback
    A2DP (SBC): S16_LE 2 channels 44100 Hz`;

test('已知音箱优先直连 A2DP，复用已就绪的播放通道，不重复连接', async t => {
  const { connect, flag, audio } = await pairedSpeaker(t, `echo yes > link; echo '${playbackPCM}' > pcm`);
  await connect();
  await connect();
  assert.equal(readFileSync(flag('calls'), 'utf8'), 'profile\n');
  assert.equal((await audio.inspect()).speakers[0].connected, true);
});

test('录音通道、其他地址的播放通道和名称中的 A2DP 字样不能当作目标输出', async t => {
  const { flag, audio } = await pairedSpeaker(t, 'exit 1');
  writeFileSync(flag('link'), '');
  writeFileSync(flag('pcm'), [playbackPCM.replace('playback', 'capture'),
    playbackPCM.replace('9A:BC', '9A:BD'), playbackPCM.replace('a2dp', 'sco').replace('Speaker', 'A2DP 12:34:56:78:9A:BC')].join('\n'));
  assert.equal((await audio.inspect()).speakers[0].connected, false);
  assert.equal(existsSync(flag('calls')), false);
});

test('A2DP 握手断开时报告蓝牙超时，不把错误归因于已注册的发送服务', async t => {
  const { connect, flag } = await pairedSpeaker(t, `/bin/rm -f link
    echo 'Call failed: br-connection-timeout' >&2; exit 1`);
  writeFileSync(flag('link'), '');
  await assert.rejects(connect(), e => /超时/.test(e.message) && !/a2dp-source/.test(e.message));
});

test('经典蓝牙呼叫超时与 A2DP 声道创建失败分开报告', async t => {
  const { connect, flag } = await pairedSpeaker(t, "echo 'Call failed: br-connection-page-timeout' >&2; exit 1");
  writeFileSync(flag('unresolved'), '');
  await assert.rejects(connect(), /蓝牙呼叫超时，音箱没有响应 NAS/);
  assert.equal(readFileSync(flag('calls'), 'utf8'), 'profile\n');
});

test('已保存配对但音频服务记录消失时直接查询经典蓝牙音箱，不重新配对', async t => {
  const { connect, flag, audio } = await pairedSpeaker(t, `
    echo yes > link; /bin/rm -f unresolved; echo '${playbackPCM}' > pcm`);
  writeFileSync(flag('unresolved'), '');
  assert.equal((await audio.inspect()).pendingSpeakers.length, 1);
  await connect();
  assert.equal(readFileSync(flag('calls'), 'utf8'), 'profile\n');
  assert.equal((await audio.inspect()).speakers[0].connected, true);
});

test('BlueZ 正在读取服务时等待并只补一次 A2DP 请求', async t => {
  const { connect, flag } = await pairedSpeaker(t, `
    if ! test -f link; then
      echo yes > link
      echo 'Call failed: br-connection-busy' >&2
      exit 1
    fi
    echo '${playbackPCM}' > pcm`);
  await connect();
  assert.equal(readFileSync(flag('calls'), 'utf8'), 'profile\nprofile\n');
});

test('试听遇到阻塞的 ALSA 写入时强制结束解码进程并报告超时', async t => {
  const stub = 'case "$*" in *bluealsa:*) exec /bin/sleep 60 ;; *) exit 0 ;; esac';
  const { load, track } = await installedAudio(t, stub, stub);
  const audio = await load();
  const abort = new AbortController();
  const guard = setTimeout(() => abort.abort(), 15000);
  try {
    await assert.rejects(audio.play(track, '12:34:56:78:9A:BC', 15, abort.signal, 5), /试听超时/);
  } finally { clearTimeout(guard); }
});
