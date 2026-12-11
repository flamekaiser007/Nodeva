import { readFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ command, mode }) => {
  if (command === 'build') return { plugins: [react(), tailwindcss()] }
  const { TLS_CERT_FILE, TLS_KEY_FILE, VITE_API_URL } = loadEnv(mode, process.cwd(), ['TLS_', 'VITE_API_URL'])
  if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE)) {
    throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE to enable HTTPS')
  }
  if (TLS_CERT_FILE && new URL(VITE_API_URL ?? 'http://localhost:3100').protocol !== 'https:') {
    throw new Error('Set VITE_API_URL to your HTTPS backend address when enabling TLS')
  }
  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      https: TLS_CERT_FILE ? { cert: readFileSync(TLS_CERT_FILE), key: readFileSync(TLS_KEY_FILE) } : undefined,
    },
  }
})
