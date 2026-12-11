import test from 'node:test'
import assert from 'node:assert/strict'
import {
  INJECTED_DEBUG_MODE,
  INJECTED_FOLDER_NAME,
  INJECTED_PROMPT,
  INJECTED_PROMPT_HISTORY_LIMIT,
  PLACEHOLDER_KEY,
  PLACEHOLDER_URL,
  PROTOCOL_VERSION,
  assertHelloPayload,
  assertLeaseAbsentPayload,
  assertPngDataUrl,
  assertPromptLibraryPayload,
  assertProtectReportPayload,
  assertReferenceIndexPayload,
  assertShowcaseSettingsPayload,
  assertTaskHistoryPayload,
  isPngBuffer,
  parseJsonOutput,
} from './run.mjs'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function validSettings() {
  return {
    providers: [
      {
        id: 'prov-b001-showcase-image',
        name: '演示绘图供应商（占位）',
        protocol: 'images',
        baseUrl: PLACEHOLDER_URL,
        apiKey: PLACEHOLDER_KEY,
      },
      {
        id: 'prov-b001-showcase-chat',
        name: '演示对话供应商（占位）',
        protocol: 'chat',
        baseUrl: 'http://127.0.0.1:19002/v1',
        apiKey: PLACEHOLDER_KEY,
      },
      {
        id: 'prov-b001-default',
        name: '默认供应商',
        protocol: 'images',
        baseUrl: PLACEHOLDER_URL,
        apiKey: '',
      },
    ],
    debugMode: INJECTED_DEBUG_MODE,
    promptHistoryLimit: INJECTED_PROMPT_HISTORY_LIMIT,
    promptHistory: ['[人像] 黄昏窗边的半身肖像（b001 样本 001）'],
  }
}

function validLibrary() {
  const folders = [
    { id: 'plf-b001-showcase-portrait', name: '演示-人像标签', prompts: [{ id: 'p1', text: 'a' }] },
    { id: 'plf-b001-showcase-scene', name: '演示-场景标签', prompts: [{ id: 'p2', text: 'b' }] },
    { id: 'plf-b001-showcase-product', name: '演示-商品标签', prompts: [{ id: 'p3', text: 'c' }] },
    {
      id: 'plf-b002-custom-001',
      name: INJECTED_FOLDER_NAME,
      prompts: [{ id: 'plp-b002-custom-001', text: INJECTED_PROMPT }],
    },
  ]
  return { version: 1, activeFolderId: folders[0].id, folders }
}

function validTaskHistory() {
  return Array.from({ length: 8 }, (_, index) => ({
    id: `task-b001-showcase-${String(index + 1).padStart(3, '0')}`,
    taskId: `gen-b001-showcase-${String(index + 1).padStart(3, '0')}`,
    mode: 'normal',
    requestAt: 1767225600000 - index * 3600000,
    updatedAt: 1767225600000 - index * 3600000 + 120000,
    providerId: 'prov-b001-showcase-image',
    providerName: '演示绘图供应商（占位）',
    model: 'demo-image-1',
    prompt: 'prompt',
    status: 'succeeded',
    success: true,
    failureReason: '',
  }))
}

function validReferenceIndex(paths) {
  return {
    version: 1,
    activeView: { kind: 'folder', folderId: 'rlf-b001-showcase-portrait' },
    folders: [
      { id: 'rlf-b001-showcase-portrait', name: '演示-人像参考', parentId: null, at: 1 },
      { id: 'rlf-b001-showcase-scene', name: '演示-场景参考', parentId: null, at: 1 },
      { id: 'rlf-b001-showcase-prop', name: '演示-道具参考', parentId: 'rlf-b001-showcase-scene', at: 1 },
    ],
    folderIdsByPath: {
      [paths[0]]: ['rlf-b001-showcase-portrait'],
      [paths[1]]: ['rlf-b001-showcase-scene'],
      [paths[2]]: ['rlf-b001-showcase-prop'],
    },
    folderItemOrderByFolderId: {
      'rlf-b001-showcase-portrait': [paths[0]],
    },
  }
}

test('parseJsonOutput 解析单行与多行 JSON，空输出与坏 JSON 显式报错', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true}\n', '单行输出'), { ok: true })
  assert.deepEqual(parseJsonOutput('{\n  "ok": true\n}\n', '多行输出'), { ok: true })

  assert.throws(() => parseJsonOutput('', '空输出'), /为空/u)
  assert.throws(() => parseJsonOutput('not-json', '坏输出'), /不是合法 JSON/u)
})

test('assertHelloPayload 校验协议版本与应用标识', () => {
  assert.deepEqual(
    assertHelloPayload({ serverProtocolVersion: PROTOCOL_VERSION, appId: 'ai-draw' }),
    { serverProtocolVersion: PROTOCOL_VERSION, appId: 'ai-draw' },
  )
  assert.throws(() => assertHelloPayload({ serverProtocolVersion: 2, appId: 'ai-draw' }), /serverProtocolVersion/u)
  assert.throws(() => assertHelloPayload({ serverProtocolVersion: 1, appId: 'other' }), /appId/u)
  assert.throws(() => assertHelloPayload(null), /不是对象/u)
})

test('assertShowcaseSettingsPayload 校验占位凭据与注入设置', () => {
  const summary = assertShowcaseSettingsPayload(validSettings())
  assert.equal(summary.imageProviderId, 'prov-b001-showcase-image')
  assert.equal(summary.debugMode, true)
  assert.equal(summary.promptHistoryLimit, 77)

  assert.throws(
    () => assertShowcaseSettingsPayload({ ...validSettings(), providers: [] }),
    /providers 至少/u,
  )
  assert.throws(
    () => assertShowcaseSettingsPayload({ ...validSettings(), debugMode: false }),
    /debugMode 应为 true/u,
  )
  assert.throws(
    () => assertShowcaseSettingsPayload({ ...validSettings(), promptHistory: [] }),
    /promptHistory 未包含/u,
  )
})

test('assertPromptLibraryPayload 校验演示收藏夹与定向注入条目', () => {
  const summary = assertPromptLibraryPayload(validLibrary())
  assert.equal(summary.folderCount, 4)
  assert.equal(summary.showcaseFolderCount, 3)
  assert.equal(summary.injectedFolderId, 'plf-b002-custom-001')

  const missingInjected = validLibrary()
  missingInjected.folders = missingInjected.folders.slice(0, 3)
  assert.throws(
    () => assertPromptLibraryPayload(missingInjected, { minFolders: 3 }),
    /缺少定向注入收藏夹/u,
  )
})

test('assertTaskHistoryPayload 校验字段形状、数量与 showcase 标识', () => {
  const summary = assertTaskHistoryPayload(validTaskHistory())
  assert.equal(summary.count, 8)
  assert.equal(summary.showcaseCount, 8)
  assert.equal(summary.succeeded, 8)

  const invalid = validTaskHistory()
  invalid[0].status = 'mystery'
  assert.throws(() => assertTaskHistoryPayload(invalid), /status 非法/u)
  assert.throws(() => assertTaskHistoryPayload([], { minCount: 1 }), /至少 1 条/u)
})

test('assertReferenceIndexPayload 要求索引路径都来自真实参考图列表', () => {
  const paths = ['td-b001-ref-portrait.png', 'td-b001-ref-scene.png', 'td-b001-ref-prop.png']
  const summary = assertReferenceIndexPayload(validReferenceIndex(paths), paths)
  assert.equal(summary.folderCount, 3)
  assert.equal(summary.mappedPathCount, 3)

  const drifted = validReferenceIndex(paths)
  drifted.folderIdsByPath['outside.png'] = ['rlf-b001-showcase-portrait']
  assert.throws(() => assertReferenceIndexPayload(drifted, paths), /索引路径不在 referenceImages.list 中/u)
})

test('PNG 魔数校验覆盖 data URL 与裸缓冲', () => {
  const raw = Buffer.concat([PNG_SIGNATURE, Buffer.from([0x00, 0x01])])
  assert.equal(isPngBuffer(raw), true)
  assert.equal(isPngBuffer(Buffer.from('not-a-png')), false)

  const summary = assertPngDataUrl(`data:image/png;base64,${raw.toString('base64')}`, '样本图')
  assert.equal(summary.bytes, raw.length)
  assert.throws(() => assertPngDataUrl('data:image/jpeg;base64,AAAA', '样本图'), /不是 PNG data URL/u)
  assert.throws(
    () => assertPngDataUrl(`data:image/png;base64,${Buffer.from('not-a-png').toString('base64')}`, '样本图'),
    /PNG 魔数/u,
  )
})

test('assertProtectReportPayload 与 assertLeaseAbsentPayload 校验收尾事实', () => {
  assert.deepEqual(
    assertProtectReportPayload({
      ok: true,
      data: { protectReport: { clean: true, git: { changed: false }, directories: [{}, {}] } },
    }),
    { clean: true, gitChanged: false, directoryCount: 2 },
  )
  assert.throws(
    () => assertProtectReportPayload({ data: { protectReport: { clean: false } } }),
    /protectReport.clean 不为 true/u,
  )
  assert.throws(() => assertProtectReportPayload({ data: {} }), /缺少 protectReport/u)

  assert.deepEqual(
    assertLeaseAbsentPayload([{ leaseId: 'other', name: 'other' }], { leaseId: 'id-1', leaseName: 'name-1' }),
    { activeLeases: 1 },
  )
  assert.throws(
    () => assertLeaseAbsentPayload([{ leaseId: 'id-1', name: 'name-1' }], { leaseId: 'id-1', leaseName: 'name-1' }),
    /仍残留在活跃列表中/u,
  )
})
