import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { openTrack } from './media.mjs';
import { readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const exec = promisify(execFile);
const env = { PATH: process.env.PATH, LC_ALL: 'C.UTF-8', HOME: process.env.HOME };
const mac = /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const sinkUUID = '0000110b-0000-1000-8000-00805f9b34fb';
const audioSink = /^\s*UUID:.*\b0000110b-0000-1000-8000-00805f9b34fb\b/im;
const paired = /^\s*Paired:\s+yes\b/m;
const bonded = /^\s*Bonded:\s+yes\b/m;
const connected = /^\s*Connected:\s+yes\b/m;
// bluealsa-aplay -L can list both directions with the same DEV and PROFILE.
// BlueALSA 4 prints the direction at the end of the next (indented) line.
function hasTransport(list, address) {
  if (typeof list !== 'string') return false;
  const lines = list.split(/\r?\n/);
  return lines.some((line, i) => {
    if (!/^bluealsa:/i.test(line)) return false;
    const fields = line.slice('bluealsa:'.length).toUpperCase().split(',');
    return fields.includes('DEV=' + address) && fields.includes('PROFILE=A2DP') &&
      !/^\s+.*,\s*capture\s*$/i.test(lines[i + 1] || '');
  });
}
// BlueZ 5.66 wraps ANSI colour codes in Readline's non-printing markers,
// even when stdout is a pipe. Strip both so [NEW], [CHG] and [DEL] match.
const plain = s => s.replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x01\x02]/g, '');
const run = async (command, args, signal, timeout = 4000, maxBuffer = 65536) =>
  plain((await exec(command, args, { timeout, maxBuffer, signal, env })).stdout);

const bundled = join(import.meta.dirname, '../bin/ffmpeg');
const silence = join(import.meta.dirname, '../bin/silence.wav');
let decoder;

// Probe the same output code used by scheduled playback, without opening a speaker.
// A successful device listing alone does not exercise the loader, filters or PCM.
async function detectDecoder(signal) {
  let failure;
  for (const command of ['ffmpeg', bundled]) {
    if (command === bundled && !existsSync(bundled)) continue;
    try {
      if (existsSync(silence)) {
        await run(command, outputArgs(silence, 'null', 1, null, 0, 1.25), signal);
      } else {
        const list = await run(command, ['-hide_banner', '-devices'], signal);
        if (!/^\s*\S*E\s+alsa\s/m.test(list)) throw new Error('ALSA');
      }
      decoder = command;
      return command;
    } catch (error) {
      signal?.throwIfAborted();
      failure = error;
    }
  }
  decoder = undefined;
  if (failure?.code === 'ENOENT') throw new Error('未找到 FFmpeg，请安装含蓝牙播放组件的听屿。');
  if (failure?.code === 'EACCES') throw new Error('无法执行 FFmpeg，请检查听屿安装目录的执行权限。');
  if (/libasound\.so/.test(failure?.stderr)) throw new Error('缺少 ALSA 运行库，请检查 libasound2。');
  throw new Error('FFmpeg 未通过 ALSA 输出检测，请检查音频组件和 ALSA 配置。');
}

export function devices(output) {
  return plain(output).split('\n').flatMap(line => {
    const [, raw, name] = /^Device\s+(\S+)\s+(.+)$/.exec(line.trim()) || [];
    const address = raw?.toUpperCase();
    return mac.test(address) ? [{ address, name: name.slice(0, 100) }] : [];
  });
}

export async function inspect() {
  const issues = [];
  const controllers = (await readdir('/sys/class/bluetooth').catch(() => [])).filter(d => /^hci\d+$/.test(d));
  const [info, ffmpeg, bluealsa] = await Promise.all([
    run('bluetoothctl', ['show']).catch(e => e.code === 'ENOENT' ? null : ''),
    detectDecoder().catch(error => error),
    run('bluealsa-aplay', ['-L']).catch(e => e.code === 'ENOENT' ? null : false),
  ]);
  let speakers = [], pendingSpeakers = [];
  if (!controllers.length && !info?.includes('Controller ')) issues.push('系统未识别蓝牙适配器，请检查硬件和驱动。');
  if (info === null) issues.push('缺少 BlueZ 的 bluetoothctl。');
  else if (!info.includes('Controller ')) issues.push('无法访问蓝牙控制器，请检查 bluetooth 服务和权限。');
  else if (!/Powered:\s+yes/.test(info)) issues.push('NAS 蓝牙未开启。');
  else {
    try {
      const list = await run('bluetoothctl', ['devices', 'Paired']).catch(() => null);
      let candidates = devices(list || '');
      if (!candidates.length) {
        const legacy = await run('bluetoothctl', ['paired-devices']).catch(() => null);
        if (list === null && legacy === null) issues.push('无法查询已配对音箱。');
        candidates = devices(legacy || '');
      }
      let unreadable = false;
      const checked = await Promise.all(candidates.slice(0, 64).map(async d => {
        const details = await run('bluetoothctl', ['info', d.address]).catch(() => '');
        if (!/^\s*Paired:\s+(yes|no)/m.test(details)) unreadable = true;
        if (!paired.test(details)) return null;
        if (!audioSink.test(details)) return isAudioDevice(details) ? { pending: d } : null;
        return { ...d, connected: connected.test(details) && hasTransport(bluealsa, d.address) };
      }));
      speakers = checked.filter(d => d && !d.pending);
      pendingSpeakers = checked.flatMap(d => d?.pending ? [d.pending] : []);
      if (unreadable && !speakers.length) issues.push('部分已配对设备的信息读取失败，请重新检测。');
    } catch { issues.push('无法查询已配对音箱。'); }
  }
  if (bluealsa === null) issues.push('缺少 BlueALSA，请检查 bluez-alsa-utils。');
  if (bluealsa === false) issues.push('无法访问 BlueALSA，请检查服务和 audio 组权限。');
  if (ffmpeg instanceof Error) issues.push(ffmpeg.message);
  return { issues, speakers, pendingSpeakers, controllers, canSearch: !!info && /Powered:\s+yes/.test(info),
    audioSource: !info || !/^\s*UUID:/m.test(info) ? null :
      /^\s*UUID:.*\b0000110a-0000-1000-8000-00805f9b34fb\b/im.test(info),
    decoder: ffmpeg instanceof Error ? null : ffmpeg === bundled ? 'bundled' : 'system' };
}

// Class and service UUIDs can be absent until pairing. Only an Audio Sink
// service confirmed after pairing qualifies as a saved playback output.
const majorClass = info => Number(/^\s*Class:\s*(0x[\da-f]+|\d+)/im.exec(info)?.[1]) & 0x1f00;
const isAudioDevice = info => audioSink.test(info) || majorClass(info) === 0x400 ||
  /^\s*Icon:\s+(audio-|headset|headphones)/im.test(info);

function deviceKind(info) {
  if (paired.test(info) || bonded.test(info)) return 'paired';
  if (!/^\s*Paired:\s+no/m.test(info)) return 'unavailable';
  const major = majorClass(info);
  if (isAudioDevice(info)) return 'audio';
  if ((major && major !== 0x1f00) || /^\s*Icon:\s+input-|^Device \S+ \(random\)/im.test(info)) return 'other';
  return 'unknown';
}

// In the Debian 12 build of bluetoothctl 5.66, "scan bredr" can start a
// mixed scan without sending SetDiscoveryFilter. Setting the transport in
// the scan menu first makes the filter explicit on the same D-Bus client.
async function classicScan566(seconds, options) {
  const task = exec('bluetoothctl', [], options);
  const input = task.child.stdin;
  // A startup error may close the pipe before the first write. The child
  // result below reports startup, filter and discovery failures.
  input.on('error', () => {});
  input.write('menu scan\ntransport bredr\nback\nscan on\n');
  const stop = setTimeout(() => input.end('scan off\nquit\n'), seconds * 1000);
  try {
    const { stdout } = await task;
    return plain(stdout);
  } finally { clearTimeout(stop); }
}

async function scanDevices(signal, classic) {
  const seconds = classic ? 38 : 15;
  const menu = classic && /\b5\.66\b/.test(await run('bluetoothctl', ['--version'], signal).catch(() => ''));
  signal.throwIfAborted();
  let output;
  try {
    const timeout = (seconds + 4) * 1000, maxBuffer = 1024 * 1024;
    output = menu ? await classicScan566(seconds, { signal, timeout, maxBuffer, env }) :
      await run('bluetoothctl', ['--timeout', String(seconds), 'scan', classic ? 'bredr' : 'on'],
        signal, timeout, maxBuffer);
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'ENOENT') throw new Error('NAS 缺少 BlueZ，请安装 bluetoothctl。');
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('蓝牙搜索数据过多，请稍后重试。');
    if (error.killed) throw new Error('NAS 蓝牙搜索超时，请检查蓝牙服务后重试。');
    output = plain((error.stdout || '') + '\n' + (error.stderr || ''));
  }
  const lines = output.split(/[\r\n]/).map(line => line.trim().replace(/^\[[^\]]+\]#\s*/, ''));
  if (classic && lines.some(line => /^(?:.*org\.bluez\.Error\.NotSupported|Invalid argument|Invalid command|Failed to set discovery filter|SetDiscoveryFilter failed)/i.test(line))) {
    throw new Error('NAS 未能启动经典蓝牙搜索，请检查适配器是否支持 BR/EDR，或改用普通搜索。');
  }
  if (lines.some(line => /^(Failed to start discovery|No default controller|SetDiscoveryFilter failed|Failed to set discovery filter|org\.bluez\.Error)/i.test(line))) {
    throw new Error('无法开始搜索，请检查 NAS 蓝牙是否开启及听屿的蓝牙权限。');
  }
  const start = lines.findIndex(line => /^(Discovery started|(?:\[CHG\]\s+Controller \S+ )?Discovering:\s+yes)$/i.test(line));
  if (start < 0) throw new Error('未能确认 NAS 已开始搜索，请检查 BlueZ 服务和蓝牙权限。');
  if (menu && !lines.includes('SetDiscoveryFilter success')) {
    throw new Error('NAS 未确认经典蓝牙搜索模式，请改用普通搜索。');
  }

  // bluetoothctl prints cached [NEW] entries on startup. Only keep events
  // after discovery starts, including RSSI changes for previously seen devices.
  const seen = new Map();
  for (const line of lines.slice(start + 1)) {
    const [, event, raw, value = ''] = /^(?:\[(NEW|CHG|DEL)\]\s+)?Device\s+(\S+)(?:\s+(.+))?$/.exec(line) || [];
    const address = raw?.toUpperCase();
    if (!mac.test(address)) continue;
    if (event === 'DEL') {
      seen.set(address, null);
      continue;
    }
    const name = event === 'CHG' ? /^(?:Alias|Name):\s+(.+)/.exec(value)?.[1] : value;
    seen.set(address, name?.slice(0, 100) || seen.get(address) || '');
  }
  return seen;
}

// Unpaired devices can lose their RSSI when discovery stops. Read BlueZ while
// it is still scanning. This is optional on systems without busctl or JSON.
async function radioSnapshot(signal) {
  try {
    const raw = await run('busctl', ['--system', '--json=short', 'call', 'org.bluez', '/',
      'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects'], signal, 1500, 2 * 1024 * 1024);
    const [objects] = JSON.parse(raw).data;
    const adapters = Object.keys(objects).filter(path => objects[path]['org.bluez.Adapter1']);
    // Don't merge observations from a different controller.
    if (adapters.length !== 1) return null;
    const path = adapters[0];
    const readings = new Map();
    for (const [key, value] of Object.entries(objects)) {
      const device = value['org.bluez.Device1'];
      const address = device?.Address?.data;
      if (!key.startsWith(path + '/') || !mac.test(address)) continue;
      const rssi = device.RSSI?.data;
      if (!Number.isInteger(rssi) || rssi < -127 || rssi > 20) continue;
      const name = device.Name?.data || device.Alias?.data || '';
      readings.set(address, { rssi, name: name.slice(0, 100) });
    }
    return { path, scanning: objects[path]['org.bluez.Adapter1'].Discovering?.data === true, readings };
  } catch { return null; }
}

async function classicInquiry(signal) {
  const initial = await radioSnapshot(signal);
  signal.throwIfAborted();
  if (!initial) return scanDevices(signal, true);
  const fresh = new Map();
  const stop = new AbortController();
  const watching = (async () => {
    while (!stop.signal.aborted) {
      await sleep(4500, undefined, { signal: stop.signal }).catch(() => {});
      if (stop.signal.aborted) return;
      const current = await radioSnapshot(stop.signal);
      if (current?.path !== initial.path || !current.scanning) continue;
      for (const [address, { name, rssi }] of current.readings) {
        if (initial.readings.get(address)?.rssi !== rssi) fresh.set(address, name);
      }
    }
  })();
  let seen;
  try { seen = await scanDevices(signal, true); }
  finally { stop.abort(); await watching; }
  for (const [address, name] of fresh) {
    if (!seen.has(address) || seen.get(address) === '') seen.set(address, name);
  }
  return seen;
}

export async function discover(signal, classic = false) {
  const named = (address, value) => value && value.toUpperCase().replaceAll('-', ':') !== address;
  async function snapshot() {
    const output = await run('bluetoothctl', ['devices'], signal, 2000).catch(() => null);
    if (output === null || /^(Failed|No default controller|Invalid command)/m.test(output)) return null;
    return devices(output);
  }
  const before = await snapshot();
  const seen = await (classic ? classicInquiry(signal) : scanDevices(signal, false));
  // Some versions omit live events. A snapshot alone contains stale devices,
  // so only supplement events with addresses new since the start of this scan.
  if (before) {
    const cached = new Set(before.map(d => d.address));
    for (const { address, name } of await snapshot() || []) {
      if (seen.get(address) === '' || (!cached.has(address) && !seen.has(address))) seen.set(address, name);
    }
  }
  async function describe([address, label]) {
    const info = await run('bluetoothctl', ['info', address], signal, 2000).catch(() => '');
    const names = [...info.matchAll(/^\s*(?:Name|Alias):[ \t]+(.+)/gm)].map(m => m[1].trim().slice(0, 100));
    const name = [...names, label].find(value => named(address, value));
    return { address, name: name || label || address, kind: deviceKind(info) };
  }
  const nearby = [];
  const entries = [...seen].filter(([, name]) => name !== null).slice(0, 64);
  while (entries.length) {
    signal.throwIfAborted();
    nearby.push(...await Promise.all(entries.splice(0, 5).map(describe)));
  }
  // A speaker can report its audio class but no name in the inquiry.
  // Ask only those speakers, after discovery stops. Remote Name Request
  // doesn't pair or change the system alias. Bound the entire extra wait.
  if (classic) {
    const missing = nearby.filter(d => d.kind === 'audio' && !named(d.address, d.name));
    const deadline = Date.now() + 12000;
    for (let attempt = 0; missing.length && attempt < 3; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const d = missing.shift();
      signal.throwIfAborted();
      try {
        const output = await run('hcitool', ['name', d.address], signal, Math.min(6500, left));
        const name = output.trim().split(/[\r\n]/)[0].slice(0, 100);
        if (named(d.address, name)) d.name = name;
        else missing.push(d);
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'EACCES') break;
      }
    }
  }
  signal.throwIfAborted();
  return nearby;
}

// On BlueZ 5.66 a one-shot pair can report success without saving a bond.
// Keep the agent alive in the same session only for the selected device.
async function pairWithAgent(address, signal) {
  const task = exec('bluetoothctl', ['--agent', 'NoInputNoOutput'], { signal, timeout: 35000, env });
  const { stdin, stdout } = task.child;
  stdin.on('error', () => {});
  let sent = false, buffer = '';
  stdout.on('data', chunk => {
    buffer = (buffer + chunk).slice(-4096);
    const text = plain(buffer);
    if (stdin.writableEnded || signal.aborted) return;
    if (!sent && /^(?:\[[^\r\n]*\]#\s*)?Agent registered\s*$/m.test(text)) {
      sent = true;
      buffer = '';
      stdin.write('pair ' + address + '\n');
    } else if (/Pairing successful|Failed to pair|Failed to register agent|not available|Enter PIN|Confirm passkey/.test(text)) {
      stdin.end('quit\n');
    }
  });
  await task.catch(() => {});
  signal.throwIfAborted();
}

export async function pair(address, signal) {
  if (!mac.test(address)) throw new Error('请重新搜索音箱。');
  const info = () => run('bluetoothctl', ['info', address], signal)
    .catch(() => { throw new Error('设备已不在附近，请重新搜索。'); });
  const before = await info();
  // Some versions of bluetoothctl remove an existing bond if "pair" is repeated.
  const kind = deviceKind(before);
  if (kind !== 'paired') {
    if (kind === 'other' || kind === 'unavailable') throw new Error('无法确认这是可配对的音频设备，请重新搜索。');
    const version = await run('bluetoothctl', ['--version'], signal).catch(() => '');
    signal.throwIfAborted();
    if (/\b5\.66\b/.test(version)) await pairWithAgent(address, signal);
    else await run('bluetoothctl', ['--agent', 'NoInputNoOutput', 'pair', address], signal, 28000)
      .catch(() => {});
  }
  for (let i = 0; i < 8; i++) {
    signal.throwIfAborted();
    const after = await info();
    if (!paired.test(after)) throw new Error('配对失败。请让音箱进入配对模式，确认无需输入 PIN 码后重试。');
    if ((audioSink.test(after) || (bonded.test(after) && isAudioDevice(after))) &&
        !/^\s*Bonded:\s+no\b/m.test(after)) return;
    if (i === 7 && /^\s*Bonded:\s+no\b/m.test(after)) {
      throw new Error('本次连接未保存配对，断开后可能需要重新配对。');
    }
    await sleep(400, undefined, { signal });
  }
  throw new Error('已配对，但未找到可播放音乐的 A2DP 服务。');
}

async function devicePath(address, signal) {
  const paths = await run('busctl', ['--system', 'tree', '--list', 'org.bluez'], signal).catch(() => '');
  signal.throwIfAborted();
  const matches = paths.split('\n').filter(p => /^\/org\/bluez\/hci\d+\/dev_[0-9A-F_]+$/.test(p) &&
    p.endsWith('/dev_' + address.replaceAll(':', '_')));
  return matches.length === 1 ? matches[0] : null;
}

async function requestConnection(address, path, signal) {
  let detail;
  try {
    if (path) {
      await run('busctl', ['--system', '--timeout=12s', 'call', 'org.bluez', path,
        'org.bluez.Device1', 'ConnectProfile', 's', sinkUUID], signal, 13000);
      return 'ok';
    }
    detail = await run('bluetoothctl', ['connect', address], signal, 15000);
    if (!/Failed to connect/i.test(detail)) return 'ok';
  } catch (e) {
    signal.throwIfAborted();
    if (e.killed) return 'timeout';
    detail = plain((e.stderr || '') + '\n' + (e.stdout || ''));
  }
  // Only relay known failure categories. The CLI can also print nearby device names.
  if (/InProgress|in progress|br-connection-busy|already[- ]connected/i.test(detail)) return 'pending';
  if (/br-connection-page-timeout/i.test(detail)) return 'page-timeout';
  if (/br-connection-sdp-search/i.test(detail)) return 'discovery';
  if (/br-connection-aborted-by-remote/i.test(detail)) return 'remote';
  if (/Authentication|auth-failed|key-missing/i.test(detail)) return 'auth';
  if (/timeout|timed out|no reply/i.test(detail)) return 'timeout';
  if (/denied|not authorized|not permitted/i.test(detail)) return 'denied';
  if (/profile-unavailable|not available|not[- ]supported|unknown method|unknown option/i.test(detail)) return 'unavailable';
  if (/refused|rejected/i.test(detail)) return 'refused';
  return 'failed';
}

export async function connect(address, signal) {
  if (!mac.test(address)) throw new Error('请先选择已配对的蓝牙音箱。');
  const info = async () => run('bluetoothctl', ['info', address], signal)
    .catch(() => {
      signal.throwIfAborted();
      throw new Error('无法访问 BlueZ，请检查蓝牙服务和适配器。');
    });
  const ready = async details => {
    if (!paired.test(details)) throw new Error('音箱配对已失效，请重新检测。');
    if (!connected.test(details) || !audioSink.test(details)) return false;
    const pcm = await run('bluealsa-aplay', ['-L'], signal).catch(() => {
      signal.throwIfAborted();
      throw new Error('无法读取 BlueALSA 输出，请检查服务和 audio 组权限。');
    });
    return hasTransport(pcm, address);
  };
  let current = await info();
  if (!paired.test(current) || !isAudioDevice(current)) {
    throw new Error('音箱未配对或不支持 A2DP。');
  }
  if (await ready(current)) return;
  // Device1.Connect can succeed with just a control profile. ConnectProfile
  // requests the classic Audio Sink and triggers SDP even without cached UUIDs.
  const path = await devicePath(address, signal);
  let linked = connected.test(current);
  let result = path ? await requestConnection(address, path, signal) : null;
  if (!linked && (!result || result === 'unavailable' || result === 'denied')) {
    result = await requestConnection(address, null, signal);
    current = await info();
    if (await ready(current)) return;
    linked = connected.test(current);
    if (linked && path) result = await requestConnection(address, path, signal);
  }
  // BlueZ can finish an outstanding request after its D-Bus reply. Allow time
  // for the link, service discovery and BlueALSA's playback PCM, in that order.
  const deadline = Date.now() + 8000;
  let retried = false;
  for (;;) {
    current = await info();
    if (await ready(current)) return;
    const online = connected.test(current);
    if (!online && (linked || (result !== 'ok' && result !== 'pending'))) break;
    linked ||= online;
    if (Date.now() >= deadline) break;
    if (online && path && result === 'pending' && !retried && deadline - Date.now() < 6000) {
      retried = true;
      result = await requestConnection(address, path, signal);
      continue;
    }
    await sleep(400, undefined, { signal });
  }
  if (result === 'page-timeout') throw new Error('蓝牙呼叫超时，音箱没有响应 NAS。请确认音箱处于可连接状态，未被其他设备占用。');
  if (result === 'auth') throw new Error('蓝牙认证失败，请检查音箱是否仍保留与 NAS 的配对。');
  if (result === 'discovery') throw new Error('未能读取音箱的蓝牙服务列表（SDP），请确认音箱可连接后重试。');
  if (result === 'remote') throw new Error('音箱中断了蓝牙连接，请确认未被其他设备占用。');
  if (result === 'timeout') throw new Error('蓝牙连接超时，未建立 A2DP 音频通道。请确认音箱可连接后重试。');
  if (result === 'denied') throw new Error('系统拒绝了 A2DP 连接请求，请检查听屿的蓝牙权限。');
  if (result === 'refused') throw new Error('音箱拒绝了蓝牙连接，请确认未被其他设备占用。');
  if (!connected.test(current)) throw new Error(linked
    ? '建立 A2DP 音频通道时蓝牙连接已断开，请检查音箱连接状态后重试。'
    : '连接失败，请确认音箱开机、在附近且未被其他设备占用。');
  if (!audioSink.test(current)) throw new Error('已配对，暂未确认音箱的 A2DP 音频服务。请稍后重试连接。');
  if (result === 'unavailable') throw new Error('蓝牙已连接，但 A2DP 服务暂不可用，请确认音箱已切换到蓝牙模式。');
  throw new Error('蓝牙已连接，但还没有这台音箱的 A2DP 播放通道。请稍后重新连接。');
}

export function ffmpegArgs(address, volume, seconds, position = 0, speed = 1) {
  if (!Number.isFinite(position) || position < 0 || position > 604800 ||
      ![0.75, 1, 1.25, 1.5, 1.75, 2].includes(speed)) throw new Error('播放进度或倍速无效。');
  if (!mac.test(address) || !Number.isInteger(volume) || volume < 1 || volume > 100) throw new Error('音箱或音量无效。');
  return outputArgs('/proc/self/fd/3', 'bluealsa:DEV=' + address + ',PROFILE=a2dp', volume, seconds, position, speed);
}

function outputArgs(input, output, volume, seconds, position, speed) {
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror',
    '-protocol_whitelist', 'file', '-format_whitelist', 'mp3,flac,ogg,wav,aac,mov,matroska,asf',
    ...(position ? ['-ss', String(position)] : []), '-i', input, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '44100',
    '-af', 'volume=' + (volume / 100) + (speed === 1 ? '' : ',atempo=' + speed), ...(seconds ? ['-t', String(seconds)] : []),
    '-f', 'alsa', output];
}

export async function play(track, address, volume, signal, seconds, position, speed) {
  signal.throwIfAborted();
  const args = ffmpegArgs(address, volume, seconds, position, speed);
  const command = decoder ?? await detectDecoder(signal);
  signal.throwIfAborted();
  let fd;
  let child;
  try {
    // Pass an already verified, seekable file to the decoder. Never reopen a user-supplied path.
    fd = openTrack(track).fd;
    child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe', fd], env });
  } catch {
    throw new Error('曲目无法读取，请刷新曲库并检查目录授权。');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return new Promise((resolve, reject) => {
    // A stopped or superseded run must release the speaker even if FFmpeg stalls.
    const stop = () => child.kill('SIGKILL');
    // -t bounds decoded media, not a blocked ALSA write or drain.
    let timedOut = false;
    const timer = seconds ? setTimeout(() => {
      timedOut = true;
      stop();
    }, seconds * 1000 + 3000) : undefined;
    signal.addEventListener('abort', stop, { once: true });
    let detail = '';
    child.stderr.on('data', chunk => { detail = (detail + chunk).slice(-1024); });
    child.on('error', () => reject(new Error('无法启动 FFmpeg，请检查安装和执行权限。')));
    child.on('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (timedOut && !signal.aborted) return reject(new Error('蓝牙试听超时，已停止。请检查音箱连接。'));
      if (code === 0 || signal.aborted) return resolve();
      console.error('FFmpeg:', detail);
      if (/Unknown PCM bluealsa|libasound_module_pcm_bluealsa/i.test(detail)) {
        return reject(new Error('无法加载 BlueALSA 播放插件，请检查 libasound2-plugin-bluez。'));
      }
      reject(new Error('播放失败，请检查曲目格式、音箱连接与 BlueALSA 服务。'));
    });
  });
}
