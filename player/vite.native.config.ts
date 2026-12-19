import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import platforms from './src/share/platforms.json' with { type: 'json' };

const playerRoot = fileURLToPath(new URL('.', import.meta.url));
const srcDir = resolve(playerRoot, 'src');
const prototypePath = resolve(srcDir, 'Prototype.tsx');
const nativeRuntimePath = resolve(srcDir, 'native/runtime.tsx');

function mapPrototypeMobileImport(): Plugin {
  return {
    name: 'map-prototype-mobile-import',
    enforce: 'pre',
    // Native requests validate independently against this bundled copy, never a JS argument.
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'share-platforms.json', source: JSON.stringify(platforms) });
    },
    resolveId(source, importer) {
      if (source === './mobile' && importer === prototypePath) {
        return nativeRuntimePath;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [react(), mapPrototypeMobileImport()],
  root: resolve(srcDir, 'native'),
  publicDir: resolve(playerRoot, 'public'),
  build: {
    outDir: resolve(playerRoot, 'dist-native'),
    emptyOutDir: true,
    target: ['ios15', 'chrome105'],
  },
});
