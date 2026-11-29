#!/usr/bin/env node
// eucli-run 动作入口：把打包/测试调度到 eucli-cf 临时分支，主源码树与 C 盘零写入。
// 仅依赖 Node 内置模块，不写任何磁盘文件。
import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const EPHEMERAL_PACKAGE_PREFIX = '000-ephemeral/pkg-'
const WAIT_TIMEOUT_SECONDS = '300'
const WAIT_MAX_ROUNDS = 6

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, m => `^${m}`)}"`
}

// Windows 上 eucli-cf 是 .cmd shim，必须经 cmd.exe 解析，否则 spawn 报 ENOENT。
function cfSpawnSpec(args) {
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
    }
  }
  return { command: 'eucli-cf', args }
}

function runCf(args, cwd, opts = {}) {
  const spec = cfSpawnSpec(args)
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      shell: false,
      stdio: ['ignore', opts.captureStdout ? 'pipe' : 'inherit', 'inherit'],
    })
    let stdout = ''
    if (opts.captureStdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        stdout += chunk
      })
    }
    child.on('error', reject)
    child.on('exit', code => resolve({ code: code ?? 0, stdout }))
  })
}

function parseJsonOutput(args, result) {
  const text = String(result.stdout || '').trim()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  const commandLine = `eucli-cf ${args.join(' ')}`
  if (result.code !== 0) {
    const reason = String(parsed?.reason || '').trim()
    throw new Error(reason || `${commandLine} 失败（退出码 ${result.code}）: ${text || '(无输出)'}`)
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`${commandLine} 输出不是合法 JSON: ${text || '(空)'}`)
  }
  return parsed
}

async function cfJson(args, cwd) {
  return parseJsonOutput(args, await runCf(args, cwd, { captureStdout: true }))
}

async function waitJob(jobId, cwd) {
  let job = null
  for (let round = 0; round < WAIT_MAX_ROUNDS; round += 1) {
    job = await cfJson(['wait', jobId, '--timeout', WAIT_TIMEOUT_SECONDS], cwd)
    if (job.state !== 'running') break
  }
  if (job?.state !== 'succeeded') {
    const reason = String(job?.reason || '').trim()
    throw new Error(`作业 ${jobId} 未成功（state=${job?.state || 'unknown'}）${reason ? `: ${reason}` : ''}`)
  }
  return job
}

// 开临时分支并等作业落地，返回其工作树与依赖状态。
async function openBranch(branch) {
  const created = await cfJson(['branch', 'new', branch], repoRoot)
  const job = await waitJob(created.id, repoRoot)
  const worktree = String(job?.result?.worktree || '').trim()
  if (!worktree) throw new Error(`分支 ${branch} 创建结果缺少 worktree`)
  return { worktree, depsStatus: String(job?.result?.depsStatus || '').trim() }
}

async function retireBranch(branch, cwd) {
  const created = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(created.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

function parsePackageReceipt(stdout) {
  const text = String(stdout || '').trim()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`package 输出不是合法 JSON: ${text || '(空)'}`)
  }
  if (!String(parsed.zipPath || '').trim()) {
    throw new Error('package 输出缺少 zipPath')
  }
  return parsed
}

async function cmdPackage() {
  const branch = `000-ephemeral/pkg-${Date.now().toString(36)}-${process.pid}`
  let created = null
  try {
    created = await cfJson(['branch', 'new', branch], repoRoot)
    const job = await waitJob(created.id, repoRoot)
    const worktree = String(job?.result?.worktree || '').trim()
    if (!worktree) throw new Error(`分支 ${branch} 创建结果缺少 worktree`)
    if (String(job?.result?.depsStatus || '').trim() === 'failed') {
      throw new Error(`分支 ${branch} 依赖就绪失败（depsStatus=failed）`)
    }

    const result = await runCf(
      ['exec', '--branch', branch, '--', 'node', '.dev-tools/cf-adapter/index.mjs', 'package'],
      worktree,
      { captureStdout: true },
    )
    if (result.code !== 0) {
      throw new Error(`package 执行失败（退出码 ${result.code}）`)
    }
    process.stdout.write(`${JSON.stringify({ ...parsePackageReceipt(result.stdout), branch })}\n`)
  } catch (error) {
    // 开分支请求本身失败时分支并未存在，无需退役；其余失败立即退役避免泄漏。
    if (created) {
      try {
        await retireBranch(branch, repoRoot)
      } catch (retireError) {
        process.stderr.write(
          `[cf-ephemeral] 退役临时分支 ${branch} 失败: ${String(retireError?.message || retireError)}\n`,
        )
      }
    }
    throw error
  }
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(EPHEMERAL_PACKAGE_PREFIX)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    for (const entry of status.branches || []) {
      const name = String(entry?.name || '')
      if (!name.startsWith(EPHEMERAL_PACKAGE_PREFIX)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

async function cmdTest() {
  const branch = `000-ephemeral/test-${Date.now().toString(36)}-${process.pid}`
  const created = await cfJson(['branch', 'new', branch], repoRoot)
  let exitCode = 1
  try {
    const job = await waitJob(created.id, repoRoot)
    const worktree = String(job?.result?.worktree || '').trim()
    if (!worktree) throw new Error(`分支 ${branch} 创建结果缺少 worktree`)
    const result = await runCf(['exec', '--branch', branch, '--', 'npm', 'run', 'test'], worktree)
    exitCode = result.code
  } finally {
    await retireBranch(branch, repoRoot)
  }
  process.exitCode = exitCode
}

async function main() {
  const sub = String(process.argv[2] || '').trim()
  switch (sub) {
    case 'package':
      await cmdPackage()
      break
    case 'package-cleanup':
      await cmdPackageCleanup()
      break
    case 'test':
      await cmdTest()
      break
    default:
      throw new Error(`未知子命令: ${sub || '(空)'}`)
  }
}

main().catch(error => {
  process.stderr.write(`[cf-ephemeral] ${String(error?.message || error)}\n`)
  process.exitCode = 1
})
