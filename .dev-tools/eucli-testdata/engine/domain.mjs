import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import {
  assertPositiveInteger,
  isNonEmptyString,
  isPlainObject,
} from './validation.mjs'

// 文件名与目录名严格对齐 backend-go：
//   service.go      —— settings.json、promptLibrary.json、taskHistory.json、
//                      refLibraryIndex.json、ref-images、output-images；
//   migration_runner.go —— _meta.json、_migrations.json。
export const META_FILE = '_meta.json'
export const MIGRATIONS_FILE = '_migrations.json'
export const SETTINGS_FILE = 'settings.json'
export const PROMPT_LIBRARY_FILE = 'promptLibrary.json'
export const TASK_HISTORY_FILE = 'taskHistory.json'
export const REF_LIBRARY_INDEX_FILE = 'refLibraryIndex.json'
export const REFERENCE_IMAGES_DIR = 'ref-images'
export const OUTPUT_IMAGES_DIR = 'output-images'

// 与 src/core/schema.ts 对齐的规范化常量；版本号本身由 paths.mjs 动态解析。
export const DEFAULT_PROMPT_HISTORY_LIMIT = 50
export const MAX_PROMPT_HISTORY_LIMIT = 200
export const DEFAULT_TASK_HISTORY_LIMIT = 100
export const MAX_TASK_HISTORY_LIMIT = 500
export const DEFAULT_REQUEST_TIMEOUT_SEC = 300
export const MIN_REQUEST_TIMEOUT_SEC = 5
const LEGACY_DEFAULT_REQUEST_TIMEOUT_SEC = 120

// 占位地址与占位密钥刻意使用本地回环与测试前缀，绝不使用真实密钥格式。
export const PLACEHOLDER_PROVIDER_URL = 'http://127.0.0.1:19001/v1'

function trimTrailingSlash(input) {
  const value = String(input ?? '').trim()
  if (!value) return ''
  return value.endsWith('/') ? value.slice(0, -1) : value
}

export function normalizePromptHistoryLimit(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value)) return DEFAULT_PROMPT_HISTORY_LIMIT
  const limit = Math.floor(value)
  if (limit < 1) return 1
  if (limit > MAX_PROMPT_HISTORY_LIMIT) return MAX_PROMPT_HISTORY_LIMIT
  return limit
}

export function normalizeTaskHistoryLimit(raw) {
  const value = Number(raw)
  if (!Number.isFinite(value)) return DEFAULT_TASK_HISTORY_LIMIT
  const limit = Math.floor(value)
  if (limit < 1) return 1
  if (limit > MAX_TASK_HISTORY_LIMIT) return MAX_TASK_HISTORY_LIMIT
  return limit
}

export function normalizeRequestTimeoutSec(raw, version) {
  const value = Number(raw)
  const normalized = Number.isFinite(value) ? Math.max(MIN_REQUEST_TIMEOUT_SEC, Math.floor(value)) : DEFAULT_REQUEST_TIMEOUT_SEC
  const schemaVersion = Math.floor(Number(version) || 1)
  if (schemaVersion < 2 && normalized === LEGACY_DEFAULT_REQUEST_TIMEOUT_SEC) {
    return DEFAULT_REQUEST_TIMEOUT_SEC
  }
  return normalized
}

export function normalizePromptHistory(list, limitRaw) {
  const limit = normalizePromptHistoryLimit(limitRaw)
  const raw = Array.isArray(list) ? list : []
  const out = []
  for (const item of raw) {
    const text = String(item || '').trim()
    if (!text) continue
    const existed = out.indexOf(text)
    if (existed >= 0) out.splice(existed, 1)
    out.push(text)
    if (out.length > limit) out.shift()
  }
  return out
}

export function normalizeModels(list) {
  const raw = Array.isArray(list) ? list : []
  const out = []
  for (const item of raw) {
    const value = String(item || '').trim()
    if (!value) continue
    if (!out.includes(value)) out.push(value)
    if (out.length >= 200) break
  }
  return out
}

export function normalizeProvider(raw) {
  const source = isPlainObject(raw) ? raw : {}
  const models = normalizeModels(source.models)
  const out = {
    id: String(source.id || '').trim() || 'prov-normalized',
    name: String(source.name || '供应商'),
    baseUrl: trimTrailingSlash(String(source.baseUrl || PLACEHOLDER_PROVIDER_URL)),
    apiKey: String(source.apiKey || ''),
    protocol: String(source.protocol || 'images') === 'chat' ? 'chat' : 'images',
    models,
    model: String(source.model || models[0] || ''),
    customModel: String(source.customModel || ''),
    chatSystemPrompt: typeof source.chatSystemPrompt === 'string' ? source.chatSystemPrompt : '',
  }
  const pick = out.model.trim()
  if (models.length) {
    if (pick && pick !== '__custom__' && models.includes(pick)) {
      // 当前选择仍在模型列表中，保持原样。
    } else if (pick === '__custom__') {
      // 自定义模型入口保持原样。
    } else {
      out.model = models[0]
    }
  } else if (!pick) {
    out.model = '__custom__'
  }
  return out
}

export function createDefaultProvider(batchPrefix) {
  return normalizeProvider({
    id: `prov-${batchPrefix}-default`,
    name: '默认供应商',
    baseUrl: PLACEHOLDER_PROVIDER_URL,
  })
}

export function createDefaultSettings(versions, batchPrefix) {
  const provider = createDefaultProvider(batchPrefix)
  return normalizeSettings(
    {
      version: versions.settingsVersion,
      autoSave: true,
      shrinkRefImages: true,
      debugMode: false,
      uiMode: 'normal',
      promptHistoryLimit: DEFAULT_PROMPT_HISTORY_LIMIT,
      taskHistoryLimit: DEFAULT_TASK_HISTORY_LIMIT,
      requestTimeoutSec: DEFAULT_REQUEST_TIMEOUT_SEC,
      promptHistory: [],
      pendingTaskId: '',
      activeProviderId: provider.id,
      providers: [provider],
    },
    versions,
    batchPrefix,
  )
}

// 设置规范化与 src/core/schema.ts 的 normalizeSettings 保持同语义：
// 未知字段被丢弃，容器字段与型号回退规则保持一致。
export function normalizeSettings(raw, versions, batchPrefix) {
  assertPositiveInteger(versions?.settingsVersion, 'settingsVersion')
  if (!isPlainObject(raw)) return createDefaultSettings(versions, batchPrefix)

  const source = raw
  const providers = Array.isArray(source.providers) ? source.providers.map(normalizeProvider) : []
  if (providers.length === 0) providers.push(createDefaultProvider(batchPrefix))
  const promptHistoryLimit = normalizePromptHistoryLimit(source.promptHistoryLimit)
  const taskHistoryLimit = normalizeTaskHistoryLimit(source.taskHistoryLimit)
  const requestTimeoutSec = normalizeRequestTimeoutSec(source.requestTimeoutSec, source.version)
  const activeProviderId = String(source.activeProviderId || '')

  return {
    version: versions.settingsVersion,
    autoSave: typeof source.autoSave === 'boolean' ? source.autoSave : true,
    shrinkRefImages: typeof source.shrinkRefImages === 'boolean' ? source.shrinkRefImages : true,
    debugMode: typeof source.debugMode === 'boolean' ? source.debugMode : false,
    uiMode: String(source.uiMode || '') === 'local-edit' ? 'local-edit' : 'normal',
    promptHistoryLimit,
    taskHistoryLimit,
    requestTimeoutSec,
    promptHistory: normalizePromptHistory(source.promptHistory, promptHistoryLimit),
    pendingTaskId: String(source.pendingTaskId || '').trim(),
    activeProviderId: providers.some((provider) => provider.id === activeProviderId)
      ? activeProviderId
      : providers[0].id,
    providers,
  }
}

export function createDefaultPromptLibrary(versions, batchPrefix) {
  const folderId = `plf-${batchPrefix}-default`
  return {
    version: versions.promptLibraryVersion,
    activeFolderId: folderId,
    folders: [{ id: folderId, name: '默认收藏夹', prompts: [] }],
  }
}

export function normalizePromptLibrary(raw, versions, batchPrefix, fallbackAt) {
  assertPositiveInteger(versions?.promptLibraryVersion, 'promptLibraryVersion')
  if (!isPlainObject(raw)) return createDefaultPromptLibrary(versions, batchPrefix)

  const folders = []
  const rawFolders = Array.isArray(raw.folders) ? raw.folders : []
  rawFolders.forEach((folder, folderIndex) => {
    const id = String(folder?.id || '').trim() || `plf-${batchPrefix}-fallback-${folderIndex + 1}`
    const name = String(folder?.name || '').trim() || '未命名收藏夹'
    const prompts = []
    const rawPrompts = Array.isArray(folder?.prompts) ? folder.prompts : []
    rawPrompts.forEach((prompt, promptIndex) => {
      const text = String(prompt?.text || '').trim()
      if (!text) return
      const promptId = String(prompt?.id || '').trim() || `plp-${batchPrefix}-fallback-${folderIndex + 1}-${promptIndex + 1}`
      const atRaw = Number(prompt?.at)
      const at = Number.isFinite(atRaw) && atRaw > 0 ? atRaw : fallbackAt
      prompts.push({ id: promptId, text, at })
    })
    folders.push({ id, name, prompts })
  })

  if (folders.length === 0) {
    const defaults = createDefaultPromptLibrary(versions, batchPrefix)
    return defaults
  }
  const activeFolderId = String(raw.activeFolderId || '').trim()
  return {
    version: versions.promptLibraryVersion,
    activeFolderId: folders.some((folder) => folder.id === activeFolderId)
      ? activeFolderId
      : folders[0].id,
    folders,
  }
}

export function normalizeTaskHistoryStatus(raw) {
  const value = String(raw || '').trim()
  if (value === 'succeeded') return 'succeeded'
  if (value === 'failed') return 'failed'
  if (value === 'canceled') return 'canceled'
  if (value === 'canceling') return 'canceling'
  return 'pending'
}

function taskHistorySuccessFromStatus(status) {
  if (status === 'succeeded') return true
  if (status === 'failed') return false
  return null
}

export function normalizeTaskHistoryItem(raw, fallbackAt) {
  if (!isPlainObject(raw)) return null
  const requestAtRaw = Number(raw.requestAt)
  const updatedAtRaw = Number(raw.updatedAt)
  const status = normalizeTaskHistoryStatus(raw.status)
  return {
    id: String(raw.id || '').trim(),
    taskId: String(raw.taskId || '').trim(),
    mode: String(raw.mode || '').trim() === 'local-edit' ? 'local-edit' : 'normal',
    requestAt: Number.isFinite(requestAtRaw) && requestAtRaw > 0
      ? requestAtRaw
      : fallbackAt,
    updatedAt: Number.isFinite(updatedAtRaw) && updatedAtRaw > 0
      ? updatedAtRaw
      : Number.isFinite(requestAtRaw) && requestAtRaw > 0
        ? requestAtRaw
        : fallbackAt,
    providerId: String(raw.providerId || '').trim(),
    providerName: String(raw.providerName || '').trim(),
    model: String(raw.model || '').trim(),
    prompt: String(raw.prompt || ''),
    status,
    success: typeof raw.success === 'boolean' ? raw.success : taskHistorySuccessFromStatus(status),
    failureReason: String(raw.failureReason || ''),
  }
}

export function normalizeTaskHistory(raw, limitRaw, fallbackAt) {
  const rawList = Array.isArray(raw) ? raw : []
  const items = []
  for (const item of rawList) {
    const normalized = normalizeTaskHistoryItem(item, fallbackAt)
    if (normalized) items.push(normalized)
  }
  items.sort((left, right) => {
    if (right.requestAt !== left.requestAt) return right.requestAt - left.requestAt
    return right.updatedAt - left.updatedAt
  })
  return items.slice(0, normalizeTaskHistoryLimit(limitRaw))
}

function ensureNoFolderCycle(folders) {
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  for (const folder of folders) {
    const seen = new Set()
    let current = folder
    while (current && current.parentId) {
      if (seen.has(current.parentId)) {
        folder.parentId = null
        break
      }
      seen.add(current.parentId)
      current = byId.get(current.parentId)
    }
  }
}

export function defaultRefLibraryIndex(version) {
  assertPositiveInteger(version, 'refLibraryIndexVersion')
  return {
    version,
    activeView: { kind: 'all', folderId: '' },
    folders: [],
    folderIdsByPath: {},
    folderItemOrderByFolderId: {},
  }
}

export function normalizeRefLibraryIndex(raw, versions, batchPrefix, fallbackAt) {
  assertPositiveInteger(versions?.refLibraryIndexVersion, 'refLibraryIndexVersion')
  if (!isPlainObject(raw)) return defaultRefLibraryIndex(versions.refLibraryIndexVersion)

  const priority = []
  const rawFolders = Array.isArray(raw.folders) ? raw.folders : []
  rawFolders.forEach((folder, index) => {
    const id = String(folder?.id || '').trim() || `rlf-${batchPrefix}-fallback-${index + 1}`
    if (priority.some((item) => item.id === id)) return
    const name = String(folder?.name || '').trim() || '未命名收藏夹'
    const parentRaw = String(folder?.parentId ?? folder?.parent_id ?? '').trim()
    const atRaw = Number(folder?.at)
    priority.push({
      id,
      name,
      parentId: parentRaw ? parentRaw : null,
      at: Number.isFinite(atRaw) && atRaw > 0 ? atRaw : fallbackAt,
    })
  })

  const byId = new Map(priority.map((folder) => [folder.id, folder]))
  for (const folder of priority) {
    if (folder.parentId && !byId.has(folder.parentId)) folder.parentId = null
    if (folder.parentId === folder.id) folder.parentId = null
  }
  ensureNoFolderCycle(priority)
  const validFolderIds = new Set(priority.map((folder) => folder.id))

  const nextFolderIds = {}
  const rawFolderIds = isPlainObject(raw.folderIdsByPath) ? raw.folderIdsByPath : {}
  for (const [rawPath, rawIds] of Object.entries(rawFolderIds)) {
    const pathValue = String(rawPath || '').trim()
    if (!pathValue) continue
    const ids = []
    for (const item of Array.isArray(rawIds) ? rawIds : []) {
      const folderId = String(item || '').trim()
      if (!folderId || !validFolderIds.has(folderId) || ids.includes(folderId)) continue
      ids.push(folderId)
      if (ids.length >= 50) break
    }
    if (ids.length > 0) nextFolderIds[pathValue] = ids
  }

  const nextOrder = {}
  const rawOrder = isPlainObject(raw.folderItemOrderByFolderId) ? raw.folderItemOrderByFolderId : {}
  for (const [rawFolderId, rawPaths] of Object.entries(rawOrder)) {
    const folderId = String(rawFolderId || '').trim()
    if (!folderId || !validFolderIds.has(folderId)) continue
    const paths = []
    for (const item of Array.isArray(rawPaths) ? rawPaths : []) {
      const pathValue = String(item || '').trim()
      if (!pathValue || paths.includes(pathValue)) continue
      paths.push(pathValue)
      if (paths.length >= 5000) break
    }
    if (paths.length > 0) nextOrder[folderId] = paths
  }

  const activeView = isPlainObject(raw.activeView) ? raw.activeView : {}
  const kind = String(activeView.kind || '').trim() === 'folder' ? 'folder' : 'all'
  const folderId = String(activeView.folderId || '').trim()
  const active = kind === 'folder' && validFolderIds.has(folderId)
    ? { kind: 'folder', folderId }
    : { kind: 'all', folderId: '' }

  return {
    version: versions.refLibraryIndexVersion,
    activeView: active,
    folders: priority,
    folderIdsByPath: nextFolderIds,
    folderItemOrderByFolderId: nextOrder,
  }
}

export function dataFilePath(outDir, fileName) {
  return path.join(outDir, fileName)
}

export function imageDirPath(outDir, dirName) {
  return path.join(outDir, dirName)
}

export function readJsonFile(filePath, label) {
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new TestDataError(`读取${label}失败：${filePath}`, { cause: error })
  }
  try {
    return JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`${label}不是合法 JSON：${filePath}`, { cause: error })
  }
}

export function requireJsonObject(filePath, label) {
  const value = readJsonFile(filePath, label)
  if (value === null) {
    throw new TestDataError(`${label}不存在：${filePath}`)
  }
  if (!isPlainObject(value)) {
    throw new TestDataError(`${label}必须是对象：${filePath}`)
  }
  return value
}

export function requireJsonArray(filePath, label) {
  const value = readJsonFile(filePath, label)
  if (value === null) {
    throw new TestDataError(`${label}不存在：${filePath}`)
  }
  if (!Array.isArray(value)) {
    throw new TestDataError(`${label}必须是数组：${filePath}`)
  }
  return value
}

export function writeShard(outDir, fileName, value) {
  writeJsonAtomic(dataFilePath(outDir, fileName), value)
}

export function readSettingsForUpdate(outDir, versions, batchPrefix) {
  const raw = readJsonFile(dataFilePath(outDir, SETTINGS_FILE), '设置分片')
  if (raw === null) {
    throw new TestDataError(`主题要求设置分片已存在：${dataFilePath(outDir, SETTINGS_FILE)}`)
  }
  return normalizeSettings(raw, versions, batchPrefix)
}

export function readPromptLibraryForUpdate(outDir, versions, batchPrefix, fallbackAt) {
  const raw = readJsonFile(dataFilePath(outDir, PROMPT_LIBRARY_FILE), '提示词收藏夹')
  if (raw === null) {
    throw new TestDataError(`主题要求提示词收藏夹已存在：${dataFilePath(outDir, PROMPT_LIBRARY_FILE)}`)
  }
  return normalizePromptLibrary(raw, versions, batchPrefix, fallbackAt)
}

export function readTaskHistoryForUpdate(outDir, limit, fallbackAt) {
  const raw = readJsonFile(dataFilePath(outDir, TASK_HISTORY_FILE), '任务历史')
  if (raw === null) {
    throw new TestDataError(`主题要求任务历史已存在：${dataFilePath(outDir, TASK_HISTORY_FILE)}`)
  }
  return normalizeTaskHistory(raw, limit, fallbackAt)
}

export function readRefLibraryIndexForUpdate(outDir, versions, batchPrefix, fallbackAt) {
  const raw = readJsonFile(dataFilePath(outDir, REF_LIBRARY_INDEX_FILE), '参考图库索引')
  if (raw === null) {
    throw new TestDataError(`主题要求参考图库索引已存在：${dataFilePath(outDir, REF_LIBRARY_INDEX_FILE)}`)
  }
  return normalizeRefLibraryIndex(raw, versions, batchPrefix, fallbackAt)
}

export function assertNonEmptyText(value, label) {
  if (!isNonEmptyString(value)) {
    throw new TestDataError(`${label} 必须是非空字符串`)
  }
  return value.trim()
}
