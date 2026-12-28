/**
 * React 绑定：一行拿到「会自动同步的 PouchDB 句柄 + 状态」。
 *
 * 刻意做薄：不渲染面板、不连组、不知道 zen-fs-config-ui。宿主把「已经连上的数据组」
 * 传进来（config-ui 的 `onConnected` 回调），或自己 `connect()` 后传进来，两种都行。
 *
 * ```tsx
 * const { status, syncNow } = usePouchSync({ db, engine, basePath: '/bookkeeping', group })
 * ```
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { createPouchSync } from './binder.js'
import type { DataGroupLike, EngineFactory, PouchLike, PouchSyncHandle, PouchSyncOptions, PouchSyncStatus } from './types.js'

export interface UsePouchSyncOptions extends Omit<PouchSyncOptions, 'db' | 'engine'> {
  db: PouchLike
  engine: EngineFactory
  /** 已连上的数据组；传 null 表示还没连（句柄保持 idle）。 */
  group?: DataGroupLike | null
}

export interface UsePouchSyncResult {
  handle: PouchSyncHandle
  status: PouchSyncStatus
  syncing: boolean
  error: string | null
  syncNow: () => Promise<boolean>
  flushGroup: () => Promise<boolean>
}

const noopSubscribe = (): (() => void) => () => undefined

export function usePouchSync(options: UsePouchSyncOptions): UsePouchSyncResult {
  const { db, engine, group, ...rest } = options
  const handleRef = useRef<PouchSyncHandle | null>(null)

  // 句柄只建一次：options 里的回调 / basePath 视为稳定（页面级常量），后续变化不重建
  if (handleRef.current === null) {
    handleRef.current = createPouchSync({ db, engine, ...rest })
  }
  const handle = handleRef.current

  const subscribe = useCallback(
    (onStoreChange: () => void) => (handle ? handle.onStatus(onStoreChange) : noopSubscribe()),
    [handle],
  )
  const status = useSyncExternalStore(subscribe, () => handle.status, () => handle.status)

  useEffect(() => {
    if (group) void handle.attach(group)
    else handle.detach()
  }, [handle, group])

  useEffect(() => () => handle.destroy(), [handle])

  return {
    handle,
    status,
    syncing: status.syncing,
    error: status.lastError,
    syncNow: useCallback(() => handle.syncNow(), [handle]),
    flushGroup: useCallback(() => handle.flushGroup(), [handle]),
  }
}
