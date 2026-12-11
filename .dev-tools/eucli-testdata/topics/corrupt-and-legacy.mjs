import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../engine/atomic-file.mjs'
import {
  META_FILE,
  MIGRATIONS_FILE,
  PROMPT_LIBRARY_FILE,
  REF_LIBRARY_INDEX_FILE,
  SETTINGS_FILE,
  TASK_HISTORY_FILE,
  createDefaultPromptLibrary,
  createDefaultSettings,
  defaultRefLibraryIndex,
} from '../engine/domain.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

// 本主题的时间戳与截断内容刻意冻结：绝不读取当前时钟或随机源。
const FROZEN_TIMESTAMP_MS = Date.UTC(2024, 0, 1)
const ALL_VARIANTS_SELECTOR = 'all-variants'

const VARIANT_NAMES = Object.freeze([
  'future-version',
  'corrupt-prompt-library',
  'corrupt-migrations',
])
const LEGAL_VARIANTS = Object.freeze([...VARIANT_NAMES, ALL_VARIANTS_SELECTOR])
const LEGAL_VARIANTS_TEXT = LEGAL_VARIANTS.join('、')

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function legalMetaText(versions) {
  return jsonText({
    schemaVersion: versions.schemaVersion,
    dataVersion: versions.dataVersion,
    createdAt: FROZEN_TIMESTAMP_MS,
    updatedAt: FROZEN_TIMESTAMP_MS,
  })
}

function legalMigrationsText(versions) {
  return jsonText({
    schemaVersion: versions.schemaVersion,
    updatedAt: FROZEN_TIMESTAMP_MS,
    applied: [],
  })
}

// 冻结变体之一：数据契约元信息为合法 JSON，但 dataVersion 高于当前程序。
// 命中 backend-go/migration_runner.go 的高版本显式拦截。
function futureMetaText(versions) {
  return jsonText({
    schemaVersion: versions.schemaVersion,
    dataVersion: 999,
    createdAt: FROZEN_TIMESTAMP_MS,
    updatedAt: FROZEN_TIMESTAMP_MS,
  })
}

// 冻结变体之二：收藏夹分片在写入途中被截断。
// 命中 backend-go/storage.go 的 json.Unmarshal 失败路径，读取入口显式报错。
function corruptPromptLibraryText(versions) {
  return `{
  "version": ${versions.promptLibraryVersion},
  "activeFolderId": "plf-frozen-default",
  "folders": [
    {
      "id": "plf-frozen-default",
      "name": "冻结损坏收藏夹",
      "prompts": [
        { "id": "plp-frozen-01", "text": "截断前的最后一条提示词", "at": ${FROZEN_TIMESTAMP_MS} },
`
}

// 冻结变体之三：迁移账本在写入途中被截断。
// 命中 runDataMigrations 的迁移状态解析失败，启动期显式拦截。
function corruptMigrationsText(versions) {
  return `{
  "schemaVersion": ${versions.schemaVersion},
  "updatedAt": ${FROZEN_TIMESTAMP_MS},
  "applied": [
    { "id": "frozen-truncated-migration", "fromVersion": 1, "toVersion": 2,
`
}

function buildVariantFiles(versions) {
  const legalMeta = legalMetaText(versions)
  const legalMigrations = legalMigrationsText(versions)
  const legalSettings = jsonText(createDefaultSettings(versions, 'frozen'))
  const legalPromptLibrary = jsonText(createDefaultPromptLibrary(versions, 'frozen'))
  const legalTaskHistory = jsonText([])
  const legalRefIndex = jsonText(defaultRefLibraryIndex(versions.refLibraryIndexVersion))

  return {
    'future-version': [
      [META_FILE, futureMetaText(versions)],
      [MIGRATIONS_FILE, legalMigrations],
      [SETTINGS_FILE, legalSettings],
      [PROMPT_LIBRARY_FILE, legalPromptLibrary],
      [TASK_HISTORY_FILE, legalTaskHistory],
      [REF_LIBRARY_INDEX_FILE, legalRefIndex],
    ],
    'corrupt-prompt-library': [
      [META_FILE, legalMeta],
      [MIGRATIONS_FILE, legalMigrations],
      [SETTINGS_FILE, legalSettings],
      [PROMPT_LIBRARY_FILE, corruptPromptLibraryText(versions)],
      [TASK_HISTORY_FILE, legalTaskHistory],
      [REF_LIBRARY_INDEX_FILE, legalRefIndex],
    ],
    'corrupt-migrations': [
      [META_FILE, legalMeta],
      [MIGRATIONS_FILE, corruptMigrationsText(versions)],
      [SETTINGS_FILE, legalSettings],
      [PROMPT_LIBRARY_FILE, legalPromptLibrary],
      [TASK_HISTORY_FILE, legalTaskHistory],
      [REF_LIBRARY_INDEX_FILE, legalRefIndex],
    ],
  }
}

function variantError(reason) {
  return new TestDataError(`corrupt-and-legacy ${reason}；合法变体：${LEGAL_VARIANTS_TEXT}`)
}

// 变体选择：缺省或 variant 为空时生成全部隔离变体；
// 未知变体与非法规格立即抛错，绝不静默回退。
function selectVariants(customSpecRaw) {
  if (customSpecRaw === null || customSpecRaw === undefined) {
    return [...VARIANT_NAMES]
  }

  let spec
  try {
    spec = JSON.parse(customSpecRaw)
  } catch (error) {
    throw new TestDataError(
      `corrupt-and-legacy 的 customSpecRaw 不是合法 JSON；合法变体：${LEGAL_VARIANTS_TEXT}`,
      { cause: error },
    )
  }
  if (!isPlainObject(spec)) {
    throw variantError('的 customSpecRaw 必须是形如 {"variant":"future-version"} 的 JSON 对象')
  }
  const unknownKeys = Object.keys(spec).filter((key) => key !== 'variant')
  if (unknownKeys.length > 0) {
    throw variantError(`的 customSpecRaw 含未知字段：${unknownKeys.join('、')}`)
  }

  const rawVariant = spec.variant
  if (rawVariant === undefined || rawVariant === null) {
    return [...VARIANT_NAMES]
  }
  if (typeof rawVariant !== 'string') {
    throw variantError('的 customSpecRaw.variant 必须是字符串')
  }

  const variant = rawVariant.trim()
  if (variant === '' || variant === ALL_VARIANTS_SELECTOR) {
    return [...VARIANT_NAMES]
  }
  if (!VARIANT_NAMES.includes(variant)) {
    throw variantError(`的未知变体「${rawVariant}」`)
  }
  return [variant]
}

function writeVariant(outDir, variantName, files) {
  const variantDir = path.join(outDir, variantName)
  fs.mkdirSync(variantDir, { recursive: true })
  for (const [fileName, content] of files) {
    writeFileAtomic(path.join(variantDir, fileName), content)
  }
  return files.length
}

export const corruptAndLegacyTopic = {
  name: 'corrupt-and-legacy',
  category: 'legacy',
  description: '冻结异常样本：高版本数据、截断收藏夹与截断迁移账本的隔离快照',
  standaloneRaw: true,
  generate(context) {
    const variants = selectVariants(context.customSpecRaw)
    const variantFiles = buildVariantFiles(context.versions)
    let files = 0
    for (const variantName of variants) {
      files += writeVariant(context.outDir, variantName, variantFiles[variantName])
    }
    return {
      counts: { variants: variants.length, files },
      notes: [`已生成冻结变体：${variants.join('、')}`],
    }
  },
}

registerTopic(corruptAndLegacyTopic)
