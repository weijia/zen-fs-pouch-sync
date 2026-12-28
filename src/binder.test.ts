import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPouchSync } from './binder'
import type { DataGroupLike, EngineFactory, PouchLike } from './types'

/** 极简内存 PouchDB：够 binder 用到的那几个方法。 */
class FakeDb implements PouchLike {
  docs = new Map<string, Record<string, unknown>>()
  seq = 0
  handlers: Array<(change: { id: string; seq: number; deleted?: boolean }) => void> = []

  async allDocs(opts: Record<string, unknown> = {}) {
    const includeDocs = opts.include_docs === true
    const rows = [...this.docs.entries()].map(([id, doc]) => ({
      id,
      key: id,
      value: { rev: doc._rev },
      ...(includeDocs ? { doc } : {}),
    }))
    return { total_rows: rows.length, rows }
  }

  async get(id: string) {
    const doc = this.docs.get(id)
    if (!doc) throw new Error(`missing: ${id}`)
    return doc
  }

  async put(doc: Record<string, unknown>) {
    const id = String(doc._id)
    const rev = `${this.seq + 1}-x`
    this.docs.set(id, { ...doc, _id: id, _rev: rev })
    this.seq += 1
    this.emit(id)
    return { ok: true, id, rev }
  }

  async bulkDocs(docs: Record<string, unknown>[]) {
    const out: unknown[] = []
    for (const doc of docs) out.push(await this.put(doc))
    return out
  }

  changes() {
    return {
      on: (event: string, handler: (change: { id: string; seq: number }) => void) => {
        if (event === 'change') this.handlers.push(handler)
        return this
      },
      cancel: () => {
        this.handlers = []
      },
    }
  }

  async info() {
    return { update_seq: this.seq }
  }

  emit(id: string) {
    const change = { id, seq: this.seq }
    for (const handler of this.handlers) handler(change)
  }
}

function fakeFs() {
  const files = new Map<string, string>()
  return {
    files,
    promises: {
      async readFile(path: string) {
        const v = files.get(path)
        if (v === undefined) throw new Error(`ENOENT: ${path}`)
        return v
      },
      async writeFile(path: string, data: string) {
        files.set(path, String(data))
      },
      async readdir() {
        return []
      },
      async stat() {
        return { mode: 0o100000, size: 0, mtimeMs: Date.now() }
      },
      async mkdir() {
        return undefined
      },
      async unlink(path: string) {
        files.delete(path)
      },
      async rename(a: string, b: string) {
        const v = files.get(a)
        if (v !== undefined) {
          files.delete(a)
          files.set(b, v)
        }
      },
      async exists(path: string) {
        return files.has(path)
      },
    },
  }
}

interface Ctx {
  db: FakeDb
  group: DataGroupLike
  calls: string[]
  engine: EngineFactory
}

function makeCtx(): Ctx {
  const db = new FakeDb()
  const calls: string[] = []
  const fs = fakeFs()
  const group: DataGroupLike = {
    groupId: 'g-test',
    fs: { promises: fs.promises as never },
    flush: async () => {
      calls.push('flush')
    },
    onSyncEvent: () => () => undefined,
  }
  const engine: EngineFactory = () => ({
    async initialize() {
      calls.push('initialize')
    },
    async sync() {
      calls.push('sync')
      return { filesCreated: 0, filesUpdated: 0, filesDeleted: 0, conflicts: [] }
    },
  })
  return { db, group, calls, engine }
}

describe('createPouchSync', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('attach 立即返回，flush → initialize → sync 在后台跑完并进入 ready', async () => {
    const { db, group, calls, engine } = makeCtx()
    const handle = createPouchSync({ db, engine, basePath: '/bookkeeping', label: 'bk' })

    const attaching = handle.attach(group)
    await expect(attaching).resolves.toBeUndefined() // 不等首轮
    expect(['preparing', 'syncing']).toContain(handle.status.phase)

    await handle.whenReady()
    expect(calls).toEqual(['flush', 'initialize', 'sync'])
    expect(handle.status.phase).toBe('ready')
    expect(handle.status.syncing).toBe(false)
    expect(handle.status.lastSyncAt).not.toBeNull()
    expect(handle.status.groupId).toBe('g-test')
    handle.destroy()
  })

  it('写入触发 debounce 同步，并按 update_seq 水位过滤自己拉回的 change', async () => {
    const { db, group, calls, engine } = makeCtx()
    const synced: number[] = []
    const handle = createPouchSync({
      db,
      engine,
      basePath: '/bookkeeping',
      debounceMs: 1500,
      pullIntervalMs: 0,
      idPrefix: 'bk:',
      onSynced: (s) => synced.push(s.at),
    })
    await handle.attach(group)
    await handle.whenReady()
    const baseline = calls.length
    synced.length = 0 // 忽略 attach 首轮

    await db.put({ _id: 'bk:tx:1', amount: 10 })
    // 非本前缀的写入不触发
    await db.put({ _id: 'other:1' })
    await vi.advanceTimersByTimeAsync(1600)
    expect(calls.length).toBeGreaterThan(baseline)
    expect(synced.length).toBe(1)

    // 水位已抬到当前 seq，重放同一 seq 不触发新一轮
    const before = calls.length
    for (const handler of db.handlers) handler({ id: 'bk:tx:1', seq: 2 })
    await vi.advanceTimersByTimeAsync(1600)
    expect(calls.length).toBe(before)

    handle.destroy()
  })

  it('同步进行中再次触发会被合并成一轮，不会并发跑两个引擎', async () => {
    const db = new FakeDb()
    const calls: string[] = []
    let release: (() => void) | null = null
    const engine: EngineFactory = () => ({
      async initialize() {
        calls.push('initialize')
      },
      async sync() {
        calls.push('sync:start')
        await new Promise<void>((resolve) => {
          release = resolve
        })
        calls.push('sync:end')
        return {}
      },
    })
    const group: DataGroupLike = {
      groupId: 'g',
      fs: { promises: fakeFs().promises as never },
      flush: async () => undefined,
    }
    const handle = createPouchSync({ db, engine, basePath: '/bk', debounceMs: 10 })
    void handle.attach(group)
    await vi.advanceTimersByTimeAsync(0)

    const first = handle.syncNow()
    await vi.advanceTimersByTimeAsync(0)
    expect(await handle.syncNow()).toBe(false) // 重入被挡

    release?.()
    await first
    await handle.whenReady()
    expect(calls.filter((c) => c === 'sync:start').length).toBe(1)
    handle.destroy()
  })

  it('destroy 后不再响应写入', async () => {
    const { db, group, calls, engine } = makeCtx()
    const handle = createPouchSync({ db, engine, basePath: '/bk', debounceMs: 10 })
    await handle.attach(group)
    await handle.whenReady()
    const before = calls.length
    handle.destroy()
    await db.put({ _id: 'bk:tx:9' })
    await vi.advanceTimersByTimeAsync(100)
    expect(calls.length).toBe(before)
  })

  it('未挂组时 syncNow 报「数据同步组未连接」而不是抛错', async () => {
    const { db, engine } = makeCtx()
    const handle = createPouchSync({ db, engine, basePath: '/bk' })
    await expect(handle.syncNow()).resolves.toBe(false)
    expect(handle.status.phase).toBe('error')
    expect(handle.status.lastError).toContain('未连接')
    handle.destroy()
  })
})
