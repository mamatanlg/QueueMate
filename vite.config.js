
import { cwd } from 'node:process'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { normalizeApiBaseUrl } from './src/services/api-url.js'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, cwd(), '')
  normalizeApiBaseUrl(env.VITE_API_BASE_URL, { production: mode === 'production' })

  return {
    plugins: [react()],
    server: {
      proxy: {
        '/socket.io': {
          target: 'http://127.0.0.1:4000',
          ws: true,
        },
        '/api/v1': {
          target: 'http://127.0.0.1:4000',
          changeOrigin: true,
        },
        '/api': {
          target: 'http://localhost:3210',
          changeOrigin: true,
        },
      },
    },
  }
})
