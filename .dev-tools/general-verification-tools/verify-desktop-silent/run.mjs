// verify-desktop-silent：完整静默实机档桌面验收原子。
// 外层解析应用包并经 eucli-inst 托管；内层核验静默窗口、真机 CDP、运行时与隔离目录。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptFile = fileURLToPath(import.meta.url)
const scriptDir = path.dirname(scriptFile)
const repoRoot = path.resolve(scriptDir, '..', '..', '..')
const REPORT_NAME = 'verify-desktop-silent.report.json'
const SCREENSHOT_NAME = 'desktop-silent-verified.png'
const REPORT_MARKER = 'desktop-silent-report-ok'
const APP_EXE_NAME = 'ai-draw-app.exe'
const APP_PAGE_URL_PATTERN = /^http:\/\/(tauri\.localhost|127\.0\.0\.1)(?::\d+)?(\/|$)/i
const INFRA_WINDOW_CLASSES = ['Tao Thread Event Target', 'IME', 'MSCTFIME UI']

function log(message) {
  process.stderr.write(`[verify-desktop-silent] ${message}\n`)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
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
  const {
    cwd = repoRoot,
    echoStdout = false,
    echoStderr = false,
  } = options
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message || error) })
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
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` })
    })
    child.on('close', code => {
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

function runPnpm(args, options = {}) {
  if (process.platform === 'win32') {
    return runProcess(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', ['pnpm', ...args].join(' ')], options)
  }
  return runProcess('pnpm', args, options)
}

function runTool(command, args, options = {}) {
  if (process.platform === 'win32') {
    return runProcess(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', [command, ...args.map(quoteCmdArg)].join(' ')],
      options,
    )
  }
  return runProcess(command, args, options)
}

function playwrightCli(session, args, options = {}) {
  return runTool('playwright-cli', [`-s=${session}`, ...args], options)
}

function parseJsonOutput(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

function parseLastJsonLine(text) {
  const lines = String(text || '').trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.length) return null
  return parseJsonOutput(lines[lines.length - 1])
}

async function runPlaywrightJson(session, args, options = {}) {
  const result = await playwrightCli(session, [...args, '--json'], options)
  const envelope = parseJsonOutput(result.stdout)
  if (result.code !== 0 || !envelope) {
    throw new Error(`playwright-cli ${args.join(' ')} 失败（exit ${result.code}）：\n${result.stdout}\n${result.stderr}`)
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

function psQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function runPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return runProcess('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    encoded,
  ])
}

async function runPowerShellJson(script, label) {
  const result = await runPowerShell(script)
  if (result.code !== 0) {
    throw new Error(`${label} 失败（exit ${result.code}）：\n${result.stdout}\n${result.stderr}`)
  }
  const parsed = parseLastJsonLine(result.stdout)
  if (!parsed) throw new Error(`${label} 未返回 JSON：\n${result.stdout}\n${result.stderr}`)
  return parsed
}

const HIDDEN_WINDOW_SCRIPT_TEMPLATE = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$appRoot = __APP_ROOT__
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class AiDrawWin32Probe {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
$windows = New-Object System.Collections.ArrayList
$callback = [AiDrawWin32Probe+EnumWindowsProc]{
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  $procId = [uint32]0
  [void][AiDrawWin32Probe]::GetWindowThreadProcessId($hWnd, [ref]$procId)
  $builder = New-Object System.Text.StringBuilder 256
  [void][AiDrawWin32Probe]::GetClassName($hWnd, $builder, $builder.Capacity)
  [void]$windows.Add([pscustomobject]@{
    pid = [int]$procId
    className = $builder.ToString()
    visible = [bool][AiDrawWin32Probe]::IsWindowVisible($hWnd)
    handle = [long]$hWnd
  })
  return $true
}
[void][AiDrawWin32Probe]::EnumWindows($callback, [IntPtr]::Zero)
$procs = @(Get-CimInstance Win32_Process -Filter "Name='ai-draw-app.exe'" | Where-Object {
  $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appRoot, [System.StringComparison]::OrdinalIgnoreCase)
})
$pids = @($procs | ForEach-Object { [int]$_.ProcessId })
$appWindows = @($windows | Where-Object { $pids -contains $_.pid })
$infra = @('Tao Thread Event Target', 'IME', 'MSCTFIME UI')
$visibleWindows = @($appWindows | Where-Object { $_.visible -and ($infra -notcontains $_.className) })
$tauriWindows = @($appWindows | Where-Object { $_.className -eq 'Tauri Window' })
$processes = @()
foreach ($proc in $procs) {
  $gp = Get-Process -Id ([int]$proc.ProcessId) -ErrorAction SilentlyContinue
  $mainHandle = if ($gp) { [long]$gp.MainWindowHandle } else { [long]0 }
  $mainClass = ''
  if ($mainHandle -ne 0) {
    $match = $appWindows | Where-Object { $_.handle -eq $mainHandle } | Select-Object -First 1
    if ($match) { $mainClass = $match.className }
  }
  $processes += [pscustomobject]@{
    pid = [int]$proc.ProcessId
    exe = $proc.ExecutablePath
    mainWindowHandle = $mainHandle
    mainWindowClass = $mainClass
  }
}
[pscustomobject]@{
  appProcessCount = $procs.Count
  visibleAppWindowCount = $visibleWindows.Count
  visibleAppWindows = $visibleWindows
  tauriWindows = $tauriWindows
  processes = $processes
} | ConvertTo-Json -Compress -Depth 6
`

const RESIDUAL_PROCESS_SCRIPT_TEMPLATE = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$appRoot = __APP_ROOT__
$dataDir = __DATA_DIR__
$self = $PID
$found = @()
foreach ($proc in Get-CimInstance Win32_Process) {
  if ([int]$proc.ProcessId -eq [int]$self) { continue }
  $exe = $proc.ExecutablePath
  $cmd = $proc.CommandLine
  $hitExe = $exe -and $exe.StartsWith($appRoot, [System.StringComparison]::OrdinalIgnoreCase)
  $hitCmd = $cmd -and $cmd.IndexOf($dataDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
  if ($hitExe -or $hitCmd) {
    $found += [pscustomobject]@{ pid = [int]$proc.ProcessId; name = $proc.Name; exe = $exe }
  }
}
[pscustomobject]@{ count = $found.Count; processes = $found } | ConvertTo-Json -Compress -Depth 4
`

const WEBVIEW2_PROCESS_SCRIPT_TEMPLATE = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$dataDir = __DATA_DIR__
$procs = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object {
  $_.CommandLine -and $_.CommandLine.IndexOf($dataDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
})
$sample = ''
if ($procs.Count -gt 0) { $sample = [string]$procs[0].CommandLine; if ($sample.Length -gt 400) { $sample = $sample.Substring(0, 400) } }
[pscustomobject]@{
  count = $procs.Count
  sampleCommandLine = $sample
} | ConvertTo-Json -Compress -Depth 4
`

function renderScript(template, values) {
  let script = template
  for (const [token, value] of Object.entries(values)) {
    script = script.replaceAll(token, psQuote(value))
  }
  return script
}

function hiddenWindowScript(appRoot) {
  return renderScript(HIDDEN_WINDOW_SCRIPT_TEMPLATE, { __APP_ROOT__: appRoot })
}

function residualProcessScript(appRoot, dataDir) {
  return renderScript(RESIDUAL_PROCESS_SCRIPT_TEMPLATE, { __APP_ROOT__: appRoot, __DATA_DIR__: dataDir })
}

function webview2ProcessScript(dataDir) {
  return renderScript(WEBVIEW2_PROCESS_SCRIPT_TEMPLATE, { __DATA_DIR__: dataDir })
}

function isHiddenWindowState(state) {
  if (!state || Number(state.appProcessCount) < 1) return false
  if (Number(state.visibleAppWindowCount) !== 0) return false
  const tauriVisible = Array.isArray(state.tauriWindows) && state.tauriWindows.some(item => item?.visible)
  if (tauriVisible) return false
  const processes = Array.isArray(state.processes) ? state.processes : []
  for (const item of processes) {
    const handle = Number(item?.mainWindowHandle || 0)
    if (handle !== 0 && !INFRA_WINDOW_CLASSES.includes(String(item?.mainWindowClass || ''))) return false
  }
  return true
}

async function waitHiddenWindows(appRoot) {
  const deadline = Date.now() + 60000
  let last = null
  while (Date.now() < deadline) {
    last = await runPowerShellJson(hiddenWindowScript(appRoot), '静默窗口核验')
    if (isHiddenWindowState(last)) return last
    await sleep(500)
  }
  throw new Error(`静默窗口核验超时：${JSON.stringify(last)}`)
}

async function assertWebView2Process(dataDir) {
  const deadline = Date.now() + 30000
  let last = null
  while (Date.now() < deadline) {
    last = await runPowerShellJson(webview2ProcessScript(dataDir), 'WebView2 进程核验')
    if (Number(last?.count) > 0) return last
    await sleep(500)
  }
  throw new Error(`未发现指向租约数据目录的 msedgewebview2.exe：${JSON.stringify(last)}`)
}

async function fetchJsonUrl(url, timeoutMs) {
  const response = await fetch(url, {
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  })
  const payload = await response.json().catch(() => null)
  return { status: response.status, payload }
}

function isAppPageUrl(url) {
  return APP_PAGE_URL_PATTERN.test(String(url || ''))
}

async function waitCdpReady(cdpPort) {
  const deadline = Date.now() + 60000
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const version = await fetchJsonUrl(`http://127.0.0.1:${cdpPort}/json/version`, 3000)
      if (version.status === 200) {
        const list = await fetchJsonUrl(`http://127.0.0.1:${cdpPort}/json/list`, 3000)
        const targets = Array.isArray(list.payload) ? list.payload : []
        const appTarget = targets.find(target => isAppPageUrl(target?.url))
        if (list.status === 200 && appTarget) {
          return {
            version: version.payload,
            target: {
              id: String(appTarget.id || ''),
              url: String(appTarget.url || ''),
              title: String(appTarget.title || ''),
            },
            targetCount: targets.length,
          }
        }
      }
    } catch (error) {
      lastError = String(error?.message || error)
    }
    await sleep(500)
  }
  throw new Error(`等待 WebView2 CDP 就绪超时（port ${cdpPort}）：${lastError}`)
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
        tauri: typeof window.__TAURI_INTERNALS__ === 'object',
        fallback: !!fallback,
        fallbackText: fallback ? String(fallback.innerText || '').slice(0, 600) : '',
        promptReady: !!document.querySelector('textarea'),
        settingsReady: !!document.querySelector('[aria-label="打开设置"]'),
        tasksReady: !!document.querySelector('[aria-label="打开任务列表"]'),
      }
    })
    if (last.fallback) throw new Error('真机界面停留在 .bootFallback：' + last.fallbackText)
    if (last.tauri && last.promptReady && last.settingsReady && last.tasksReady) {
      return { ready: true, state: last }
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('等待真机绘图界面就绪超时：' + JSON.stringify(last))
}
`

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

const PAGE_URL_SOURCE = `
async page => ({ url: page.url() })
`

const FALLBACK_INIT_SCRIPT = [
  '(function () {',
  'if (window.__aiDrawVerifyRuntime) return;',
  'var runtime = { consoleErrors: [], pageErrors: [], rejections: [] };',
  'window.__aiDrawVerifyRuntime = runtime;',
  'var originalError = console.error.bind(console);',
  'console.error = function () {',
  "try { runtime.consoleErrors.push(Array.prototype.map.call(arguments, String).join(' ')) } catch (error) {}",
  'originalError.apply(console, arguments);',
  '};',
  "window.addEventListener('error', function (event) {",
  "runtime.pageErrors.push(String((event && (event.message || event.error)) || 'error'));",
  '});',
  "window.addEventListener('unhandledrejection', function (event) {",
  'var reason = event && event.reason;',
  "runtime.rejections.push(String((reason && (reason.message || reason)) || 'rejection'));",
  '});',
  '})()',
].join(' ')

const FALLBACK_STATE_EXPRESSION = [
  '() => {',
  "var fallback = document.querySelector('.bootFallback');",
  'return {',
  "tauri: typeof window.__TAURI_INTERNALS__ === 'object',",
  'fallback: !!fallback,',
  'fallbackText: fallback ? String(fallback.innerText || \'\').slice(0, 600) : \'\',',
  "promptReady: !!document.querySelector('textarea'),",
  "settingsReady: document.body.innerText.indexOf('\\u6253\\u5f00\\u8bbe\\u7f6e') >= 0,",
  "tasksReady: document.body.innerText.indexOf('\\u6253\\u5f00\\u4efb\\u52a1\\u5217\\u8868') >= 0",
  '}',
  '}',
].join(' ')

const FALLBACK_ERRORS_EXPRESSION = [
  '() => {',
  'var runtime = window.__aiDrawVerifyRuntime || null;',
  'return {',
  'consoleErrors: runtime ? runtime.consoleErrors : [],',
  'pageErrors: runtime ? runtime.pageErrors : [],',
  'rejections: runtime ? runtime.rejections : []',
  '}',
  '}',
].join(' ')

async function chromeDevtoolsEval(expression, pageId, outputFile, options) {
  const result = await runTool(
    'chrome-devtools',
    ['evaluate_script', expression, `--pageId=${pageId}`, `--filePath=${outputFile}`],
    options,
  )
  if (result.code !== 0) {
    throw new Error(`chrome-devtools evaluate_script 失败（exit ${result.code}）：\n${result.stdout}\n${result.stderr}`)
  }
  if (!fs.existsSync(outputFile)) return null
  const text = fs.readFileSync(outputFile, 'utf8').trim()
  if (!text || text === 'undefined') return null
  return JSON.parse(text)
}

async function chromeDevtoolsStart(cdpPort, options) {
  const start = await runTool('chrome-devtools', ['start', `--browserUrl=http://127.0.0.1:${cdpPort}`], options)
  if (start.code !== 0) {
    throw new Error(`chrome-devtools start 失败（exit ${start.code}）：\n${start.stdout}\n${start.stderr}`)
  }
}

async function chromeDevtoolsPage(options) {
  const list = await runTool('chrome-devtools', ['list_pages', '--output-format=json'], options)
  const parsed = parseJsonOutput(list.stdout)
  const pages = Array.isArray(parsed?.pages) ? parsed.pages : []
  const target = pages.find(page => isAppPageUrl(page?.url))
  if (list.code !== 0 || !target) {
    throw new Error(`chrome-devtools 未找到应用页面：\n${list.stdout}\n${list.stderr}`)
  }
  return { pageId: Number(target.id), url: String(target.url || '') }
}

async function waitReadyViaChromeDevtools(pageId, tempDir, options) {
  const deadline = Date.now() + 60000
  let last = null
  while (Date.now() < deadline) {
    last = await chromeDevtoolsEval(
      FALLBACK_STATE_EXPRESSION,
      pageId,
      path.join(tempDir, 'fallback-state.json'),
      options,
    )
    if (last?.fallback) throw new Error(`真机界面停留在 .bootFallback：${last.fallbackText || ''}`)
    if (last?.tauri && last.promptReady && last.settingsReady && last.tasksReady) {
      return { ready: true, state: last }
    }
    await sleep(250)
  }
  throw new Error(`等待真机界面就绪超时：${JSON.stringify(last)}`)
}

async function runInner() {
  const evidenceDir = path.resolve(requireEnv('EUCLI_INST_EVIDENCE_DIR'))
  const tempDir = path.resolve(requireEnv('EUCLI_INST_TEMP_DIR'))
  const dataDir = path.resolve(requireEnv('EUCLI_INST_DATA_DIR'))
  const leaseId = requireEnv('EUCLI_INST_LEASE_ID')
  const cdpPort = parsePort(
    process.env.EUCLI_INST_PORT_CDP || process.env.AI_DRAW_SILENT_CDP_PORT,
    'EUCLI_INST_PORT_CDP',
  )
  fs.mkdirSync(evidenceDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const appRoot = path.join(tempDir, 'app')
  const session = `verify-desktop-silent-${leaseId.replace(/[^A-Za-z0-9_-]/g, '-')}`
  const reportPath = path.join(evidenceDir, REPORT_NAME)
  const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
  const playwrightOptions = { cwd: evidenceDir }
  const writeStep = createStepWriter(tempDir)

  const report = {
    ok: false,
    leaseId,
    cdpPort,
    tempDir,
    appRoot,
    dataDir,
    evidenceDir,
    screenshot: SCREENSHOT_NAME,
    checks: {},
    errors: { console: [], page: [], unhandledRejection: [] },
    startedAt: new Date().toISOString(),
  }

  let playwrightAttached = false
  let chromeDevtoolsStarted = false
  try {
    log('校验 WebView2 远程调试端口')
    report.checks.cdp = await waitCdpReady(cdpPort)
    if (!isAppPageUrl(report.checks.cdp.target.url)) {
      throw new Error(`CDP 目标不是应用页面：${report.checks.cdp.target.url}`)
    }

    log('核验 Win32 静默隐藏窗口')
    report.checks.hiddenWindows = await waitHiddenWindows(appRoot)

    log('核验 WebView2 数据目录')
    report.checks.webview2 = await assertWebView2Process(dataDir)

    let driver = 'playwright'
    try {
      log('接入真机 WebView2 CDP（playwright-cli）')
      const attached = await playwrightCli(
        session,
        ['attach', `--cdp=http://127.0.0.1:${cdpPort}`],
        playwrightOptions,
      )
      if (attached.code !== 0) {
        throw new Error(`playwright-cli attach 失败（exit ${attached.code}）：\n${attached.stdout}\n${attached.stderr}`)
      }
      playwrightAttached = true
      const pageUrl = await runCode(session, writeStep('read-page-url', PAGE_URL_SOURCE), playwrightOptions)
      if (!isAppPageUrl(pageUrl?.url)) {
        const tabs = await runPlaywrightJson(session, ['tab-list'], playwrightOptions)
        const lines = String(tabs?.result || '').split(/\r?\n/)
        const tabLine = lines.find(line => isAppPageUrl(line))
        const match = tabLine ? tabLine.match(/- (\d+):/) : null
        if (!match) throw new Error(`未找到应用页面标签：${String(tabs?.result || '')}`)
        await playwrightCli(session, ['tab-select', match[1]], playwrightOptions)
      }
      await runCode(session, writeStep('install-listeners', LISTENER_SOURCE), playwrightOptions)
      await playwrightCli(session, ['console', '--clear'], playwrightOptions)
      const reloaded = await playwrightCli(session, ['reload'], playwrightOptions)
      if (reloaded.code !== 0) {
        throw new Error(`真机页面 reload 失败（exit ${reloaded.code}）：\n${reloaded.stdout}\n${reloaded.stderr}`)
      }
      report.checks.runtime = await runCode(session, writeStep('wait-ready', WAIT_READY_SOURCE), playwrightOptions)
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
      const errorCountMatch = consoleText.match(/Errors:\s*(\d+)/)
      const consoleErrorCount = errorCountMatch ? Number(errorCountMatch[1]) : -1
      report.checks.console = { errorCount: consoleErrorCount, errorsText: consoleText }
      if (consoleErrorCount !== 0) {
        throw new Error(`真机控制台错误数不为 0（${consoleErrorCount}）：\n${consoleText}`)
      }

      const shot = await playwrightCli(
        session,
        ['screenshot', `--filename=${SCREENSHOT_NAME}`],
        playwrightOptions,
      )
      if (shot.code !== 0) {
        throw new Error(`真机截图失败（exit ${shot.code}）：\n${shot.stdout}\n${shot.stderr}`)
      }
    } catch (playwrightError) {
      if (playwrightAttached) throw playwrightError
      driver = 'chrome-devtools'
      log(`playwright 接入失败，回退 chrome-devtools：${String(playwrightError?.message || playwrightError)}`)
      await chromeDevtoolsStart(cdpPort, playwrightOptions)
      chromeDevtoolsStarted = true
      const page = await chromeDevtoolsPage(playwrightOptions)
      const reload = await runTool(
        'chrome-devtools',
        ['navigate_page', String(page.pageId), '--type=reload', `--initScript=${FALLBACK_INIT_SCRIPT}`],
        playwrightOptions,
      )
      if (reload.code !== 0) {
        throw new Error(`chrome-devtools reload 失败（exit ${reload.code}）：\n${reload.stdout}\n${reload.stderr}`)
      }
      report.checks.runtime = await waitReadyViaChromeDevtools(page.pageId, tempDir, playwrightOptions)
      const runtimeErrors = await chromeDevtoolsEval(
        FALLBACK_ERRORS_EXPRESSION,
        page.pageId,
        path.join(tempDir, 'fallback-errors.json'),
        playwrightOptions,
      )
      report.errors.console = Array.isArray(runtimeErrors?.consoleErrors) ? runtimeErrors.consoleErrors : []
      report.errors.page = Array.isArray(runtimeErrors?.pageErrors) ? runtimeErrors.pageErrors : []
      report.errors.unhandledRejection = Array.isArray(runtimeErrors?.rejections) ? runtimeErrors.rejections : []

      const messages = await runTool(
        'chrome-devtools',
        ['list_console_messages', String(page.pageId), '--output-format=json'],
        playwrightOptions,
      )
      const parsedMessages = parseJsonOutput(messages.stdout)
      const consoleMessages = Array.isArray(parsedMessages?.consoleMessages) ? parsedMessages.consoleMessages : []
      const errorMessages = consoleMessages.filter(message => String(message?.type || '') === 'error')
      report.checks.console = {
        errorCount: errorMessages.length,
        errorsText: errorMessages.map(message => String(message?.text || '')).join('\n'),
      }
      if (messages.code !== 0 || errorMessages.length !== 0) {
        throw new Error(`真机控制台错误数不为 0（${errorMessages.length}）：\n${report.checks.console.errorsText}`)
      }

      const shot = await runTool(
        'chrome-devtools',
        ['take_screenshot', String(page.pageId), `--filePath=${screenshotPath}`],
        playwrightOptions,
      )
      if (shot.code !== 0) {
        throw new Error(`真机截图失败（exit ${shot.code}）：\n${shot.stdout}\n${shot.stderr}`)
      }
    }

    const runtimeErrorCount =
      report.errors.console.length + report.errors.page.length + report.errors.unhandledRejection.length
    if (runtimeErrorCount !== 0) {
      throw new Error(
        `真机页面未捕获异常不为 0：` +
          `console=${report.errors.console.length}, ` +
          `page=${report.errors.page.length}, ` +
          `unhandledrejection=${report.errors.unhandledRejection.length}\n` +
          JSON.stringify(report.errors, null, 2),
      )
    }

    if (!fs.existsSync(screenshotPath)) throw new Error(`缺少真机截图：${screenshotPath}`)
    const shotStat = fs.statSync(screenshotPath)
    report.screenshotBytes = shotStat.size
    if (shotStat.size <= 1024) throw new Error(`真机截图文件过小（${shotStat.size} 字节）`)

    report.checks.driver = driver
    report.ok = true
    report.finishedAt = new Date().toISOString()
    log(`完整静默实机档验收通过（driver=${driver}）`)
    process.stdout.write(`${REPORT_MARKER}\n`)
  } catch (error) {
    report.ok = false
    report.error = String(error?.message || error)
    report.finishedAt = new Date().toISOString()
    log(`验收失败：${report.error}`)
    process.exitCode = 1
  } finally {
    if (playwrightAttached) {
      await playwrightCli(session, ['detach'], playwrightOptions).catch(() => null)
    }
    if (chromeDevtoolsStarted) {
      await runTool('chrome-devtools', ['stop'], playwrightOptions).catch(() => null)
    }
    fs.mkdirSync(evidenceDir, { recursive: true })
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
}

function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

async function resolveAppDir(options) {
  if (options.appDir) {
    const dir = path.resolve(repoRoot, options.appDir)
    if (!isDirectory(dir)) throw new Error(`--app-dir 不是有效目录：${dir}`)
    return dir
  }
  const candidates = [
    path.join(repoRoot, 'dist-app', 'v5-windows', 'package'),
    path.join(repoRoot, 'dist-app', 'v5-windows-dev', 'package'),
  ]
  for (const dir of candidates) {
    if (isDirectory(dir)) return dir
  }
  if (!options.buildIfMissing) {
    throw new Error('未找到应用包；请先构建或传入 --build-if-missing')
  }
  log('未找到应用包，执行 pnpm run build:app:dev')
  const build = await runPnpm(['run', 'build:app:dev'], { echoStdout: true, echoStderr: true })
  if (build.code !== 0) throw new Error(`pnpm run build:app:dev 失败（exit ${build.code}）`)
  for (const dir of candidates) {
    if (isDirectory(dir)) return dir
  }
  throw new Error('构建完成后仍未找到应用包')
}

function canConnect(port, timeoutMs) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function assertPortClosed(port) {
  const deadline = Date.now() + 30000
  let open = true
  while (Date.now() < deadline) {
    open = await canConnect(port, 1500)
    if (!open) return
    await sleep(500)
  }
  throw new Error(`CDP 端口仍可建立连接：127.0.0.1:${port}`)
}

async function assertNoResidualProcesses(appRoot, dataDir) {
  const deadline = Date.now() + 30000
  let last = null
  while (Date.now() < deadline) {
    last = await runPowerShellJson(residualProcessScript(appRoot, dataDir), '残留进程核验')
    if (Number(last?.count) === 0) return
    await sleep(500)
  }
  throw new Error(`存在残留进程：${JSON.stringify(last)}`)
}

async function runOuter(options) {
  const appDir = await resolveAppDir(options)
  log(`使用应用包：${appDir}`)
  const runResult = await runProcess(
    'eucli-inst',
    [
      'run',
      '--manifest',
      'launch/eucli-inst-desktop.toml',
      '--var',
      `app_dir=${appDir}`,
      '--',
      process.execPath,
      scriptFile,
      '--inner',
    ],
    { echoStdout: true, echoStderr: true },
  )
  const combined = `${runResult.stdout}\n${runResult.stderr}`
  const problems = []
  if (runResult.code !== 0) problems.push(`eucli-inst run 失败（exit ${runResult.code}）`)
  if (!/protect:\s*clean/i.test(combined)) problems.push('eucli-inst 输出未包含 protect: clean')
  if (!combined.includes(REPORT_MARKER)) problems.push(`eucli-inst 输出缺少内层报告标记 ${REPORT_MARKER}`)

  const evidenceMatch = combined.match(/evidence:\s*([^\r\n]+)/i)
  const evidenceDir = evidenceMatch ? evidenceMatch[1].trim().replace(/^["']|["']$/g, '') : ''
  let report = null
  if (evidenceDir) {
    const reportPath = path.join(evidenceDir, REPORT_NAME)
    const screenshotPath = path.join(evidenceDir, SCREENSHOT_NAME)
    if (fs.existsSync(reportPath)) {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
      if (report?.ok !== true) problems.push(`验证报告未通过：${report?.error || reportPath}`)
      if (!fs.existsSync(screenshotPath)) {
        problems.push(`缺少真机截图：${screenshotPath}`)
      } else {
        const bytes = fs.statSync(screenshotPath).size
        if (bytes <= 1024) problems.push(`真机截图过小（${bytes} 字节）`)
      }
    } else {
      problems.push(`缺少验证报告：${reportPath}`)
    }
  } else {
    problems.push('无法从 eucli-inst 输出解析 evidence 目录')
  }

  if (report && report.tempDir && report.dataDir) {
    try {
      await assertNoResidualProcesses(path.join(report.tempDir, 'app'), report.dataDir)
    } catch (error) {
      problems.push(String(error?.message || error))
    }
  } else {
    problems.push('验证报告缺少租约目录信息，无法核验残留进程')
  }

  if (report && report.cdpPort) {
    try {
      await assertPortClosed(Number(report.cdpPort))
    } catch (error) {
      problems.push(String(error?.message || error))
    }
  } else {
    problems.push('验证报告缺少 CDP 端口，无法核验端口关闭')
  }

  if (problems.length) {
    throw new Error(`完整静默实机档验收失败：\n- ${problems.join('\n- ')}`)
  }

  log(`完整静默实机档验收通过：evidence=${evidenceDir}`)
  process.stdout.write('verify-desktop-silent: PASS\n')
}

function parseArgs(argv) {
  const options = { inner: false, appDir: '', buildIfMissing: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--app-dir') {
      const value = String(argv[index + 1] || '').trim()
      if (!value) throw new Error('--app-dir 不能为空')
      options.appDir = value
      index += 1
      continue
    }
    if (arg === '--build-if-missing') {
      options.buildIfMissing = true
      continue
    }
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        [
          '用法：node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs [--app-dir <dir>] [--build-if-missing]',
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
  if (process.platform !== 'win32') {
    throw new Error('verify-desktop-silent 仅支持 Windows')
  }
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
