import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import '../topics/corrupt-and-legacy.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { MANIFEST_FILE } from '../engine/manifest.mjs'
import { createRegistry, defaultRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { corruptAndLegacyTopic } from '../topics/corrupt-and-legacy.mjs'
import { REPO_ROOT, assertSameTree, createTempDir, readJson } from './test-helpers.mjs'

const TOPIC_NAME = 'corrupt-and-legacy'
const FROZEN_TIMESTAMP_MS = Date.UTC(2024, 0, 1)
const VARIANT_NAMES = Object.freeze([
  'future-version',
  'corrupt-prompt-library',
  'corrupt-migrations',
])
const ALL_VARIANTS = Object.freeze([...VARIANT_NAMES, 'all-variants'])
const VARIANT_FILE_NAMES = Object.freeze([
  '_meta.json',
  '_migrations.json',
  'settings.json',
  'promptLibrary.json',
  'taskHistory.json',
  'refLibraryIndex.json',
])

const INPUT_CASES = Object.freeze([
  { id: 'default', spec: null, variants: VARIANT_NAMES },
  { id: 'future-version', spec: '{"variant":"future-version"}', variants: ['future-version'] },
  {
    id: 'corrupt-prompt-library',
    spec: '{"variant":"corrupt-prompt-library"}',
    variants: ['corrupt-prompt-library'],
  },
  { id: 'corrupt-migrations', spec: '{"variant":"corrupt-migrations"}', variants: ['corrupt-migrations'] },
  { id: 'all-variants', spec: '{"variant":"all-variants"}', variants: VARIANT_NAMES },
  { id: 'empty-variant', spec: '{"variant":""}', variants: VARIANT_NAMES },
])

function createCorruptLegacyRegistry() {
  const registry = createRegistry()
  registerBaseTopic(registry)
  registry.registerTopic(corruptAndLegacyTopic)
  return registry
}

function readVariantFile(outDir, variant, fileName) {
  return fs.readFileSync(path.join(outDir, variant, fileName), 'utf8')
}

// 逐一核验冻结变体的内容特征：合法文件可解析，损坏文件必然解析失败。
function verifyFrozenVariant(outDir, variant, dataVersion) {
  const meta = JSON.parse(readVariantFile(outDir, variant, '_meta.json'))
  assert.equal(meta.createdAt, FROZEN_TIMESTAMP_MS)
  assert.equal(meta.updatedAt, FROZEN_TIMESTAMP_MS)
  const migrationsText = readVariantFile(outDir, variant, '_migrations.json')
  const promptLibraryText = readVariantFile(outDir, variant, 'promptLibrary.json')

  if (variant === 'future-version') {
    assert.equal(meta.dataVersion, 999)
    const migrations = JSON.parse(migrationsText)
    assert.ok(Array.isArray(migrations.applied))
    assert.ok(JSON.parse(promptLibraryText).folders.length >= 1)
    return
  }

  assert.equal(meta.dataVersion, dataVersion)
  assert.deepEqual(JSON.parse(readVariantFile(outDir, variant, 'settings.json')).providers.length, 1)
  assert.deepEqual(JSON.parse(readVariantFile(outDir, variant, 'taskHistory.json')), [])
  assert.ok(JSON.parse(readVariantFile(outDir, variant, 'refLibraryIndex.json')).folders)

  if (variant === 'corrupt-prompt-library') {
    const migrations = JSON.parse(migrationsText)
    assert.ok(Array.isArray(migrations.applied))
    assert.throws(() => JSON.parse(promptLibraryText), SyntaxError)
    assert.match(promptLibraryText, /"prompts"/u)
    assert.equal(promptLibraryText.trimEnd().endsWith(']'), false)
    return
  }

  if (variant === 'corrupt-migrations') {
    assert.throws(() => JSON.parse(migrationsText), SyntaxError)
    assert.match(migrationsText, /"applied"/u)
    assert.equal(migrationsText.trimEnd().endsWith(']'), false)
    assert.ok(JSON.parse(promptLibraryText).folders.length >= 1)
    return
  }

  assert.fail(`未知变体：${variant}`)
}

test('主题声明为 legacy 独立原始主题并自动注册进默认注册表', () => {
  assert.equal(corruptAndLegacyTopic.name, TOPIC_NAME)
  assert.equal(corruptAndLegacyTopic.category, 'legacy')
  assert.equal(corruptAndLegacyTopic.standaloneRaw, true)
  assert.equal(typeof corruptAndLegacyTopic.generate, 'function')

  const registered = defaultRegistry.listTopics().find((topic) => topic.name === TOPIC_NAME)
  assert.ok(registered)
  assert.equal(registered.category, 'legacy')
  assert.equal(registered.standaloneRaw, true)
})

test('与常规主题混跑及 --append 均被引擎明确拒绝', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-reject')
  const registry = createCorruptLegacyRegistry()

  const mixedDir = path.join(workspace, 'mixed')
  assert.throws(
    () => generate({ outDir: mixedDir, topics: [TOPIC_NAME, 'base'] }, registry),
    /禁止与常规主题/u,
  )
  assert.equal(fs.existsSync(mixedDir), false)

  const appendDir = path.join(workspace, 'append')
  assert.throws(
    () => generate({ outDir: appendDir, mode: 'append', topics: [TOPIC_NAME] }, registry),
    /不支持 --append/u,
  )
  assert.equal(fs.existsSync(appendDir), false)
})

test('全部输入形式的落盘路径、冻结内容与两次运行逐字节一致', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-inputs')
  const registry = createCorruptLegacyRegistry()

  for (const inputCase of INPUT_CASES) {
    const firstDir = path.join(workspace, `${inputCase.id}-first`)
    const secondDir = path.join(workspace, `${inputCase.id}-second`)
    const request = { topics: [TOPIC_NAME], outDir: firstDir }
    if (inputCase.spec !== null) request.customSpecRaw = inputCase.spec

    const first = generate(request, registry)
    const second = generate({ ...request, outDir: secondDir }, registry)

    assert.deepEqual(first.topics, [TOPIC_NAME])
    assert.deepEqual(first.counts[TOPIC_NAME], {
      variants: inputCase.variants.length,
      files: inputCase.variants.length * VARIANT_FILE_NAMES.length,
    })
    assert.deepEqual(second.counts, first.counts)
    assertSameTree(firstDir, secondDir)

    assert.deepEqual(fs.readdirSync(firstDir).sort(), [MANIFEST_FILE, ...inputCase.variants].sort())
    for (const variant of inputCase.variants) {
      assert.deepEqual(
        fs.readdirSync(path.join(firstDir, variant)).sort(),
        [...VARIANT_FILE_NAMES].sort(),
      )
      verifyFrozenVariant(firstDir, variant, first.dataVersion)
    }
  }
})

test('未知变体、坏 JSON 与非对象规格均显式报错并列出全部合法变体', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-errors')
  const registry = createCorruptLegacyRegistry()
  const cases = [
    { id: 'unknown', raw: '{"variant":"mystery"}', pattern: /未知变体/u },
    { id: 'bad-json', raw: '{"variant":', pattern: /不是合法 JSON/u },
    { id: 'non-object', raw: '["future-version"]', pattern: /JSON 对象/u },
    { id: 'non-string', raw: '{"variant":42}', pattern: /必须是字符串/u },
    { id: 'unknown-field', raw: '{"variant":"future-version","extra":1}', pattern: /未知字段/u },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.id)
    let captured = null
    assert.throws(
      () => generate({ topics: [TOPIC_NAME], outDir, customSpecRaw: item.raw }, registry),
      (error) => {
        captured = error
        assert.match(error.message, item.pattern)
        for (const variantName of ALL_VARIANTS) {
          assert.ok(error.message.includes(variantName), `错误消息应列出合法变体：${variantName}`)
        }
        return true
      },
    )
    assert.ok(captured)
    assert.equal(fs.existsSync(outDir), false)
  }
})

test('clean 依据清单彻底回收含全部变体子目录的输出目录', (t) => {
  const workspace = createTempDir(t, 'corrupt-legacy-clean')
  const registry = createCorruptLegacyRegistry()
  const outDir = path.join(workspace, 'out')
  generate({ topics: [TOPIC_NAME], outDir }, registry)

  for (const variant of VARIANT_NAMES) {
    assert.ok(fs.existsSync(path.join(outDir, variant)))
  }
  assert.ok(fs.existsSync(path.join(outDir, MANIFEST_FILE)))
  assert.deepEqual(readJson(path.join(outDir, MANIFEST_FILE)).batches[0].topics, [TOPIC_NAME])

  const result = clean({ outDir, root: REPO_ROOT })
  assert.equal(result.ok, true)
  assert.equal(result.batches, 1)
  assert.equal(fs.existsSync(outDir), false)
})
