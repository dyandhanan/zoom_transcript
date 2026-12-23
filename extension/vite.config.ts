import { copyFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const rootDir = fileURLToPath(new URL('.', import.meta.url));

function copyManifest(): Plugin {
  return {
    name: 'zoom-notulensi-copy-manifest',
    apply: 'build',
    closeBundle() {
      const outDir = resolve(rootDir, 'dist');
      mkdirSync(outDir, { recursive: true });
      copyFileSync(resolve(rootDir, 'manifest.json'), resolve(outDir, 'manifest.json'));
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [copyManifest()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'chrome116',
    rollupOptions: {
      input: {
        sidepanel: resolve(rootDir, 'sidepanel.html'),
        offscreen: resolve(rootDir, 'offscreen.html'),
        background: resolve(rootDir, 'src/background.ts'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'background'
            ? 'background.js'
            : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
