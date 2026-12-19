import { closeSync, constants, createReadStream, fstatSync, openSync, realpathSync } from 'node:fs';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';

const formats = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.aac': 'audio/aac', '.wma': 'audio/x-ms-wma',
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.mov': 'video/quicktime',
};

export function mediaType(path) {
  return formats[extname(path).toLowerCase()];
}

// Only use catalog entries. Verify the open descriptor before handing it to either player.
export function openTrack(track) {
  const fd = openSync(track.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const actual = process.platform === 'linux' ? realpathSync.native('/proc/self/fd/' + fd) : realpathSync.native(track.path);
    if (!stat.isFile() || actual !== track.path) throw new Error('曲目已变更');
    return { fd, size: stat.size };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

export async function streamTrack(req, res, track) {
  let file;
  try { file = openTrack(track); }
  catch { res.writeHead(404); res.end(); return; }
  const { fd, size } = file;
  const range = req.headers.range;
  let start = 0;
  let end = size - 1;
  const headers = { 'Content-Type': mediaType(track.path), 'Accept-Ranges': 'bytes',
    'Cross-Origin-Resource-Policy': 'same-origin' };
  if (range !== undefined) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      if (m[1] && m[2]) end = Math.min(end, Number(m[2]));
    }
    if (!m || start > end || !Number.isSafeInteger(start)) {
      closeSync(fd);
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      res.end();
      return;
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  }
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  if (!size || req.method === 'HEAD') {
    closeSync(fd);
    res.end();
    return;
  }
  // A seek or tab close cancels the old response and releases its descriptor.
  await pipeline(createReadStream(null, { fd, start, end }), res).catch(() => res.destroy());
}
