import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { devServerPort } from './scripts/lib/launch-config.mjs'

const DEV_ENDPOINT_PATH = '/__ai_draw_dev_endpoint'
const FAVICON_PATH = '/favicon.ico'

// 开发期只读桥接：把托管进程注入的后端端点交给浏览器页面。
// 环境变量缺失时完全不注册中间件，普通开发服务器与正式构建行为不变。
function devBackendBridge(): Plugin {
  return {
    name: 'ai-draw-dev-backend-bridge',
    apply: 'serve',
    configureServer(server) {
      const backendUrl = String(process.env.AI_DRAW_DEV_BACKEND_URL || '').trim()
      const token = String(process.env.AI_DRAW_DEV_BACKEND_TOKEN || '').trim()
      if (!backendUrl || !token) return
      const dataDir = String(process.env.AI_DRAW_DEV_DATA_DIR || '').trim()

      server.middlewares.use((req, res, next) => {
        const pathname = String(req.url || '').split('?')[0]
        // 浏览器会隐式请求站点图标；无图标时以 204 收尾，避免托管验收出现无关的控制台错误。
        if (pathname === FAVICON_PATH) {
          res.statusCode = 204
          res.end()
          return
        }
        if (pathname !== DEV_ENDPOINT_PATH) {
          next()
          return
        }
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.setHeader('Allow', 'GET')
          res.end()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify({ url: backendUrl, token, dataDir }))
      })
    },
  }
}

const devCacheDir = String(process.env.AI_DRAW_DEV_CACHE_DIR || '').trim()

export default defineConfig({
  clearScreen: false,
  plugins: [react(), devBackendBridge()],
  ...(devCacheDir ? { cacheDir: devCacheDir } : {}),
  server: {
    host: '127.0.0.1',
    // 端口取自启动配置（launch/launch.local.json 的 devServerPort），缺省 1439。
    port: devServerPort(),
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**', '**/backend-go/**', '**/dist/**', '**/dist-app/**', '**/.tmp/**'],
    },
  },
  envPrefix: ['VITE_', 'TAURI_'],
  build: {
    target: process.env.TAURI_PLATFORM === 'windows' ? 'chrome105' : 'safari13',
    minify: !process.env.TAURI_DEBUG ? 'esbuild' : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
})
