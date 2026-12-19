import { mergeConfig, type Connect } from 'vite';
import base from './vite.config';
import { serveShare } from './server/share';

// Only the local preview needs a same-origin transport. Native builds use their own file APIs.
const share: Connect.NextHandleFunction = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const host = req.headers.host ?? '';
  if (req.method !== 'POST' || !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
      || req.headers.origin !== 'http://' + host || req.headers['content-type'] !== 'application/json'
      || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
    res.statusCode = 403;
    return res.end();
  }
  return serveShare(req, res);
};

function mount(server: { middlewares: Connect.Server }) {
  server.middlewares.use('/api/share', share);
}
export default mergeConfig(base, {
  plugins: [{ name: 'local-share', configureServer: mount, configurePreviewServer: mount }],
});
