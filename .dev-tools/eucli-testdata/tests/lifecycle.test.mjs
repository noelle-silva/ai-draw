import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { readManifest } from '../engine/manifest.mjs'
import {
  META_FILE,
  MIGRATIONS_FILE,
  PROMPT_LIBRARY_FILE,
  REF_LIBRARY_INDEX_FILE,
  SETTINGS_FILE,
  TASK_HISTORY_FILE,
  PLACEHOLDER_PROVIDER_URL,
  readJsonFile,
} from '../engine/domain.mjs'
import { generate } from '../engine/runner.mjs'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

const BATCH_ONE_BASE_TIME_MS = Date.UTC(2026, 0, 1) + 86400000
const BASE_FILE_NAMES = [
  META_FILE,
  MIGRATIONS_FILE,
  SETTINGS_FILE,
  PROMPT_LIBRARY_FILE,
  TASK_HISTORY_FILE,
  REF_LIBRARY_INDEX_FILE,
]

test('fresh → append → reset → clean 全生命周期', (t) => {
  const workspace = createTempDir(t, 'lifecycle')
  const outDir = path.join(workspace, 'out')

  // fresh：在不存在目录中铺设必备基底。
  const fresh = generate({ outDir })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.mode, 'fresh')
  assert.equal(fresh.batchIndex, 1)
  assert.equal(fresh.batchPrefix, 'b001')
  assert.equal(fresh.preset, 'fresh-empty')
  assert.deepEqual(fresh.topics, ['base'])
  assert.equal(fresh.reused, false)
  assert.deepEqual(fresh.counts, {
    base: {
      meta: 1,
      migrations: 1,
      settings: 1,
      promptLibrary: 1,
      taskHistory: 1,
      refLibraryIndex: 1,
    },
  })

  assert.deepEqual(readJson(path.join(outDir, META_FILE)), {
    schemaVersion: fresh.dataSchemaVersion,
    dataVersion: fresh.dataVersion,
    createdAt: BATCH_ONE_BASE_TIME_MS,
    updatedAt: BATCH_ONE_BASE_TIME_MS,
  })
  assert.deepEqual(readJson(path.join(outDir, MIGRATIONS_FILE)), {
    schemaVersion: fresh.dataSchemaVersion,
    updatedAt: BATCH_ONE_BASE_TIME_MS,
    applied: [],
  })

  const settings = readJsonFile(path.join(outDir, SETTINGS_FILE), '设置分片')
  assert.equal(settings.version, fresh.settingsVersion)
  assert.equal(settings.autoSave, true)
  assert.equal(settings.shrinkRefImages, true)
  assert.equal(settings.debugMode, false)
  assert.equal(settings.uiMode, 'normal')
  assert.equal(settings.promptHistoryLimit, 50)
  assert.equal(settings.taskHistoryLimit, 100)
  assert.equal(settings.requestTimeoutSec, 300)
  assert.deepEqual(settings.promptHistory, [])
  assert.equal(settings.pendingTaskId, '')
  assert.equal(settings.providers.length, 1)
  assert.equal(settings.providers[0].id, 'prov-b001-default')
  assert.equal(settings.providers[0].baseUrl, PLACEHOLDER_PROVIDER_URL)
  assert.equal(settings.activeProviderId, settings.providers[0].id)

  const library = readJsonFile(path.join(outDir, PROMPT_LIBRARY_FILE), '提示词收藏夹')
  assert.equal(library.version, fresh.promptLibraryVersion)
  assert.equal(library.activeFolderId, 'plf-b001-default')
  assert.deepEqual(library.folders, [{ id: 'plf-b001-default', name: '默认收藏夹', prompts: [] }])
  assert.deepEqual(readJsonFile(path.join(outDir, TASK_HISTORY_FILE), '任务历史'), [])
  assert.deepEqual(readJsonFile(path.join(outDir, REF_LIBRARY_INDEX_FILE), '参考图库索引'), {
    version: fresh.refLibraryIndexVersion,
    activeView: { kind: 'all', folderId: '' },
    folders: [],
    folderIdsByPath: {},
    folderItemOrderByFolderId: {},
  })

  const freshManifest = readManifest(outDir)
  assert.equal(freshManifest.tool, 'ai-draw-testdata')
  assert.equal(freshManifest.batches.length, 1)
  assert.equal(freshManifest.batches[0].mode, 'fresh')
  assert.deepEqual(freshManifest.batches[0].topics, ['base'])

  // append：批次顺延，且绝不复写既有基底。
  const bytesBeforeAppend = new Map(
    BASE_FILE_NAMES.map((fileName) => [fileName, fs.readFileSync(path.join(outDir, fileName))]),
  )
  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.ok, true)
  assert.equal(append.mode, 'append')
  assert.equal(append.batchIndex, 2)
  assert.equal(append.batchPrefix, 'b002')
  assert.equal(append.reused, true)
  assert.deepEqual(append.counts, {
    base: {
      meta: 0,
      migrations: 0,
      settings: 0,
      promptLibrary: 0,
      taskHistory: 0,
      refLibraryIndex: 0,
    },
  })
  assert.equal(append.notes.length, 1)
  assert.match(append.notes[0], /复用已有基底文件/u)
  for (const fileName of BASE_FILE_NAMES) {
    assert.ok(
      fs.readFileSync(path.join(outDir, fileName)).equals(bytesBeforeAppend.get(fileName)),
      `append 不应改写基底文件：${fileName}`,
    )
  }

  const appendedManifest = readManifest(outDir)
  assert.equal(appendedManifest.batches.length, 2)
  assert.deepEqual(
    appendedManifest.batches.map((batch) => batch.batchIndex),
    [1, 2],
  )
  assert.deepEqual(
    appendedManifest.batches.map((batch) => batch.batchPrefix),
    ['b001', 'b002'],
  )

  // reset：清空重建，批次回到 1，基底回到全新状态。
  const reset = generate({ outDir, mode: 'reset' })
  assert.equal(reset.ok, true)
  assert.equal(reset.mode, 'reset')
  assert.equal(reset.batchIndex, 1)
  assert.equal(reset.batchPrefix, 'b001')
  const resetManifest = readManifest(outDir)
  assert.equal(resetManifest.batches.length, 1)
  assert.equal(resetManifest.batches[0].mode, 'reset')

  // clean：仅凭本工具合法清单递归删除。
  const cleaned = clean({ outDir, root: REPO_ROOT })
  assert.deepEqual(cleaned, {
    ok: true,
    outDir: path.resolve(outDir),
    tool: 'ai-draw-testdata',
    batches: 1,
  })
  assert.equal(fs.existsSync(outDir), false)
})

test('fresh 接受已存在的空目录', (t) => {
  const workspace = createTempDir(t, 'empty-fresh')
  const outDir = path.join(workspace, 'empty')
  fs.mkdirSync(outDir)
  const result = generate({ outDir })
  assert.equal(result.batchIndex, 1)
  assert.equal(fs.existsSync(path.join(outDir, '.testdata-manifest.json')), true)
})
