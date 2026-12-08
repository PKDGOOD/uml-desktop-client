import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import electron from 'vite-plugin-electron';
import renderer from 'vite-plugin-electron-renderer';
import path from 'path';
import { peggyGrammar } from './build/peggyGrammar';
import { cspMetaTag } from './build/contentSecurityPolicy';

export default defineConfig(({ mode }) => ({
  // Packaged Electron pages load from file://, so assets must be relative.
  base: './',
  plugins: [
    peggyGrammar(__dirname),
    react(),
    cspMetaTag(),
    mode !== 'browser' && electron([
      {
        entry: 'electron/main.ts',
        vite: {
          build: {
            outDir: 'dist-electron',
          },
        },
      },
      {
        entry: 'electron/preload.ts',
        onstart(args) {
          args.reload();
        },
        vite: {
          build: {
            outDir: 'dist-electron',
          },
        },
      },
    ]),
    mode !== 'browser' && renderer(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
}));
