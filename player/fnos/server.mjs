import { createServer } from 'node:http';
import { chmodSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { streamTrack, mediaType } from './media.mjs';
import { serveShare } from '../server/share.ts';
import { nasDirectories } from './folders.mjs';
import { Engine, scan } from './engine.mjs';

const prefix = '/app/tingyu';
const types = { js: 'text/javascript', png: 'image/png', css: 'text/css', html: 'text/html' };

export async function application({ home, data, roots = [], directories, audio, dlna }) {
  const engine = new Engine(join(data, 'state.json'), audio, dlna);
  let warnings, folders, live, scanning, probing;
  let outputs = { speakers: [], issues: [], controllers: [] };
  let discovery, radio, dlnaSearch, dlnaDiscovery;
  async function bluetooth(task) {
    if (radio) throw new Error('NAS 正在搜索或连接设备，请稍后重试。');
    radio = new AbortController();
    try { return await task(radio.signal); }
    finally { radio = null; }
  }
  async function searchDlna(task) {
    if (dlnaSearch) throw new Error('NAS 正在搜索 DLNA 设备，请稍后重试。');
    dlnaSearch = new AbortController();
    try { return await task(dlnaSearch.signal); }
    finally { dlnaSearch = null; }
  }
  async function scanLibrary() {
    const access = directories ? await directories() : {roots, live:false};
    const result = await scan(access.roots);
    warnings = result.warnings;
    folders = result.folders;
    live = access.live;
    engine.updateCatalog(result);
  }
  function refresh() {
    scanning ??= scanLibrary().finally(() => { scanning = null; });
    return scanning;
  }
  await refresh();
  async function post(route, body, user) {
    switch (route) {
      case '/inspect':
        probing ??= engine.audio.inspect().finally(() => { probing = null; });
        outputs = await probing;
        return outputs;
      case '/discover': return bluetooth(async signal => {
        discovery = null;
        const nearby = await engine.audio.discover(signal, body.classic === true);
        const pairable = new Set(nearby.filter(d => d.kind === 'audio' || d.kind === 'unknown').map(d => d.address));
        discovery = { user, pairable, until: Date.now() + 120000 };
        return nearby;
      });
      case '/connect': return bluetooth(async signal => {
        const { address } = body;
        if (typeof address !== 'string') throw new Error('请选择设备。');
        if (body.pair === true) {
          if (discovery?.user !== user || Date.now() >= discovery.until || !discovery.pairable.has(address)) {
            throw new Error('请重新搜索并选择要配对的设备。');
          }
          await engine.audio.pair(address, signal);
          discovery.pairable.delete(address);
        } else if (!outputs.speakers.some(device => device.address === address) &&
            !outputs.pendingSpeakers?.some(device => device.address === address)) {
          throw new Error('请重新检测已配对的音箱。');
        }
        await engine.audio.connect(address, signal);
        outputs = await engine.audio.inspect();
        if (!outputs.speakers.some(s => s.address === address && s.connected)) {
          throw new Error('音箱连接状态发生变化，请重新检测。');
        }
        return outputs;
      });
      case '/dlna/discover': return searchDlna(async signal => {
        const output = await engine.dlnaOutput();
        dlnaDiscovery = null;
        const found = await output.discover(signal);
        if (!Array.isArray(found)) throw new Error('DLNA 设备列表无效。');
        // Only expose the fields the picker and output selection rely on.
        const devices = found.flatMap(device => device && typeof device.id === 'string' && device.id &&
          typeof device.address === 'string' && device.address ? [{
            id: device.id,
            name: typeof device.name === 'string' && device.name ? device.name.slice(0, 100) : 'DLNA 设备',
            address: device.address,
          }] : []);
        dlnaDiscovery = { user, devices, until: Date.now() + 120000 };
        return devices;
      });
      case '/refresh':
        await refresh();
        return library();
      case '/output': {
        if (!Number.isInteger(body.volume) || body.volume < 1 || body.volume > 100) {
          throw new Error('请检查输出设备和音量。');
        }
        if (body.type === 'dlna') {
          // Prefer this administrator's still-fresh search result so a renderer
          // whose IP or name changed is saved again. Without one, a saved DLNA
          // selection of the same id may still change volume. The address never
          // comes from the client.
          const fresh = dlnaDiscovery?.user === user && Date.now() < dlnaDiscovery.until
            ? dlnaDiscovery.devices.find(d => d.id === body.id) : null;
          const saved = engine.data.speaker;
          const device = fresh ?? (saved?.type === 'dlna' && saved.id === body.id ? saved : null);
          if (!device) throw new Error('请重新搜索并选择 DLNA 设备。');
          engine.save({ speaker: { type: 'dlna', id: device.id, name: device.name, address: device.address },
            volume: body.volume });
          break;
        }
        if (body.type !== undefined) throw new Error('未知的输出方式。');
        const speaker = outputs.speakers.find(s => s.address === body.address);
        if (!speaker) throw new Error('请检查已配对的音箱和音量。');
        engine.save({ speaker: { address: speaker.address, name: speaker.name }, volume: body.volume });
        break;
      }
      case '/plan': engine.edit(body); break;
      case '/playlist':
        engine.editPlaylist(body);
        return library();
      case '/play':
        // DLNA renderers have no rate control, so a queue handed over from the
        // local player always starts at 1x there.
        void engine.start(body.ids ?? [body.id], null, false,
          {index:body.index, mode:body.mode, position:body.position,
            speed: engine.outputType === 'dlna' ? 1 : body.speed});
        break;
      case '/control': engine.control(body.action, body.value); break;
      case '/sample': {
        if (body.address === undefined) {
          void engine.start([body.id], null, true);
          break;
        }
        const speaker = outputs.speakers.find(s => s.address === body.address && s.connected);
        if (!speaker || !Number.isInteger(body.volume) || body.volume < 1 || body.volume > 100) {
          throw new Error('请先连接蓝牙音箱并检查音量。');
        }
        if (engine.playback.ids?.length) throw new Error('当前有播放队列，请先结束播放再单独试听。');
        await engine.start([body.id], null, true, { preview: { speaker, volume: body.volume } });
        if (engine.playback.state === 'error') throw new Error(engine.playback.message);
        break;
      }
      case '/stop': engine.stop(); engine.log('手动停止'); break;
      default: throw new Error('未知操作。');
    }
    return engine.status();
  }
  const library = () => ({
    tracks: Array.from(engine.files.values(), ({ id, title, folder, rootId, path }) => ({ id, title, folder, rootId, video: mediaType(path)?.startsWith('video/') })),
    playlists: engine.data.playlists.map(({ excluded, ...list }) => list),
    version: engine.libraryVersion, warnings, folders, live, fnos: !!directories,
  });
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' blob: https: http:; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'self'; base-uri 'none'");
    function json(code, value) {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    }
    if (req.headers['x-trim-isadmin'] !== 'true' || !req.headers['x-trim-userid']) {
      return json(403, { error: '请从飞牛管理员桌面打开听屿。' });
    }
    const path = req.url.split('?')[0];
    if (path !== prefix && !path.startsWith(prefix + '/')) return json(404, {});
    const route = path.slice(prefix.length);
    if ((req.method === 'GET' || req.method === 'HEAD') && route.startsWith('/media/')) {
      const track = engine.files.get(route.slice('/media/'.length));
      if (!track) return json(404, {});
      return streamTrack(req, res, track);
    }
    if (req.method === 'GET') {
      if (route === '/status') return json(200, engine.status());
      if (route === '/library') return json(200, library());
      const file = route === '' || route === '/' || route === '/callback.html' ? 'index.html' : route.slice(1);
      if (file !== 'index.html' && !/^assets\/[\w.-]+\.(css|js|png)$/.test(file)) return json(404, {});
      try {
        const bytes = readFileSync(join(home, 'www', file));
        res.writeHead(200, { 'Content-Type': types[file.split('.').at(-1)] });
        return res.end(bytes);
      } catch { return json(404, {}); }
    }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json' ||
        req.headers['x-tingyu'] !== '1' || req.headers['sec-fetch-site'] === 'cross-site') return json(403, {});
    if (route === '/share') return serveShare(req, res);
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const data of req) {
        raw += data;
        if (raw.length > 65536) return json(413, { error: '提交内容过大。' });
      }
      const body = JSON.parse(raw);
      if (!body || typeof body !== 'object') return json(400, {});
      return json(200, await post(route, body, req.headers['x-trim-userid']));
    } catch (e) {
      if (e.code) {
        console.error(e);
        return json(500, { error: '操作失败，请检查听屿数据目录权限及剩余空间。' });
      }
      return json(400, { error: e.message });
    }
  });
  const tick = () => {
    try { engine.tick(); } catch (e) { console.error('计划执行失败', e); }
  };
  const interval = setInterval(tick, 1000);
  interval.unref();
  const sync = setInterval(() => {
    if (!engine.data.playlists.some(list => list.sources?.length)) return;
    refresh().catch(error => console.error('歌单同步失败', error));
  }, 60_000);
  sync.unref();
  function shutdown() {
    clearInterval(interval);
    clearInterval(sync);
    radio?.abort();
    dlnaSearch?.abort();
    engine.stop();
    server.close();
    server.closeAllConnections();
  }
  return { engine, server, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { TRIM_APPDEST: home, TRIM_PKGVAR: data } = process.env;
  const { server, shutdown } = await application({ home, data, directories: nasDirectories() });
  const socket = join(home, 'app.sock');
  server.listen(socket, () => chmodSync(socket, 0o660));
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, shutdown);
}
