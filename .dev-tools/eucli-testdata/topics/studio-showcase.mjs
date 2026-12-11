import fs from 'node:fs'
import path from 'node:path'
import {
  OUTPUT_IMAGES_DIR,
  PROMPT_LIBRARY_FILE,
  REFERENCE_IMAGES_DIR,
  REF_LIBRARY_INDEX_FILE,
  SETTINGS_FILE,
  TASK_HISTORY_FILE,
  PLACEHOLDER_PROVIDER_URL,
  imageDirPath,
  normalizePromptLibrary,
  normalizeRefLibraryIndex,
  normalizeSettings,
  normalizeTaskHistory,
  readPromptLibraryForUpdate,
  readRefLibraryIndexForUpdate,
  readSettingsForUpdate,
  readTaskHistoryForUpdate,
  writeShard,
} from '../engine/domain.mjs'
import { cloneJsonValue, unionStrings, upsertById } from '../engine/merge.mjs'
import { writePngFile } from '../engine/png.mjs'
import { registerTopic } from '../engine/registry.mjs'

const TAG_POOL = ['人像', '场景', '光影', '质感', '构图', '色彩']
const SUBJECT_POOL = [
  '黄昏窗边的半身肖像，暖色轮廓光',
  '雨夜霓虹街角的电影感远景',
  '玻璃温室中的晨雾与绿植',
  '极简石台上的陶瓷器皿静物',
  '漂浮在云海之上的几何建筑',
  '逆光下的丝绸褶皱特写',
]

const PROMPT_FOLDER_PLANS = [
  { key: 'portrait', name: '演示-人像标签' },
  { key: 'scene', name: '演示-场景标签' },
  { key: 'product', name: '演示-商品标签' },
]

const TASK_STATUS_PLAN = [
  'succeeded',
  'succeeded',
  'succeeded',
  'failed',
  'succeeded',
  'canceled',
  'succeeded',
  'pending',
]

const REFERENCE_ASSETS = [
  { suffix: 'portrait', color: [86, 132, 196, 255] },
  { suffix: 'scene', color: [92, 156, 116, 255] },
  { suffix: 'prop', color: [196, 148, 92, 255] },
]

const OUTPUT_ASSETS = [
  { suffix: 'draft', color: [104, 108, 132, 255] },
  { suffix: 'final', color: [212, 198, 172, 255] },
]

function padded(index) {
  return String(index).padStart(3, '0')
}

function placeholderKey(context) {
  return `td-ai-draw-placeholder-key-${context.seed}`
}

function buildPromptFolders(context) {
  const folders = []
  let sequence = 0
  for (const plan of PROMPT_FOLDER_PLANS) {
    const prompts = []
    for (let index = 1; index <= 3; index += 1) {
      sequence += 1
      prompts.push({
        id: `plp-${context.batchPrefix}-showcase-${plan.key}-${padded(index)}`,
        text: `[${context.rng.pick(TAG_POOL)}] ${context.rng.pick(SUBJECT_POOL)}` +
          `（${context.batchPrefix} 样本 ${padded(sequence)}）`,
        at: context.baseTimeMs - sequence * 3600000,
      })
    }
    folders.push({
      id: `plf-${context.batchPrefix}-showcase-${plan.key}`,
      name: plan.name,
      prompts,
    })
  }
  return folders
}

function buildProviders(context) {
  const base = {
    apiKey: placeholderKey(context),
    customModel: '',
  }
  return [
    {
      ...base,
      id: `prov-${context.batchPrefix}-showcase-image`,
      name: '演示绘图供应商（占位）',
      baseUrl: PLACEHOLDER_PROVIDER_URL,
      protocol: 'images',
      models: ['demo-image-1', 'demo-image-2'],
      model: 'demo-image-1',
      chatSystemPrompt: '',
    },
    {
      ...base,
      id: `prov-${context.batchPrefix}-showcase-chat`,
      name: '演示对话供应商（占位）',
      baseUrl: 'http://127.0.0.1:19002/v1',
      protocol: 'chat',
      models: ['demo-chat-1'],
      model: 'demo-chat-1',
      chatSystemPrompt: '你是演示用绘图助手，只输出占位描述。',
    },
  ]
}

function buildTaskHistory(context, promptTexts, providers) {
  return TASK_STATUS_PLAN.map((status, index) => {
    const provider = providers[index % providers.length]
    const requestAt = context.baseTimeMs - (index + 1) * 3600000
    return {
      id: `task-${context.batchPrefix}-showcase-${padded(index + 1)}`,
      taskId: `gen-${context.batchPrefix}-showcase-${padded(index + 1)}`,
      mode: 'normal',
      requestAt,
      updatedAt: requestAt + 120000,
      providerId: provider.id,
      providerName: provider.name,
      model: provider.models[0],
      prompt: promptTexts[index % promptTexts.length],
      status,
      success: status === 'succeeded' ? true : status === 'failed' ? false : null,
      failureReason: status === 'failed' ? '占位失败原因：演示用上游不可达' : '',
    }
  })
}

function mergePromptLibrary(existing, additions, versions, context, activeFolderId) {
  const folders = existing.folders.map((folder) => cloneJsonValue(folder))
  for (const folder of additions) {
    const found = folders.find((item) => item.id === folder.id)
    if (found) {
      found.prompts = upsertById(found.prompts, folder.prompts)
    } else {
      folders.push(cloneJsonValue(folder))
    }
  }
  return normalizePromptLibrary(
    { version: existing.version, activeFolderId, folders },
    versions,
    context.batchPrefix,
    context.baseTimeMs,
  )
}

function buildReferenceIndexEntries(context) {
  const fileNames = REFERENCE_ASSETS.map(
    (asset) => `td-${context.batchPrefix}-ref-${asset.suffix}.png`,
  )
  const folders = [
    {
      id: `rlf-${context.batchPrefix}-showcase-portrait`,
      name: '演示-人像参考',
      parentId: null,
      at: context.baseTimeMs,
    },
    {
      id: `rlf-${context.batchPrefix}-showcase-scene`,
      name: '演示-场景参考',
      parentId: null,
      at: context.baseTimeMs,
    },
    {
      id: `rlf-${context.batchPrefix}-showcase-prop`,
      name: '演示-道具参考',
      parentId: `rlf-${context.batchPrefix}-showcase-scene`,
      at: context.baseTimeMs,
    },
  ]
  const folderIdsByPath = {
    [fileNames[0]]: [`rlf-${context.batchPrefix}-showcase-portrait`],
    [fileNames[1]]: [
      `rlf-${context.batchPrefix}-showcase-scene`,
      `rlf-${context.batchPrefix}-showcase-prop`,
    ],
    [fileNames[2]]: [`rlf-${context.batchPrefix}-showcase-prop`],
  }
  const folderItemOrderByFolderId = {
    [`rlf-${context.batchPrefix}-showcase-portrait`]: [fileNames[0]],
    [`rlf-${context.batchPrefix}-showcase-scene`]: [fileNames[1]],
    [`rlf-${context.batchPrefix}-showcase-prop`]: [fileNames[1], fileNames[2]],
  }
  return { folders, folderIdsByPath, folderItemOrderByFolderId, fileNames }
}

function mergeReferenceIndex(existing, entries, versions, context) {
  const folders = upsertById(existing.folders, entries.folders)
  const folderIdsByPath = { ...existing.folderIdsByPath }
  for (const [fileName, ids] of Object.entries(entries.folderIdsByPath)) {
    folderIdsByPath[fileName] = unionStrings(folderIdsByPath[fileName] ?? [], ids)
  }
  const folderItemOrderByFolderId = { ...existing.folderItemOrderByFolderId }
  for (const [folderId, paths] of Object.entries(entries.folderItemOrderByFolderId)) {
    folderItemOrderByFolderId[folderId] = unionStrings(folderItemOrderByFolderId[folderId] ?? [], paths)
  }
  const activeFolderId = entries.folders[0].id
  return normalizeRefLibraryIndex(
    {
      version: existing.version,
      activeView: { kind: 'folder', folderId: activeFolderId },
      folders,
      folderIdsByPath,
      folderItemOrderByFolderId,
    },
    versions,
    context.batchPrefix,
    context.baseTimeMs,
  )
}

function writeImageAssets(context, dirName, assets, nameBuilder) {
  const targetDir = imageDirPath(context.outDir, dirName)
  fs.mkdirSync(targetDir, { recursive: true })
  for (const asset of assets) {
    const fileName = nameBuilder(asset)
    writePngFile(path.join(targetDir, fileName), { width: 1, height: 1, color: asset.color })
  }
}

export const studioShowcaseTopic = {
  name: 'studio-showcase',
  category: 'curated',
  description: '完整演示态：占位绘图设置、带标签提示词收藏、任务历史与参考图 PNG 资产',
  standaloneRaw: false,
  generate(context) {
    const existingSettings = readSettingsForUpdate(context.outDir, context.versions, context.batchPrefix)
    const existingLibrary = readPromptLibraryForUpdate(
      context.outDir,
      context.versions,
      context.batchPrefix,
      context.baseTimeMs,
    )
    const existingHistory = readTaskHistoryForUpdate(
      context.outDir,
      existingSettings.taskHistoryLimit,
      context.baseTimeMs,
    )
    const existingIndex = readRefLibraryIndexForUpdate(
      context.outDir,
      context.versions,
      context.batchPrefix,
      context.baseTimeMs,
    )

    const providers = buildProviders(context)
    const promptFolders = buildPromptFolders(context)
    const promptTexts = promptFolders.flatMap((folder) => folder.prompts.map((prompt) => prompt.text))
    const historyAdditions = buildTaskHistory(context, promptTexts, providers)
    const promptHistoryAdditions = promptTexts.slice(0, 4)

    const nextSettings = normalizeSettings(
      {
        ...existingSettings,
        autoSave: true,
        shrinkRefImages: true,
        debugMode: false,
        uiMode: 'normal',
        promptHistory: [...existingSettings.promptHistory, ...promptHistoryAdditions],
        activeProviderId: providers[0].id,
        providers: upsertById(existingSettings.providers, providers),
      },
      context.versions,
      context.batchPrefix,
    )
    const nextLibrary = mergePromptLibrary(
      existingLibrary,
      promptFolders,
      context.versions,
      context,
      promptFolders[0].id,
    )
    const nextHistory = normalizeTaskHistory(
      [...existingHistory, ...historyAdditions],
      nextSettings.taskHistoryLimit,
      context.baseTimeMs,
    )

    const indexEntries = buildReferenceIndexEntries(context)
    const nextIndex = mergeReferenceIndex(existingIndex, indexEntries, context.versions, context)

    writeImageAssets(
      context,
      REFERENCE_IMAGES_DIR,
      REFERENCE_ASSETS,
      (asset) => `td-${context.batchPrefix}-ref-${asset.suffix}.png`,
    )
    writeImageAssets(
      context,
      OUTPUT_IMAGES_DIR,
      OUTPUT_ASSETS,
      (asset) => `td-${context.batchPrefix}-out-${asset.suffix}.png`,
    )

    writeShard(context.outDir, SETTINGS_FILE, nextSettings)
    writeShard(context.outDir, PROMPT_LIBRARY_FILE, nextLibrary)
    writeShard(context.outDir, TASK_HISTORY_FILE, nextHistory)
    writeShard(context.outDir, REF_LIBRARY_INDEX_FILE, nextIndex)

    return {
      counts: {
        providers: providers.length,
        promptFolders: promptFolders.length,
        prompts: promptTexts.length,
        promptHistory: promptHistoryAdditions.length,
        taskHistory: historyAdditions.length,
        referenceImages: REFERENCE_ASSETS.length,
        outputImages: OUTPUT_ASSETS.length,
        referenceFolders: indexEntries.folders.length,
      },
      notes: [
        `占位供应商地址 ${PLACEHOLDER_PROVIDER_URL} 与占位密钥 ${placeholderKey(context)} 均非真实凭据`,
        `参考图写入 ${REFERENCE_IMAGES_DIR}/，输出图写入 ${OUTPUT_IMAGES_DIR}/`,
      ],
    }
  },
}

registerTopic(studioShowcaseTopic)
