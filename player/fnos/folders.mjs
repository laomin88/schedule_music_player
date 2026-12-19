import { request } from 'node:http';
import { isAbsolute, resolve } from 'node:path';

function validRoots(paths) {
  return [...new Set(paths.filter(p => typeof p === 'string' && isAbsolute(p) &&
    !p.includes('\0') && !p.split('/').includes('..') && resolve(p) !== '/'))];
}

// Only fnOS is authoritative. Never accept a path from the picker callback or request body.
export function sharedFolders({token = process.env.TRIM_API_TOKEN,
  socketPath = '/var/run/trim_open_gateway_apiscope.socket'} = {}) {
  return new Promise((accept, reject) => {
    if (!token) return reject(new Error('未提供飞牛授权接口'));
    const req = request({
      socketPath, path: '/api/v1/trimapp', method: 'POST', agent: false,
      signal: AbortSignal.timeout(3500),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type':'application/json' },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', chunk => {
        raw += chunk;
        if (raw.length > 1024 * 1024) res.destroy(new Error('授权结果过大'));
      });
      res.on('end', () => {
        try {
          const result = JSON.parse(raw);
          if (res.statusCode !== 200 || result.code !== 0 || !Array.isArray(result.data?.paths)) {
            throw new Error('无法获取飞牛授权目录');
          }
          accept(validRoots(result.data.paths));
        } catch { reject(new Error('无法获取飞牛授权目录')); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({reqId: String(Date.now()), appName: 'tingyu',
      req: 'trim.file.getSharedAccessibleFolders', data: {}}));
  });
}

export function nasDirectories(env = process.env, query = sharedFolders) {
  const shares = (env.TRIM_DATA_SHARE_PATHS || '/var/apps/tingyu/share/Music').split(':');
  let grants = (env.TRIM_DATA_ACCESSIBLE_PATHS || '').split(':');
  return async () => {
    let live = false;
    try {
      grants = await query();
      live = true;
    } catch {
      // Older systems only supply paths at startup. A successful empty response revokes old grants.
    }
    return { roots: validRoots([...shares, ...grants]), live };
  };
}
