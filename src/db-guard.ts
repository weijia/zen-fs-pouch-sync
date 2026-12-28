/**
 * 引擎读库前的守卫：修 `allDocs({include_docs:true})` 返回的文档缺 `_id` 的脏数据。
 *
 * 为什么需要：历史上某些写入路径产生过「有行、没有 `_id`」的文档，引擎把它们当新文档
 * 处理会直接抛错，整轮同步失败。守卫用 Proxy 只拦截 `allDocs`，其余方法与属性原样转发
 * （引擎还会用 `get` / `put` / `bulkDocs` / `changes`）。
 *
 * 与 onenav `remotestorage-sync.ts` 里的 `createSyncSafeDb()` 等价，抽进包里避免每个
 * 应用各抄一份。
 */
import type { PouchLike } from './types.js'

interface AllDocsResult {
  rows?: unknown[]
  [key: string]: unknown
}

export function createSyncSafeDb<T extends PouchLike>(db: T): T {
  const guardedAllDocs = async (opts: Record<string, unknown> = {}): Promise<unknown> => {
    const res = (await db.allDocs(opts)) as AllDocsResult
    if (!opts.include_docs || !Array.isArray(res?.rows)) return res

    const rows: unknown[] = []
    let repaired = 0
    for (const raw of res.rows) {
      const row = raw as { id?: string; doc?: Record<string, unknown> }
      const doc = row?.doc
      if (!doc || typeof doc._id === 'string') {
        rows.push(row)
        continue
      }
      if (typeof row.id !== 'string') continue
      // include_docs 返回的 doc 缺 _id：用 row.id 重新读取一次
      const real = (await db.get(row.id, { revs: true }).catch(() => null)) as Record<string, unknown> | null
      if (real && typeof real._id === 'string') {
        rows.push({ ...row, doc: real })
        repaired++
      } else {
        console.warn('[pouch-sync] 跳过缺少 _id 的异常文档:', row.id, Object.keys(doc))
      }
    }
    if (repaired > 0) {
      console.warn(`[pouch-sync] 修复 ${repaired} 个 allDocs 返回的异常文档（缺 _id，已用 row.id 重新读取）`)
    }
    res.rows = rows
    return res
  }

  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'allDocs') return guardedAllDocs
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  }) as T
}
