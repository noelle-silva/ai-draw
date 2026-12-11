import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  MAX_PROMPT_HISTORY_LIMIT,
  MIN_REQUEST_TIMEOUT_SEC,
  DEFAULT_REQUEST_TIMEOUT_SEC,
  normalizePromptHistory,
  normalizePromptHistoryLimit,
  normalizeRequestTimeoutSec,
} from './schema'
import {
  DEFAULT_TASK_HISTORY_LIMIT,
  MAX_TASK_HISTORY_LIMIT,
  normalizeTaskHistory,
  normalizeTaskHistoryLimit,
  normalizeTaskHistoryStatus,
  taskHistorySuccessFromStatus,
  type AiDrawTaskHistoryStatus,
} from './taskHistory'
import {
  extractImageFromText,
  parseErrorBody,
  parseImageDataUrlFromHttpBodyText,
  stripCodeFences,
} from './httpParse'
import { formatBytes, isHttpBaseUrl, normalizeBatchCount, trimSlash } from './utils'
import { formatAiDrawError } from './errorFormat'
import { LruCache } from './lru'

// 域不变量属性测试：固定种子 + 固定轮次，可用 PROPERTY_SEED 覆盖种子复现。
// 全程不读取时钟或 Math.random，失败时 fast-check 会给出最小反例与种子。
const DEFAULT_SEED = 20261210
const NUM_RUNS = 100

function resolveSeed(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_SEED
  const text = raw.trim()
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`PROPERTY_SEED 必须是安全整数，实际为：${JSON.stringify(raw)}`)
  }
  const parsed = Number(text)
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`PROPERTY_SEED 超出安全整数范围：${JSON.stringify(raw)}`)
  }
  return parsed
}

const SEED = resolveSeed(process.env.PROPERTY_SEED)
const RUN = { seed: SEED, numRuns: NUM_RUNS } as const

// 归一化函数会执行 Number()/String() 强制转换；fast-check 的 anything() 可能生成
// 自带不可调用 toString/valueOf 的对象，这类值在真实 JSON 数据中不存在，先按
// “可安全强制转换”筛选，避免把不可转换对象误判成归一化缺陷。
const coercible = fc.anything().filter((value) => {
  try {
    Number(value)
    String(value)
    return true
  } catch {
    return false
  }
})

const weirdScalar = fc.oneof(
  fc.constant(undefined),
  fc.constant(null),
  fc.boolean(),
  fc.double(),
  fc.string(),
  coercible,
)

const TASK_HISTORY_STATUSES: ReadonlySet<AiDrawTaskHistoryStatus> = new Set([
  'pending',
  'succeeded',
  'failed',
  'canceled',
  'canceling',
])

describe('属性·设置项归一化', () => {
  it('提示词历史上限对任意异常输入都归入合法范围且幂等', () => {
    fc.assert(
      fc.property(weirdScalar, (raw) => {
        const limit = normalizePromptHistoryLimit(raw)
        expect(Number.isInteger(limit)).toBe(true)
        expect(limit).toBeGreaterThanOrEqual(1)
        expect(limit).toBeLessThanOrEqual(MAX_PROMPT_HISTORY_LIMIT)
        expect(normalizePromptHistoryLimit(limit)).toBe(limit)
      }),
      RUN,
    )
  })

  it('提示词历史上限对任意整数保持幂等', () => {
    fc.assert(
      fc.property(fc.integer(), (raw) => {
        const limit = normalizePromptHistoryLimit(raw)
        expect(normalizePromptHistoryLimit(limit)).toBe(limit)
      }),
      RUN,
    )
  })

  it('请求超时秒数对任意异常输入都归入不小于下限的范围且幂等', () => {
    fc.assert(
      fc.property(weirdScalar, (raw) => {
        const timeout = normalizeRequestTimeoutSec(raw)
        expect(Number.isInteger(timeout)).toBe(true)
        expect(timeout).toBeGreaterThanOrEqual(MIN_REQUEST_TIMEOUT_SEC)
        expect(normalizeRequestTimeoutSec(timeout)).toBe(timeout)
      }),
      RUN,
    )
  })

  it('请求超时秒数对非有限数字回落到默认值', () => {
    fc.assert(
      fc.property(fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY), (raw) => {
        expect(normalizeRequestTimeoutSec(raw)).toBe(DEFAULT_REQUEST_TIMEOUT_SEC)
      }),
      RUN,
    )
  })

  it('提示词历史归一化后长度受上限约束、条目为去重非空文本且幂等', () => {
    fc.assert(
      fc.property(
        fc.array(weirdScalar, { maxLength: 40 }),
        weirdScalar,
        (rawList, rawLimit) => {
          const limit = normalizePromptHistoryLimit(rawLimit)
          const once = normalizePromptHistory(rawList, rawLimit)

          expect(once.length).toBeLessThanOrEqual(limit)
          for (const item of once) {
            expect(typeof item).toBe('string')
            expect(item.length).toBeGreaterThan(0)
            expect(item).toBe(item.trim())
          }
          expect(new Set(once).size).toBe(once.length)
          expect(normalizePromptHistory(once, rawLimit)).toEqual(once)
        },
      ),
      RUN,
    )
  })
})

describe('属性·任务历史归一化', () => {
  it('任务状态归约始终落在固定状态集合内且幂等', () => {
    fc.assert(
      fc.property(weirdScalar, (raw) => {
        const status = normalizeTaskHistoryStatus(raw)
        expect(TASK_HISTORY_STATUSES.has(status)).toBe(true)
        expect(normalizeTaskHistoryStatus(status)).toBe(status)
      }),
      RUN,
    )
  })

  it('任务状态与成功标记映射一致', () => {
    fc.assert(
      fc.property(weirdScalar, (raw) => {
        const status = normalizeTaskHistoryStatus(raw)
        const success = taskHistorySuccessFromStatus(raw)
        const expected = status === 'succeeded' ? true : status === 'failed' ? false : null
        expect(success).toBe(expected)
      }),
      RUN,
    )
  })

  it('任务历史上限对任意异常输入都归入合法范围且幂等', () => {
    fc.assert(
      fc.property(weirdScalar, (raw) => {
        const limit = normalizeTaskHistoryLimit(raw)
        expect(Number.isInteger(limit)).toBe(true)
        expect(limit).toBeGreaterThanOrEqual(1)
        expect(limit).toBeLessThanOrEqual(MAX_TASK_HISTORY_LIMIT)
        expect(normalizeTaskHistoryLimit(limit)).toBe(limit)
      }),
      RUN,
    )
  })

  it('任务历史数组归一化：截断、排序、条目结构与幂等', () => {
    const taskItemRaw = fc.oneof(
      fc.constant(null),
      fc.constant(undefined),
      fc.integer(),
      fc.string(),
      fc.record(
        {
          id: weirdScalar,
          taskId: weirdScalar,
          mode: weirdScalar,
          requestAt: weirdScalar,
          updatedAt: weirdScalar,
          providerId: weirdScalar,
          providerName: weirdScalar,
          model: weirdScalar,
          prompt: weirdScalar,
          status: weirdScalar,
          success: fc.oneof(fc.boolean(), fc.constant(undefined)),
          failureReason: weirdScalar,
        },
        { requiredKeys: [] },
      ),
    )

    fc.assert(
      fc.property(
        fc.array(taskItemRaw, { maxLength: 40 }),
        weirdScalar,
        (rawList, rawLimit) => {
          const limit = normalizeTaskHistoryLimit(rawLimit)
          const once = normalizeTaskHistory(rawList, rawLimit)

          expect(once.length).toBeLessThanOrEqual(limit)
          for (const item of once) {
            expect(typeof item.id).toBe('string')
            expect(TASK_HISTORY_STATUSES.has(item.status)).toBe(true)
            expect(item.success === null || typeof item.success === 'boolean').toBe(true)
            expect(Number.isFinite(item.requestAt) && item.requestAt > 0).toBe(true)
            expect(Number.isFinite(item.updatedAt) && item.updatedAt > 0).toBe(true)
          }
          for (let index = 1; index < once.length; index += 1) {
            expect(once[index - 1].requestAt).toBeGreaterThanOrEqual(once[index].requestAt)
          }
          expect(normalizeTaskHistory(once, rawLimit)).toEqual(once)
        },
      ),
      RUN,
    )
  })

  it('任务历史默认上限与默认状态对异常输入保持稳定', () => {
    fc.assert(
      fc.property(fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY), (raw) => {
        expect(normalizeTaskHistoryLimit(raw)).toBe(DEFAULT_TASK_HISTORY_LIMIT)
        expect(normalizeTaskHistoryStatus(raw)).toBe('pending')
        expect(taskHistorySuccessFromStatus(raw)).toBeNull()
      }),
      RUN,
    )
  })
})

describe('属性·HTTP 文本解析', () => {
  const arbitraryText = fc.string({ maxLength: 256 })
  const jsonText = fc.jsonValue().map((value) => JSON.stringify(value))

  it('代码围栏剥离对任意文本永不抛异常，且非围栏文本只做 trim', () => {
    fc.assert(
      fc.property(arbitraryText, (text) => {
        const stripped = stripCodeFences(text)
        expect(typeof stripped).toBe('string')
        if (!text.trim().startsWith('```')) expect(stripped).toBe(text.trim())
      }),
      RUN,
    )
  })

  it('代码围栏剥离对无围栏负载保持幂等', () => {
    const fenceFreePayload = fc.string({ maxLength: 96 }).filter((text) => !text.includes('`'))
    fc.assert(
      fc.property(fenceFreePayload, (payload) => {
        const wrapped = `\`\`\`\n${payload}\n\`\`\``
        const once = stripCodeFences(wrapped)
        expect(once).toBe(payload.trim())
        expect(stripCodeFences(once)).toBe(once)
      }),
      RUN,
    )
  })

  it('图片文本提取与 HTTP 响应体解析对任意文本和 JSON 永不抛异常，输出闭合为图片地址', () => {
    fc.assert(
      fc.property(fc.oneof(arbitraryText, jsonText), (text) => {
        const fromText = extractImageFromText(text)
        const fromBody = parseImageDataUrlFromHttpBodyText(text)
        const fromError = parseErrorBody(text)

        expect(typeof fromText).toBe('string')
        expect(typeof fromBody).toBe('string')
        expect(typeof fromError).toBe('string')
        for (const image of [fromText, fromBody]) {
          if (image) expect(/^(?:data:image\/|https?:\/\/)/.test(image)).toBe(true)
        }
      }),
      RUN,
    )
  })

  it('错误响应体解析：非 JSON 原文返回、JSON 错误消息直接提取', () => {
    fc.assert(
      fc.property(arbitraryText, fc.string(), (text, message) => {
        expect(parseErrorBody(text)).toBe(text)
        const body = JSON.stringify({ error: { message } })
        const parsed = message ? message : body
        expect(parseErrorBody(body)).toBe(parsed)
      }),
      RUN,
    )
  })
})

describe('属性·通用工具函数', () => {
  it('trimSlash 在非双斜杠结尾输入上幂等且结果末尾不含斜杠', () => {
    const noDoubleSlashTail = fc
      .oneof(fc.string({ maxLength: 128 }), fc.webUrl())
      .filter((text) => !text.trimEnd().endsWith('//'))
    fc.assert(
      fc.property(noDoubleSlashTail, (text) => {
        const once = trimSlash(text)
        expect(once.endsWith('/')).toBe(false)
        expect(trimSlash(once)).toBe(once)
      }),
      RUN,
    )
  })

  it('isHttpBaseUrl 对任意文本只返回布尔值，且真实 http(s) 地址判定为真', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 128 }), (text) => {
        expect(typeof isHttpBaseUrl(text)).toBe('boolean')
      }),
      RUN,
    )
    fc.assert(
      fc.property(fc.webUrl(), (url) => {
        expect(isHttpBaseUrl(url)).toBe(true)
      }),
      RUN,
    )
    fc.assert(
      fc.property(fc.constantFrom('', 'not a url', 'ftp://example.com', 'javascript:alert(1)'), (text) => {
        expect(isHttpBaseUrl(text)).toBe(false)
      }),
      RUN,
    )
  })

  it('批量数归一化始终落在 [1, maxBatchCount] 内且幂等', () => {
    fc.assert(
      fc.property(
        weirdScalar,
        fc.integer({ min: 1, max: 100 }),
        (raw, maxBatchCount) => {
          const count = normalizeBatchCount(raw, maxBatchCount)
          expect(Number.isInteger(count)).toBe(true)
          expect(count).toBeGreaterThanOrEqual(1)
          expect(count).toBeLessThanOrEqual(maxBatchCount)
          expect(normalizeBatchCount(count, maxBatchCount)).toBe(count)
        },
      ),
      RUN,
    )
  })

  it('字节格式化对任意数字（含极端值）都输出非空文本', () => {
    fc.assert(
      fc.property(fc.double(), (raw) => {
        const text = formatBytes(raw)
        expect(typeof text).toBe('string')
        expect(text.length).toBeGreaterThanOrEqual(2)
        expect(text.endsWith('B')).toBe(true)
      }),
      RUN,
    )
    fc.assert(
      fc.property(fc.double({ min: 0, noNaN: true, noDefaultInfinity: true }), (raw) => {
        expect(formatBytes(raw).length).toBeGreaterThanOrEqual(2)
      }),
      RUN,
    )
  })
})

describe('属性·错误格式化与 LRU 缓存', () => {
  const errorContext = fc.record(
    {
      stage: weirdScalar,
      hint: weirdScalar,
      method: weirdScalar,
      url: weirdScalar,
      timeoutMs: fc.oneof(fc.double(), fc.constant(null), fc.constant(undefined)),
      httpStatus: fc.oneof(fc.double(), fc.constant(null), fc.constant(undefined)),
      serverMessage: weirdScalar,
      taskError: weirdScalar,
      rawMessage: weirdScalar,
    },
    { requiredKeys: [] },
  )

  it('错误格式化对任意上下文永不抛错且始终给出非空标题', () => {
    fc.assert(
      fc.property(errorContext, (context) => {
        const text = formatAiDrawError(context as any)
        expect(typeof text).toBe('string')
        expect(text.startsWith('【')).toBe(true)
        expect(text.split('\n')[0].length).toBeGreaterThan(2)
      }),
      RUN,
    )
  })

  it('LRU 容量在任意操作序列下永不超限', () => {
    type Operation =
      | { kind: 'set'; key: number; value: string }
      | { kind: 'get'; key: number }
      | { kind: 'delete'; key: number }
    const operation: fc.Arbitrary<Operation> = fc.oneof(
      fc.record({ kind: fc.constant('set' as const), key: fc.integer({ min: 0, max: 12 }), value: fc.string() }),
      fc.record({ kind: fc.constant('get' as const), key: fc.integer({ min: 0, max: 12 }) }),
      fc.record({ kind: fc.constant('delete' as const), key: fc.integer({ min: 0, max: 12 }) }),
    )
    fc.assert(
      fc.property(
        fc.integer({ min: -4, max: 24 }),
        fc.array(operation, { maxLength: 200 }),
        (maxEntries, operations) => {
          const capacity = Math.max(0, Math.floor(maxEntries))
          const cache = new LruCache<number, string>({ maxEntries })
          for (const op of operations) {
            if (op.kind === 'set') cache.set(op.key, op.value)
            else if (op.kind === 'get') cache.get(op.key)
            else cache.delete(op.key)
            expect(cache.size).toBeLessThanOrEqual(capacity)
          }
        },
      ),
      RUN,
    )
  })

  it('LRU 非正容量下写入不驻留任何条目', () => {
    fc.assert(
      fc.property(
        fc.integer({ max: 0 }),
        fc.array(fc.tuple(fc.integer(), fc.string()), { maxLength: 80 }),
        (maxEntries, entries) => {
          const cache = new LruCache<number, string>({ maxEntries })
          for (const [key, value] of entries) cache.set(key, value)
          expect(cache.size).toBe(0)
        },
      ),
      RUN,
    )
  })
})
