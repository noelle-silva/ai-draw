// 完整静默实机档托管进程：把应用包复制到租约临时目录，写入独立启动配置后静默拉起。
// 源应用目录只读，运行期全部落在租约目录。
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { execFile, spawn } from 'node:child_process'

const LOG_PREFIX = '[desktop-silent]'
const APP_EXE_NAME = 'ai-draw-app.exe'
const LAUNCH_CONFIG_FILE = 'launch.local.json'

const state = {
  stopping: false,
  app: null,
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
  await killTree(state.app, 'ai-draw-app')
  process.exit(code)
}

process.on('SIGINT', () => {
  void shutdown(0, 'SIGINT')
})
process.on('SIGTERM', () => {
  void shutdown(0, 'SIGTERM')
})

function prepareRunDir(appDir, tempDir, instance, dataDir) {
  const runDir = path.join(tempDir, 'app')
  fs.rmSync(runDir, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(runDir), { recursive: true })
  fs.cpSync(appDir, runDir, { recursive: true })

  const exePath = path.join(runDir, APP_EXE_NAME)
  if (!fs.existsSync(exePath)) fail(`应用包缺少 ${APP_EXE_NAME}: ${exePath}`)

  // 直接序列化 JSON，避免文本模板替换破坏 Windows 路径中的反斜杠。
  fs.writeFileSync(
    path.join(runDir, LAUNCH_CONFIG_FILE),
    `${JSON.stringify({ instance, dataDir }, null, 2)}\n`,
    'utf8',
  )
  return { runDir, exePath }
}

function launchApp(runDir, exePath, cdpPort) {
  const child = spawn(exePath, ['--fw-launched', '--fw-action', 'hide'], {
    cwd: runDir,
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  state.app = child

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => process.stderr.write(`${LOG_PREFIX} [app] ${chunk}`))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => process.stderr.write(`${LOG_PREFIX} [app] ${chunk}`))

  child.on('error', error => {
    log(`拉起 ai-draw-app.exe 失败: ${error.message}`)
    void shutdown(1, 'app error')
  })
  child.on('exit', (code, signal) => {
    if (state.stopping) return
    log(`ai-draw-app.exe 已退出（code=${code}, signal=${signal}）`)
    void shutdown(code && code > 0 ? code : 1, 'app exited')
  })

  log(`ai-draw-app.exe 已启动：${exePath}（CDP ${cdpPort}）`)
}

function main() {
  const sourceAppDir = path.resolve(requiredEnv('AI_DRAW_SILENT_APP_DIR'))
  const tempDir = path.resolve(requiredEnv('AI_DRAW_SILENT_TEMP_DIR'))
  const dataDir = path.resolve(requiredEnv('AI_DRAW_SILENT_DATA_DIR'))
  const instance = requiredEnv('AI_DRAW_SILENT_INSTANCE')
  const cdpPort = parsePort(requiredEnv('AI_DRAW_SILENT_CDP_PORT'), 'AI_DRAW_SILENT_CDP_PORT')

  if (!fs.existsSync(sourceAppDir) || !fs.statSync(sourceAppDir).isDirectory()) {
    fail(`AI_DRAW_SILENT_APP_DIR 不存在: ${sourceAppDir}`)
  }

  const { runDir, exePath } = prepareRunDir(sourceAppDir, tempDir, instance, dataDir)
  launchApp(runDir, exePath, cdpPort)
}

try {
  main()
} catch (error) {
  fail(String(error?.message || error))
}
