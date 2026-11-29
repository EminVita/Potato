import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: {
      input: {
        index: resolve('src/main/index.ts'),
        'sqlite-worker': resolve('src/main/storage/sqlite-worker.ts'),
      },
      output: { format: 'es', entryFileNames: '[name].js' },
    } },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: {
      input: { index: resolve('src/preload/index.ts') },
      output: { format: 'cjs', entryFileNames: '[name].cjs' },
    } },
  },
  renderer: { esbuild: { jsx: 'automatic' } },
})
