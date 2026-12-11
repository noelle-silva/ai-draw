#!/usr/bin/env node
// verify-testdata：ai-draw 测试数据生成器端到端验收原子。
//
// 场景 A：在 eucli-inst 命名租约内用 eucli-testdata 灌入 showcase 预设，
// 再以 --append --topics custom-inject 追加定向提示词与设置字段；通过
// eucli-inst up 拉起真实 dev-web 轻量托管实例（真实编译的 ai-draw-backend.exe），
// 读取开发桥接端点并经真实 WebSocket RPC 核验四个分片、参考图与输出图。
//
// 场景 B：用冻结异常样本对真实侧车做反证：future-version 启动必须显式失败，
// corrupt-prompt-library 的 promptLibrary.read 必须显式报错且不静默覆盖损坏字节，
// corrupt-migrations 启动期必须显式失败；最后验证 clean 的安全回收与普通目录拒绝。
//
// 协议对齐 backend-go/direct_server.go 与 backend-go/protocol.go：
//   - 首个请求必须是 protocol.hello，参数 { clientProtocolVersion: 1 }；
//   - 请求帧 { id, type: "request", method, params }；
//   - 响应帧 { id, type: "response", ok, result?, error? }。
//
// 全程零源码工作区污染：侧车编译到系统临时目录，所有临时目录与租约在 finally 中回收。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-testdata/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')

const IS_WINDOWS = process.platform === 'win32'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export const PROTOCOL_VERSION = 1
export const DEFAULT_SEED = 20261211
export const PLACEHOLDER_KEY = `td-ai-draw-placeholder-key-${DEFAULT_SEED}`
export const PLACEHOLDER_URL = 'http://127.0.0.1:19001/v1'
export const INJECTED_PROMPT = 'verify-testdata injected prompt'
export const INJECTED_FOLDER_NAME = 'E2E 注入'
export const INJECTED_DEBUG_MODE = true
export const INJECTED_PROMPT_HISTORY_LIMIT = 77
export const SHOWCASE_REFERENCE_IMAGES = 3
export const SHOWCASE_OUTPUT_IMAGES = 2
export const SHOWCASE_TASK_HISTORY = 8

const BACKEND_BUILD_TIMEOUT_MS = 180000
const INST_UP_TIMEOUT_MS = 180000
const INST_DOWN_TIMEOUT_MS = 120000
const INST_COMMAND_TIMEOUT_MS = 60000
const TESTDATA_COMMAND_TIMEOUT_MS = 120000
const SIDECAR_READY_TIMEOUT_MS = 20000
const SIDECAR_EXIT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5000
const RPC_CONNECT_TIMEOUT_MS = 10000
const RPC_REQUEST_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 250
const STOP_CHILD_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function pollUntil(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastObservation = null
  while (Date.now() <= deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
      lastObservation = value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(POLL_INTERVAL_MS)
  }
  throw new Error(
    `等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`,
  )
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return IS_WINDOWS ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function parseOptionalJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], {
    timeoutMs: TESTDATA_COMMAND_TIMEOUT_MS,
  })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

function runInst(args, label, options = {}) {
  const result = runProcess('eucli-inst', args, { timeoutMs: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS })
  const payload = parseOptionalJson(result.stdout)
  if (result.status !== 0 && !options.allowFailure) {
    const detail = isPlainObject(payload?.error)
      ? `${payload.error.code || 'UNKNOWN'} ${payload.error.message || ''}`.trim()
      : compactOutput(result.stderr || result.stdout)
    throw new Error(`${label}失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
  return {
    status: result.status,
    payload,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function expectInstSuccess(args, label, options = {}) {
  const run = runInst(args, label, options)
  assert(run.payload?.ok === true, `${label}未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return run.payload.data
}

// ---------------------------------------------------------------------------
// 可独立测试的载荷断言
// ---------------------------------------------------------------------------

export function assertHelloPayload(result) {
  assert(isPlainObject(result), 'protocol.hello 结果不是对象')
  assert(
    result.serverProtocolVersion === PROTOCOL_VERSION,
    `protocol.hello serverProtocolVersion 应为 ${PROTOCOL_VERSION}，实际 ${String(result.serverProtocolVersion)}`,
  )
  assert(result.appId === 'ai-draw', `protocol.hello appId 应为 ai-draw，实际 ${String(result.appId)}`)
  return { serverProtocolVersion: result.serverProtocolVersion, appId: result.appId }
}

export function assertShowcaseSettingsPayload(result, expected = {}) {
  assert(isPlainObject(result), 'settings.read 结果不是对象')
  const settings = result

  const providers = Array.isArray(settings.providers) ? settings.providers : []
  const minProviders = expected.minProviders ?? 3
  assert(providers.length >= minProviders, `settings.read providers 至少 ${minProviders} 个，实际 ${providers.length}`)

  const imageProvider = providers.find((provider) => provider?.protocol === 'images' && String(provider?.name || '').includes('演示'))
  assert(imageProvider, 'settings.read 未包含演示绘图供应商')
  const apiKey = String(imageProvider.apiKey || '')
  const placeholderKey = expected.placeholderKey ?? PLACEHOLDER_KEY
  assert(apiKey === placeholderKey, `演示供应商 apiKey 应为占位串 ${placeholderKey}，实际 ${apiKey || '(空)'}`)
  const baseUrl = String(imageProvider.baseUrl || '')
  const placeholderUrl = expected.placeholderUrl ?? PLACEHOLDER_URL
  assert(baseUrl === placeholderUrl, `演示供应商 baseUrl 应为占位地址 ${placeholderUrl}，实际 ${baseUrl || '(空)'}`)

  const debugMode = expected.debugMode ?? INJECTED_DEBUG_MODE
  assert(settings.debugMode === debugMode, `settings.read debugMode 应为 ${debugMode}，实际 ${String(settings.debugMode)}`)
  const promptHistoryLimit = expected.promptHistoryLimit ?? INJECTED_PROMPT_HISTORY_LIMIT
  assert(
    settings.promptHistoryLimit === promptHistoryLimit,
    `settings.read promptHistoryLimit 应为 ${promptHistoryLimit}，实际 ${String(settings.promptHistoryLimit)}`,
  )

  const promptHistory = Array.isArray(settings.promptHistory) ? settings.promptHistory : []
  assert(
    promptHistory.some((item) => String(item).includes('b001 样本')),
    'settings.read promptHistory 未包含 showcase 批次提示词',
  )

  return {
    providerCount: providers.length,
    imageProviderId: imageProvider.id,
    apiKeyPlaceholder: apiKey,
    debugMode: settings.debugMode,
    promptHistoryLimit: settings.promptHistoryLimit,
    promptHistoryCount: promptHistory.length,
  }
}

export function assertPromptLibraryPayload(result, expected = {}) {
  assert(isPlainObject(result), 'promptLibrary.read 结果不是对象')
  assert(Number.isSafeInteger(result.version) && result.version > 0, 'promptLibrary.read version 必须是正整数')
  const folders = Array.isArray(result.folders) ? result.folders : []
  assert(folders.length >= (expected.minFolders ?? 4), `promptLibrary.read folders 至少 ${expected.minFolders ?? 4} 个，实际 ${folders.length}`)
  assert(
    folders.some((folder) => folder.id === result.activeFolderId),
    'promptLibrary.read activeFolderId 未指向任何收藏夹',
  )

  const showcaseFolders = folders.filter((folder) => String(folder?.name || '').startsWith('演示-'))
  assert(showcaseFolders.length >= 3, `promptLibrary.read 演示收藏夹至少 3 个，实际 ${showcaseFolders.length}`)

  const injectedText = expected.injectedPrompt ?? INJECTED_PROMPT
  const injectedFolderName = expected.injectedFolderName ?? INJECTED_FOLDER_NAME
  const injectedFolder = folders.find((folder) => folder?.name === injectedFolderName)
  assert(injectedFolder, `promptLibrary.read 缺少定向注入收藏夹：${injectedFolderName}`)
  const injectedPrompts = Array.isArray(injectedFolder.prompts) ? injectedFolder.prompts : []
  assert(
    injectedPrompts.some((prompt) => prompt?.text === injectedText),
    `promptLibrary.read 缺少定向注入提示词：${injectedText}`,
  )

  const promptCount = folders.reduce(
    (total, folder) => total + (Array.isArray(folder.prompts) ? folder.prompts.length : 0),
    0,
  )
  return {
    version: result.version,
    folderCount: folders.length,
    showcaseFolderCount: showcaseFolders.length,
    injectedFolderId: injectedFolder.id,
    promptCount,
  }
}

const TASK_HISTORY_STATUSES = ['pending', 'succeeded', 'failed', 'canceled', 'canceling']

export function assertTaskHistoryPayload(result, expected = {}) {
  assert(Array.isArray(result), 'taskHistory.read 结果必须是数组')
  const minCount = expected.minCount ?? SHOWCASE_TASK_HISTORY
  assert(result.length >= minCount, `taskHistory.read 至少 ${minCount} 条，实际 ${result.length}`)
  for (const [index, item] of result.entries()) {
    assert(isPlainObject(item), `taskHistory.read[${index}] 不是对象`)
    assert(typeof item.id === 'string' && item.id !== '', `taskHistory.read[${index}].id 必须是非空字符串`)
    assert(typeof item.taskId === 'string', `taskHistory.read[${index}].taskId 必须是字符串`)
    assert(item.mode === 'normal' || item.mode === 'local-edit', `taskHistory.read[${index}].mode 非法：${String(item.mode)}`)
    assert(Number.isSafeInteger(item.requestAt), `taskHistory.read[${index}].requestAt 必须是整数`)
    assert(TASK_HISTORY_STATUSES.includes(item.status), `taskHistory.read[${index}].status 非法：${String(item.status)}`)
    assert(typeof item.prompt === 'string', `taskHistory.read[${index}].prompt 必须是字符串`)
    assert(typeof item.failureReason === 'string', `taskHistory.read[${index}].failureReason 必须是字符串`)
  }
  const showcaseCount = result.filter((item) => String(item.id).startsWith('task-b001-showcase-')).length
  assert(showcaseCount >= SHOWCASE_TASK_HISTORY, `taskHistory.read showcase 任务至少 ${SHOWCASE_TASK_HISTORY} 条，实际 ${showcaseCount}`)
  return {
    count: result.length,
    showcaseCount,
    succeeded: result.filter((item) => item.status === 'succeeded').length,
    failed: result.filter((item) => item.status === 'failed').length,
  }
}

export function assertReferenceIndexPayload(result, availablePaths) {
  assert(isPlainObject(result), 'referenceLibrary.read 结果不是对象')
  assert(Number.isSafeInteger(result.version) && result.version > 0, 'referenceLibrary.read version 必须是正整数')
  const folders = Array.isArray(result.folders) ? result.folders : []
  assert(folders.length >= 3, `referenceLibrary.read folders 至少 3 个，实际 ${folders.length}`)
  const folderIds = new Set(folders.map((folder) => folder.id))
  assert(
    result.activeView?.kind === 'folder' && folderIds.has(result.activeView.folderId),
    'referenceLibrary.read activeView 未指向合法收藏夹',
  )
  assert(isPlainObject(result.folderIdsByPath), 'referenceLibrary.read folderIdsByPath 必须是对象')
  assert(
    isPlainObject(result.folderItemOrderByFolderId),
    'referenceLibrary.read folderItemOrderByFolderId 必须是对象',
  )

  const known = new Set(Array.isArray(availablePaths) ? availablePaths : [])
  const mappedPaths = Object.keys(result.folderIdsByPath)
  for (const filePath of mappedPaths) {
    assert(known.has(filePath), `referenceLibrary.read 索引路径不在 referenceImages.list 中：${filePath}`)
  }
  for (const [folderId, order] of Object.entries(result.folderItemOrderByFolderId)) {
    assert(folderIds.has(folderId), `referenceLibrary.read 排序键不是合法收藏夹：${folderId}`)
    for (const filePath of order) {
      assert(known.has(filePath), `referenceLibrary.read 排序路径不在 referenceImages.list 中：${filePath}`)
    }
  }
  assert(mappedPaths.length >= 3, `referenceLibrary.read 索引路径至少 3 条，实际 ${mappedPaths.length}`)
  return {
    version: result.version,
    folderCount: folders.length,
    mappedPathCount: mappedPaths.length,
    activeFolderId: result.activeView.folderId,
  }
}

export function isPngBuffer(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length > PNG_SIGNATURE.length
    && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

const PNG_DATA_URL_PATTERN = /^data:image\/png;base64,/u

export function assertPngDataUrl(dataUrl, label = '图片') {
  const text = String(dataUrl || '')
  assert(PNG_DATA_URL_PATTERN.test(text), `${label} 不是 PNG data URL`)
  const encoded = text.slice(text.indexOf(',') + 1)
  const bytes = Buffer.from(encoded, 'base64')
  assert(isPngBuffer(bytes), `${label} 的 PNG 魔数不合法`)
  return { bytes: bytes.length }
}

export function assertProtectReportPayload(payload) {
  assert(isPlainObject(payload), '实例停止结果不是对象')
  const report = payload.data?.protectReport ?? payload.protectReport
  assert(isPlainObject(report), '实例停止结果缺少 protectReport')
  assert(report.clean === true, `实例停止后 protectReport.clean 不为 true：${compactOutput(JSON.stringify(report))}`)
  return {
    clean: report.clean,
    gitChanged: report.git?.changed === true,
    directoryCount: Array.isArray(report.directories) ? report.directories.length : 0,
  }
}

export function assertLeaseAbsentPayload(data, expected) {
  const leases = Array.isArray(data) ? data : []
  const stillActive = leases.some(
    (lease) =>
      String(lease?.leaseId || '') === expected.leaseId
      || String(lease?.name || '') === expected.leaseName,
  )
  assert(!stillActive, `本次租约仍残留在活跃列表中：${expected.leaseName}（${expected.leaseId}）`)
  return { activeLeases: leases.length }
}

// ---------------------------------------------------------------------------
// 侧车真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // 连接尚未建立时 close 可能失败，这里无需处理。
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 已关闭的连接再次 close 可能失败，这里无需处理。
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const code = frame.error?.code || 'UNKNOWN'
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${code} ${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：命名租约 + dev-web 托管 + 真实本地侧车 RPC
// ---------------------------------------------------------------------------

function acquireLease(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'lease',
      'acquire',
      '--repo',
      REPO_ROOT,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '租约申请',
  )
  assert(typeof data?.leaseId === 'string' && data.leaseId !== '', '租约申请结果缺少 leaseId')
  assert(typeof data?.dirs?.data === 'string' && data.dirs.data !== '', '租约申请结果缺少 dirs.data')
  assert(Number.isInteger(data?.ports?.web), '租约申请结果缺少 ports.web')
  return data
}

function releaseLease(leaseName) {
  const data = expectInstSuccess(['lease', 'release', leaseName, '--json'], '租约释放')
  assert(typeof data?.leaseId === 'string', '租约释放结果缺少 leaseId')
  return data
}

function startInstance(leaseName, backendExe) {
  const data = expectInstSuccess(
    ['up', '--repo', REPO_ROOT, '--name', leaseName, '--var', `backend_exe=${backendExe}`, '--json'],
    '实例启动',
    { timeoutMs: INST_UP_TIMEOUT_MS },
  )
  assert(data?.state === 'running', `实例启动后 state 应为 running，实际 ${String(data?.state)}`)
  assert(Number.isInteger(data?.ports?.web), '实例启动结果缺少 ports.web')
  const processes = Array.isArray(data.processes) ? data.processes : []
  const devWeb = processes.find((item) => item?.name === 'dev-web')
  assert(devWeb !== undefined, '实例启动结果缺少 dev-web 进程记录')
  assert(devWeb.ready === true, 'dev-web 进程未就绪')
  assert(devWeb.running === true, 'dev-web 进程未运行')
  return data
}

function stopInstance(leaseName) {
  const run = runInst(['down', leaseName, '--json'], '实例停止', {
    allowFailure: true,
    timeoutMs: INST_DOWN_TIMEOUT_MS,
  })
  assert(
    run.status === 0,
    `实例停止失败（退出码 ${run.status ?? 'null'}）：${compactOutput(run.stderr || run.stdout)}`,
  )
  assert(run.payload?.ok === true, `实例停止未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return assertProtectReportPayload(run.payload)
}

function generateShowcaseFixtures(dataDir) {
  const preset = runTestdata(
    ['generate', '--out', dataDir, '--preset', 'showcase', '--seed', String(DEFAULT_SEED), '--json'],
    'showcase 批次生成',
  )
  assert(preset.ok === true, 'showcase 批次未返回 ok: true')
  assert(Array.isArray(preset.topics), 'showcase 批次缺少 topics')
  assert(
    preset.topics.includes('studio-showcase'),
    'showcase 批次未展开 studio-showcase 主题',
  )

  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--topics',
      'custom-inject',
      '--custom-json',
      JSON.stringify({
        prompts: [{ text: INJECTED_PROMPT, folderName: INJECTED_FOLDER_NAME }],
        settings: {
          debugMode: INJECTED_DEBUG_MODE,
          promptHistoryLimit: INJECTED_PROMPT_HISTORY_LIMIT,
        },
      }),
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')
  assert(append.batchPrefix === 'b002', `custom-inject 追加批次应为 b002，实际 ${append.batchPrefix}`)
  return { presetTopics: preset.topics, appendTopics: append.topics }
}

async function waitForDevEndpoint(port, expectedDataDir) {
  const endpointUrl = `http://127.0.0.1:${port}/__ai_draw_dev_endpoint`
  return pollUntil(
    'dev-web 开发桥接端点',
    async () => {
      let response
      try {
        response = await fetch(endpointUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return undefined
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(
        cacheControl.toLowerCase().includes('no-store'),
        `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`,
      )
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(samePath(dataDir, expectedDataDir), `开发桥接端点 dataDir 与租约目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    DEV_ENDPOINT_TIMEOUT_MS,
  )
}

async function verifySidecarRpc(endpoint) {
  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const hello = await requestOk(
      rpc,
      'protocol.hello',
      { clientProtocolVersion: PROTOCOL_VERSION },
      'protocol.hello',
    )
    recordCheck('protocol.hello', assertHelloPayload(hello))

    const settings = await requestOk(rpc, 'settings.read', {}, 'settings.read')
    recordCheck('settings.read', assertShowcaseSettingsPayload(settings))

    const library = await requestOk(rpc, 'promptLibrary.read', {}, 'promptLibrary.read')
    recordCheck('promptLibrary.read', assertPromptLibraryPayload(library))

    const history = await requestOk(rpc, 'taskHistory.read', {}, 'taskHistory.read')
    recordCheck('taskHistory.read', assertTaskHistoryPayload(history))

    const referenceList = await requestOk(rpc, 'referenceImages.list', {}, 'referenceImages.list')
    const referencePaths = Array.isArray(referenceList?.paths) ? referenceList.paths : []
    assert(
      referencePaths.length === SHOWCASE_REFERENCE_IMAGES,
      `referenceImages.list 应有 ${SHOWCASE_REFERENCE_IMAGES} 张参考图，实际 ${referencePaths.length} 张`,
    )
    for (const imagePath of referencePaths) {
      const image = await requestOk(
        rpc,
        'referenceImages.read',
        { path: imagePath },
        `referenceImages.read(${imagePath})`,
      )
      assertPngDataUrl(image?.dataUrl, `参考图 ${imagePath}`)
    }
    recordCheck('referenceImages', { count: referencePaths.length })

    const index = await requestOk(rpc, 'referenceLibrary.read', {}, 'referenceLibrary.read')
    recordCheck('referenceLibrary.read', assertReferenceIndexPayload(index, referencePaths))

    const outputList = await requestOk(rpc, 'outputImages.list', {}, 'outputImages.list')
    const outputPaths = Array.isArray(outputList?.paths) ? outputList.paths : []
    assert(
      outputPaths.length === SHOWCASE_OUTPUT_IMAGES,
      `outputImages.list 应有 ${SHOWCASE_OUTPUT_IMAGES} 张输出图，实际 ${outputPaths.length} 张`,
    )
    for (const imagePath of outputPaths) {
      const image = await requestOk(
        rpc,
        'outputImages.read',
        { path: imagePath },
        `outputImages.read(${imagePath})`,
      )
      assertPngDataUrl(image?.dataUrl, `输出图 ${imagePath}`)
    }
    recordCheck('outputImages', { count: outputPaths.length })
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const leaseName = `verify-testdata-${process.pid}-${Date.now().toString(36)}`
  let lease = null
  let running = false
  try {
    lease = acquireLease(leaseName, backendExe)
    recordCheck('lease-acquire', { leaseId: lease.leaseId, leaseName })

    const fixtures = generateShowcaseFixtures(lease.dirs.data)
    recordCheck('generate-fixtures', fixtures)

    const up = startInstance(leaseName, backendExe)
    running = true
    assert(up.leaseId === lease.leaseId, `up 复用的租约与申请不一致：${up.leaseId} ≠ ${lease.leaseId}`)
    recordCheck('instance-up', { leaseId: up.leaseId, webPort: up.ports.web })

    const endpoint = await waitForDevEndpoint(up.ports.web, lease.dirs.data)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint)

    const protect = stopInstance(leaseName)
    running = false
    recordCheck('protect-clean', protect)

    const released = releaseLease(leaseName)
    assert(released.leaseId === lease.leaseId, '租约释放返回的 leaseId 与申请不一致')
    lease = null
    recordCheck('lease-release', { leaseId: released.leaseId })

    const listData = expectInstSuccess(['ls', '--json'], '租约列表查询')
    recordCheck('lease-list', assertLeaseAbsentPayload(listData, { leaseId: released.leaseId, leaseName }))
  } finally {
    if (lease) {
      if (running) {
        try {
          stopInstance(leaseName)
        } catch (error) {
          warn(`清理时停止实例失败：${errorText(error)}`)
        }
      }
      try {
        releaseLease(leaseName)
      } catch (error) {
        warn(`清理时释放租约失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证与 clean 安全回收
// ---------------------------------------------------------------------------

function sidecarEnvironment(dataDir, token) {
  return {
    ...process.env,
    FW_APP_SESSION_TOKEN: token,
    FW_APP_DATA_DIR: dataDir,
  }
}

function waitForSidecarReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => settle(new Error(`等待侧车 ready 帧超时（${timeoutMs}ms）`)), timeoutMs)

    function settle(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(value)
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame?.type !== 'ready') continue
        const url = String(frame?.ipc?.url || '').trim()
        if (!url.startsWith('ws://127.0.0.1:')) {
          settle(new Error(`侧车 ready 帧的 ipc.url 不合法：${url || '(空)'}`))
          return
        }
        settle(null, { url })
      }
    }

    function onExit(code, signal) {
      settle(new Error(`侧车在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`))
    }

    function onError(error) {
      settle(new Error(`侧车启动失败：${errorText(error)}`))
    }

    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

function stopSidecar(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出，这里无需处理。
      }
    }, STOP_CHILD_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

function assertFutureVersionRejected(backendExe, dataDir) {
  const token = crypto.randomBytes(32).toString('hex')
  const result = spawnSync(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, token),
    encoding: 'utf8',
    windowsHide: true,
    timeout: SIDECAR_EXIT_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`future-version 侧车无法执行：${errorText(result.error)}`)
  const stderr = String(result.stderr || '')
  assert(result.status !== 0 && result.status !== null, `future-version 侧车应显式失败，实际退出码 ${result.status ?? 'null'}`)
  assert(stderr.includes('数据版本'), `future-version 侧车 stderr 未报告数据版本拦截：${compactOutput(stderr)}`)
  assert(stderr.includes('999'), `future-version 侧车 stderr 未包含高版本号 999：${compactOutput(stderr)}`)
  assert(stderr.includes('过高'), `future-version 侧车 stderr 未报告版本过高：${compactOutput(stderr)}`)
  return { status: result.status, errorLine: compactOutput(stderr, 300) }
}

async function assertCorruptPromptLibraryRejected(backendExe, dataDir) {
  const promptLibraryPath = path.join(dataDir, 'promptLibrary.json')
  const originalBytes = fs.readFileSync(promptLibraryPath)
  const token = crypto.randomBytes(32).toString('hex')

  const child = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, token),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let frame = null
  let rpc = null
  try {
    const ready = await waitForSidecarReady(child, SIDECAR_READY_TIMEOUT_MS)
    rpc = await SidecarRpcClient.connect(ready.url, token)
    await requestOk(rpc, 'protocol.hello', { clientProtocolVersion: PROTOCOL_VERSION }, 'protocol.hello（corrupt-prompt-library）')
    frame = await rpc.request('promptLibrary.read', {})
  } catch (error) {
    throw new Error(`${errorText(error)}${stderr ? `\n侧车 stderr：${compactOutput(stderr)}` : ''}`)
  } finally {
    if (rpc) rpc.close()
    await stopSidecar(child)
  }

  assert(frame?.ok === false, 'corrupt-prompt-library 下 promptLibrary.read 必须显式返回错误')
  const message = String(frame?.error?.message || '').trim()
  assert(message !== '', 'corrupt-prompt-library 下 promptLibrary.read 错误缺少 message')
  assert(/JSON 解析失败/u.test(message), `corrupt-prompt-library 错误文案未指向 JSON 解析失败：${message}`)

  const afterBytes = fs.readFileSync(promptLibraryPath)
  assert(afterBytes.equals(originalBytes), 'corrupt-prompt-library 的损坏字节被侧车静默覆盖')
  return { code: frame?.error?.code || null, message }
}

function assertCorruptMigrationsRejected(backendExe, dataDir) {
  const migrationsPath = path.join(dataDir, '_migrations.json')
  const originalBytes = fs.readFileSync(migrationsPath)
  const token = crypto.randomBytes(32).toString('hex')
  const result = spawnSync(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, token),
    encoding: 'utf8',
    windowsHide: true,
    timeout: SIDECAR_EXIT_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`corrupt-migrations 侧车无法执行：${errorText(result.error)}`)
  const stderr = String(result.stderr || '')
  assert(result.status !== 0 && result.status !== null, `corrupt-migrations 侧车应显式失败，实际退出码 ${result.status ?? 'null'}`)
  assert(stderr.includes('JSON 解析失败'), `corrupt-migrations 侧车 stderr 未报告 JSON 解析失败：${compactOutput(stderr)}`)
  const afterBytes = fs.readFileSync(migrationsPath)
  assert(afterBytes.equals(originalBytes), 'corrupt-migrations 的损坏字节被侧车静默覆盖')
  return { status: result.status, errorLine: compactOutput(stderr, 300) }
}

function assertCleanRejectsPlainDirectory(tempRoot) {
  const plainDir = path.join(tempRoot, 'plain-not-generated')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(keepPath, 'keep')

  const result = runProcess(process.execPath, [TESTDATA_CLI, 'clean', '--out', plainDir, '--json'], {
    timeoutMs: TESTDATA_COMMAND_TIMEOUT_MS,
  })
  assert(result.status !== 0, '普通目录 clean 应显式失败')
  const payload = parseJsonOutput(result.stderr, 'clean 拒绝输出')
  assert(payload.ok === false, 'clean 拒绝输出必须带 ok: false')
  assert(
    String(payload.error || '').includes('缺少本工具清单'),
    `clean 拒绝文案未指向缺少清单：${String(payload.error || '')}`,
  )
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', 'clean 拒绝后普通目录内容被改动')
  return { status: result.status, errorLine: compactOutput(String(payload.error || ''), 200) }
}

async function runLegacyScenario(backendExe, tempRoot) {
  const outDir = path.join(tempRoot, 'legacy')
  const generated = runTestdata(
    ['generate', '--out', outDir, '--topics', 'corrupt-and-legacy', '--json'],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  for (const variant of ['future-version', 'corrupt-prompt-library', 'corrupt-migrations']) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: generated.counts?.['corrupt-and-legacy']?.variants,
  })

  const future = assertFutureVersionRejected(backendExe, path.join(outDir, 'future-version'))
  recordCheck('future-version-rejected', future)

  const corruptPrompt = await assertCorruptPromptLibraryRejected(
    backendExe,
    path.join(outDir, 'corrupt-prompt-library'),
  )
  recordCheck('corrupt-prompt-library-rejected', corruptPrompt)

  const corruptMigrations = assertCorruptMigrationsRejected(
    backendExe,
    path.join(outDir, 'corrupt-migrations'),
  )
  recordCheck('corrupt-migrations-rejected', corruptMigrations)

  recordCheck('clean-rejects-plain-directory', assertCleanRejectsPlainDirectory(tempRoot))

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })
}

// ---------------------------------------------------------------------------
// 源码零污染与入口
// ---------------------------------------------------------------------------

function readGitStatus() {
  const result = runProcess('git', ['status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30000 })
  if (result.status !== 0) {
    throw new Error(`git status 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr)}`)
  }
  return String(result.stdout || '')
}

async function main() {
  const startedAt = Date.now()
  let tempRoot = ''
  const beforeStatus = readGitStatus()

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-draw-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const exeName = IS_WINDOWS ? 'ai-draw-backend.exe' : 'ai-draw-backend'
    const backendExe = path.join(tempRoot, exeName)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
      timeout: BACKEND_BUILD_TIMEOUT_MS,
      env: process.env,
    })
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    await runLegacyScenario(backendExe, tempRoot)

    const afterStatus = readGitStatus()
    assert(
      afterStatus === beforeStatus,
      `源码工作区 git status 前后不一致：\n变更前：\n${compactOutput(beforeStatus)}\n变更后：\n${compactOutput(afterStatus)}`,
    )
    recordCheck('git-status-unchanged', { entries: beforeStatus === '' ? 0 : beforeStatus.split('\n').length })

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
