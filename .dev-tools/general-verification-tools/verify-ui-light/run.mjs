// verify-ui-light：轻量快检档界面验收原子。
// 外层负责编译 Go 侧车并经 eucli-inst 托管；内层在证据目录用无头 playwright-cli 驱动真实页面。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptFile = fileURLToPath(import.meta.url)
const scriptDir = path.dirname(scriptFile)
const repoRoot = path.resolve(scriptDir, '..', '..', '..')
const REPORT_NAME = 'verify-ui-light.report.json'
const SCREENSHOT_NAME = 'ui-light-verified.png'
const REPORT_MARKER = 'ui-light-report-ok'
const PLAYWRIGHT_CLI = 'playwright-cli'

function log(message) {
  process.stderr.write(`[verify-ui-light] ${message}\n`)
}

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new Error(`缺少环境变量 ${name}`)
  return value
}

function parsePort(raw, name) {
  const port = Number(String(raw || '').trim())
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} 不是合法端口: ${raw}`)
  }
  return port
}

function samePath(a, b) {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function quoteCmdArg(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"&|<>^%()]/.test(raw)) return raw
  return `"${raw.replaceAll('"', '\\"')}"`
}

function runProcess(command, args, options = {}) {
  const {
    cwd = repoRoot,
    echoStdout = false,
    echoStderr = false,
    env,
  } = options
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message || error), signal: null })
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (echoStdout) process.stdout.write(chunk)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      stderr += chunk
      if (echoStderr) process.stderr.write(chunk)
    })
    child.on('error', error => {
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}`, signal: null })
    })
    child.on('close', (code, signal) => {
      resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr, signal })
    })
  })
}

function runPnpm(args, options = {}) {
  if (process.platform === 'win32') {
    return runProcess(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', ['pnpm', ...args].join(' ')], options)
  }
  return runProcess('pnpm', args, options)
}

function playwrightCli(session, args, options = {}) {
  const cliArgs = [`-s=${session}`, ...args]
  if (process.platform === 'win32') {
    return runProcess(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', [PLAYWRIGHT_CLI, ...cliArgs.map(quoteCmdArg)].join(' ')],
      options,
    )
  }
  return runProcess(PLAYWRIGHT_CLI, cliArgs, options)
}

function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

async function runPlaywrightJson(session, args, options = {}) {
  const result = await playwrightCli(session, [...args, '--json'], options)
  const envelope = parseJsonOutput(result.stdout)
  if (result.code !== 0 || !envelope) {
    const detail = `${result.stdout}\n${result.stderr}`.trim()
    throw new Error(`playwright-cli ${args.join(' ')} 失败（exit ${result.code}）：\n${detail}`)
  }
  return envelope
}

function parseRunCodeResult(envelope) {
  const raw = envelope?.result
  if (typeof raw !== 'string') return raw ?? null
  const text = raw.trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function createStepWriter(directory) {
  let seq = 0
  return function writeStep(name, source) {
    seq += 1
    const file = path.join(directory, `${String(seq).padStart(2, '0')}-${name}.mjs`)
    fs.writeFileSync(file, `${source.trim()}\n`, 'utf8')
    return file
  }
}

async function runCode(session, stepFile, options) {
  const envelope = await runPlaywrightJson(session, ['run-code', `--filename=${stepFile}`], options)
  return parseRunCodeResult(envelope)
}

const LISTENER_SOURCE = `
async page => {
  const install = () => {
    if (window.__aiDrawVerifyRuntime) return
    const runtime = { consoleErrors: [], pageErrors: [], rejections: [] }
    window.__aiDrawVerifyRuntime = runtime
    const originalError = console.error.bind(console)
    console.error = (...args) => {
      try {
        runtime.consoleErrors.push(args.map(value => String(value)).join(' '))
      } catch {}
      originalError(...args)
    }
    window.addEventListener('error', event => {
      runtime.pageErrors.push(String((event && (event.message || event.error)) || 'error'))
    })
    window.addEventListener('unhandledrejection', event => {
      const reason = event && event.reason
      runtime.rejections.push(String((reason && (reason.message || reason)) || 'rejection'))
    })
  }
  await page.addInitScript(install)
  await page.evaluate(install)
  return { installed: true }
}
`

const WAIT_READY_SOURCE = `
async page => {
  const deadline = Date.now() + 60000
  let last = null
  while (Date.now() < deadline) {
    last = await page.evaluate(() => {
      const fallback = document.querySelector('.bootFallback')
      return {
        fallback: !!fallback,
        fallbackText: fallback ? String(fallback.innerText || '').slice(0, 600) : '',
        promptReady: !!document.querySelector('textarea'),
        settingsReady: !!document.querySelector('[aria-label="打开设置"]'),
        tasksReady: !!document.querySelector('[aria-label="打开任务列表"]'),
      }
    })
    if (last.fallback) {
      throw new Error('界面停留在 .bootFallback：' + last.fallbackText)
    }
    if (last.promptReady && last.settingsReady && last.tasksReady) {
      return { ready: true, state: last }
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('等待绘图工作台就绪超时：' + JSON.stringify(last))
}
`

function fillPromptSource(promptText) {
  return `
async page => {
  const promptText = ${JSON.stringify(promptText)}
  const editor = page.locator('textarea').first()
  await editor.waitFor({ state: 'visible', timeout: 15000 })
  await editor.fill(promptText)
  const value = await editor.inputValue()
  if (value !== promptText) throw new Error('提示词输入框写入失败')
  return { promptText, filled: true }
}
`
}

function savePromptSource(marker) {
  return `
async page => {
  const marker = ${JSON.stringify(marker)}
  await page.getByRole('button', { name: '打开提示词收藏夹' }).click()
  await page.getByRole('button', { name: '添加到当前收藏夹' }).waitFor({ state: 'visible', timeout: 15000 })
  await page.getByRole('button', { name: '添加到当前收藏夹' }).click()
  const editor = page.locator('textarea[placeholder="输入要收藏的提示词…"]')
  await editor.waitFor({ state: 'visible', timeout: 15000 })
  await editor.fill(marker)
  await page.getByRole('button', { name: '添加', exact: true }).click()
  await page.getByText(marker, { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 })
  return { saved: true, marker }
}
`
}

function assertPersistedSource(marker) {
  return `
async page => {
  const marker = ${JSON.stringify(marker)}
  await page.getByRole('button', { name: '打开提示词收藏夹' }).click()
  await page.getByText(marker, { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 })
  return { persisted: true, marker }
}
`
}

const COLLECT_ERRORS_SOURCE = `
async page => {
  return await page.evaluate(() => {
    const runtime = window.__aiDrawVerifyRuntime || null
    return {
      consoleErrors: runtime ? runtime.consoleErrors : [],
      pageErrors: runtime ? runtime.pageErrors : [],
      rejections: runtime ? runtime.rejections : [],
    }
  })
}
`

async function fetchDevEndpoint(baseUrl, timeoutMs) {
  const response = await fetch(`${baseUrl}/__ai_draw_dev_endpoint`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })
  return response
}

async function assertDevEndpoint(baseUrl, dataDir) {
  const response = await fetchDevEndpoint(baseUrl, 10000)
  if (response.status !== 200) {
    throw new Error(`开发桥接端点状态码不是 200：${response.status}`)
  }
  const contentType = String(response.headers.get('content-type') || '').toLowerCase()
  if (!contentType.includes('application/json')) {
    throw new Error(`开发桥接端点 Content-Type 不是 application/json：${contentType}`)
  }
  const cacheControl = String(response.headers.get('cache-control') || '').toLowerCase()
  if (!cacheControl.includes('no-store')) {
    throw new Error(`开发桥接端点 Cache-Control 缺少 no-store：${cacheControl}`)
  }
  const payload = await response.json()
  const url = String(payload?.url || '').trim()
  const token = String(payload?.token || '').trim()
  const endpointDataDir = String(payload?.dataDir || '').trim()
  if (!url.startsWith('ws://127.0.0.1:')) throw new Error(`后端地址不是本机 websocket：${url}`)
  if (!token) throw new Error('后端令牌为空')
  if (!endpointDataDir) throw new Error('后端数据目录为空')
  if (!samePath(endpointDataDir, dataDir)) {
    throw new Error(`后端数据目录与租约不一致：${endpointDataDir} != ${dataDir}`)
  }
  return {
    status: response.status,
    contentType,
    cacheControl,
    url,
    tokenLength: token.length,
    dataDir: endpointDataDir,
  }
}

function writeReport(reportPath, report) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

async function runInner() {
  const evidenceDir = path.resolve(requireEnv('EUCLI_INST_EVIDENCE_DIR'))
  const dataDir = path.resolve(requireEnv('EUCLI_INST_DATA_DIR'))
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const webPort = parsePort(
    process.env.EUCLI_INST_PORT_WEB || process.env.AI_DRAW_HARNESS_WEB_PORT,
    'EUCLI_INST_PORT_WEB',
  )
  const tempDir = path.resolve(process.env.EUCLI_INST_TEMP_DIR || evidenceDir)
  fs.mkdirSync(evidenceDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const session = `verify-ui-light-${leaseId.replace(/[^A-Za-z0-9_-]/g, '-')}`
  const marker = `ui-light-prompt-${leaseId}`
  const baseUrl = `http://127.0.0.1:${webPort}`
  const reportPath = path.join(evidenceDir, REPORT_NAME)
  const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
  const writeStep = createStepWriter(tempDir)
  const playwrightOptions = { cwd: evidenceDir }

  const report = {
    ok: false,
    leaseId,
    webPort,
    dataDir,
    evidenceDir,
    screenshot: SCREENSHOT_NAME,
    checks: {},
    errors: { console: [], page: [], unhandledRejection: [] },
    startedAt: new Date().toISOString(),
  }

  let sessionOpened = false
  try {
    log(`校验开发桥接端点：${baseUrl}`)
    report.checks.endpoint = await assertDevEndpoint(baseUrl, dataDir)

    await playwrightCli(session, ['close'], playwrightOptions).catch(() => null)
    log('打开无头浏览器会话')
    const opened = await playwrightCli(session, ['open', `${baseUrl}/`], playwrightOptions)
    if (opened.code !== 0) {
      throw new Error(`无头浏览器打开页面失败（exit ${opened.code}）：\n${opened.stdout}\n${opened.stderr}`)
    }
    sessionOpened = true
    await playwrightCli(session, ['resize', '1280', '800'], playwrightOptions)

    log('安装异常监听器')
    await runCode(session, writeStep('install-listeners', LISTENER_SOURCE), playwrightOptions)
    await playwrightCli(session, ['console', '--clear'], playwrightOptions)

    log('重新加载页面并等待绘图工作台就绪')
    const reloaded = await playwrightCli(session, ['reload'], playwrightOptions)
    if (reloaded.code !== 0) {
      throw new Error(`页面 reload 失败（exit ${reloaded.code}）：\n${reloaded.stdout}\n${reloaded.stderr}`)
    }
    report.checks.boot = await runCode(session, writeStep('wait-ready', WAIT_READY_SOURCE), playwrightOptions)

    log('输入提示词并保存收藏夹条目')
    report.checks.prompt = await runCode(session, writeStep('fill-prompt', fillPromptSource(marker)), playwrightOptions)
    report.checks.save = await runCode(session, writeStep('save-prompt', savePromptSource(marker)), playwrightOptions)

    log('reload 后复查持久化')
    const reloadedAgain = await playwrightCli(session, ['reload'], playwrightOptions)
    if (reloadedAgain.code !== 0) {
      throw new Error(`页面第二次 reload 失败（exit ${reloadedAgain.code}）：\n${reloadedAgain.stdout}\n${reloadedAgain.stderr}`)
    }
    await runCode(session, writeStep('reinstall-listeners', LISTENER_SOURCE), playwrightOptions)
    report.checks.bootAfterReload = await runCode(session, writeStep('wait-ready-after-reload', WAIT_READY_SOURCE), playwrightOptions)
    report.checks.persistence = await runCode(
      session,
      writeStep('assert-persisted', assertPersistedSource(marker)),
      playwrightOptions,
    )

    const runtimeErrors = await runCode(
      session,
      writeStep('collect-errors', COLLECT_ERRORS_SOURCE),
      playwrightOptions,
    )
    report.errors.console = Array.isArray(runtimeErrors?.consoleErrors) ? runtimeErrors.consoleErrors : []
    report.errors.page = Array.isArray(runtimeErrors?.pageErrors) ? runtimeErrors.pageErrors : []
    report.errors.unhandledRejection = Array.isArray(runtimeErrors?.rejections) ? runtimeErrors.rejections : []

    const consoleEnvelope = await runPlaywrightJson(session, ['console', 'error'], playwrightOptions)
    const consoleText = String(consoleEnvelope?.result || '')
    report.checks.console = { errorsText: consoleText }
    const errorCountMatch = consoleText.match(/Errors:\s*(\d+)/)
    const consoleErrorCount = errorCountMatch ? Number(errorCountMatch[1]) : -1
    report.checks.console.errorCount = consoleErrorCount
    const runtimeErrorCount =
      report.errors.console.length + report.errors.page.length + report.errors.unhandledRejection.length

    if (consoleErrorCount !== 0) {
      throw new Error(`控制台错误数不为 0（${consoleErrorCount}）：\n${consoleText}`)
    }
    if (runtimeErrorCount !== 0) {
      throw new Error(
        `页面未捕获异常不为 0：` +
          `console=${report.errors.console.length}, ` +
          `page=${report.errors.page.length}, ` +
          `unhandledrejection=${report.errors.unhandledRejection.length}\n` +
          JSON.stringify(report.errors, null, 2),
      )
    }

    log('保存验证截图')
    const shot = await playwrightCli(
      session,
      ['screenshot', `--filename=${SCREENSHOT_NAME}`],
      playwrightOptions,
    )
    if (shot.code !== 0) {
      throw new Error(`截图失败（exit ${shot.code}）：\n${shot.stdout}\n${shot.stderr}`)
    }
    const shotStat = fs.statSync(screenshotPath)
    report.screenshotBytes = shotStat.size
    if (shotStat.size <= 1024) {
      throw new Error(`截图文件过小（${shotStat.size} 字节）：${screenshotPath}`)
    }

    report.ok = true
    report.finishedAt = new Date().toISOString()
    log('轻量快检档界面验收通过')
    process.stdout.write(`${REPORT_MARKER}\n`)
  } catch (error) {
    report.ok = false
    report.error = String(error?.message || error)
    report.finishedAt = new Date().toISOString()
    log(`验收失败：${report.error}`)
    process.exitCode = 1
  } finally {
    if (sessionOpened) {
      await playwrightCli(session, ['close'], playwrightOptions).catch(() => null)
    }
    writeReport(reportPath, report)
  }
}

async function runOuter(options) {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-draw-ui-light-backend-'))
  const tempBackendExe = path.join(tempRoot, 'ai-draw-backend.exe')
  let backendExe = options.backendExe ? path.resolve(repoRoot, options.backendExe) : ''
  try {
    if (!backendExe) {
      log(`未传入 --backend-exe，现场编译 Go 侧车：${tempBackendExe}`)
      const build = await runProcess(
        'go',
        ['-C', 'backend-go', 'build', '-o', tempBackendExe, '.'],
        { echoStdout: true, echoStderr: true },
      )
      if (build.code !== 0) throw new Error(`go build 失败（exit ${build.code}）`)
      backendExe = tempBackendExe
    }
    if (!fs.existsSync(backendExe) || !fs.statSync(backendExe).isFile()) {
      throw new Error(`后端可执行文件不存在：${backendExe}`)
    }

    log('通过 eucli-inst 运行轻量快检档')
    const runResult = await runProcess(
      'eucli-inst',
      [
        'run',
        '--manifest',
        'launch/eucli-inst.toml',
        '--var',
        `backend_exe=${backendExe}`,
        '--',
        process.execPath,
        scriptFile,
        '--inner',
      ],
      { echoStdout: true, echoStderr: true },
    )
    const combined = `${runResult.stdout}\n${runResult.stderr}`
    if (runResult.code !== 0) {
      throw new Error(`eucli-inst run 失败（exit ${runResult.code}）`)
    }
    if (!/protect:\s*clean/i.test(combined)) {
      throw new Error('eucli-inst 输出未包含 protect: clean')
    }

    const evidenceMatch = combined.match(/evidence:\s*([^\r\n]+)/i)
    if (!evidenceMatch) throw new Error('无法从 eucli-inst 输出解析 evidence 目录')
    const evidenceDir = evidenceMatch[1].trim().replace(/^["']|["']$/g, '')
    const reportPath = path.join(evidenceDir, REPORT_NAME)
    const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
    if (!fs.existsSync(reportPath)) throw new Error(`缺少验证报告：${reportPath}`)
    if (!fs.existsSync(screenshotPath)) throw new Error(`缺少验证截图：${screenshotPath}`)
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    if (report?.ok !== true) throw new Error(`验证报告未通过：${reportPath}`)

    const screenshotBytes = fs.statSync(screenshotPath).size
    if (screenshotBytes <= 1024) throw new Error(`验证截图过小（${screenshotBytes} 字节）`)
    if (!combined.includes(REPORT_MARKER)) throw new Error(`eucli-inst 输出缺少内层报告标记 ${REPORT_MARKER}`)

    const leaseId = String(report?.leaseId || '').trim()
    const lsResult = await runProcess('eucli-inst', ['ls', '--json'])
    if (lsResult.code !== 0) throw new Error(`eucli-inst ls 失败（exit ${lsResult.code}）`)
    const leases = parseJsonOutput(lsResult.stdout)?.data
    if (!Array.isArray(leases)) throw new Error('eucli-inst ls 输出缺少 data 数组')
    if (leaseId && leases.some(lease => String(lease?.leaseId || lease?.id || '') === leaseId)) {
      throw new Error(`租约未被回收：${leaseId}`)
    }

    log(`轻量快检档验收通过：evidence=${evidenceDir}`)
    process.stdout.write(`verify-ui-light: PASS\n`)
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => null)
  }
}

function parseArgs(argv) {
  const options = { inner: false, backendExe: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--backend-exe') {
      const value = String(argv[index + 1] || '').trim()
      if (!value) throw new Error('--backend-exe 不能为空')
      options.backendExe = value
      index += 1
      continue
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        [
          '用法：node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [--backend-exe <path>]',
          '      内层模式由 eucli-inst run 自动追加 --inner。',
        ].join('\n') + '\n',
      )
      process.exit(0)
    }
    throw new Error(`未知参数：${arg}`)
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) {
    await runInner()
    return
  }
  await runOuter(options)
}

main().catch(error => {
  log(String(error?.message || error))
  process.exitCode = 1
})
