// verify-ui-property：界面级随机属性探索原子。
// 外层负责编译 Go 侧车并经 eucli-inst 托管；内层用确定性伪随机序列驱动无头
// playwright-cli 连续执行加权动作，并在每一步后校验硬不变量。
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
const REPORT_NAME = 'verify-ui-property.report.json'
const FINAL_SCREENSHOT = 'ui-property-final.png'
const FAILURE_SCREENSHOT = 'ui-property-failure.png'
const REPORT_MARKER = 'ui-property-report-ok'
const PLAYWRIGHT_CLI = 'playwright-cli'
const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MAX_STEPS = 500
const MAX_BATCH_COUNT = 20

// 动作空间：权重固定，选择过程只消费 mulberry32 序列。
const ACTIONS = [
  { name: 'fill_prompt', weight: 18 },
  { name: 'nudge_batch_count', weight: 22 },
  { name: 'toggle_settings_or_tasks_panel', weight: 22 },
  { name: 'press_navigation_key', weight: 10 },
  { name: 'resize_viewport', weight: 10 },
  { name: 'reload_page', weight: 8 },
]

const NAVIGATION_KEYS = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Tab']
const VIEWPORTS = [
  [1280, 800],
  [1024, 720],
  [1440, 900],
  [900, 700],
  [1180, 860],
]
const PROMPT_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

function log(message) {
  process.stderr.write(`[verify-ui-property] ${message}\n`)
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

function quoteCmdArg(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"&|<>^%()]/.test(raw)) return raw
  return `"${raw.replaceAll('"', '\\"')}"`
}

function runProcess(command, args, options = {}) {
  const { cwd = repoRoot, echoStdout = false, echoStderr = false } = options
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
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
    const file = path.join(directory, `${String(seq).padStart(3, '0')}-${name}.mjs`)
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
  await page.waitForFunction(() => {
    const fallback = document.querySelector('.bootFallback')
    if (fallback) throw new Error('界面停留在 .bootFallback：' + String(fallback.innerText || '').slice(0, 600))
    return !!document.querySelector('textarea') &&
      !!document.querySelector('[aria-label="打开设置"]') &&
      !!document.querySelector('[aria-label="打开任务列表"]')
  }, null, { timeout: 60000 })
  return { ready: true }
}
`

const SNAPSHOT_SOURCE = `
async page => {
  return await page.evaluate(() => {
    const runtime = window.__aiDrawVerifyRuntime || { consoleErrors: [], pageErrors: [], rejections: [] }
    const fallback = document.querySelector('.bootFallback')
    const batchInput = document.querySelector('input[inputmode="numeric"]')
    return {
      bootFallback: !!fallback,
      bootFallbackText: fallback ? String(fallback.innerText || '').slice(0, 600) : '',
      workbenchMounted: !!document.querySelector('textarea') &&
        !!document.querySelector('[aria-label="打开设置"]') &&
        !!document.querySelector('[aria-label="打开任务列表"]'),
      batchValue: batchInput ? String(batchInput.value) : null,
      consoleErrors: runtime.consoleErrors.slice(0, 20),
      pageErrors: runtime.pageErrors.slice(0, 20),
      unhandledRejections: runtime.rejections.slice(0, 20),
    }
  })
}
`

function fillPromptSource(text) {
  return `
async page => {
  const text = ${JSON.stringify(text)}
  const editor = page.locator('textarea').first()
  await editor.waitFor({ state: 'visible', timeout: 15000 })
  await editor.fill(text)
  const value = await editor.inputValue()
  if (value !== text) throw new Error('提示词输入框写入后值不一致')
  return { kind: 'fill_prompt', text }
}
`
}

function nudgeBatchSource(direction) {
  return `
async page => {
  const label = ${JSON.stringify(direction > 0 ? '批量加一' : '批量减一')}
  const button = page.getByRole('button', { name: label })
  await button.waitFor({ state: 'visible', timeout: 15000 })
  await button.click()
  return { kind: 'nudge_batch_count', direction: ${direction > 0 ? 1 : -1} }
}
`
}

function togglePanelSource(panel) {
  const openLabel = panel === 'settings' ? '打开设置' : '打开任务列表'
  return `
async page => {
  const panelName = ${JSON.stringify(panel)}
  const openButton = page.getByRole('button', { name: ${JSON.stringify(openLabel)} })
  await openButton.waitFor({ state: 'visible', timeout: 15000 })
  await openButton.click()
  const surface = panelName === 'settings'
    ? page.getByRole('dialog').filter({ hasText: '设置' }).first()
    : page.getByRole('button', { name: '关闭', exact: true }).first()
  await surface.waitFor({ state: 'visible', timeout: 15000 })
  await page.keyboard.press('Escape')
  await surface.waitFor({ state: 'hidden', timeout: 15000 })
  return { kind: 'toggle_settings_or_tasks_panel', panel: panelName, opened: true, closed: true }
}
`
}

function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function pickFrom(rng, list) {
  return list[Math.floor(rng() * list.length)]
}

function pickWeightedAction(rng) {
  const total = ACTIONS.reduce((sum, action) => sum + action.weight, 0)
  let roll = rng() * total
  for (const action of ACTIONS) {
    roll -= action.weight
    if (roll < 0) return action.name
  }
  return ACTIONS[ACTIONS.length - 1].name
}

function randomToken(rng, length) {
  let token = ''
  for (let index = 0; index < length; index += 1) {
    token += PROMPT_ALPHABET[Math.floor(rng() * PROMPT_ALPHABET.length)]
  }
  return token
}

function validateInvariants(state, label) {
  if (!state || typeof state !== 'object') throw new Error(`${label}：缺少不变量快照`)
  if (state.bootFallback) throw new Error(`${label}：界面回落到 .bootFallback：${state.bootFallbackText}`)
  if (!state.workbenchMounted) throw new Error(`${label}：绘图工作台未持续挂载`)
  const batchText = String(state.batchValue ?? '')
  if (!/^\d+$/.test(batchText)) throw new Error(`${label}：批量计数不是正整数文本：${JSON.stringify(batchText)}`)
  const batchCount = Number(batchText)
  if (!Number.isSafeInteger(batchCount) || batchCount < 1 || batchCount > MAX_BATCH_COUNT) {
    throw new Error(`${label}：批量计数不在合法范围：${batchText}`)
  }
  const runtimeErrors = [
    ...(Array.isArray(state.consoleErrors) ? state.consoleErrors : []),
    ...(Array.isArray(state.pageErrors) ? state.pageErrors : []),
    ...(Array.isArray(state.unhandledRejections) ? state.unhandledRejections : []),
  ]
  if (runtimeErrors.length) throw new Error(`${label}：页面未捕获异常不为 0：${JSON.stringify(runtimeErrors)}`)
}

async function readConsoleErrorCount(session, playwrightOptions) {
  const envelope = await runPlaywrightJson(session, ['console', 'error'], playwrightOptions)
  const text = String(envelope?.result ?? '')
  const match = text.match(/Errors:\s*(\d+)/)
  if (!match) {
    if (/no console messages/i.test(text)) return 0
    throw new Error(`无法从控制台输出解析错误计数：${text}`)
  }
  return Number(match[1])
}

async function captureScreenshot(session, fileName, playwrightOptions) {
  const shot = await playwrightCli(session, ['screenshot', `--filename=${fileName}`], playwrightOptions)
  if (shot.code !== 0) throw new Error(`截图失败（exit ${shot.code}）：\n${shot.stdout}\n${shot.stderr}`)
  return fs.statSync(path.join(playwrightOptions.cwd, fileName)).size
}

function buildReproduceCommand(seed, steps) {
  return `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed ${seed} --steps ${steps}`
}

function writeReport(reportPath, report) {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true })
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

async function runInner(options) {
  const evidenceDir = path.resolve(requireEnv('EUCLI_INST_EVIDENCE_DIR'))
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const webPort = parsePort(process.env.EUCLI_INST_PORT_WEB || process.env.AI_DRAW_HARNESS_WEB_PORT, 'EUCLI_INST_PORT_WEB')
  const tempDir = path.resolve(process.env.EUCLI_INST_TEMP_DIR || evidenceDir)
  fs.mkdirSync(evidenceDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const seed = options.seed
  const steps = options.steps
  const rng = mulberry32(seed)
  const session = `verify-ui-property-${leaseId.replace(/[^A-Za-z0-9_-]/g, '-')}`
  const baseUrl = `http://127.0.0.1:${webPort}`
  const reportPath = path.join(evidenceDir, REPORT_NAME)
  const writeStep = createStepWriter(tempDir)
  const playwrightOptions = { cwd: evidenceDir }
  const reproduceCommand = buildReproduceCommand(seed, steps)

  const report = {
    ok: false,
    seed,
    steps,
    leaseId,
    webPort,
    evidenceDir,
    reproduceCommand,
    trace: [],
    startedAt: new Date().toISOString(),
  }

  let sessionOpened = false
  try {
    await playwrightCli(session, ['close'], playwrightOptions).catch(() => null)
    log(`打开无头浏览器会话：${baseUrl}/`)
    const opened = await playwrightCli(session, ['open', `${baseUrl}/`], playwrightOptions)
    if (opened.code !== 0) {
      throw new Error(`无头浏览器打开页面失败（exit ${opened.code}）：\n${opened.stdout}\n${opened.stderr}`)
    }
    sessionOpened = true
    await playwrightCli(session, ['resize', '1280', '800'], playwrightOptions)

    log('安装异常监听器并清空控制台')
    await runCode(session, writeStep('install-listeners', LISTENER_SOURCE), playwrightOptions)
    await playwrightCli(session, ['console', '--clear'], playwrightOptions)

    log('重新加载页面并等待绘图工作台就绪')
    const reloaded = await playwrightCli(session, ['reload'], playwrightOptions)
    if (reloaded.code !== 0) {
      throw new Error(`页面初始 reload 失败（exit ${reloaded.code}）：\n${reloaded.stdout}\n${reloaded.stderr}`)
    }
    report.initial = await runCode(session, writeStep('wait-ready-initial', WAIT_READY_SOURCE), playwrightOptions)
    const initialSnapshot = await runCode(session, writeStep('snapshot-initial', SNAPSHOT_SOURCE), playwrightOptions)
    validateInvariants(initialSnapshot, '初始加载')
    const initialConsoleErrors = await readConsoleErrorCount(session, playwrightOptions)
    if (initialConsoleErrors !== 0) throw new Error(`初始加载控制台错误数不为 0：${initialConsoleErrors}`)

    for (let step = 1; step <= steps; step += 1) {
      const action = pickWeightedAction(rng)
      const label = `第 ${step} 步 ${action}`
      let traceEntry = { step, action, params: null, consoleErrorCount: null, invariants: null }
      try {
        if (action === 'fill_prompt') {
          const text = `属性探索 ${step} ${randomToken(rng, 8)}`
          traceEntry.params = { text }
          traceEntry.result = await runCode(
            session,
            writeStep(`step-${step}-fill-prompt`, fillPromptSource(text)),
            playwrightOptions,
          )
        } else if (action === 'nudge_batch_count') {
          const direction = rng() < 0.5 ? -1 : 1
          traceEntry.params = { direction }
          traceEntry.result = await runCode(
            session,
            writeStep(`step-${step}-nudge-batch`, nudgeBatchSource(direction)),
            playwrightOptions,
          )
        } else if (action === 'toggle_settings_or_tasks_panel') {
          const panel = rng() < 0.5 ? 'settings' : 'tasks'
          traceEntry.params = { panel }
          traceEntry.result = await runCode(
            session,
            writeStep(`step-${step}-toggle-panel`, togglePanelSource(panel)),
            playwrightOptions,
          )
        } else if (action === 'press_navigation_key') {
          const key = pickFrom(rng, NAVIGATION_KEYS)
          traceEntry.params = { key }
          const pressed = await playwrightCli(session, ['press', key], playwrightOptions)
          if (pressed.code !== 0) {
            throw new Error(`按键 ${key} 失败（exit ${pressed.code}）：\n${pressed.stdout}\n${pressed.stderr}`)
          }
          traceEntry.result = { kind: action, key }
        } else if (action === 'resize_viewport') {
          const [width, height] = pickFrom(rng, VIEWPORTS)
          traceEntry.params = { width, height }
          const resized = await playwrightCli(session, ['resize', String(width), String(height)], playwrightOptions)
          if (resized.code !== 0) {
            throw new Error(`调整视口失败（exit ${resized.code}）：\n${resized.stdout}\n${resized.stderr}`)
          }
          traceEntry.result = { kind: action, width, height }
        } else if (action === 'reload_page') {
          traceEntry.params = {}
          const reloadedStep = await playwrightCli(session, ['reload'], playwrightOptions)
          if (reloadedStep.code !== 0) {
            throw new Error(`页面 reload 失败（exit ${reloadedStep.code}）：\n${reloadedStep.stdout}\n${reloadedStep.stderr}`)
          }
          await runCode(session, writeStep(`step-${step}-reinstall-listeners`, LISTENER_SOURCE), playwrightOptions)
          traceEntry.result = await runCode(
            session,
            writeStep(`step-${step}-wait-ready`, WAIT_READY_SOURCE),
            playwrightOptions,
          )
        } else {
          throw new Error(`未知动作：${action}`)
        }

        traceEntry.invariants = await runCode(
          session,
          writeStep(`step-${step}-snapshot`, SNAPSHOT_SOURCE),
          playwrightOptions,
        )
        validateInvariants(traceEntry.invariants, label)
        traceEntry.consoleErrorCount = await readConsoleErrorCount(session, playwrightOptions)
        if (traceEntry.consoleErrorCount !== 0) {
          throw new Error(`${label}：控制台错误数不为 0（${traceEntry.consoleErrorCount}）`)
        }
        report.trace.push(traceEntry)
        log(`第 ${step}/${steps} 步通过：${action}`)
      } catch (error) {
        traceEntry.error = String(error?.message || error)
        report.trace.push(traceEntry)
        report.failedStep = step
        throw error
      }
    }

    log('保存终态截图')
    const finalBytes = await captureScreenshot(session, FINAL_SCREENSHOT, playwrightOptions)
    if (finalBytes <= 1024) throw new Error(`终态截图过小（${finalBytes} 字节）`)
    report.finalScreenshot = FINAL_SCREENSHOT
    report.finalScreenshotBytes = finalBytes

    if (report.trace.length !== steps) {
      throw new Error(`动作轨迹长度与步数不一致：${report.trace.length} != ${steps}`)
    }

    report.ok = true
    report.finishedAt = new Date().toISOString()
    log(`随机属性探索通过：seed=${seed} steps=${steps}`)
    process.stdout.write(`${REPORT_MARKER}\n`)
  } catch (error) {
    report.ok = false
    report.error = String(error?.message || error)
    report.finishedAt = new Date().toISOString()
    if (sessionOpened) {
      try {
        report.failureScreenshotBytes = await captureScreenshot(session, FAILURE_SCREENSHOT, playwrightOptions)
        report.failureScreenshot = FAILURE_SCREENSHOT
      } catch (shotError) {
        log(`故障截图失败：${String(shotError?.message || shotError)}`)
      }
    }
    log(`随机属性探索失败：${report.error}`)
    log(`复现命令：${reproduceCommand}`)
    process.exitCode = 1
  } finally {
    if (sessionOpened) {
      await playwrightCli(session, ['close'], playwrightOptions).catch(() => null)
    }
    writeReport(reportPath, report)
  }
}

async function runOuter(options) {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ai-draw-ui-property-backend-'))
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

    log(`通过 eucli-inst 运行随机属性探索：seed=${options.seed} steps=${options.steps}`)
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
        '--seed',
        String(options.seed),
        '--steps',
        String(options.steps),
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
    if (!fs.existsSync(reportPath)) throw new Error(`缺少验证报告：${reportPath}`)
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    if (report?.ok !== true) throw new Error(`验证报告未通过：${reportPath}`)
    if (report?.seed !== options.seed) throw new Error(`验证报告 seed 不一致：${report?.seed} != ${options.seed}`)
    if (report?.steps !== options.steps) throw new Error(`验证报告 steps 不一致：${report?.steps} != ${options.steps}`)
    if (!Array.isArray(report?.trace) || report.trace.length !== options.steps) {
      throw new Error(`验证报告动作轨迹不完整：${Array.isArray(report?.trace) ? report.trace.length : 'missing'}`)
    }

    const finalScreenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT)
    if (!fs.existsSync(finalScreenshotPath)) throw new Error(`缺少终态截图：${finalScreenshotPath}`)
    const finalBytes = fs.statSync(finalScreenshotPath).size
    if (finalBytes <= 1024) throw new Error(`终态截图过小（${finalBytes} 字节）`)
    if (!combined.includes(REPORT_MARKER)) throw new Error(`eucli-inst 输出缺少内层报告标记 ${REPORT_MARKER}`)

    const leaseId = String(report?.leaseId || '').trim()
    const lsResult = await runProcess('eucli-inst', ['ls', '--json'])
    if (lsResult.code !== 0) throw new Error(`eucli-inst ls 失败（exit ${lsResult.code}）`)
    const leases = parseJsonOutput(lsResult.stdout)?.data
    if (!Array.isArray(leases)) throw new Error('eucli-inst ls 输出缺少 data 数组')
    if (leaseId && leases.some(lease => String(lease?.leaseId || lease?.id || '') === leaseId)) {
      throw new Error(`租约未被回收：${leaseId}`)
    }

    log(`随机属性探索通过：evidence=${evidenceDir}`)
    process.stdout.write('verify-ui-property: PASS\n')
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => null)
  }
}

function parseSeed(raw) {
  const text = String(raw ?? '').trim()
  if (!/^-?\d+$/.test(text)) throw new Error(`--seed 必须是安全整数：${raw}`)
  const value = Number(text)
  if (!Number.isSafeInteger(value)) throw new Error(`--seed 超出安全整数范围：${raw}`)
  return value
}

function parseSteps(raw) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) throw new Error(`--steps 必须是整数：${raw}`)
  const value = Number(text)
  if (!Number.isInteger(value) || value < 1 || value > MAX_STEPS) {
    throw new Error(`--steps 必须在 1..${MAX_STEPS} 内：${raw}`)
  }
  return value
}

function parseArgs(argv) {
  const options = { inner: false, seed: DEFAULT_SEED, steps: DEFAULT_STEPS, backendExe: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--seed') {
      const value = String(argv[index + 1] || '').trim()
      if (!value) throw new Error('--seed 不能为空')
      options.seed = parseSeed(value)
      index += 1
      continue
    }
    if (arg === '--steps') {
      const value = String(argv[index + 1] || '').trim()
      if (!value) throw new Error('--steps 不能为空')
      options.steps = parseSteps(value)
      index += 1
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
          '用法：node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [--seed <safeInt>] [--steps <1..500>] [--backend-exe <path>]',
          `默认：--seed ${DEFAULT_SEED} --steps ${DEFAULT_STEPS}`,
          '内层模式由 eucli-inst run 自动追加 --inner --seed <seed> --steps <steps>。',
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
    await runInner(options)
    return
  }
  await runOuter(options)
}

main().catch(error => {
  log(String(error?.message || error))
  process.exitCode = 1
})
