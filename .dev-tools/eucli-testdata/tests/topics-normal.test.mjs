import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import '../topics/bulk-prompts.mjs'
import '../topics/custom-inject.mjs'
import '../topics/studio-showcase.mjs'
import '../presets.mjs'
import {
  OUTPUT_IMAGES_DIR,
  PLACEHOLDER_PROVIDER_URL,
  PROMPT_LIBRARY_FILE,
  REFERENCE_IMAGES_DIR,
  REF_LIBRARY_INDEX_FILE,
  SETTINGS_FILE,
  TASK_HISTORY_FILE,
} from '../engine/domain.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { generate } from '../engine/runner.mjs'
import { assertSameTree, createTempDir, readJson } from './test-helpers.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PLACEHOLDER_SEED = 20261211
const PLACEHOLDER_KEY = `td-ai-draw-placeholder-key-${PLACEHOLDER_SEED}`

function makeOutDir(t, prefix) {
  return path.join(createTempDir(t, prefix), 'out')
}

function readShard(outDir, fileName) {
  return readJson(path.join(outDir, fileName))
}

function assertPngDirectory(outDir, dirName, expectedCount) {
  const dir = path.join(outDir, dirName)
  const fileNames = fs.readdirSync(dir).sort()
  assert.equal(fileNames.length, expectedCount, `${dirName} 应有 ${expectedCount} 张 PNG`)
  for (const fileName of fileNames) {
    const buffer = fs.readFileSync(path.join(dir, fileName))
    assert.ok(buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE), `PNG 魔数无效：${dirName}/${fileName}`)
  }
  return fileNames
}

test('studio-showcase：完整演示态分片与 PNG 资产', (t) => {
  const outDir = makeOutDir(t, 'showcase-fresh')
  const result = generate({ outDir, preset: 'showcase', seed: 20261211 })

  assert.deepEqual(result.topics, ['base', 'studio-showcase'])
  assert.deepEqual(result.counts['studio-showcase'], {
    providers: 2,
    promptFolders: 3,
    prompts: 9,
    promptHistory: 4,
    taskHistory: 8,
    referenceImages: 3,
    outputImages: 2,
    referenceFolders: 3,
  })

  const settings = readShard(outDir, SETTINGS_FILE)
  assert.equal(settings.providers.length, 3)
  const imageProvider = settings.providers.find((provider) => provider.id === 'prov-b001-showcase-image')
  assert.ok(imageProvider)
  assert.equal(imageProvider.name, '演示绘图供应商（占位）')
  assert.equal(imageProvider.baseUrl, PLACEHOLDER_PROVIDER_URL)
  assert.equal(imageProvider.apiKey, PLACEHOLDER_KEY)
  assert.deepEqual(imageProvider.models, ['demo-image-1', 'demo-image-2'])
  assert.equal(imageProvider.model, 'demo-image-1')
  assert.equal(settings.activeProviderId, imageProvider.id)
  assert.equal(settings.promptHistory.length, 4)
  assert.ok(settings.promptHistory.every((text) => text.includes('b001')))

  const library = readShard(outDir, PROMPT_LIBRARY_FILE)
  assert.equal(library.folders.length, 4)
  assert.equal(library.activeFolderId, 'plf-b001-showcase-portrait')
  const showcaseFolders = library.folders.filter((folder) => folder.name.startsWith('演示-'))
  assert.equal(showcaseFolders.length, 3)
  const promptCount = library.folders.reduce((total, folder) => total + folder.prompts.length, 0)
  assert.equal(promptCount, 9)
  for (const folder of showcaseFolders) {
    for (const prompt of folder.prompts) {
      assert.match(prompt.text, /^\[[^\]]+\]/u)
      assert.ok(prompt.at > 0)
    }
  }

  const history = readShard(outDir, TASK_HISTORY_FILE)
  assert.equal(history.length, 8)
  assert.deepEqual(
    new Set(history.map((item) => item.status)),
    new Set(['succeeded', 'failed', 'canceled', 'pending']),
  )
  assert.equal(history[0].id, 'task-b001-showcase-001')
  for (let index = 1; index < history.length; index += 1) {
    assert.ok(history[index - 1].requestAt >= history[index].requestAt)
  }

  const referenceFiles = assertPngDirectory(outDir, REFERENCE_IMAGES_DIR, 3)
  assertPngDirectory(outDir, OUTPUT_IMAGES_DIR, 2)

  const index = readShard(outDir, REF_LIBRARY_INDEX_FILE)
  assert.equal(index.folders.length, 3)
  assert.deepEqual(index.activeView, { kind: 'folder', folderId: 'plf-b001-showcase-portrait'.replace('plf', 'rlf') })
  assert.deepEqual(Object.keys(index.folderIdsByPath).sort(), referenceFiles)
  assert.deepEqual(
    index.folderItemOrderByFolderId['rlf-b001-showcase-prop'],
    ['td-b001-ref-scene.png', 'td-b001-ref-prop.png'],
  )
  const propFolder = index.folders.find((folder) => folder.id === 'rlf-b001-showcase-prop')
  assert.equal(propFolder.parentId, 'rlf-b001-showcase-scene')
})

test('studio-showcase：append 批次与既有收藏夹、历史、索引共存', (t) => {
  const outDir = makeOutDir(t, 'showcase-append')
  generate({ outDir, preset: 'showcase', seed: 20261211 })
  const result = generate({ outDir, mode: 'append', preset: 'showcase', seed: 20261211 })

  assert.equal(result.batchPrefix, 'b002')
  assert.equal(result.reused, true)

  const settings = readShard(outDir, SETTINGS_FILE)
  assert.equal(settings.providers.length, 5)
  assert.equal(settings.promptHistory.length, 8)
  assert.ok(settings.providers.some((provider) => provider.id === 'prov-b001-showcase-image'))
  assert.ok(settings.providers.some((provider) => provider.id === 'prov-b002-showcase-image'))

  const library = readShard(outDir, PROMPT_LIBRARY_FILE)
  assert.equal(library.folders.length, 7)
  assert.equal(library.activeFolderId, 'plf-b002-showcase-portrait')
  assert.equal(library.folders.reduce((total, folder) => total + folder.prompts.length, 0), 18)

  const history = readShard(outDir, TASK_HISTORY_FILE)
  assert.equal(history.length, 16)
  assert.ok(history.some((item) => item.id.startsWith('task-b001-showcase-')))
  assert.ok(history.some((item) => item.id.startsWith('task-b002-showcase-')))

  assertPngDirectory(outDir, REFERENCE_IMAGES_DIR, 6)
  assertPngDirectory(outDir, OUTPUT_IMAGES_DIR, 4)

  const index = readShard(outDir, REF_LIBRARY_INDEX_FILE)
  assert.equal(index.folders.length, 6)
  assert.equal(Object.keys(index.folderIdsByPath).length, 6)
  assert.equal(index.activeView.folderId, 'rlf-b002-showcase-portrait')
})

test('bulk-prompts：数量随 scale 线性放缩并保持确定性', (t) => {
  const workspace = createTempDir(t, 'bulk-scale')
  const outOne = path.join(workspace, 'one')
  const outTwo = path.join(workspace, 'two')
  const outSame = path.join(workspace, 'same')

  const one = generate({ outDir: outOne, topics: ['bulk-prompts'], seed: 7, scale: 1 })
  const two = generate({ outDir: outTwo, topics: ['bulk-prompts'], seed: 7, scale: 2 })
  generate({ outDir: outSame, topics: ['bulk-prompts'], seed: 7, scale: 2 })

  assert.deepEqual(one.counts['bulk-prompts'], { folders: 2, prompts: 24, taskHistory: 20 })
  assert.deepEqual(two.counts['bulk-prompts'], { folders: 4, prompts: 48, taskHistory: 40 })

  const libraryOne = readShard(outOne, PROMPT_LIBRARY_FILE)
  const libraryTwo = readShard(outTwo, PROMPT_LIBRARY_FILE)
  assert.equal(libraryOne.folders.length, 3)
  assert.equal(libraryOne.folders.reduce((total, folder) => total + folder.prompts.length, 0), 24)
  assert.equal(libraryTwo.folders.length, 5)
  assert.equal(libraryTwo.folders.reduce((total, folder) => total + folder.prompts.length, 0), 48)

  const historyOne = readShard(outOne, TASK_HISTORY_FILE)
  const historyTwo = readShard(outTwo, TASK_HISTORY_FILE)
  assert.equal(historyOne.length, 20)
  assert.equal(historyTwo.length, 40)
  assert.ok(historyTwo.every((item) => item.id.startsWith('task-b001-bulk-')))
  assert.ok(historyOne.some((item) => item.mode === 'local-edit'))

  assertSameTree(outTwo, outSame)
})

test('bulk-prompts：append 批次 ID 与名称不冲突', (t) => {
  const outDir = makeOutDir(t, 'bulk-append')
  generate({ outDir, topics: ['bulk-prompts'], seed: 20261211, scale: 1 })
  const appended = generate({ outDir, mode: 'append', topics: ['bulk-prompts'], seed: 20261211, scale: 1 })

  const library = readShard(outDir, PROMPT_LIBRARY_FILE)
  assert.equal(library.folders.length, 5)
  assert.equal(library.folders.reduce((total, folder) => total + folder.prompts.length, 0), 48)
  assert.equal(new Set(library.folders.map((folder) => folder.id)).size, 5)
  const promptIds = library.folders.flatMap((folder) => folder.prompts.map((prompt) => prompt.id))
  assert.equal(new Set(promptIds).size, promptIds.length)
  assert.ok(library.folders.some((folder) => folder.id.includes('b002')))

  const history = readShard(outDir, TASK_HISTORY_FILE)
  assert.equal(history.length, 40)
  assert.equal(new Set(history.map((item) => item.id)).size, 40)
  assert.deepEqual(appended.counts['bulk-prompts'], { folders: 2, prompts: 24, taskHistory: 20 })
})

test('custom-inject：追加提示词并深合并设置，批次间去重安全共存', (t) => {
  const outDir = makeOutDir(t, 'custom-showcase')
  generate({ outDir, preset: 'showcase', seed: 20261211 })

  const spec = {
    prompts: [
      '直接注入当前收藏夹',
      { text: '写入新建收藏夹', folderName: '定向注入' },
      { text: '写入指定收藏夹', folderId: 'plf-b001-showcase-portrait' },
    ],
    settings: { debugMode: true, promptHistoryLimit: 80 },
  }
  const appended = generate({
    outDir,
    mode: 'append',
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify(spec),
  })
  assert.deepEqual(appended.counts['custom-inject'], { prompts: 3, folders: 1, settingsFields: 2 })

  const settings = readShard(outDir, SETTINGS_FILE)
  assert.equal(settings.debugMode, true)
  assert.equal(settings.promptHistoryLimit, 80)
  assert.equal(settings.providers.length, 3)

  const library = readShard(outDir, PROMPT_LIBRARY_FILE)
  const portrait = library.folders.find((folder) => folder.id === 'plf-b001-showcase-portrait')
  assert.equal(portrait.prompts.length, 5)
  assert.ok(portrait.prompts.some((prompt) => prompt.text === '直接注入当前收藏夹'))
  assert.ok(portrait.prompts.some((prompt) => prompt.text === '写入指定收藏夹'))
  const injectedFolder = library.folders.find((folder) => folder.name === '定向注入')
  assert.ok(injectedFolder)
  assert.deepEqual(injectedFolder.prompts.map((prompt) => prompt.text), ['写入新建收藏夹'])

  const second = generate({
    outDir,
    mode: 'append',
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify({ prompts: [{ text: '第二批注入', folderName: '定向注入' }] }),
  })
  assert.deepEqual(second.counts['custom-inject'], { prompts: 1, folders: 0, settingsFields: 0 })
  const afterSecond = readShard(outDir, PROMPT_LIBRARY_FILE)
  const reusedFolder = afterSecond.folders.find((folder) => folder.name === '定向注入')
  assert.deepEqual(
    reusedFolder.prompts.map((prompt) => prompt.text),
    ['写入新建收藏夹', '第二批注入'],
  )
  assert.deepEqual(
    afterSecond.folders.find((folder) => folder.id === 'plf-b001-showcase-portrait').prompts.length,
    5,
  )
  assert.equal(afterSecond.folders.length, 5)
})

test('custom-inject：设置单独注入同样生效', (t) => {
  const outDir = makeOutDir(t, 'custom-settings-only')
  const result = generate({
    outDir,
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify({ settings: { uiMode: 'local-edit', autoSave: false } }),
  })
  assert.deepEqual(result.counts['custom-inject'], { prompts: 0, folders: 0, settingsFields: 2 })
  const settings = readShard(outDir, SETTINGS_FILE)
  assert.equal(settings.uiMode, 'local-edit')
  assert.equal(settings.autoSave, false)
})

test('custom-inject：非法规格显式报错并回滚', (t) => {
  const workspace = createTempDir(t, 'custom-inject-errors')
  const cases = [
    { name: 'missing', raw: undefined, pattern: /custom-inject 需要/u },
    { name: 'empty', raw: '{"prompts":[],"settings":{}}', pattern: /规格为空/u },
    { name: 'bad-json', raw: '{invalid', pattern: /不是合法 JSON/u },
    { name: 'unknown-top', raw: '{"extra":{}}', pattern: /未知顶层键/u },
    { name: 'non-object', raw: '[]', pattern: /必须是 JSON 对象/u },
    { name: 'unknown-prompt-field', raw: '{"prompts":[{"text":"x","unknown":1}]}', pattern: /未知字段/u },
    { name: 'both-folder', raw: '{"prompts":[{"text":"x","folderId":"a","folderName":"b"}]}', pattern: /不能同时给出/u },
    { name: 'missing-folder', raw: '{"prompts":[{"text":"x","folderId":"missing"}]}', pattern: /不存在的 folderId/u },
    { name: 'bad-settings', raw: '{"settings":[]}', pattern: /settings 必须是对象/u },
    { name: 'empty-text', raw: '{"prompts":[{"text":"  "}]}', pattern: /text 必须是非空字符串/u },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.name)
    assert.throws(
      () => generate({ outDir, topics: ['custom-inject'], customSpecRaw: item.raw }),
      (error) => error instanceof TestDataError && item.pattern.test(error.message) && error.message.includes('示例'),
      `${item.name} 未按其语义显式报错`,
    )
    assert.equal(fs.existsSync(outDir), false, `${item.name} 失败后应回滚输出目录`)
  }
})
