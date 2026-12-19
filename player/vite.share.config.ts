import { lookup } from 'node:dns';
import { get } from 'node:https';
import { BlockList } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mergeConfig, type Connect } from 'vite';
import base from './vite.config';
import { checkedUrl } from './src/share/resolver';

// Only the local preview needs a same-origin transport. Native builds use their own file APIs.
const local = new BlockList();
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3']) {
  const [ip, bits] = cidr.split('/');
  local.addSubnet(ip, Number(bits));
}

const share: Connect.NextHandleFunction = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const fail = (status: number) => {
    if (res.headersSent) return res.destroy();
    res.statusCode = status;
    res.end();
  };
  const host = req.headers.host ?? '';
  if (req.method !== 'POST' || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
      || req.headers.origin !== 'http://' + host || req.headers['content-type'] !== 'application/json'
      || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
    return fail(403);
  }
  let url: URL, media: boolean;
  try {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return fail(413);
    }
    const input = JSON.parse(body);
    media = input.media === true;
    url = checkedUrl(input.url, media);
  } catch { return fail(400); }

  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const timeout = setTimeout(() => controller.abort(), media ? 120000 : 18000);
  const limit = (media ? 200 : 5) * 1024 * 1024;
  try {
    // Pin the address checked by this lookup to the connection. Redirects are handled one at a time.
    const upstream = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      get(url, {
        signal: controller.signal, agent: false, family: 4,
        lookup(name, _options, cb) {
          lookup(name, { family: 4 }, (err, ip) => {
            if (err || local.check(ip)) return cb(err ?? new Error('Invalid address'), '', 4);
            cb(null, ip, 4);
          });
        },
        headers: {
          'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
          'Accept-Encoding': 'identity',
          ...(media && { Referer: url.hostname.includes('xhs') || url.hostname.includes('xiaohongshu')
            ? 'https://www.xiaohongshu.com/' : 'https://www.douyin.com/' }),
        },
      }, resolve).on('error', reject);
    });
    const code = upstream.statusCode ?? 0;
    if (code >= 300 && code < 400 && upstream.headers.location) {
      upstream.destroy();
      const next = checkedUrl(new URL(upstream.headers.location, url).href, media);
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ redirect: next.href }));
    }
    const size = Number(upstream.headers['content-length']);
    const type = (upstream.headers['content-type'] ?? '').split(';')[0].toLowerCase();
    if (code !== 200 || size > limit || (media && !/^(audio\/|video\/|application\/octet-stream$)/.test(type))) {
      upstream.destroy();
      return fail(size > limit ? 413 : 502);
    }
    res.setHeader('Content-Type', media ? 'application/octet-stream' : 'text/plain; charset=utf-8');
    if (media) res.setHeader('X-Media-Type', type);
    let bytes = 0;
    await pipeline(upstream, new Transform({
      transform(chunk, _, next) {
        bytes += chunk.length;
        if (bytes > limit) return next(new Error('Too large'));
        next(null, chunk);
      },
    }), res);
  } catch { fail(502); }
  finally { clearTimeout(timeout); }
};

function mount(server: { middlewares: Connect.Server }) {
  server.middlewares.use('/api/share', share);
}
export default mergeConfig(base, {
  plugins: [{ name: 'local-share', configureServer: mount, configurePreviewServer: mount }],
});
