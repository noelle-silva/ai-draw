import {
  PROMPT_LIBRARY_FILE,
  SETTINGS_FILE,
  normalizePromptLibrary,
  normalizeSettings,
  readPromptLibraryForUpdate,
  readSettingsForUpdate,
  writeShard,
} from '../engine/domain.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { cloneJsonValue, mergeReplaceArrays } from '../engine/merge.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isNonEmptyString, isPlainObject } from '../engine/validation.mjs'

const TOP_LEVEL_KEYS = ['prompts', 'settings']
const PROMPT_KEYS = ['text', 'folderId', 'folderName']

const SPEC_EXAMPLE = `{
  "prompts": [
    "一条追加到当前收藏夹的提示词",
    { "text": "一条写入指定收藏夹的提示词", "folderName": "定向注入" }
  ],
  "settings": { "debugMode": true, "promptHistoryLimit": 80 }
}`

function specError(message, cause) {
  return new TestDataError(`${message}\n示例：\n${SPEC_EXAMPLE}`, cause === undefined ? undefined : { cause })
}

function normalizePromptEntry(entry, position) {
  if (typeof entry === 'string') {
    if (!isNonEmptyString(entry)) {
      throw specError(`custom-inject 规格的 prompts[${position}] 必须是非空字符串。`)
    }
    return { text: entry.trim() }
  }
  if (!isPlainObject(entry)) {
    throw specError(`custom-inject 规格的 prompts[${position}] 必须是字符串或对象。`)
  }
  const unknownKeys = Object.keys(entry).filter((key) => !PROMPT_KEYS.includes(key))
  if (unknownKeys.length > 0) {
    throw specError(
      `custom-inject 规格的 prompts[${position}] 含未知字段：${unknownKeys.join('、')}；` +
        `仅允许 ${PROMPT_KEYS.join('、')}。`,
    )
  }
  if (!isNonEmptyString(entry.text)) {
    throw specError(`custom-inject 规格的 prompts[${position}].text 必须是非空字符串。`)
  }
  if (entry.folderId !== undefined && entry.folderName !== undefined) {
    throw specError(`custom-inject 规格的 prompts[${position}] 不能同时给出 folderId 与 folderName。`)
  }
  const normalized = { text: entry.text.trim() }
  if (entry.folderId !== undefined) {
    if (!isNonEmptyString(entry.folderId)) {
      throw specError(`custom-inject 规格的 prompts[${position}].folderId 必须是非空字符串。`)
    }
    normalized.folderId = entry.folderId.trim()
  }
  if (entry.folderName !== undefined) {
    if (!isNonEmptyString(entry.folderName)) {
      throw specError(`custom-inject 规格的 prompts[${position}].folderName 必须是非空字符串。`)
    }
    normalized.folderName = entry.folderName.trim()
  }
  return normalized
}

function parseSpec(raw) {
  if (!isNonEmptyString(raw)) {
    throw specError('custom-inject 需要 JSON 规格：请通过 --custom-file 或 --custom-json 提供。')
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw specError(`custom-inject 规格不是合法 JSON：${detail}`, error)
  }
  if (!isPlainObject(parsed)) {
    throw specError('custom-inject 规格必须是 JSON 对象。')
  }

  const unknownKeys = Object.keys(parsed).filter((key) => !TOP_LEVEL_KEYS.includes(key))
  if (unknownKeys.length > 0) {
    throw specError(
      `custom-inject 规格含未知顶层键：${unknownKeys.join('、')}；` +
        `仅允许 ${TOP_LEVEL_KEYS.join('、')}。`,
    )
  }

  const prompts = []
  if (parsed.prompts !== undefined) {
    if (!Array.isArray(parsed.prompts)) {
      throw specError('custom-inject 规格的 prompts 必须是数组。')
    }
    parsed.prompts.forEach((entry, position) => {
      prompts.push(normalizePromptEntry(entry, position))
    })
  }

  let settings = {}
  if (parsed.settings !== undefined) {
    if (!isPlainObject(parsed.settings)) {
      throw specError('custom-inject 规格的 settings 必须是对象。')
    }
    settings = parsed.settings
  }

  if (prompts.length === 0 && Object.keys(settings).length === 0) {
    throw specError(`custom-inject 规格为空：${TOP_LEVEL_KEYS.join('、')} 至少需要一个非空内容。`)
  }
  return { prompts, settings }
}

function padded(index) {
  return String(index).padStart(3, '0')
}

function resolveFolder(library, entry, context, folderState) {
  if (entry.folderId) {
    const found = library.folders.find((folder) => folder.id === entry.folderId)
    if (!found) {
      throw specError(`custom-inject 规格引用了不存在的 folderId：${entry.folderId}`)
    }
    return found
  }
  if (entry.folderName) {
    const found = library.folders.find((folder) => folder.name === entry.folderName)
    if (found) return found
    folderState.created += 1
    const folder = {
      id: `plf-${context.batchPrefix}-custom-${padded(folderState.created)}`,
      name: entry.folderName,
      prompts: [],
    }
    library.folders.push(folder)
    return folder
  }
  const active = library.folders.find((folder) => folder.id === library.activeFolderId)
  if (!active) {
    throw specError('custom-inject 需要至少一个收藏夹来承载提示词。')
  }
  return active
}

export const customInjectTopic = {
  name: 'custom-inject',
  category: 'custom',
  description: '参数化定向注入：追加自定义提示词条目并深合并设置字段',
  standaloneRaw: false,
  generate(context) {
    const spec = parseSpec(context.customSpecRaw)
    const existingSettings = readSettingsForUpdate(context.outDir, context.versions, context.batchPrefix)
    const existingLibrary = readPromptLibraryForUpdate(
      context.outDir,
      context.versions,
      context.batchPrefix,
      context.baseTimeMs,
    )

    const library = {
      version: existingLibrary.version,
      activeFolderId: existingLibrary.activeFolderId,
      folders: existingLibrary.folders.map((folder) => cloneJsonValue(folder)),
    }
    const folderState = { created: 0 }
    let promptIndex = 0
    for (const entry of spec.prompts) {
      const folder = resolveFolder(library, entry, context, folderState)
      promptIndex += 1
      folder.prompts.push({
        id: `plp-${context.batchPrefix}-custom-${padded(promptIndex)}`,
        text: entry.text,
        at: context.baseTimeMs + promptIndex,
      })
    }

    const nextSettings = normalizeSettings(
      mergeReplaceArrays(existingSettings, spec.settings),
      context.versions,
      context.batchPrefix,
    )
    const nextLibrary = normalizePromptLibrary(
      library,
      context.versions,
      context.batchPrefix,
      context.baseTimeMs,
    )

    writeShard(context.outDir, SETTINGS_FILE, nextSettings)
    writeShard(context.outDir, PROMPT_LIBRARY_FILE, nextLibrary)

    const appliedSections = []
    if (spec.prompts.length > 0) appliedSections.push('prompts')
    if (Object.keys(spec.settings).length > 0) appliedSections.push('settings')

    return {
      counts: {
        prompts: spec.prompts.length,
        folders: folderState.created,
        settingsFields: Object.keys(spec.settings).length,
      },
      notes: [`已定向注入：${appliedSections.join('、')}`],
    }
  },
}

registerTopic(customInjectTopic)
