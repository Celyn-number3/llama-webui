import { defineConfig } from 'vite'

// 后端是 app.py（标准库 HTTP 服务），默认 8890。
// 开发时 Vite 跑 5173，所有 /api 请求代理给后端，这样前端有 HMR，后端不用重启。
const BACKEND = process.env.LLM_BACKEND || 'http://127.0.0.1:8890'

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: BACKEND,
        changeOrigin: false,
        // SSE（/api/chat）要实时转发，不能被缓冲
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            if (String(proxyRes.headers['content-type'] || '').includes('text/event-stream')) {
              proxyRes.headers['cache-control'] = 'no-cache'
            }
          })
        }
      }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 900
  }
})
