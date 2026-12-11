import {
  PROMPT_LIBRARY_FILE,
  TASK_HISTORY_FILE,
  normalizePromptLibrary,
  normalizeTaskHistory,
  readPromptLibraryForUpdate,
  readSettingsForUpdate,
  readTaskHistoryForUpdate,
  writeShard,
} from '../engine/domain.mjs'
import { cloneJsonValue, upsertById } from '../engine/merge.mjs'
import { registerTopic } from '../engine/registry.mjs'

const TAG_POOL = ['批量人像', '批量场景', '批量商品', '批量插画', '批量建筑', '批量概念']
const SUBJECT_POOL = [
  '薄雾中的木质栈道与远山',
  '霓虹雨幕下的城市天桥',
  '布满标签的复古相机静物',
  '低多边形风格的漂浮岛屿',
  '晨光中的混凝土旋转楼梯',
  '金属质感的概念载具侧影',
]
const FOLDER_POOL = ['压力样本', '回归样本', '体积样本', '联调样本']

const FOLDERS_PER_SCALE = 2
const PROMPTS_PER_FOLDER = 12
const TASKS_PER_SCALE = 20

function padded(index) {
  return String(index).padStart(3, '0')
}

function buildPromptText(context, sequence) {
  return `[${context.rng.pick(TAG_POOL)}] ${context.rng.pick(SUBJECT_POOL)}` +
    `（批量 ${context.batchPrefix} 序号 ${padded(sequence)}）`
}

function buildPromptFolders(context) {
  const folderCount = context.scale * FOLDERS_PER_SCALE
  const folders = []
  let sequence = 0
  for (let folderIndex = 1; folderIndex <= folderCount; folderIndex += 1) {
    const folderId = `plf-${context.batchPrefix}-bulk-${padded(folderIndex)}`
    const prompts = []
    for (let promptIndex = 1; promptIndex <= PROMPTS_PER_FOLDER; promptIndex += 1) {
      sequence += 1
      prompts.push({
        id: `plp-${context.batchPrefix}-bulk-${padded(folderIndex)}-${padded(promptIndex)}`,
        text: buildPromptText(context, sequence),
        at: context.baseTimeMs - sequence * 60000,
      })
    }
    folders.push({
      id: folderId,
      name: `${context.rng.pick(FOLDER_POOL)}-${context.batchPrefix}-${padded(folderIndex)}`,
      prompts,
    })
  }
  return folders
}

function buildTaskHistory(context, provider, promptTexts) {
  const taskCount = context.scale * TASKS_PER_SCALE
  const tasks = []
  for (let index = 1; index <= taskCount; index += 1) {
    const roll = context.rng.int(10)
    const status = roll <= 6 ? 'succeeded' : roll <= 8 ? 'failed' : 'canceled'
    const requestAt = context.baseTimeMs - index * 120000
    tasks.push({
      id: `task-${context.batchPrefix}-bulk-${padded(index)}`,
      taskId: `gen-${context.batchPrefix}-bulk-${padded(index)}`,
      mode: index % 5 === 0 ? 'local-edit' : 'normal',
      requestAt,
      updatedAt: requestAt + 60000,
      providerId: provider.id,
      providerName: provider.name,
      model: provider.model === '__custom__' ? provider.customModel : provider.model,
      prompt: promptTexts[(index - 1) % promptTexts.length],
      status,
      success: status === 'succeeded' ? true : status === 'failed' ? false : null,
      failureReason: status === 'failed' ? '占位失败原因：批量样本上游返回错误' : '',
    })
  }
  return tasks
}

function mergePromptLibrary(existing, additions, versions, context) {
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
    { version: existing.version, activeFolderId: additions[0].id, folders },
    versions,
    context.batchPrefix,
    context.baseTimeMs,
  )
}

export const bulkPromptsTopic = {
  name: 'bulk-prompts',
  category: 'synthetic',
  description: '确定性批量提示词收藏与任务历史：数量随 --scale 线性放缩',
  standaloneRaw: false,
  generate(context) {
    const settings = readSettingsForUpdate(context.outDir, context.versions, context.batchPrefix)
    const existingLibrary = readPromptLibraryForUpdate(
      context.outDir,
      context.versions,
      context.batchPrefix,
      context.baseTimeMs,
    )
    const existingHistory = readTaskHistoryForUpdate(
      context.outDir,
      settings.taskHistoryLimit,
      context.baseTimeMs,
    )

    const folders = buildPromptFolders(context)
    const promptTexts = folders.flatMap((folder) => folder.prompts.map((prompt) => prompt.text))
    const tasks = buildTaskHistory(context, settings.providers[0], promptTexts)
    const nextLibrary = mergePromptLibrary(existingLibrary, folders, context.versions, context)
    const nextHistory = normalizeTaskHistory(
      [...existingHistory, ...tasks],
      settings.taskHistoryLimit,
      context.baseTimeMs,
    )

    writeShard(context.outDir, PROMPT_LIBRARY_FILE, nextLibrary)
    writeShard(context.outDir, TASK_HISTORY_FILE, nextHistory)

    return {
      counts: {
        folders: folders.length,
        prompts: promptTexts.length,
        taskHistory: tasks.length,
      },
      notes: [`按 scale=${context.scale} 生成确定性批量批次 ${context.batchPrefix}`],
    }
  },
}

registerTopic(bulkPromptsTopic)
