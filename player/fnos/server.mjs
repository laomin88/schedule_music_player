import { createServer } from 'node:http';
import { chmodSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Engine, scan } from './engine.mjs';

const prefix = '/app/tingyu';
const types = { js: 'text/javascript', png: 'image/png', css: 'text/css', html: 'text/html' };

export async function application({ home, data, roots, audio }) {
  const engine = new Engine(join(data, 'state.json'), audio);
  const demo = realpathSync(join(home, 'tide.m4a'));
  let warnings, scanning, probing;
  let outputs = { speakers: [], issues: [], controllers: [] };
  let discovery, radio;
  async function bluetooth(task) {
    if (radio) throw new Error('NAS 正在搜索或连接设备，请稍后重试。');
    radio = new AbortController();
    try { return await task(radio.signal); }
    finally { radio = null; }
  }
  async function refresh() {
    const result = await scan(roots, demo);
    engine.files = result.files;
    warnings = result.warnings;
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
        const nearby = await engine.audio.discover(signal);
        discovery = { user, nearby, until: Date.now() + 120000 };
        return nearby;
      });
      case '/connect': return bluetooth(async signal => {
        const { address } = body;
        if (typeof address !== 'string') throw new Error('请选择设备。');
        if (body.pair === true) {
          if (discovery?.user !== user || Date.now() >= discovery.until ||
              !discovery.nearby.some(device => device.address === address)) {
            throw new Error('请重新搜索并选择要配对的设备。');
          }
          await engine.audio.pair(address, signal);
          discovery.nearby = discovery.nearby.filter(device => device.address !== address);
        } else if (!outputs.speakers.some(device => device.address === address)) {
          throw new Error('请重新检测已配对的音箱。');
        }
        await engine.audio.connect(address, signal);
        outputs = await engine.audio.inspect();
        if (!outputs.speakers.some(s => s.address === address && s.connected)) {
          throw new Error('音箱连接状态发生变化，请重新检测。');
        }
        return outputs;
      });
      case '/refresh':
        scanning ??= refresh().finally(() => { scanning = null; });
        await scanning;
        return library();
      case '/output': {
        const speaker = outputs.speakers.find(s => s.address === body.address);
        if (!speaker || !Number.isInteger(body.volume) || body.volume < 1 || body.volume > 100) throw new Error('请检查已配对的音箱和音量。');
        engine.save({ speaker: { address: speaker.address, name: speaker.name }, volume: body.volume });
        break;
      }
      case '/plan': engine.edit(body); break;
      case '/play': void engine.start([body.id]); break;
      case '/sample': void engine.start(['demo-tide'], null, true); break;
      case '/stop': engine.stop(); engine.log('手动停止'); break;
      default: throw new Error('未知操作。');
    }
    return engine.status();
  }
  const library = () => ({ tracks: Array.from(engine.files.values(), ({ id, title, folder }) => ({ id, title, folder })), warnings });
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'self'; base-uri 'none'");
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
    if (req.method === 'GET') {
      if (route === '/status') return json(200, engine.status());
      if (route === '/library') return json(200, library());
      const file = route === '' || route === '/' ? 'index.html' : route.slice(1);
      if (file !== 'index.html' && !/^assets\/[\w.-]+\.(css|js|png)$/.test(file)) return json(404, {});
      try {
        const bytes = readFileSync(join(home, 'www', file));
        res.writeHead(200, { 'Content-Type': types[file.split('.').at(-1)] });
        return res.end(bytes);
      } catch { return json(404, {}); }
    }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json' ||
        req.headers['x-tingyu'] !== '1' || req.headers['sec-fetch-site'] === 'cross-site') return json(403, {});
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
  function shutdown() {
    clearInterval(interval);
    radio?.abort();
    engine.stop();
    server.close();
    server.closeAllConnections();
  }
  return { engine, server, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { TRIM_APPDEST: home, TRIM_PKGVAR: data, TRIM_DATA_SHARE_PATHS, TRIM_DATA_ACCESSIBLE_PATHS } = process.env;
  const roots = [TRIM_DATA_SHARE_PATHS || '/var/apps/tingyu/share/Music', TRIM_DATA_ACCESSIBLE_PATHS || '']
    .flatMap(s => s.split(':')).filter(s => s.startsWith('/') && resolve(s) !== '/');
  const { server, shutdown } = await application({ home, data, roots });
  const socket = join(home, 'app.sock');
  server.listen(socket, () => chmodSync(socket, 0o660));
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, shutdown);
}
