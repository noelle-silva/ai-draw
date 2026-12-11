// 轻量快检档托管进程：拉起 Go 侧车，解析 ready 帧后启动 Vite 开发服务器。
// 全部运行数据由调用方（eucli-inst 租约）通过环境变量注入，本进程不写源码工作区。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOG_PREFIX = '[dev-web-harness]'

const state = {
  stopping: false,
  backend: null,
  vite: null,
}

function fail(message) {
  process.stderr.write(`${LOG_PREFIX} ${message}\n`)
  process.exit(1)
}

function log(message) {
  process.stderr.write(`${LOG_PREFIX} ${message}\n`)
}

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) fail(`缺少环境变量 ${name}`)
  return value
}

function parsePort(raw, name) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`环境变量 ${name} 不是合法端口: ${raw}`)
  }
  return port
}

function killTree(child, label) {
  if (!child || child.pid === undefined) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      execFile(
        'taskkill',
        ['/pid', String(child.pid), '/T', '/F'],
        { windowsHide: true },
        error => {
          if (error) log(`回收 ${label} 进程树时 taskkill 返回: ${error.message}`)
          resolve()
        },
      )
    })
  }
  return new Promise(resolve => {
    try {
      child.kill('SIGTERM')
    } catch (error) {
      log(`回收 ${label} 进程失败: ${String(error?.message || error)}`)
    }
    resolve()
  })
}

async function shutdown(code, reason) {
  if (state.stopping) return
  state.stopping = true
  log(`开始回收（${reason}）`)
  await Promise.all([killTree(state.vite, 'vite'), killTree(state.backend, 'backend')])
  process.exit(code)
}

process.on('SIGINT', () => {
  void shutdown(0, 'SIGINT')
})
process.on('SIGTERM', () => {
  void shutdown(0, 'SIGTERM')
})

function startBackend(backendExe, dataDir) {
  const token = crypto.randomBytes(32).toString('hex')

  return new Promise((resolve, reject) => {
    const child = spawn(backendExe, [], {
      cwd: appDir,
      env: {
        ...process.env,
        FW_APP_SESSION_TOKEN: token,
        FW_APP_DATA_DIR: dataDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    state.backend = child

    let settled = false
    let stdoutBuffer = ''
    let stderrTail = ''

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk
      let newlineIndex = stdoutBuffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim()
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
        newlineIndex = stdoutBuffer.indexOf('\n')
        if (!line) continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          log(`backend stdout: ${line}`)
          continue
        }
        if (settled) continue
        const url = String(frame?.ipc?.url || '').trim()
        if (frame?.type === 'ready' && url.startsWith('ws://127.0.0.1:')) {
          settled = true
          resolve({ child, url, token })
        }
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      stderrTail = `${stderrTail}${chunk}`.slice(-4000)
      process.stderr.write(`${LOG_PREFIX} [backend] ${chunk}`)
    })

    child.on('error', error => {
      if (settled) {
        log(`backend 进程错误: ${error.message}`)
      } else {
        settled = true
        reject(new Error(`启动 ai-draw-backend.exe 失败: ${error.message}`))
      }
    })

    child.on('exit', (code, signal) => {
      if (state.stopping) return
      if (!settled) {
        settled = true
        reject(new Error(`ai-draw-backend.exe 在 ready 前退出（code=${code}, signal=${signal}）\n${stderrTail}`))
        return
      }
      log(`backend 意外退出（code=${code}, signal=${signal}）`)
      void shutdown(1, 'backend exited')
    })
  })
}

function startVite(webPort, backendUrl, token, dataDir, tempDir) {
  const viteBin = path.join(appDir, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!fs.existsSync(viteBin)) throw new Error(`找不到 Vite 入口: ${viteBin}（请先执行 pnpm install）`)

  const child = spawn(
    process.execPath,
    [viteBin, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    {
      cwd: appDir,
      env: {
        ...process.env,
        AI_DRAW_DEV_BACKEND_URL: backendUrl,
        AI_DRAW_DEV_BACKEND_TOKEN: token,
        AI_DRAW_DEV_DATA_DIR: dataDir,
        AI_DRAW_DEV_CACHE_DIR: path.join(tempDir, 'vite-cache'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  state.vite = child

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => process.stderr.write(`${LOG_PREFIX} [vite] ${chunk}`))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => process.stderr.write(`${LOG_PREFIX} [vite] ${chunk}`))

  child.on('error', error => {
    log(`Vite 进程错误: ${error.message}`)
    void shutdown(1, 'vite error')
  })
  child.on('exit', (code, signal) => {
    if (state.stopping) return
    log(`Vite 意外退出（code=${code}, signal=${signal}）`)
    void shutdown(1, 'vite exited')
  })

  log(`Vite 已启动：http://127.0.0.1:${webPort}/`)
}

async function main() {
  const webPort = parsePort(requiredEnv('AI_DRAW_HARNESS_WEB_PORT'), 'AI_DRAW_HARNESS_WEB_PORT')
  const dataDir = path.resolve(requiredEnv('AI_DRAW_HARNESS_DATA_DIR'))
  const tempDir = path.resolve(requiredEnv('AI_DRAW_HARNESS_TEMP_DIR'))
  const backendExe = path.resolve(appDir, requiredEnv('AI_DRAW_HARNESS_BACKEND_EXE'))

  if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
    fail(`AI_DRAW_HARNESS_BACKEND_EXE 不存在: ${backendExe}`)
  }
  for (const dir of [dataDir, tempDir]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  log(`拉起后端：${backendExe}`)
  const backend = await startBackend(backendExe, dataDir)
  log(`后端就绪：${backend.url}`)
  startVite(webPort, backend.url, backend.token, dataDir, tempDir)
}

main().catch(error => {
  log(String(error?.message || error))
  void shutdown(1, 'startup failed')
})
