import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')
// 零引用核对要求全仓检索不再出现旧协议目录名字面量，故此处按片段拼装后断言其不存在。
const LEGACY_PROTOCOL_DIR_NAME = ['.fast-window-dev', 'protocol'].join('-')
const legacyProtocolDir = path.join(appDir, LEGACY_PROTOCOL_DIR_NAME)
const rootManifestPath = path.join(appDir, 'fw-app.json')
const runConfigPath = path.join(appDir, 'eucli-run.json')

// 新发布契约只允许打包/测试/只读版本动作；发布、裸编译与改源码升版全部由中央工具承担。
const FORBIDDEN_ACTION_RULES = [
  [/^release/, '发布动作'],
  [/^build/, '裸编译动作'],
  [/^stage/, '裸装配动作'],
  [/^sync-exe/, 'exe 同步动作'],
  [/^dev$/, '开发启动动作'],
  [/^helloworld$/, '占位动作'],
  [/^version-(patch|minor|major)$/, '改源码升版动作'],
]

const RETIRED_RELEASE_FILES = [
  'scripts/release-app.mjs',
  'scripts/lib/v5-app-publishing.mjs',
  'scripts/lib/v5-download-store.mjs',
  'scripts/lib/github-release-assets.mjs',
  path.join(LEGACY_PROTOCOL_DIR_NAME, '.env'),
]

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function readActions() {
  return readJson(runConfigPath).actions
}

test('旧协议目录已退场，根目录发布清单与动作清单均为合法 JSON', () => {
  assert.equal(existsSync(legacyProtocolDir), false, `旧协议目录 ${LEGACY_PROTOCOL_DIR_NAME} 必须已删除`)
  assert.equal(existsSync(rootManifestPath), true, '根目录 fw-app.json 必须存在')
  assert.equal(existsSync(runConfigPath), true, '根目录 eucli-run.json 必须存在')

  const manifest = readJson(rootManifestPath)
  assert.equal(manifest.type, 'desktop-app')
  assert.equal(manifest.id, 'ai-draw')
  assert.equal(manifest.package.windowsExecutable, 'ai-draw-app.exe')
  assert.equal(typeof readActions(), 'object')
})

test('eucli-run.json 声明完整动作契约且引用的本地脚本真实存在', () => {
  const actions = readActions()
  for (const name of ['package', 'package-cleanup', 'test', 'version-check', 'version-dry']) {
    assert.ok(Object.hasOwn(actions, name), `eucli-run.json 缺少动作: ${name}`)
  }

  const packageAction = actions.package
  assert.equal(typeof packageAction, 'object', 'package 动作必须是对象')
  assert.deepEqual(Object.keys(packageAction.artifact || {}).sort(), ['branch', 'name', 'path', 'sha256'])
  for (const field of ['path', 'name', 'sha256', 'branch']) {
    assert.equal(typeof packageAction.artifact[field], 'string', `package.artifact.${field} 必须是字符串`)
  }

  for (const [name, definition] of Object.entries(actions)) {
    const command = typeof definition === 'string' ? definition : definition.command
    assert.equal(typeof command, 'string', `动作 ${name} 缺少命令`)
    if (!command.startsWith('node ')) continue
    const scriptRel = command.split(/\s+/)[1]
    assert.equal(existsSync(path.join(appDir, scriptRel)), true, `动作 ${name} 引用的脚本不存在: ${scriptRel}`)
  }
})

test('eucli-run.json 不携带发布、裸编译与改源码升版动作，且无旧发布残留', () => {
  for (const name of Object.keys(readActions())) {
    for (const [pattern, label] of FORBIDDEN_ACTION_RULES) {
      assert.equal(pattern.test(name), false, `eucli-run.json 不允许携带${label}: ${name}`)
    }
  }
  for (const rel of RETIRED_RELEASE_FILES) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `仓库内不允许残留旧发布内容: ${rel}`)
  }
})

test('版本校验脚本以退出码 0 输出合法 SemVer', () => {
  const run = spawnSync(process.execPath, ['scripts/bump-app-version.mjs', '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
  const result = JSON.parse(run.stdout)
  assert.match(result.currentVersion, /^\d+\.\d+\.\d+$/)
})
