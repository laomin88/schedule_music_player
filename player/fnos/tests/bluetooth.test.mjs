import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

test('搜索只保留本轮可用音箱，配对后复核状态并避免重复配对', async t => {
  const bin = mkdtempSync(join(tmpdir(), 'tingyu-discovery-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const tool = join(bin, 'bluetoothctl');
  const address = '12:34:56:78:9A:BC';
  writeFileSync(tool, `#!/bin/sh
case "$1" in
  --timeout)
    test "$*" = "--timeout 10 scan bredr" || exit 1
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
    echo 'Name: 客厅音箱'
    case "$2" in
      00:*) echo 'Class: 0x000540'; echo 'Paired: no'; exit 0 ;;
      11:*) echo 'Class: 0x240414'; echo 'Paired: yes'; exit 0 ;;
    esac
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
  assert.deepEqual(await audio.discover(signal), [{ address, name: '客厅音箱' }]);
  await assert.rejects(audio.pair('invalid', signal), /重新搜索/);
  await assert.rejects(audio.pair(address, signal), /配对失败/);
  writeFileSync(tool + '.allow', '');
  await audio.pair(address, signal);
  assert.ok(existsSync(tool + '.bond'));
  await audio.pair(address, signal);
  assert.equal(existsSync(tool + '.repeated'), false);
});
