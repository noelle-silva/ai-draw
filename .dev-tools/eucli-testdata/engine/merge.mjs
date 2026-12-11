import { isPlainObject } from './validation.mjs'

export function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue)
  if (isPlainObject(value)) {
    const cloned = {}
    for (const [key, item] of Object.entries(value)) cloned[key] = cloneJsonValue(item)
    return cloned
  }
  return value
}

// 定向注入的合并语义：对象深合并，数组与标量整体覆盖。
export function mergeReplaceArrays(base, override) {
  if (isPlainObject(base) && isPlainObject(override)) {
    const merged = cloneJsonValue(base)
    for (const [key, value] of Object.entries(override)) {
      merged[key] = key in merged ? mergeReplaceArrays(merged[key], value) : cloneJsonValue(value)
    }
    return merged
  }
  return cloneJsonValue(override)
}

export function unionStrings(base, additions) {
  const merged = [...base]
  for (const item of additions) {
    if (!merged.includes(item)) merged.push(item)
  }
  return merged
}

// 以 id 为键合并对象数组：同 id 覆盖，新 id 追加，输出顺序稳定。
export function upsertById(baseItems, additions) {
  const merged = baseItems.map(cloneJsonValue)
  const indexById = new Map(merged.map((item, index) => [item.id, index]))
  for (const item of additions) {
    const cloned = cloneJsonValue(item)
    const existed = indexById.get(cloned.id)
    if (existed === undefined) {
      indexById.set(cloned.id, merged.length)
      merged.push(cloned)
    } else {
      merged[existed] = cloned
    }
  }
  return merged
}
