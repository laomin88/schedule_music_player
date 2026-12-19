import { execFile, spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { openTrack } from './media.mjs';
import { readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const exec = promisify(execFile);
const env = { PATH: process.env.PATH, LC_ALL: 'C.UTF-8', HOME: process.env.HOME };
const mac = /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const audioSink = /0000110b-0000-1000-8000-00805f9b34fb/i;
const plain = s => s.replace(/\x1b\[[0-9;]*m/g, '');
const run = async (command, args, signal, timeout = 4000) =>
  plain((await exec(command, args, { timeout, maxBuffer: 65536, signal, env })).stdout);

export function devices(output) {
  return plain(output).split('\n').flatMap(line => {
    const [, address, name] = /^Device (\S+) (.+)$/.exec(line.trim()) || [];
    return mac.test(address) ? [{ address, name: name.slice(0, 100) }] : [];
  });
}

export async function inspect() {
  const issues = [];
  const controllers = (await readdir('/sys/class/bluetooth').catch(() => [])).filter(d => /^hci\d+$/.test(d));
  const [info, ffmpeg, bluealsa] = await Promise.all([
    run('bluetoothctl', ['show']).catch(e => e.code === 'ENOENT' ? null : ''),
    run('ffmpeg', ['-hide_banner', '-devices']).catch(() => ''),
    run('bluealsa-aplay', ['-L']).catch(e => e.code === 'ENOENT' ? null : false),
  ]);
  let speakers = [];
  if (!controllers.length && !info?.includes('Controller ')) issues.push('系统未识别蓝牙适配器，请检查硬件和驱动。');
  if (info === null) issues.push('缺少 BlueZ 的 bluetoothctl。');
  else if (!info.includes('Controller ')) issues.push('无法访问蓝牙控制器，请检查 bluetooth 服务和权限。');
  else if (!/Powered:\s+yes/.test(info)) issues.push('NAS 蓝牙未开启。');
  else {
    try {
      let paired = await run('bluetoothctl', ['devices', 'Paired']).catch(() => '');
      if (!devices(paired).length) paired = await run('bluetoothctl', ['paired-devices']).catch(() => '');
      const candidates = devices(paired);
      speakers = (await Promise.all(candidates.slice(0, 64).map(async d => {
        const details = await run('bluetoothctl', ['info', d.address]).catch(() => '');
        if (!/Paired:\s+yes/.test(details) || !audioSink.test(details)) return null;
        return { ...d, connected: /Connected:\s+yes/.test(details) };
      }))).filter(Boolean);
    } catch { issues.push('无法查询已配对音箱。'); }
  }
  if (bluealsa === null) issues.push('缺少 BlueALSA，请检查 bluez-alsa-utils。');
  if (bluealsa === false) issues.push('无法访问 BlueALSA，请检查服务和 audio 组权限。');
  if (!/^\s*\S*E\s+alsa\s/m.test(ffmpeg)) issues.push('需要支持 ALSA 输出的 FFmpeg。');
  return { issues, speakers, controllers, canSearch: !!info && /Powered:\s+yes/.test(info) };
}

// Only use sightings from this scan. "devices" also includes stale BlueZ cache entries.
export async function discover(signal) {
  const lines = await run('bluetoothctl', ['--timeout', '10', 'scan', 'bredr'], signal, 14000)
    .catch(error => {
      if (error.code === 'ENOENT') throw new Error('NAS 缺少 BlueZ，请安装 bluetoothctl。');
      if (/Discovery started|Discovering: yes/.test(error.stdout) && !error.killed) return plain(error.stdout);
      throw new Error('搜索失败，请检查 NAS 蓝牙适配器和听屿的蓝牙权限。');
    });
  if (/Failed to start discovery|No default controller|NotAuthorized/i.test(lines)) {
    throw new Error('无法开始搜索，请检查 NAS 蓝牙是否开启及听屿的蓝牙权限。');
  }
  const seen = new Set();
  const start = lines.search(/Discovery started|Discovering:\s+yes/);
  for (const line of lines.slice(Math.max(0, start)).split(/[\r\n]/)) {
    const [, event, address] = /^\s*\[(NEW|CHG|DEL)\]\s+Device (\S+)/.exec(line) || [];
    if (!mac.test(address)) continue;
    if (event === 'DEL') seen.delete(address);
    else if (seen.size < 40) seen.add(address);
  }
  // Before pairing, many speakers advertise their device class but no service UUIDs yet.
  async function candidate(address) {
    const info = await run('bluetoothctl', ['info', address], signal, 2000).catch(() => '');
    const kind = Number(/Class:\s*(0x[\da-f]+)/i.exec(info)?.[1]);
    if (!/Paired:\s+no/.test(info) || (!audioSink.test(info) && (kind & 0x1f00) !== 0x400 &&
        !/Icon:\s+(audio-|headset|headphones)/i.test(info))) return null;
    const name = /(?:Alias|Name):[ \t]+(.+)/.exec(info)?.[1]?.trim().slice(0,100) || '蓝牙音频设备';
    return { address, name };
  }
  const nearby = [], addresses = [...seen];
  while (addresses.length) {
    signal.throwIfAborted();
    const batch = await Promise.all(addresses.splice(0, 5).map(candidate));
    nearby.push(...batch.filter(Boolean));
  }
  return nearby;
}

export async function pair(address, signal) {
  if (!mac.test(address)) throw new Error('请重新搜索音箱。');
  const info = () => run('bluetoothctl', ['info', address], signal)
    .catch(() => { throw new Error('设备已不在附近，请重新搜索。'); });
  const before = await info();
  // Some versions of bluetoothctl remove an existing bond if "pair" is repeated.
  if (!/Paired:\s+yes/.test(before)) {
    if (!/Paired:\s+no/.test(before)) throw new Error('请重新搜索音箱。');
    await run('bluetoothctl', ['--agent', 'NoInputNoOutput', 'pair', address], signal, 28000)
      .catch(() => {});
  }
  for (let i = 0; i < 8; i++) {
    signal.throwIfAborted();
    const after = await info();
    if (!/Paired:\s+yes/.test(after)) throw new Error('配对失败。请让音箱进入配对模式，确认无需输入 PIN 码后重试。');
    if (audioSink.test(after)) return;
    await sleep(400, undefined, { signal });
  }
  throw new Error('已配对，但未找到可播放音乐的 A2DP 服务。');
}

export async function connect(address, signal) {
  if (!mac.test(address)) throw new Error('请先选择已配对的蓝牙音箱。');
  const info = async () => run('bluetoothctl', ['info', address], signal)
    .catch(() => { throw new Error('无法访问 BlueZ，请检查蓝牙服务和适配器。'); });
  const before = await info();
  if (!/Paired:\s+yes/.test(before) || !audioSink.test(before)) {
    throw new Error('音箱未配对或不支持 A2DP。');
  }
  if (!/Connected:\s+yes/.test(before)) {
    await run('bluetoothctl', ['connect', address], signal, 15000).catch(() => {});
    if (!/Connected:\s+yes/.test(await info())) throw new Error('连接失败，请确认音箱开机、在附近且未被其他设备占用。');
  }
  // The audio transport can appear slightly after BlueZ reports Connected.
  for (let i = 0; i < 8; i++) {
    const pcm = await run('bluealsa-aplay', ['-L'], signal)
      .catch(() => { throw new Error('无法读取 BlueALSA 输出，请检查服务和 audio 组权限。'); });
    if (pcm.split('\n').some(line => line.toUpperCase().includes(address) && /a2dp/i.test(line))) return;
    await sleep(400, undefined, { signal });
  }
  throw new Error('音箱没有可用的 A2DP 声道，请检查 BlueALSA 的 a2dp-source。');
}

export function ffmpegArgs(address, volume, seconds, position = 0, speed = 1) {
  if (!Number.isFinite(position) || position < 0 || position > 604800 ||
      ![0.75, 1, 1.25, 1.5, 1.75, 2].includes(speed)) throw new Error('播放进度或倍速无效。');
  if (!mac.test(address) || !Number.isInteger(volume) || volume < 1 || volume > 100) throw new Error('音箱或音量无效。');
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror',
    '-protocol_whitelist', 'file', '-format_whitelist', 'mp3,flac,ogg,wav,aac,mov,matroska,asf',
    ...(position ? ['-ss', String(position)] : []), '-i', '/proc/self/fd/3', '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '44100',
    '-af', 'volume=' + (volume / 100) + (speed === 1 ? '' : ',atempo=' + speed), ...(seconds ? ['-t', String(seconds)] : []),
    '-f', 'alsa', 'bluealsa:DEV=' + address + ',PROFILE=a2dp'];
}

export function play(track, address, volume, signal, seconds, position, speed) {
  signal.throwIfAborted();
  const args = ffmpegArgs(address, volume, seconds, position, speed);
  let fd;
  let child;
  try {
    // Pass an already verified, seekable file to the decoder. Never reopen a user-supplied path.
    fd = openTrack(track).fd;
    child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe', fd], env });
  } catch {
    throw new Error('曲目无法读取，请刷新曲库并检查目录授权。');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return new Promise((resolve, reject) => {
    // A stopped or superseded run must release the speaker even if FFmpeg stalls.
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    let detail = '';
    child.stderr.on('data', chunk => { detail = (detail + chunk).slice(-1024); });
    child.on('error', () => reject(new Error('无法启动 FFmpeg，请检查安装和执行权限。')));
    child.on('close', code => {
      signal.removeEventListener('abort', stop);
      if (code === 0 || signal.aborted) return resolve();
      console.error('FFmpeg:', detail);
      reject(new Error('播放失败，请检查曲目格式、音箱连接与 BlueALSA 服务。'));
    });
  });
}
