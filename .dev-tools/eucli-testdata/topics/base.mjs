import {
  META_FILE,
  MIGRATIONS_FILE,
  PROMPT_LIBRARY_FILE,
  REF_LIBRARY_INDEX_FILE,
  SETTINGS_FILE,
  TASK_HISTORY_FILE,
  createDefaultPromptLibrary,
  createDefaultSettings,
  dataFilePath,
  defaultRefLibraryIndex,
  requireJsonArray,
  requireJsonObject,
  writeShard,
} from '../engine/domain.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { defaultRegistry } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

function assertContractVersion(value, expected, label) {
  if (!Number.isSafeInteger(value)) {
    throw new TestDataError(`${label} 必须是整数`)
  }
  if (value !== expected) {
    throw new TestDataError(`${label} 为 ${value}，与当前仓库期望的 ${expected} 不一致，拒绝 --append`)
  }
}

function readRequiredObject(context, fileName, label) {
  return requireJsonObject(dataFilePath(context.outDir, fileName), label)
}

// append 批次只核验既有基底，绝不覆盖任何已有文件内容。
function reuseExistingBase(context) {
  const { versions } = context

  const meta = readRequiredObject(context, META_FILE, '数据契约元信息')
  assertContractVersion(meta.schemaVersion, versions.schemaVersion, '数据契约元信息 schemaVersion')
  assertContractVersion(meta.dataVersion, versions.dataVersion, '数据契约元信息 dataVersion')
  if (!Number.isSafeInteger(meta.updatedAt) || meta.updatedAt < 0) {
    throw new TestDataError('数据契约元信息 updatedAt 必须是非负整数')
  }

  const migrations = readRequiredObject(context, MIGRATIONS_FILE, '数据迁移账本')
  assertContractVersion(migrations.schemaVersion, versions.schemaVersion, '数据迁移账本 schemaVersion')
  if (!Array.isArray(migrations.applied)) {
    throw new TestDataError('数据迁移账本 applied 必须是数组')
  }

  const settings = readRequiredObject(context, SETTINGS_FILE, '设置分片')
  if (!isPlainObject(settings)) {
    throw new TestDataError('设置分片必须是对象')
  }
  assertContractVersion(settings.version, versions.settingsVersion, '设置分片 version')

  const promptLibrary = readRequiredObject(context, PROMPT_LIBRARY_FILE, '提示词收藏夹')
  assertContractVersion(promptLibrary.version, versions.promptLibraryVersion, '提示词收藏夹 version')

  const refLibraryIndex = readRequiredObject(context, REF_LIBRARY_INDEX_FILE, '参考图库索引')
  assertContractVersion(refLibraryIndex.version, versions.refLibraryIndexVersion, '参考图库索引 version')

  requireJsonArray(dataFilePath(context.outDir, TASK_HISTORY_FILE), '任务历史')

  return {
    counts: {
      meta: 0,
      migrations: 0,
      settings: 0,
      promptLibrary: 0,
      taskHistory: 0,
      refLibraryIndex: 0,
    },
    notes: ['复用已有基底文件，未覆盖任何内容'],
  }
}

function writeFreshBase(context) {
  writeShard(context.outDir, META_FILE, {
    schemaVersion: context.versions.schemaVersion,
    dataVersion: context.versions.dataVersion,
    createdAt: context.baseTimeMs,
    updatedAt: context.baseTimeMs,
  })
  writeShard(context.outDir, MIGRATIONS_FILE, {
    schemaVersion: context.versions.schemaVersion,
    updatedAt: context.baseTimeMs,
    applied: [],
  })
  writeShard(context.outDir, SETTINGS_FILE, createDefaultSettings(context.versions, context.batchPrefix))
  writeShard(
    context.outDir,
    PROMPT_LIBRARY_FILE,
    createDefaultPromptLibrary(context.versions, context.batchPrefix),
  )
  writeShard(context.outDir, TASK_HISTORY_FILE, [])
  writeShard(
    context.outDir,
    REF_LIBRARY_INDEX_FILE,
    defaultRefLibraryIndex(context.versions.refLibraryIndexVersion),
  )

  return {
    counts: {
      meta: 1,
      migrations: 1,
      settings: 1,
      promptLibrary: 1,
      taskHistory: 1,
      refLibraryIndex: 1,
    },
    notes: [],
  }
}

export const baseTopic = {
  name: 'base',
  category: 'base',
  description: '必备基底：数据契约元信息、迁移账本与四个规范化起始分片',
  standaloneRaw: false,
  generate(context) {
    if (context.mode === 'append') return reuseExistingBase(context)
    return writeFreshBase(context)
  },
}

export function registerBaseTopic(registry) {
  if (!registry || typeof registry.registerTopic !== 'function') {
    throw new TestDataError('registerBaseTopic 需要有效的主题注册表')
  }
  registry.registerTopic(baseTopic)
  return registry
}

registerBaseTopic(defaultRegistry)
