import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';

const dir = import.meta.dirname;
const out = resolve(dir, '../dist-fnos');
const stage = resolve(out, 'package');
const app = resolve(stage, 'app');
rmSync(stage, { recursive: true, force: true });
cpSync(resolve(dir, 'package'), stage, { recursive: true, filter: p => !p.endsWith('.DS_Store') });
for (const event of ['install', 'upgrade', 'uninstall', 'config']) {
  for (const step of ['init', 'callback']) {
    writeFileSync(resolve(stage, 'cmd', event + '_' + step), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  }
}
const server = [
  'fnos/server.mjs', 'fnos/folders.mjs', 'fnos/ui/folders.mjs', 'fnos/audio.mjs', 'fnos/engine.mjs', 'fnos/media.mjs',
  'fnos/dlna.mjs', 'src/schedule.ts', 'src/playlists.ts',
  'server/share.ts', 'src/share/resolver.ts', 'src/share/platforms.json', 'src/share/parsing.ts', 'src/share/extractors.ts',
];
for (const file of server) {
  cpSync(resolve(dir, '..', file), resolve(app, file));
}
cpSync(resolve(dir, '../../LICENSE'), resolve(app, 'LICENSE'));
const player = resolve(dir, '../public/assets/player');
mkdirSync(resolve(app, 'ui/images'), { recursive: true });
for (const size of [64, 256]) {
  const file = resolve(stage, size === 64 ? 'ICON.PNG' : 'ICON_256.PNG');
  execFileSync('ffmpeg', ['-loglevel','error','-i',resolve(player, 'disc.png'),'-vf','scale=' + size + ':' + size, '-frames:v','1',file]);
  cpSync(file, resolve(app, 'ui/images/icon_' + size + '.png'));
}
await build({
  configFile: false, root: resolve(dir, 'ui'), base: '/app/tingyu/', publicDir: false,
  plugins: [react(), {
    name: 'fnos-mobile-controls', enforce: 'pre',
    resolveId(source, importer) {
      if (source === './mobile' && importer === resolve(dir, '../src/Prototype.tsx')) {
        return resolve(dir, '../src/native/runtime.tsx');
      }
    },
  }], build: { outDir: resolve(app, 'www'), emptyOutDir: true },
});
for (const file of ['disc.png', 'bg.png']) {
  cpSync(resolve(player, file), resolve(app, 'www/assets', file));
}
const version = /^version=(.+)$/m.exec(readFileSync(resolve(stage, 'manifest'), 'utf8'))[1];
if (!process.argv.includes('--preview')) {
  // Only the NAS uses this Linux decoder. Keep it outside the web root.
  const bin = resolve(app, 'bin');
  execFileSync('bash', [resolve(dir, 'build-alsa.sh'), resolve(out, 'alsa'), bin], { stdio: 'inherit' });
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '0.1', '-c:a', 'pcm_s16le', resolve(bin, 'silence.wav')]);
  execFileSync(process.env.FNPACK || 'fnpack', ['build', '--nosign'], { cwd: stage, stdio: 'inherit' });
  const fpk = resolve(out, 'tingyu-' + version + '-x86.fpk');
  cpSync(resolve(stage,'tingyu.fpk'), fpk);
  console.log(fpk);
}
