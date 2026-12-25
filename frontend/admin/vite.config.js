import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [react()],
  build: { outDir: 'dist' },
  server: { port: 5174, strictPort: true, proxy: { '/api': {
    target: 'http://localhost:3100',
    rewrite: path => path.replace(/^\/api/, ''),
  } } },
})
