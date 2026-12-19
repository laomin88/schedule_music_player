import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { application } from './server.mjs';

const home = resolve(import.meta.dirname, '../dist-fnos/package/app');
const data = mkdtempSync(join(tmpdir(), 'tingyu-preview-'));
const audio = {
  inspect: async () => ({ speakers: [], issues: ['本机预览不能连接 NAS 蓝牙。'] }),
};
const { server, shutdown } = await application({ home, data, roots: [], audio });
server.prependListener('request', req => {
  if (req.headers.host !== '127.0.0.1:4179') return;
  req.headers['x-trim-isadmin'] = 'true';
  req.headers['x-trim-userid'] = 'preview';
});
server.listen(4179, '127.0.0.1', () => console.log('http://127.0.0.1:4179/app/tingyu'));
process.once('SIGTERM', shutdown);
