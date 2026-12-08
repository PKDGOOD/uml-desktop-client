import { defineConfig } from 'vitest/config';
import path from 'path';
import { peggyGrammar } from './build/peggyGrammar';

export default defineConfig({
  plugins: [peggyGrammar(__dirname)],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'electron/**/*.test.ts', 'build/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
