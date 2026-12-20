import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { closeSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { extname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { mediaType, openTrack, streamTrack } from './media.mjs';

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const M_SEARCH = Buffer.from('M-SEARCH * HTTP/1.1\r\n' +
  'HOST: ' + SSDP_ADDRESS + ':' + SSDP_PORT + '\r\n' +
  'MAN: "ssdp:discover"\r\nMX: 2\r\n' +
  'ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n');

// Real renderers use both RFC UUIDs and vendor IDs such as RINCON_ or tv-1.
// Keep only a short opaque token so URLs, control characters and XML cannot enter an id.
const UDN = /^uuid:[A-Za-z0-9._-]{1,64}$/i;
const AV = /^urn:schemas-upnp-org:service:AVTransport:\d+$/i;
const RC = /^urn:schemas-upnp-org:service:RenderingControl:\d+$/i;
const ACTION = /^[A-Za-z]{1,40}$/;
const FORBIDDEN_XML = /<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i;

const CACHE_TTL = 15000;
const SEARCH_TIMEOUT = 2600;
const HTTP_TIMEOUT = 4000;
const SOAP_TIMEOUT = 3000;
// A renderer may stop on its own key press. Ask for its position briefly; a
// slow or unsupported device must not delay the stop decision for long.
const POSITION_TIMEOUT = 1200;
const POSITION_SAMPLE_POLLS = 10;
const END_MARGIN = 2;
// A renderer that answers a NAS resume from 0:00 restarted the file instead of
// continuing. Seek back once only for a target clearly past that restart point.
const RESUME_RESET_SECONDS = 1;
const RESUME_TARGET_MIN = 2;
// A pause is expected to show up in the transport state quickly. Keep the
// intent only this long so a later genuine end is never mistaken for it.
const PAUSE_HOLD_MS = 15000;
// An explicit NAS resume is only real once the renderer reports PLAYING. A
// renderer that answers Play with HTTP 200 but keeps the same track paused or
// stopped is not continuing. Watch a few polls, with a time cap, before the
// engine takes its single guarded re-cast.
const RESUME_CONFIRM_SAMPLES = 2;
const RESUME_CONFIRM_MS = 3500;
// Some renderers report PLAYING immediately but keep the same position for a
// while (slow start) or never move at all. Trust a usable, same-track position
// only after it actually advances; allow a short grace with several valid
// samples before treating a frozen PLAYING as an ignored resume.
const RESUME_PROGRESS_SAMPLES = 3;
const RESUME_PROGRESS_MS = 4000;
// A device that loses GetPositionInfo after giving valid readings cannot be
// proven stuck. Fall back to the plain PLAYING confirmation after this many
// consecutive missing reads, never by re-casting blindly.
const RESUME_MISSING_SAMPLES = 3;
const RESUME_IDLE_STATES = new Set(['PAUSED_PLAYBACK', 'PAUSED', 'STOPPED', 'NO_MEDIA_PRESENT']);
const STOP_TIMEOUT = 2000;
const START_TIMEOUT = 15000;
const RENDERER_TTL = 10 * 60 * 1000;
const MAX_RENDERERS = 128;
const POLL_MS = 1000;
const POLL_START_MS = 300;
const MAX_BODY = 262144;
const MAX_CANDIDATES = 32;
const MAX_PACKETS = 100;

const cache = { at: -Infinity, devices: new Map() };
const renderers = new Map();

function userError(message) {
  const error = new Error(message);
  error.expose = true;
  return error;
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('已取消。');
  error.name = 'AbortError';
  return error;
}

function isLoopback(ip) {
  return isIPv4(ip) && Number(ip.split('.')[0]) === 127;
}

function ipInt(ip) {
  return ip.split('.').reduce((n, part) => ((n * 256) + Number(part)) >>> 0, 0);
}

function inSubnet(ip, { address, netmask }) {
  const mask = ipInt(netmask) >>> 0;
  return ((ipInt(ip) & mask) >>> 0) === ((ipInt(address) & mask) >>> 0);
}

function isUsableAddress(ip) {
  if (!isIPv4(ip)) return false;
  const first = Number(ip.split('.')[0]);
  if (isLoopback(ip) || ip === '0.0.0.0' || ip === '255.255.255.255') return false;
  return first < 224;
}

// Node rejects interface entries without a netmask. Only plain IPv4 LAN ranges are usable.
function lanInterfaces(raw) {
  const list = Array.isArray(raw) ? raw : Object.values(raw ?? {}).flat();
  const seen = new Set();
  return list.flatMap(item => {
    if (!item || (item.family !== 'IPv4' && item.family !== 4) || item.internal) return [];
    if (!isUsableAddress(item.address) || !isIPv4(item.netmask) || item.netmask === '0.0.0.0') return [];
    if (seen.has(item.address)) return [];
    seen.add(item.address);
    return [{ address: item.address, netmask: item.netmask }];
  });
}

function addressAllowed(ip, interfaces) {
  return isUsableAddress(ip) && interfaces.some(item => inSubnet(ip, item)) &&
    !interfaces.some(item => item.address === ip);
}

function normalizeIp(ip) {
  return typeof ip === 'string' ? ip.replace(/^::ffff:/i, '').replace(/^\[|\]$/g, '') : '';
}

// SSDP is only trusted while its LOCATION still points back at the responding host.
function validateLocation(raw, source, interfaces) {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  const ip = normalizeIp(source);
  if (!isUsableAddress(ip)) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:' || url.username || url.password) return null;
  if (!isIPv4(url.hostname) || ipInt(url.hostname) !== ipInt(ip)) return null;
  if (!addressAllowed(url.hostname, interfaces)) return null;
  return url.href;
}

function resolveBase(raw, location, interfaces) {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  let url;
  try { url = new URL(raw, location); } catch { return null; }
  if (url.protocol !== 'http:' || url.username || url.password) return null;
  const host = new URL(location).hostname;
  // URLBase may move the path, but never the device it belongs to.
  if (!isIPv4(url.hostname) || url.hostname !== host) return null;
  if (!addressAllowed(host, interfaces)) return null;
  return url.href;
}

function resolveControl(raw, location, interfaces) {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  let url;
  try { url = new URL(raw, location); } catch { return null; }
  if (url.protocol !== 'http:' || url.username || url.password) return null;
  if (!isIPv4(url.hostname)) return null;
  // A description may only control its own host, never another LAN device or the NAS.
  if (url.hostname !== new URL(location).hostname) return null;
  if (!addressAllowed(url.hostname, interfaces)) return null;
  return url.href;
}

function decodeXml(value) {
  return value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi,
    (match, dec, hex, name) => {
      if (name) return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()];
      const code = dec ? Number(dec) : Number.parseInt(hex, 16);
      if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    });
}

function xmlValue(block, tag) {
  const match = new RegExp('<(?:[\\w.-]+:)?' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + tag + '\\s*>', 'i')
    .exec(block);
  return match ? decodeXml(match[1]).trim() : undefined;
}

function xmlBlocks(block, tag) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + tag + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + tag + '\\s*>', 'gi');
  const blocks = [];
  let match;
  while ((match = re.exec(block)) && blocks.length < 128) blocks.push(match[1]);
  return blocks;
}

function parseHeaders(text) {
  if (typeof text !== 'string' || text.length > 8192) return null;
  const lines = text.split(/\r?\n/);
  if (!/^HTTP\/1\.[01]\s+200\b/i.test(lines[0] ?? '')) return null;
  const headers = {};
  for (let i = 1; i < lines.length && i < 64; i++) {
    const at = lines[i].indexOf(':');
    if (at <= 0) continue;
    const key = lines[i].slice(0, at).trim().toLowerCase();
    const value = lines[i].slice(at + 1).trim();
    if (!/^[a-z0-9-]{1,40}$/.test(key) || !value || value.length > 2048) continue;
    if (headers[key] === undefined) headers[key] = value;
  }
  return headers;
}

function parseUsn(value) {
  const first = typeof value === 'string' ? value.split('::')[0].trim() : '';
  return UDN.test(first) ? first : null;
}

function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
}

// Embedded devices may appear before the root service list. Remove balanced
// deviceList blocks instead of truncating everything that follows.
function stripDeviceLists(raw) {
  let text = raw;
  for (let round = 0; round < 8; round++) {
    const open = /<(?:\w+:)?deviceList\b[^>]*>/i.exec(text);
    if (!open) break;
    const tags = /<(\/?)(?:\w+:)?deviceList\b[^>]*>/gi;
    tags.lastIndex = open.index;
    let depth = 0;
    let end = -1;
    let match;
    while ((match = tags.exec(text))) {
      if (match[1]) {
        depth--;
        if (depth === 0) { end = tags.lastIndex; break; }
      } else if (!/\/>$/.test(match[0])) {
        depth++;
        if (depth > 16) break;
      }
    }
    if (end < 0) break;
    text = text.slice(0, open.index) + text.slice(end);
  }
  return text;
}

// Reject external entity expansion outright and resolve only same-host control URLs.
function parseDescription(raw, location, interfaces, fallbackUsn) {
  if (typeof raw !== 'string' || raw.length > MAX_BODY || FORBIDDEN_XML.test(raw)) return null;
  let host;
  try { host = new URL(location).hostname; } catch { return null; }
  if (!addressAllowed(host, interfaces)) return null;
  const root = stripDeviceLists(raw);
  let udn = xmlValue(root, 'UDN');
  if (!udn || !UDN.test(udn)) udn = fallbackUsn;
  if (!udn || !UDN.test(udn)) return null;
  const name = cleanName(xmlValue(root, 'friendlyName')) || 'DLNA 音乐设备';
  const baseRaw = xmlValue(root, 'URLBase');
  const base = baseRaw ? resolveBase(baseRaw, location, interfaces) : location;
  if (!base) return null;
  const services = xmlBlocks(root, 'service').slice(0, 32).map(block => ({
    type: xmlValue(block, 'serviceType'),
    control: xmlValue(block, 'controlURL'),
  }));
  const av = services.find(service => service.type && AV.test(service.type));
  const rc = services.find(service => service.type && RC.test(service.type));
  const avUrl = av && resolveControl(av.control, base, interfaces);
  if (!avUrl) return null;
  const rcUrl = rc && resolveControl(rc.control, base, interfaces);
  return {
    id: udn, name, address: host, location,
    av: { url: avUrl, type: av.type },
    rc: rcUrl ? { url: rcUrl, type: rc.type } : null,
  };
}

async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await task(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function destroyResponse(req, res) {
  try { res?.destroy(); } catch {}
  try { req?.destroy(); } catch {}
}

function fetchText(url, signal, timeout = HTTP_TIMEOUT) {
  return new Promise((resolve, reject) => {
    let req;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const fail = (code, message) => {
      const error = new Error(message);
      error.code = code;
      finish(reject, error);
    };
    const onAbort = () => { try { req?.destroy(); } catch {} fail('ABORT', '已取消。'); };
    const timer = setTimeout(() => { try { req?.destroy(); } catch {} fail('TIMEOUT', '设备未响应。'); }, timeout);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      req = request(url, { method: 'GET', agent: false,
        headers: { Accept: 'text/xml, application/xml', Connection: 'close' } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          destroyResponse(req, res);
          return fail('REDIRECT', '设备返回了重定向。');
        }
        if (res.statusCode !== 200) {
          destroyResponse(req, res);
          return fail('HTTP', '无法读取设备信息。');
        }
        if (normalizeIp(res.socket.remoteAddress) !== new URL(url).hostname) {
          destroyResponse(req, res);
          return fail('MISMATCH', '设备地址不一致。');
        }
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          raw += chunk;
          if (raw.length > MAX_BODY) {
            destroyResponse(req, res);
            fail('SIZE', '设备信息过大。');
          }
        });
        res.on('end', () => finish(resolve, raw));
        res.on('error', () => fail('NETWORK', '设备未响应。'));
      });
    } catch {
      return fail('NETWORK', '设备地址无效。');
    }
    req.on('timeout', () => { try { req.destroy(); } catch {} fail('TIMEOUT', '设备未响应。'); });
    req.on('error', () => fail('NETWORK', '设备未响应。'));
    req.end();
  });
}

async function fetchDescription(candidate, signal, interfaces) {
  const raw = await fetchText(candidate.location, signal);
  return parseDescription(raw, candidate.location, interfaces, candidate.usn);
}

function ssdpSearch(interfaces, signal) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const packets = [];
    let finished = false;
    const finish = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      for (const socket of sockets) {
        try { socket.close(); } catch {}
      }
      sockets.clear();
      if (error) reject(error);
      else resolve(packets);
    };
    const onAbort = () => finish(abortError(signal));
    const timer = setTimeout(() => finish(), SEARCH_TIMEOUT);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!interfaces.length) return finish();
    for (const iface of interfaces) {
      let socket;
      try { socket = createSocket({ type: 'udp4', reuseAddr: true }); } catch { continue; }
      sockets.add(socket);
      socket.unref();
      socket.on('error', () => {
        try { socket.close(); } catch {}
        sockets.delete(socket);
      });
      socket.on('message', (message, info) => {
        if (packets.length >= MAX_PACKETS) return;
        packets.push({ text: message.toString('utf8', 0, Math.min(message.length, 8192)),
          source: normalizeIp(info.address) });
      });
      socket.bind(0, iface.address, () => {
        try {
          socket.setMulticastTTL(2);
          socket.setMulticastInterface(iface.address);
        } catch {}
        try { socket.send(M_SEARCH, SSDP_PORT, SSDP_ADDRESS); } catch {}
        const again = setTimeout(() => {
          if (!finished) try { socket.send(M_SEARCH, SSDP_PORT, SSDP_ADDRESS); } catch {}
        }, 300);
        again.unref();
      });
    }
  });
}

function syncRenderers(devices) {
  const active = new Set();
  for (const device of devices) {
    active.add(device.id);
    let renderer = renderers.get(device.id);
    if (!renderer) {
      renderer = { id: device.id, address: '', name: '', av: null, rc: null, location: '',
        sessions: 0, lock: Promise.resolve() };
      renderers.set(device.id, renderer);
    }
    Object.assign(renderer, {
      name: device.name, address: device.address, av: device.av, rc: device.rc,
      location: device.location, updatedAt: adapters.now(),
    });
  }
  // Idle devices are not kept forever; an active session always stays pinned.
  const now = adapters.now();
  for (const [id, renderer] of renderers) {
    if (active.has(id) || (renderer.sessions ?? 0) > 0) continue;
    if (now - (renderer.updatedAt ?? 0) > RENDERER_TTL) renderers.delete(id);
  }
  if (renderers.size > MAX_RENDERERS) {
    const idle = [...renderers].filter(([, renderer]) => (renderer.sessions ?? 0) === 0)
      .sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0));
    for (const [id] of idle) {
      if (renderers.size <= MAX_RENDERERS) break;
      renderers.delete(id);
    }
  }
}

export async function discover(signal) {
  const interfaces = lanInterfaces(adapters.interfaces());
  if (!interfaces.length) throw userError('NAS 未连接可用的局域网，请检查网络。');
  signal?.throwIfAborted();
  const packets = await adapters.search(interfaces, signal);
  signal?.throwIfAborted();
  const candidates = [];
  const seen = new Set();
  for (const packet of Array.isArray(packets) ? packets.slice(0, MAX_PACKETS) : []) {
    if (candidates.length >= MAX_CANDIDATES) break;
    const headers = parseHeaders(packet?.text);
    if (!headers?.location) continue;
    const location = validateLocation(headers.location, packet.source, interfaces);
    if (!location) continue;
    const usn = parseUsn(headers.usn);
    const key = usn ?? location;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ location, usn });
  }
  const found = await mapLimit(candidates, 4, async candidate => {
    try { return await adapters.describe(candidate, signal, interfaces); }
    catch { return null; }
  });
  signal?.throwIfAborted();
  const byId = new Map();
  for (const device of found) {
    if (device && typeof device === 'object' && UDN.test(device.id) && !byId.has(device.id)) {
      byId.set(device.id, device);
    }
  }
  const devices = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  cache.at = adapters.now();
  cache.devices = new Map(devices.map(device => [device.id, device]));
  syncRenderers(devices);
  return devices.map(({ id, name, address }) => ({ id, name, address }));
}

export async function connect(id, signal) {
  if (typeof id !== 'string' || !UDN.test(id)) throw userError('请重新选择音乐设备。');
  signal?.throwIfAborted();
  let device = cache.devices.get(id);
  if (!device || adapters.now() - cache.at > CACHE_TTL) {
    await discover(signal);
    device = cache.devices.get(id);
  }
  if (!device) throw userError('设备已离线或不在同一局域网，请重新搜索。');
  const renderer = renderers.get(id);
  if (!renderer) throw userError('设备已离线或不在同一局域网，请重新搜索。');
  return renderer;
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g,
    character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);
}

function buildSoap(serviceType, action, args) {
  if (!ACTION.test(action)) throw userError('设备操作无效。');
  const fields = Object.entries(args)
    .map(([name, value]) => '<' + name + '>' + escapeXml(value) + '</' + name + '>').join('');
  return '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"' +
    ' s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    '<u:' + action + ' xmlns:u="' + escapeXml(serviceType) + '">' + fields +
    '</u:' + action + '></s:Body></s:Envelope>';
}

function soapRequest(url, serviceType, action, args, signal, timeout = SOAP_TIMEOUT) {
  const body = buildSoap(serviceType, action, args);
  return new Promise((resolve, reject) => {
    let req;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const fail = (code, message) => {
      const error = new Error(message);
      error.code = code;
      finish(reject, error);
    };
    const onAbort = () => { try { req?.destroy(); } catch {} fail('ABORT', '已取消。'); };
    const timer = setTimeout(() => { try { req?.destroy(); } catch {} fail('TIMEOUT', '设备未响应。'); }, timeout);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      req = request(url, { method: 'POST', agent: false, headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        'Content-Length': Buffer.byteLength(body),
        SOAPACTION: '"' + serviceType + '#' + action + '"',
        Connection: 'close',
      } }, res => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          destroyResponse(req, res);
          return fail('REDIRECT', '设备返回了重定向。');
        }
        if (res.statusCode !== 200) {
          destroyResponse(req, res);
          return fail('FAULT', '设备拒绝了播放请求。');
        }
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          raw += chunk;
          if (raw.length > MAX_BODY) {
            destroyResponse(req, res);
            fail('SIZE', '设备响应过大。');
          }
        });
        res.on('end', () => finish(resolve, raw));
        res.on('error', () => fail('NETWORK', '设备未响应。'));
      });
    } catch {
      return fail('NETWORK', '设备地址无效。');
    }
    req.on('timeout', () => { try { req.destroy(); } catch {} fail('TIMEOUT', '设备未响应。'); });
    req.on('error', () => fail('NETWORK', '设备未响应。'));
    req.end(body);
  });
}

function controlUrl(service, address) {
  if (!service || typeof service.url !== 'string' || typeof service.type !== 'string') return null;
  let url;
  try { url = new URL(service.url); } catch { return null; }
  if (url.protocol !== 'http:' || url.username || url.password || url.hostname !== address) return null;
  return url;
}

function assertRenderer(renderer) {
  if (!renderer || typeof renderer !== 'object' || !isIPv4(renderer.address)) {
    throw userError('请重新选择音乐设备。');
  }
  const av = renderer.av;
  if (!av || !AV.test(av.type ?? '') || !controlUrl(av, renderer.address)) {
    throw userError('设备不支持 DLNA 音乐投放。');
  }
}

// Endpoints come from the session snapshot, never from a renderer another
// discovery may have rewritten.
function command(endpoint, action, args, signal, timeout = SOAP_TIMEOUT) {
  const service = action === 'SetVolume' ? endpoint.rc : endpoint.av;
  if (!service || !ACTION.test(action)) throw userError('设备不支持该操作。');
  return adapters.soap(service.url, service.type, action, args, signal, timeout);
}

// One device must never see a stale Stop after a newer SetAVTransportURI.
function enqueue(renderer, task) {
  const previous = renderer.lock && typeof renderer.lock.then === 'function'
    ? renderer.lock : Promise.resolve();
  const run = previous.then(task, task);
  renderer.lock = run.then(() => {}, () => {});
  return run;
}

function friendly(error) {
  // Takeover ends the session without being reported as a playback failure.
  if (error?.expose || error?.takeover) return error;
  switch (error?.code) {
    case 'FAULT': return new Error('设备拒绝了播放请求，请检查设备状态。');
    case 'REDIRECT': return new Error('设备返回了重定向，已拒绝。');
    case 'NETWORK':
    case 'TIMEOUT':
    case 'MISMATCH': return new Error('设备未响应，请检查电源和网络。');
    default: return new Error('投放失败，请检查设备和网络。');
  }
}

// A renderer may keep reporting PLAYING after an external track change. Accept
// opaque or rewritten URLs, but a different path means it is no longer ours.
function sameTrackUrl(remote, local) {
  if (typeof remote !== 'string' || !remote) return true;
  let url;
  try { url = new URL(remote); } catch { return true; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || remote === local) return true;
  try { return new URL(local).pathname === url.pathname; } catch { return false; }
}

// Only a parseable URL can prove that a reported position belongs to our cast.
// An empty or opaque TrackURI must never be used as evidence that playback is
// stuck, or the NAS would re-cast over a renderer that simply hides the field.
function trustedTrackUrl(remote) {
  if (typeof remote !== 'string' || !remote) return false;
  try {
    const url = new URL(remote);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch { return false; }
}

// UPnP times are HH:MM:SS; devices may zero or omit them once stopped.
function parseTime(value) {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d{1,3}):([0-5]\d):([0-5]\d)(?:\.\d+)?$/.exec(value.trim());
  if (!match) return NaN;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function formatTime(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return [hours, minutes, rest].map(part => String(part).padStart(2, '0')).join(':');
}

function buildDidl(track, url, size) {
  const title = cleanName(track.title) || '音频';
  const type = mediaType(track.path) || 'audio/mpeg';
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"' +
    ' xmlns:dc="http://purl.org/dc/elements/1.1/"' +
    ' xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="0" parentID="-1" restricted="1">' +
    '<dc:title>' + escapeXml(title) + '</dc:title>' +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    '<res protocolInfo="http-get:*:' + escapeXml(type) + ':*"' +
    (Number.isSafeInteger(size) && size >= 0 ? ' size="' + size + '"' : '') +
    '>' + escapeXml(url) + '</res></item></DIDL-Lite>';
}

async function setVolume(endpoint, volume, signal) {
  if (!endpoint.rc || !RC.test(endpoint.rc.type ?? '') || !controlUrl(endpoint.rc, endpoint.address)) return;
  // Speaker volume is a courtesy call. Never let it break ordinary playback.
  await command(endpoint, 'SetVolume',
    { InstanceID: 0, Channel: 'Master', DesiredVolume: volume }, signal).catch(() => {});
}

function selectLocalAddress(remote, interfaces) {
  if (!isIPv4(remote)) throw userError('设备地址无效。');
  const match = interfaces.find(item => inSubnet(remote, item));
  if (!match) throw userError('NAS 与音箱不在同一局域网，无法投放。');
  return match.address;
}

function safeExtension(path) {
  const extension = extname(typeof path === 'string' ? path : '').toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(extension) ? extension : '';
}

function openMedia(track, receiver, localAddress) {
  let file;
  try { file = openTrack(track); }
  catch { throw userError('曲目无法读取，请刷新曲库并检查目录授权。'); }
  const size = file.size;
  closeSync(file.fd);
  if (!isIPv4(localAddress) || !isIPv4(receiver)) throw userError('无法开放投放连接。');
  const route = '/d/' + randomBytes(24).toString('hex') + safeExtension(track.path);
  const sockets = new Set();
  let open = true;
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (normalizeIp(req.socket.remoteAddress ?? '') !== receiver) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end();
        return;
      }
      if ((req.url ?? '').split('?')[0] !== route) {
        res.writeHead(404);
        res.end();
        return;
      }
      streamTrack(req, res, track);
    });
    const close = () => {
      if (!open) return;
      open = false;
      try { server.close(); } catch {}
      server.closeAllConnections?.();
      for (const socket of sockets) {
        try { socket.destroy(); } catch {}
      }
      sockets.clear();
    };
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.on('error', () => {
      if (!open) return;
      close();
      reject(userError('无法开放投放连接，请检查 NAS 防火墙和网络。'));
    });
    server.listen(0, localAddress, () => {
      if (!open) return;
      const { port } = server.address();
      resolve({ url: 'http://' + localAddress + ':' + port + route, size,
        mime: mediaType(track.path) || 'audio/mpeg', close });
    });
  });
}

// onState reports renderer-initiated transport changes: 'playing' or 'paused'.
// Older callers pass a bare callback and never receive a state argument, which
// still means the stream started.
export async function play(track, renderer, volume, signal, seconds, position = 0, speed = 1, onState, controls) {
  if (seconds !== null && seconds !== undefined) throw userError('DLNA 不支持试听。');
  if (speed !== 1) throw userError('DLNA 投放不支持倍速。');
  if (!Number.isFinite(position) || position < 0 || position > 604800) throw userError('播放进度无效。');
  if (!Number.isInteger(volume) || volume < 0 || volume > 100) throw userError('音量无效。');
  assertRenderer(renderer);
  // Pin this session to the device as it was discovered. A later search may
  // move the shared renderer, but this session's Stop must reach the old host.
  const endpoint = {
    address: renderer.address,
    av: { url: renderer.av.url, type: renderer.av.type },
    rc: renderer.rc ? { url: renderer.rc.url, type: renderer.rc.type } : null,
  };
  signal?.throwIfAborted();
  let local;
  try { local = adapters.localAddress(renderer.address, adapters.interfaces()); }
  catch (error) { throw error?.expose ? error : userError('NAS 与音箱不在同一局域网，无法投放。'); }
  let media;
  try { media = await adapters.media(track, renderer.address, local); }
  catch (error) { throw error?.expose ? error : userError('曲目无法读取或无法开放投放连接。'); }

  let opened = true;
  let stopQueued = false;
  let natural = false;
  // At most one explicit NAS resume is awaiting renderer confirmation. A new
  // pause, abort, stop or replacement session settles it and can never let a
  // late wait act on newer playback.
  let resumeWait = null;
  const settleResumeWait = (outcome, error) => {
    const wait = resumeWait;
    if (!wait || wait.done) return;
    resumeWait = null;
    wait.done = true;
    if (outcome === 'ignored') wait.reject(error);
    else if (outcome === 'aborted') wait.reject(abortError(signal));
    else wait.resolve(outcome === 'playing');
  };
  const closeMedia = () => {
    if (!opened) return;
    opened = false;
    try { media.close(); } catch {}
  };
  const queueStop = () => {
    if (stopQueued) return;
    stopQueued = true;
    enqueue(renderer, () => command(endpoint, 'Stop', { InstanceID: 0 }, undefined, STOP_TIMEOUT))
      .catch(() => {});
  };
  const onAbort = () => {
    // A pending resume can never re-cast into an aborted session.
    settleResumeWait('aborted');
    // Release the URL before any network cleanup can wait on the device.
    closeMedia();
    queueStop();
  };
  if (signal?.aborted) {
    closeMedia();
    return;
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  renderer.sessions = (renderer.sessions ?? 0) + 1;

  try {
    const metadata = buildDidl(track, media.url, media.size);
    await enqueue(renderer, async () => {
      await setVolume(endpoint, volume, signal);
      await command(endpoint, 'SetAVTransportURI',
        { InstanceID: 0, CurrentURI: media.url, CurrentURIMetaData: metadata }, signal);
      let seeked = position === 0;
      const seek = () => command(endpoint, 'Seek',
        { InstanceID: 0, Unit: 'REL_TIME', Target: formatTime(position) }, signal);
      if (position > 0) {
        try {
          await seek();
          seeked = true;
        } catch (error) {
          if (signal?.aborted || error?.code !== 'FAULT') throw error;
        }
      }
      await command(endpoint, 'Play', { InstanceID: 0, Speed: '1' }, signal);
      if (!seeked) {
        try { await seek(); }
        catch (error) {
          if (signal?.aborted) throw error;
          if (error?.code !== 'FAULT') throw error;
          throw userError('设备不支持跳转进度。');
        }
      }
    });

    let playing = false;
    let paused = false;
    // A guarded recovery re-cast must also prove the renderer really advances.
    // A device that answers with PLAYING forever but never moves would
    // otherwise look like a successful recovery until the user notices.
    const verify = controls?.recover === true
      ? { startedAt: 0, valid: 0, missing: 0, stalled: 0, done: false,
        baseRel: NaN, sawPositive: false, trusted: false }
      : null;
    // An accepted NAS Pause may make the renderer report STOPPED before the
    // next transport poll. Remember the intent so that STOPPED is held as a
    // pause instead of being mistaken for the end of the track.
    let pauseRequested = false;
    // Polls issue outside the command lock, so one already on the wire when
    // Pause is accepted still answers PLAYING. The epoch lets only a poll
    // started after the acceptance clear the pause intent.
    let pauseEpoch = 0;
    let pauseRequestedAt = 0;
    // Consecutive NAS resume taps share one Play and one confirmation wait.
    let resumeTask = null;
    let resumeEpoch = 0;
    let resumeIntent = 0;
    // A NAS resume may meet a renderer that restarted the file at 0:00. The
    // pending target lets the first PLAYING confirmation restore the position.
    let resumePending = false;
    let resumeTarget = NaN;
    // A resume Play was issued since the last pause. A later STOPPED that
    // matches the end of this same track is a natural finish, not a pause.
    let resumeTried = false;
    let playingSince = 0;
    let endured = false;
    let misses = 0;
    let lastState = '';
    let stateSince = adapters.now();
    // The start timeout only covers "asked to play, not started yet". A renderer
    // paused by its own key, even before the first PLAYING frame, keeps the
    // session alive for as long as the user leaves it paused.
    let startSince = stateSince;
    let lastReported = '';
    const report = (state, seconds) => {
      // A position read at pause time may refine the frozen offset; it must not
      // turn repeated transport polls into progress resets.
      const calibrated = state === 'paused' && Number.isFinite(seconds);
      if (state === lastReported && !calibrated) return;
      lastReported = state;
      try { onState?.(state, seconds); } catch {}
    };
    // The renderer switched to unrelated media. End this session without
    // sending Stop to someone else's playback or advancing the NAS queue.
    const takeover = position => {
      natural = true;
      const error = new Error('设备已切换到其他播放内容，已停止投放。');
      error.takeover = true;
      if (Number.isFinite(position)) error.position = position;
      return error;
    };
    // A track can end without the renderer ever exposing a usable duration, so
    // sample progress occasionally while it plays. When the renderer stops, the
    // last valid sample plus time actually spent playing (pauses excluded)
    // still tells an early stop from the real end after the device has zeroed
    // its position fields.
    const sample = { position, duration: NaN, at: null };
    let samplePolls = 0;
    let sampleFailures = 0;
    const usable = value => Number.isFinite(value) && value >= 0;
    // adapters.now() is milliseconds; sampled positions are seconds.
    const estimatedPosition = now => sample.at === null || !usable(sample.position)
      ? NaN : sample.position + Math.max(0, now - sample.at) / 1000;
    // While paused, time keeps running but playback does not: takeover and
    // error reports must use the frozen position, never add paused seconds.
    const currentPosition = now => paused ? sample.position : estimatedPosition(now);
    const freezeSample = now => {
      if (sample.at !== null && usable(sample.position)) {
        sample.position += Math.max(0, now - sample.at) / 1000;
      }
      sample.at = now;
    };
    async function readPosition() {
      try {
        const xml = await command(endpoint, 'GetPositionInfo', { InstanceID: 0 }, signal, POSITION_TIMEOUT);
        const duration = parseTime(xmlValue(xml, 'TrackDuration'));
        if (usable(duration) && duration > 0) sample.duration = duration;
        return { rel: parseTime(xmlValue(xml, 'RelTime')),
          duration: usable(duration) && duration > 0 ? duration : NaN,
          uri: xmlValue(xml, 'TrackURI') ?? '' };
      } catch {
        if (!signal?.aborted) sampleFailures++;
        return null;
      }
    }
    async function sampleProgress() {
      if (sampleFailures >= 2) return;
      const read = await readPosition();
      if (!read || signal?.aborted) return;
      sampleFailures = 0;
      const now = adapters.now();
      const estimate = estimatedPosition(now);
      if (read.uri && !sameTrackUrl(read.uri, media.url)) throw takeover(estimate);
      // A zeroed RelTime mid-track is a device quirk, not real progress.
      sample.position = usable(read.rel) && (read.rel > 0 || !usable(estimate))
        ? read.rel : estimate;
      sample.at = now;
    }
    async function classifyStopped() {
      const estimate = estimatedPosition(adapters.now());
      const read = await readPosition();
      if (signal?.aborted) return { verdict: 'abort' };
      const duration = read && usable(read.duration) ? read.duration : sample.duration;
      // Stopped devices often return a zeroed RelTime; prefer the last valid
      // sample in that case, but trust a real reported position otherwise.
      const position = read && usable(read.rel) && (read.rel > 0 || !usable(estimate))
        ? read.rel : estimate;
      if (usable(duration) && duration > 0 && usable(position)) {
        // Another source's track can also be near its end; check it first so
        // its finish is never mistaken for ours and used to advance the queue.
        if (read?.uri && !sameTrackUrl(read.uri, media.url)) return { verdict: 'foreign', position };
        if (position >= duration - END_MARGIN) return { verdict: 'end' };
        return { verdict: 'early', position };
      }
      // No usable progress at all: keep the usual natural-end behavior.
      return { verdict: 'unknown' };
    }
    // A device reading may reveal a position further than the local estimate.
    // Merge it upward so a re-cast resumes from what the renderer really
    // reported, never from an older sample or the front end's estimate.
    const calibrate = rel => {
      if (!usable(rel) || !(rel > 0)) return;
      if (!usable(sample.position) || rel > sample.position) {
        sample.position = rel;
        sample.at = adapters.now();
      }
    };
    // One shared rule for proof of playback: PLAYING alone is not proof because
    // some renderers keep the frozen position after acknowledging Play. The
    // first fresh reading is only a baseline; a later forward move confirms.
    // A stall can only be proven with a parseable same-track URI plus a real
    // positive position. Missing, empty or constant-zero positions are limited
    // to a bounded fallback instead of a blind re-cast.
    const moved = (rel, baseline) => usable(rel) && Number.isFinite(baseline) &&
      rel > baseline + 0.25;
    const trusted = read => Boolean(read && trustedTrackUrl(read.uri) &&
      sameTrackUrl(read.uri, media.url));
    // An explicit NAS resume is confirmed only when the same track's position
    // actually moves forward. Returns 'playing' once confirmed, 'abort' when
    // the session ended, and 'waiting'/'ignored' otherwise. 'ignored' leaves
    // the single guarded re-cast to the engine.
    async function confirmResumeProgress(wait) {
      const elapsed = adapters.now() - wait.startedAt;
      const read = await readPosition();
      if (signal?.aborted) return 'abort';
      // A pause, abort or newer resume settled this wait; never act for it.
      if (resumeWait !== wait || wait.done) return 'cancelled';
      if (read?.uri && !sameTrackUrl(read.uri, media.url)) {
        settleResumeWait('cancelled');
        throw takeover(currentPosition(adapters.now()));
      }
      const rel = read && usable(read.rel) ? read.rel : NaN;
      if (trusted(read)) wait.trusted = true;
      // A renderer that restarted the same URI at 0:00 needs the frozen
      // position restored once. That Seek is not evidence of playback.
      if (resumePending && Number.isFinite(resumeTarget) && usable(rel)) {
        if (rel <= RESUME_RESET_SECONDS) {
          try {
            await command(endpoint, 'Seek',
              { InstanceID: 0, Unit: 'REL_TIME', Target: formatTime(resumeTarget) }, signal);
            if (signal?.aborted) return 'abort';
            if (resumeWait !== wait || wait.done) return 'cancelled';
            calibrate(resumeTarget);
            wait.baseRel = resumeTarget;
            wait.maxRel = Math.max(wait.maxRel, resumeTarget);
            wait.valid = Math.max(wait.valid, 1);
          } catch (error) {
            if (signal?.aborted) return 'abort';
            if (resumeWait !== wait || wait.done) return 'cancelled';
          }
          resumePending = false;
          resumeTarget = NaN;
          return 'waiting';
        }
        // The renderer continued from a real position on its own.
        resumePending = false;
        resumeTarget = NaN;
      }
      if (!usable(rel)) {
        wait.missing++;
        // An empty or unsupported position reply cannot prove the renderer is
        // stuck. Degrade to the plain PLAYING confirmation after a bounded
        // wait instead of re-casting a device that hides its progress.
        if (wait.valid === 0 && elapsed >= RESUME_CONFIRM_MS) {
          settleResumeWait('playing');
          return 'playing';
        }
        if (wait.valid > 0 && wait.missing >= RESUME_MISSING_SAMPLES &&
            elapsed >= RESUME_PROGRESS_MS) {
          settleResumeWait('playing');
          return 'playing';
        }
        return 'waiting';
      }
      wait.missing = 0;
      if (rel > 0) wait.sawPositive = true;
      if (!Number.isFinite(wait.baseRel)) {
        // The first fresh reading is the baseline. The local estimate may lag
        // the real pause point, so it must never make a stale reading look
        // like progress; use it only to calibrate the re-cast target.
        wait.baseRel = rel;
        wait.maxRel = rel;
        wait.valid = 1;
        calibrate(rel);
        return 'waiting';
      }
      if (rel < wait.baseRel - 1) {
        // The renderer jumped backwards (not to 0:00, already handled above).
        // Rebase instead of treating the restart as progress or as a stall.
        wait.baseRel = rel;
        wait.stalled = 0;
        return 'waiting';
      }
      wait.valid++;
      wait.maxRel = Math.max(wait.maxRel, rel);
      if (moved(rel, wait.baseRel)) {
        calibrate(rel);
        settleResumeWait('playing');
        return 'playing';
      }
      wait.stalled++;
      if (wait.valid >= RESUME_PROGRESS_SAMPLES && wait.stalled >= 2 &&
          elapsed >= RESUME_PROGRESS_MS) {
        // Re-check the latest state before concluding the renderer is stuck.
        // A pause or stop that arrived during the reads wins, and an unclear
        // answer starts another window instead of risking a wrong re-cast.
        let verdict = '';
        try {
          const xml = await command(endpoint, 'GetTransportInfo', { InstanceID: 0 }, signal);
          verdict = String(xmlValue(xml, 'CurrentTransportState') ?? '').toUpperCase();
        } catch (error) {
          if (signal?.aborted) return 'abort';
        }
        if (signal?.aborted) return 'abort';
        if (resumeWait !== wait || wait.done) return 'cancelled';
        if (RESUME_IDLE_STATES.has(verdict)) {
          // The listener paused or stopped again; keep the frozen position.
          resumePending = false;
          resumeTarget = NaN;
          settleResumeWait('cancelled');
          return 'cancelled';
        }
        if (verdict !== 'PLAYING') {
          wait.samples = 0;
          wait.startedAt = adapters.now();
          return 'waiting';
        }
        if (!wait.trusted || !wait.sawPositive) {
          // The renderer gives no reliable same-track position, so a stall
          // cannot be proven. Keep the bounded compatibility: report playing
          // after the grace rather than re-casting blindly.
          if (elapsed < RESUME_PROGRESS_MS + RESUME_CONFIRM_MS) return 'waiting';
          settleResumeWait('playing');
          return 'playing';
        }
        const error = new Error('设备未继续播放，正在按暂停位置重新投放。');
        error.resumeIgnored = true;
        const position = Math.max(usable(sample.position) ? sample.position : 0, wait.maxRel);
        if (position > 0) error.position = position;
        settleResumeWait('ignored', error);
        return 'ignored';
      }
      return 'waiting';
    }
    // A guarded recovery re-cast must prove real progress too, so a renderer
    // that keeps reporting PLAYING without moving ends in a visible error
    // instead of a silent, motionless "playing" session. Returns true once the
    // cast may be reported as playing (proven progress, or a bounded fallback
    // for a device that exposes no usable position).
    async function verifyRecoveryPlaying() {
      if (!verify || verify.done) return true;
      if (!verify.startedAt) verify.startedAt = adapters.now();
      const elapsed = adapters.now() - verify.startedAt;
      const read = await readPosition();
      if (signal?.aborted) return false;
      if (read?.uri && !sameTrackUrl(read.uri, media.url)) {
        throw takeover(currentPosition(adapters.now()));
      }
      if (trusted(read)) verify.trusted = true;
      const rel = read && usable(read.rel) ? read.rel : NaN;
      if (!usable(rel)) {
        verify.missing++;
        // A device that exposes no usable position cannot be checked. Stop
        // verifying after a bounded wait rather than failing a cast that may
        // be audible or re-casting it in a loop.
        if ((verify.valid === 0 && elapsed >= RESUME_CONFIRM_MS) ||
            (verify.valid > 0 && verify.missing >= RESUME_MISSING_SAMPLES &&
              elapsed >= RESUME_PROGRESS_MS) ||
            elapsed >= RESUME_PROGRESS_MS + RESUME_CONFIRM_MS) {
          verify.done = true;
          return true;
        }
        return false;
      }
      verify.missing = 0;
      if (rel > 0) verify.sawPositive = true;
      if (!Number.isFinite(verify.baseRel)) {
        // The first reading after the re-cast is the baseline; the position
        // handed to Seek is not proof that the renderer actually advanced.
        verify.baseRel = rel;
        verify.valid = 1;
        calibrate(rel);
        return false;
      }
      if (rel < verify.baseRel - 1) {
        verify.baseRel = rel;
        verify.stalled = 0;
        verify.valid = 1;
        calibrate(rel);
        return false;
      }
      verify.valid++;
      if (moved(rel, verify.baseRel)) {
        verify.done = true;
        calibrate(rel);
        return true;
      }
      verify.stalled++;
      if (verify.valid >= RESUME_PROGRESS_SAMPLES && verify.stalled >= 2 &&
          elapsed >= RESUME_PROGRESS_MS) {
        if (!verify.trusted || !verify.sawPositive) {
          // Without a trustworthy same-track URI and a real position the stall
          // cannot be proven; fall back to a bounded PLAYING confirmation.
          if (elapsed < RESUME_PROGRESS_MS + RESUME_CONFIRM_MS) return false;
          verify.done = true;
          return true;
        }
        verify.done = true;
        throw userError('设备未继续播放，请检查音箱或电视。');
      }
      return false;
    }
    // A NAS resume from a renderer-side pause reuses this session: no new URI,
    // no seek and no re-cast, so the device continues from its frozen position.
    if (controls && typeof controls === 'object') {
      // NAS pause and resume stay on this session when the renderer supports
      // AVTransport Pause; otherwise the engine releases it and re-casts.
      controls.pause = async () => {
        if (signal?.aborted) return false;
        // A new pause supersedes any resume still waiting for confirmation.
        // Its Play, reads and promises belong to the old intent: settle them
        // now and drop the shared task so a later resume issues a new Play
        // instead of being deduplicated onto the cancelled attempt.
        resumeIntent++;
        resumePending = false;
        resumeTarget = NaN;
        resumeTried = false;
        settleResumeWait('cancelled');
        resumeTask = null;
        // Mark first: the Pause command and the next transport poll race, and a
        // renderer may answer STOPPED before enqueue() resolves.
        pauseRequested = true;
        pauseRequestedAt = adapters.now();
        // Bump before sending and again once accepted: polls on the wire during
        // either window capture an older epoch and cannot clear the intent.
        pauseEpoch++;
        try {
          await enqueue(renderer, () => {
            if (signal?.aborted) throw abortError(signal);
            return command(endpoint, 'Pause', { InstanceID: 0 }, signal);
          });
          pauseEpoch++;
        } catch (error) {
          pauseRequested = false;
          throw error;
        }
        return true;
      };
      controls.resume = () => {
        if (signal?.aborted) return Promise.resolve(false);
        // Consecutive taps share one Play and one confirmation wait.
        if (resumeTask) return resumeTask;
        const intent = resumeIntent;
        // Only a NAS resume from a known pause can need the position restored.
        const fromPause = paused || pauseRequested;
        if (fromPause) {
          resumePending = true;
          resumeTried = true;
          // A pause not yet confirmed by a poll leaves the local sample behind
          // the real point; estimate forward while the renderer may still be
          // playing. A confirmed pause keeps its frozen, device-reported value.
          const base = paused ? sample.position : estimatedPosition(adapters.now());
          resumeTarget = usable(base) && base > RESUME_TARGET_MIN ? base : NaN;
        }
        // If the renderer never confirmed a pause it may still be playing; a
        // Play is harmless and lets the next poll report the real state.
        if (!paused) lastReported = '';
        const task = (async () => {
          await enqueue(renderer, () => {
            if (signal?.aborted) throw abortError(signal);
            return command(endpoint, 'Play', { InstanceID: 0, Speed: '1' }, signal);
          });
          if (!fromPause) return true;
          if (signal?.aborted) throw abortError(signal);
          // A pause issued while Play was on the wire wins; do not wait for an
          // outcome that belongs to an older intent.
          if (intent !== resumeIntent) return false;
          // HTTP 200 only means Play was accepted. Wait for the renderer's own
          // transport poll to confirm PLAYING before claiming a resume.
          resumeEpoch++;
          return new Promise((resolve, reject) => {
            // No local estimate is trusted as the baseline: the first fresh
            // device reading is. That reading may be ahead of the frozen
            // estimate, and treating it as forward motion would falsely
            // confirm a renderer that never moved.
            resumeWait = { epoch: resumeEpoch, startedAt: adapters.now(), samples: 0,
              done: false, resolve, reject, sawPlaying: false, valid: 0, stalled: 0,
              missing: 0, baseRel: NaN, maxRel: -Infinity, sawPositive: false,
              trusted: false };
          });
        })();
        resumeTask = task;
        const clear = () => { if (resumeTask === task) resumeTask = null; };
        task.then(clear, clear);
        return task;
      };
    }
    for (;;) {
      if (signal?.aborted) return;
      if (!playing && !paused && adapters.now() - startSince >= START_TIMEOUT) {
        throw userError('设备未开始播放，请检查音箱或电视。');
      }
      let state = '';
      let status = '';
      const pollEpoch = pauseEpoch;
      const resumePollEpoch = resumeEpoch;
      try {
        const xml = await command(endpoint, 'GetTransportInfo', { InstanceID: 0 }, signal);
        state = String(xmlValue(xml, 'CurrentTransportState') ?? '').toUpperCase();
        status = String(xmlValue(xml, 'CurrentTransportStatus') ?? '').toUpperCase();
      } catch (error) {
        if (signal?.aborted) return;
        if (++misses >= 4) throw userError('设备离线或已关闭。');
        await adapters.pause(POLL_MS, signal);
        continue;
      }
      // A renderer can report STOPPED on error. Report the failure instead of
      // pretending the track ended and moving on.
      if (status === 'ERROR_OCCURRED') {
        throw userError('设备播放出错，请检查音箱或电视。');
      }
      if (state !== lastState) {
        lastState = state;
        stateSince = adapters.now();
      }
      if (state === 'TRANSITIONING' && adapters.now() - stateSince >= START_TIMEOUT) {
        throw userError('设备长时间未进入播放状态，请检查音箱或电视。');
      }
      if (!['PLAYING', 'STOPPED', 'NO_MEDIA_PRESENT', 'PAUSED_PLAYBACK', 'PAUSED',
        'PAUSED_RECORDING', 'TRANSITIONING', 'RECORDING'].includes(state)) {
        if (++misses >= 4) throw userError('设备未返回播放状态，请检查设备。');
      } else {
        misses = 0;
      }
      if (state === 'PLAYING') {
        // Only a poll started after the accepted Play can answer for it. An
        // in-flight poll from before must neither confirm a resume nor make
        // the frozen UI look like playback. A pause followed by a quick resume
        // may not have reached the paused branch yet, so gate on the wait
        // itself instead of the local paused flag.
        const resume = resumeWait && !resumeWait.done ? resumeWait : null;
        const intentAtPoll = resumeIntent;
        if (resume && resume.epoch !== resumePollEpoch) {
          await adapters.pause(POLL_MS, signal);
          continue;
        }
        // A renderer may acknowledge Play and report PLAYING while still
        // frozen at the pause position. Keep the UI paused until the same
        // track's position actually moves (or the device offers no progress,
        // which falls back to the plain PLAYING confirmation).
        let resumed = true;
        if (resume) {
          resume.sawPlaying = true;
          const outcome = await confirmResumeProgress(resume);
          if (outcome === 'abort') return;
          resumed = outcome === 'playing';
        }
        if (resumed) {
          // Only a poll started after the device accepted the Pause proves it
          // ignored the request; an earlier in-flight PLAYING must not clear it.
          if (pauseRequested && pollEpoch === pauseEpoch) pauseRequested = false;
          // A pause ended. Confirm it is still our media before claiming a resume;
          // a foreign URL means the renderer was taken over by another source.
          if (paused) {
            const read = await readPosition();
            if (signal?.aborted) return;
            // A pause or newer resume that arrived during the read owns the
            // session now; this old confirmation must not calibrate or seek.
            if (intentAtPoll !== resumeIntent) {
              await adapters.pause(POLL_MS, signal);
              continue;
            }
            if (read?.uri && !sameTrackUrl(read.uri, media.url)) {
              // Paused time is not playback: report the frozen position.
              throw takeover(currentPosition(adapters.now()));
            }
            if (resumePending) {
              resumePending = false;
              const target = resumeTarget;
              resumeTarget = NaN;
              // A renderer that dropped the URI and restarted from 0:00 needs one
              // Seek back to where the NAS paused. A device that resumed at the
              // same position itself is left alone.
              if (Number.isFinite(target) && usable(read?.rel) &&
                  read.rel <= RESUME_RESET_SECONDS) {
                try {
                  await command(endpoint, 'Seek',
                    { InstanceID: 0, Unit: 'REL_TIME', Target: formatTime(target) }, signal);
                  sample.position = target;
                  sample.at = adapters.now();
                } catch (error) {
                  if (signal?.aborted) return;
                }
              }
            }
          }
          if (!playing || paused) {
            playingSince = adapters.now();
            // Paused time is not play time: continue estimating from here.
            sample.at = adapters.now();
          }
          if (sample.at === null) sample.at = adapters.now();
          playing = true;
          paused = false;
          // A guarded recovery cast stays "connecting" until the same track's
          // progress really moves (or the device exposes no usable position).
          // Reporting PLAYING first would claim sound that never comes and only
          // fail several seconds later.
          if (verify && !verify.done) {
            const confirmed = await verifyRecoveryPlaying();
            if (signal?.aborted) return;
            if (!confirmed) {
              await adapters.pause(POLL_MS, signal);
              continue;
            }
            // The verified cast starts playing now; frozen time is not counted.
            playingSince = adapters.now();
            sample.at = adapters.now();
          }
          // Only transitions are reported; repeated PLAYING polls must not reset
          // the position estimate or log another start.
          report('playing');
          if (sampleFailures < 2 && samplePolls++ % POSITION_SAMPLE_POLLS === 0) {
            await sampleProgress();
            if (signal?.aborted) return;
          }
        }
      } else if (state === 'PAUSED_PLAYBACK' || state === 'PAUSED') {
        pauseRequested = false;
        // A pause observed by the user wins over a recovery health check.
        if (verify) verify.done = true;
        if (!paused) {
          const now = adapters.now();
          freezeSample(now);
          paused = true;
          startSince = now;
          report('paused');
          // One short read refines the frozen position without delaying the
          // paused state itself. Unsupported devices keep the local estimate.
          void readPosition().then(read => {
            if (!read || signal?.aborted || !paused || !usable(read.rel)) return;
            // A zero with no known duration means the device exposes nothing.
            const known = (usable(read.duration) && read.duration > 0) ||
              (usable(sample.duration) && sample.duration > 0);
            if (!(read.rel > 0 || known)) return;
            sample.position = read.rel;
            sample.at = adapters.now();
            report('paused', read.rel);
          });
        }
      } else if (state === 'STOPPED' || state === 'NO_MEDIA_PRESENT') {
        // Some renderers report a pause on their own key as STOPPED. Once an
        // early stop is recognized, repeated STOPPED polls stay paused instead
        // of later being taken for a finished track and advancing the queue.
        if (playing && !paused) {
          if (!endured && adapters.now() - playingSince < 800) {
            // A just-started renderer can briefly report STOPPED while it
            // switches input. This must not end a recovery health check.
            endured = true;
          } else if (pauseRequested && adapters.now() - pauseRequestedAt <= PAUSE_HOLD_MS) {
            // The NAS asked for Pause and the renderer answers with STOPPED.
            // Read the real position once (some renderers still expose it on
            // STOPPED); a device without GetPositionInfo keeps the estimate.
            // Either way, hold this track and let a later NAS resume continue
            // it instead of advancing the queue.
            if (verify) verify.done = true;
            const read = await readPosition();
            if (signal?.aborted) return;
            const now = adapters.now();
            freezeSample(now);
            const estimate = usable(sample.position) ? sample.position : NaN;
            if (read && usable(read.rel) && (read.rel > 0 || !usable(estimate))) {
              sample.position = read.rel;
              sample.at = now;
            }
            pauseRequested = false;
            paused = true;
            startSince = now;
            report('paused', usable(sample.position) ? sample.position : undefined);
          } else {
            const verdict = await classifyStopped();
            if (verdict.verdict === 'abort') return;
            if (verdict.verdict === 'foreign') throw takeover(verdict.position);
            // A real stop or early pause ends the recovery health check; a
            // natural end closes the session below.
            if (verify) verify.done = true;
            if (verdict.verdict === 'early') {
              const now = adapters.now();
              freezeSample(now);
              sample.position = verdict.position;
              sample.at = now;
              paused = true;
              startSince = now;
              report('paused', verdict.position);
            } else {
              natural = true;
              return;
            }
          }
        } else if (paused && resumeTried && resumeWait?.sawPlaying) {
          // The renderer reported PLAYING for our resume and is now STOPPED,
          // which may be the track reaching its end. Only a trusted same-track
          // reading at the end proves a natural finish; an early stop, an
          // unreadable position or a taken over renderer stays paused and is
          // never re-cast over the user's pause. A STOPPED that still predates
          // the resume Play is left to the resume confirmation below.
          resumeTried = false;
          const verdict = await classifyStopped();
          if (verdict.verdict === 'abort') return;
          if (verdict.verdict === 'foreign') throw takeover(verdict.position);
          if (verdict.verdict === 'end') {
            natural = true;
            return;
          }
          resumePending = false;
          resumeTarget = NaN;
        }
      }
      // An accepted NAS Play that the renderer never follows with PLAYING is
      // not a resume. After a few confirming polls (with a time cap), verify
      // once more and leave the single guarded re-cast to the engine.
      const idleWait = resumeWait && resumeWait.epoch === resumePollEpoch &&
        RESUME_IDLE_STATES.has(state) ? resumeWait : null;
      if (idleWait) {
        // A STOPPED poll sent before Play was accepted cannot clear the
        // pending Seek. Only a fresh position on this track can prove it ended.
        if (paused && (state === 'STOPPED' || state === 'NO_MEDIA_PRESENT') &&
            (idleWait.sawPlaying || !idleWait.checkedEnd)) {
          idleWait.checkedEnd = true;
          const read = await readPosition();
          if (signal?.aborted) return;
          if (resumeWait !== idleWait) continue;
          if (read?.uri && !sameTrackUrl(read.uri, media.url)) throw takeover(sample.position);
          if (trusted(read) && read.rel > 0 && (idleWait.sawPlaying || moved(read.rel, sample.position)) &&
              usable(sample.duration) &&
              read.rel >= sample.duration - END_MARGIN) {
            natural = true;
            return;
          }
        }
        if (idleWait.sawPlaying) {
          // The renderer did reach PLAYING and has now paused or stopped again.
          // Treat that like a user pause: keep the frozen position and never
          // re-cast over a deliberate stop.
          resumePending = false;
          resumeTarget = NaN;
          settleResumeWait('cancelled');
        } else {
          idleWait.samples++;
          if (idleWait.samples >= RESUME_CONFIRM_SAMPLES &&
              adapters.now() - idleWait.startedAt >= RESUME_CONFIRM_MS) {
            const read = await readPosition();
            if (signal?.aborted) return;
            // A pause, abort or newer resume settled this wait while the read
            // was in flight; its outcome belongs to the old intent.
            if (resumeWait !== idleWait || idleWait.done) {
              await adapters.pause(POLL_MS, signal);
              continue;
            }
            // Never re-cast over another source's content.
            if (read?.uri && !sameTrackUrl(read.uri, media.url)) {
              settleResumeWait('cancelled');
              throw takeover(currentPosition(adapters.now()));
            }
            // The renderer may have started while the position was being read.
            // Only a definitive PLAYING or paused/stopped answer decides; a
            // transition or a failed read proves nothing and must not preempt a
            // renderer that is still starting.
            let verdict = '';
            try {
              const xml = await command(endpoint, 'GetTransportInfo', { InstanceID: 0 }, signal);
              verdict = String(xmlValue(xml, 'CurrentTransportState') ?? '').toUpperCase();
            } catch (error) {
              if (signal?.aborted) return;
            }
            if (signal?.aborted) return;
            if (resumeWait !== idleWait || idleWait.done) {
              await adapters.pause(POLL_MS, signal);
              continue;
            }
            if (verdict === 'PLAYING') {
              // Let the PLAYING progress check confirm real movement next poll
              // rather than trusting the transport state alone.
              idleWait.samples = 0;
              idleWait.startedAt = adapters.now();
            } else if (RESUME_IDLE_STATES.has(verdict)) {
              const error = new Error('设备未继续播放，正在按暂停位置重新投放。');
              error.resumeIgnored = true;
              const position = Math.max(usable(sample.position) ? sample.position : 0,
                idleWait.maxRel);
              if (position > 0) error.position = position;
              settleResumeWait('ignored', error);
            } else {
              // Begin another confirmation window instead of taking an unknown
              // answer as proof the renderer stayed paused.
              idleWait.samples = 0;
              idleWait.startedAt = adapters.now();
            }
          }
        }
      }
      await adapters.pause(playing || paused ? POLL_MS : POLL_START_MS, signal);
    }
  } catch (error) {
    if (signal?.aborted) return;
    throw friendly(error);
  } finally {
    settleResumeWait('cancelled');
    signal?.removeEventListener('abort', onAbort);
    closeMedia();
    if (!natural) queueStop();
    renderer.sessions = Math.max(0, (renderer.sessions ?? 1) - 1);
  }
}

function realInterfaces() {
  return networkInterfaces();
}

const defaults = {
  interfaces: realInterfaces,
  search: ssdpSearch,
  describe: fetchDescription,
  soap: soapRequest,
  media: openMedia,
  localAddress: (remote, raw) => selectLocalAddress(remote, lanInterfaces(raw)),
  now: () => Date.now(),
  pause: (ms, signal) => sleep(ms, undefined, { signal }),
};
const adapters = { ...defaults };

export function _setAdapters(overrides = {}) {
  Object.assign(adapters, overrides);
}

export function _resetAdapters() {
  Object.assign(adapters, defaults);
  cache.at = -Infinity;
  cache.devices = new Map();
  renderers.clear();
}

export const _internals = {
  lanInterfaces, addressAllowed, inSubnet, validateLocation, resolveBase, resolveControl,
  stripDeviceLists, parseDescription, parseHeaders, parseUsn, decodeXml, xmlValue, xmlBlocks,
  cleanName, buildSoap, buildDidl, escapeXml, formatTime, openMedia,
  selectLocalAddress, enqueue, rendererCount: () => renderers.size,
};
