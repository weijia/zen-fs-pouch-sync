/**
 * `createPouchSync()`：把一个 PouchDB 绑到一个 zen-fs-config 数据组上，自动同步。
 *
 * 一轮同步的含义（与现有各应用手写实现一致）：
 *
 *   1. `group.flush()`        —— 数据组自己与远端后端双向同步，远端文件先落到 `group.fs`
 *   2. `engine.sync()`        —— 引擎 pull（fs → PouchDB）再 push（PouchDB → fs）
 *   3. 记录 `db.info().update_seq` 水位 —— 之后 seq ≤ 水位的 change 是本引擎拉回来的，忽略
 *
 * 触发方式（覆盖所有写入入口，不依赖调用方记得 schedule）：
 *  - PouchDB live changes（带 debounce 与水位过滤）
 *  - 数据组 `sync:end` / `conflict` 事件 → 300ms 后 pull 一轮
 *  - 定时 pull（默认 5 分钟）、`visibilitychange` 回前台、`online`
 *
 * 互斥：同源多页共享 `navigator.locks` 命名锁（`pouch-sync:<label>:<basePath>`），
 * 拿不到锁的本轮直接跳过，不排队堵页面（见 lock.ts）。
 */
import { createSyncSafeDb } from './db-guard.js'
import { adaptGroupFs } from './fs-adapter.js'
import { withExclusiveLock } from './lock.js'
import type {
  DataGroupLike,
  PouchSyncHandle,
  PouchSyncOptions,
  PouchSyncStatus,
  SyncRunSummary,
} from './types.js'

const DEFAULTS = {
  debounceMs: 1500,
  pullIntervalMs: 5 * 60 * 1000,
  maxFileSize: 500 * 1024,
  mergeThreshold: 50 * 1024,
  autoMerge: false,
} as const

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function summarize(result: unknown, at: number): SyncRunSummary {
  const r = (result ?? {}) as Record<string, unknown>
  const conflicts = Array.isArray(r.conflicts) ? r.conflicts.length : num(r.conflictCount)
  return {
    at,
    filesCreated: num(r.filesCreated),
    filesUpdated: num(r.filesUpdated),
    filesDeleted: num(r.filesDeleted),
    conflicts,
  }
}

export function createPouchSync(options: PouchSyncOptions): PouchSyncHandle {
  const {
    db,
    engine,
    basePath,
    label = basePath,
    idPrefix,
    debounceMs = DEFAULTS.debounceMs,
    pullIntervalMs = DEFAULTS.pullIntervalMs,
    maxFileSize = DEFAULTS.maxFileSize,
    mergeThreshold = DEFAULTS.mergeThreshold,
    autoMerge = DEFAULTS.autoMerge,
    conflictResolver,
    onSynced,
    onStatus,
    now = () => Date.now(),
  } = options

  const guarded = createSyncSafeDb(db)
  const lockName = `pouch-sync:${label}:${basePath}`

  let status: PouchSyncStatus = {
    phase: 'idle',
    groupId: null,
    syncing: false,
    lastSyncAt: null,
    lastError: null,
    lastResult: null,
  }

  const listeners = new Set<(s: PouchSyncStatus) => void>()
  let group: DataGroupLike | null = null
  let unsubscribeGroup: (() => void) | null = null
  let feed: { cancel?: () => void; close?: () => void } | null = null
  let syncing = false
  let syncedSeq = 0
  let pendingSeq = 0
  let dirtyDuringSync = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let pullTimer: ReturnType<typeof setTimeout> | null = null
  let intervalTimer: ReturnType<typeof setInterval> | null = null
  let booting: Promise<void> | null = null
  let destroyed = false
  let windowListeners: Array<[string, () => void]> = []

  function setStatus(patch: Partial<PouchSyncStatus>): void {
    status = { ...status, ...patch }
    for (const listener of listeners) {
      try {
        listener(status)
      } catch {
        /* 订阅方抛错不影响同步 */
      }
    }
    try {
      onStatus?.(status)
    } catch {
      /* 同上 */
    }
  }

  function clearTimers(): void {
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pullTimer) clearTimeout(pullTimer)
    if (intervalTimer) clearInterval(intervalTimer)
    debounceTimer = null
    pullTimer = null
    intervalTimer = null
  }

  function stopFeed(): void {
    if (!feed) return
    try {
      feed.cancel?.()
      feed.close?.()
    } catch {
      /* 已关闭 */
    }
    feed = null
  }

  function bindWindowListeners(): void {
    if (typeof window === 'undefined' || windowListeners.length > 0) return
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void runSync('visibility')
    }
    const onOnline = (): void => void runSync('online')
    window.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    windowListeners = [
      ['visibilitychange', onVisible],
      ['online', onOnline],
    ]
  }

  function unbindWindowListeners(): void {
    if (typeof window === 'undefined') return
    for (const [name, handler] of windowListeners) window.removeEventListener(name, handler)
    windowListeners = []
  }

  async function flushGroup(): Promise<boolean> {
    if (!group?.flush) return false
    try {
      await group.flush()
      return true
    } catch (e) {
      setStatus({ lastError: `远端同步失败：${String(e)}` })
      console.error(`[pouch-sync:${label}] 数据组 flush 失败:`, e)
      return false
    }
  }

  async function runSync(reason: string): Promise<boolean> {
    if (destroyed) return false
    if (!group) {
      setStatus({ phase: 'error', lastError: '数据同步组未连接' })
      return false
    }
    if (syncing) {
      dirtyDuringSync = true
      return false
    }

    const outcome = await withExclusiveLock(lockName, async () => {
      syncing = true
      setStatus({ phase: 'syncing', syncing: true, lastError: null })
      try {
        const fs = adaptGroupFs(group as DataGroupLike)
        const instance = await engine(guarded, fs, {
          basePath,
          maxFileSize,
          mergeThreshold,
          autoMerge,
          conflictResolver,
        })
        await instance.initialize()
        const result = await instance.sync()
        const info = typeof db.info === 'function' ? await db.info().catch(() => null) : null
        if (info && typeof info.update_seq === 'number') syncedSeq = info.update_seq
        const summary = summarize(result, now())
        setStatus({ phase: 'ready', syncing: false, lastSyncAt: summary.at, lastError: null, lastResult: summary })
        try {
          onSynced?.(summary)
        } catch {
          /* 宿主回调抛错不影响状态 */
        }
        return true
      } catch (e) {
        setStatus({ phase: 'error', syncing: false, lastError: String(e) })
        console.error(`[pouch-sync:${label}] 同步失败 (${reason}):`, e)
        return false
      } finally {
        syncing = false
      }
    })

    if (!outcome.ran) {
      // 另一个页面正在同步：不报错，等它的结果或下一次触发
      return false
    }
    if (dirtyDuringSync) {
      dirtyDuringSync = false
      scheduleSync(500)
    }
    return Boolean(outcome.value)
  }

  function scheduleSync(delay = debounceMs): void {
    if (destroyed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      const seq = pendingSeq
      pendingSeq = 0
      if (seq > 0 && seq <= syncedSeq) return
      void runSync('changes').then((ok) => {
        if (ok) void flushGroup()
      })
    }, delay)
  }

  function startFeed(): void {
    stopFeed()
    if (typeof db.changes !== 'function') return
    try {
      const changeFeed = db.changes({ since: 'now', live: true, include_docs: false })
      changeFeed.on('change', (raw: unknown) => {
        const change = (raw ?? {}) as { id?: unknown; seq?: unknown }
        if (typeof change.id !== 'string') return
        if (idPrefix && !change.id.startsWith(idPrefix)) return
        const seq = typeof change.seq === 'number' ? change.seq : 0
        if (seq > 0 && seq <= syncedSeq) return
        if (seq > pendingSeq) pendingSeq = seq
        if (syncing) {
          dirtyDuringSync = true
          return
        }
        scheduleSync()
      })
      changeFeed.on('error', (err: unknown) => {
        setStatus({ lastError: `PouchDB changes 监听失败：${String(err)}` })
      })
      feed = changeFeed as unknown as { cancel?: () => void; close?: () => void }
    } catch (e) {
      setStatus({ lastError: `启动 changes 监听失败：${String(e)}` })
    }
  }

  function startInterval(): void {
    if (pullIntervalMs <= 0) return
    intervalTimer = setInterval(() => {
      void runSync('interval')
    }, pullIntervalMs)
  }

  async function attach(next: DataGroupLike, opts: { sync?: boolean } = {}): Promise<void> {
    if (destroyed) return
    // 同一个组重复挂（多个页面共用句柄）：保留已有监听，不白跑一轮
    if (group === next && feed && status.phase !== 'error') return

    stopFeed()
    clearTimers()
    unsubscribeGroup?.()
    unsubscribeGroup = null

    group = next
    setStatus({ phase: 'preparing', groupId: next.groupId ?? null, lastError: null })

    if (typeof next.onSyncEvent === 'function') {
      const off = next.onSyncEvent((event) => {
        if (event?.type !== 'sync:end' && event?.type !== 'conflict') return
        if (pullTimer) clearTimeout(pullTimer)
        pullTimer = setTimeout(() => {
          pullTimer = null
          void runSync('group:sync:end')
        }, 300)
      })
      unsubscribeGroup = typeof off === 'function' ? off : null
    }

    // 立即返回：flush 与首轮同步在后台跑，进度通过 status / onSynced 反馈
    booting = (async () => {
      if (opts.sync === false) {
        setStatus({ phase: 'ready' })
      } else {
        await flushGroup()
        await runSync('attach')
      }
      if (destroyed) return
      startFeed()
      startInterval()
      bindWindowListeners()
      if (status.phase !== 'error') setStatus({ phase: 'ready' })
    })()
  }

  return {
    get status() {
      return status
    },
    onStatus(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    attach,
    whenReady() {
      return booting ? booting.then(() => undefined) : Promise.resolve()
    },
    detach() {
      stopFeed()
      clearTimers()
      unsubscribeGroup?.()
      unsubscribeGroup = null
      unbindWindowListeners()
      group = null
      syncedSeq = 0
      pendingSeq = 0
      dirtyDuringSync = false
      setStatus({ phase: 'idle', groupId: null, syncing: false })
    },
    syncNow() {
      return runSync('manual')
    },
    flushGroup,
    destroy() {
      destroyed = true
      stopFeed()
      clearTimers()
      unsubscribeGroup?.()
      unsubscribeGroup = null
      unbindWindowListeners()
      listeners.clear()
      group = null
    },
  }
}
