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
