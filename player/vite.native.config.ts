import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const playerRoot = fileURLToPath(new URL('.', import.meta.url));
const srcDir = resolve(playerRoot, 'src');
const prototypePath = resolve(srcDir, 'Prototype.tsx');
const nativeRuntimePath = resolve(srcDir, 'native/runtime.tsx');

function mapPrototypeMobileImport(): Plugin {
  return {
    name: 'map-prototype-mobile-import',
    enforce: 'pre',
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
