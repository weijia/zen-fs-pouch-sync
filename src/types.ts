/**
 * 公共类型。
 *
 * 这个包刻意不依赖 PouchDB / universal-sync-v2 / zen-fs-config 的类型：
 *  - PouchDB 只用「实际用到的那几个方法」的结构类型（`PouchLike`），
 *    浏览器里传 `pouchdb-browser` 实例、Node 里传 `pouchdb` 实例都能用；
 *  - 同步引擎由宿主注入（`EngineFactory`），因此包内没有 `import 'universal-sync-v2/browser'`
 *    这种裸模块动态导入 —— 那会在 Vite 打包后变成浏览器解析不了的裸模块名；
 *  - 数据组只用 `DataGroupLike`（`fs.promises` + `flush` + `onSyncEvent`），
 *    不 import zen-fs-config，因此依赖方向是「应用 → 本包 → 宿主注入的实现」。
 */

/** 一次 change 事件里本包关心的字段。 */
export interface PouchChange {
  id?: string
  seq?: number
  deleted?: boolean
  doc?: { _id?: string; _deleted?: boolean }
}

/** PouchDB changes 返回的 feed；只用到 on/cancel/close。 */
export interface ChangeFeed {
  on(event: string, handler: (arg: unknown) => void): unknown
  cancel?(): void
  close?(): void
}

/**
 * PouchDB 的最小结构类型。
 *
 * `allDocs` / `get` / `put` / `bulkDocs` 会被注入的引擎调用（引擎内部用 LocalCache 与
 * StorageManager），`changes` 供本包的触发逻辑使用，`info` 用来读 `update_seq` 水位。
 */
export interface PouchLike {
  allDocs(options?: Record<string, unknown>): Promise<unknown>
  get(id: string, options?: Record<string, unknown>): Promise<unknown>
  put(doc: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>
  bulkDocs(docs: Record<string, unknown>[], options?: Record<string, unknown>): Promise<unknown>
  changes?(options?: Record<string, unknown>): ChangeFeed
  info?(): Promise<{ update_seq?: number } & Record<string, unknown>>
}

/** 数据组 fs.promises 的最小形状（zen-fs chroot fs）。 */
export interface GroupPromisesFs {
  readFile(path: string, encoding?: string): Promise<unknown>
  writeFile(path: string, data: string | Uint8Array, options?: unknown): Promise<void>
  readdir(path: string): Promise<unknown[]>
  stat(path: string): Promise<{ mode?: number; size?: number; mtimeMs?: number }>
  mkdir(path: string, options?: unknown): Promise<unknown>
  unlink(path: string): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  exists(path: string): Promise<boolean>
  rmdir?(path: string): Promise<void>
}

/** 数据组（zen-fs-config 的 AppDataGroup / DataGroup 的公共面）。 */
export interface DataGroupLike {
  groupId?: string
  fs?: { promises?: GroupPromisesFs }
  /** 让数据组立刻与远端后端双向同步一轮（pull 远端文件到 fs + push 本地文件）。 */
  flush?(): Promise<unknown>
  /** 数据组自身 pair 同步的事件（`sync:end` / `conflict` 用来触发下一轮 pull）。 */
  onSyncEvent?(handler: (event: { type?: string } & Record<string, unknown>) => void): (() => void) | void
}

/**
 * universal-sync-v2 需要的文件系统接口。
 *
 * 与 `golf-group-fs-adapter.ts` 里那份等价：把 zen-fs 的 `stat` 形状
 * （`mode` / `size` / `mtimeMs`）转成 `isFile()/isDirectory()/mtime`。
 */
export interface SyncFs {
  readFile(path: string, encoding: string): Promise<string>
  writeFile(path: string, data: string): Promise<void>
  readdir(path: string): Promise<string[]>
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>
  stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; mtime: Date; size?: number }>
  unlink(path: string): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  exists(path: string): Promise<boolean>
  rmdir?(path: string): Promise<void>
}

/** 传给引擎的构造参数（universal-sync-v2 的 SyncOptions 子集）。 */
export interface EngineOptions {
  basePath: string
  maxFileSize?: number
  mergeThreshold?: number
  autoMerge?: boolean
  conflictResolver?: unknown
}

/** 引擎实例的最小面（`SyncEngine` 满足它）。 */
export interface EngineLike {
  initialize(): Promise<void>
  sync(): Promise<unknown>
  performMerge?(): Promise<unknown>
}

/**
 * 注入同步引擎的工厂。
 *
 * 为什么是注入而不是包内 import：`universal-sync-v2/browser` 只能字面量静态导入，
 * 否则 Vite 打包后会留下浏览器无法解析的裸模块名。宿主已经装了它，传一行构造器即可：
 *
 * ```ts
 * import { SyncEngine } from 'universal-sync-v2/browser'
 * createPouchSync({ db, engine: (d, fs, opts) => new SyncEngine(d, fs, opts) })
 * ```
 */
export type EngineFactory = (
  db: PouchLike,
  fs: SyncFs,
  options: EngineOptions,
) => EngineLike | Promise<EngineLike>

/** 同步阶段。`ready` = 组已挂载且最近一轮成功；`idle` = 还没挂组。 */
export type PouchSyncPhase = 'idle' | 'preparing' | 'syncing' | 'ready' | 'error'

/** 最近一轮成功的统计摘要。 */
export interface SyncRunSummary {
  at: number
  filesCreated: number
  filesUpdated: number
  filesDeleted: number
  conflicts: number
}

/** 对外暴露的状态快照（不可变，供 React `useSyncExternalStore` 直接用）。 */
export interface PouchSyncStatus {
  phase: PouchSyncPhase
  groupId: string | null
  syncing: boolean
  lastSyncAt: number | null
  lastError: string | null
  lastResult: SyncRunSummary | null
}

export interface PouchSyncOptions {
  db: PouchLike
  engine: EngineFactory
  /** 组内目录，如 `/bookkeeping`；同时也是引擎的 basePath。 */
  basePath: string
  /** 锁名与日志用的标签，默认取 basePath。 */
  label?: string
  /** 只关心这个前缀的文档变化（如 `bk:`）；不传则任何变化都触发。 */
  idPrefix?: string
  /** 连续写入合并成一轮同步的静默期，默认 1500ms。 */
  debounceMs?: number
  /** 定时 pull 间隔，默认 5 分钟；`0` 关闭。 */
  pullIntervalMs?: number
  maxFileSize?: number
  mergeThreshold?: number
  autoMerge?: boolean
  conflictResolver?: unknown
  /** 每轮同步成功后回调（宿主据此派发自己的 `xxx:synced` 事件）。 */
  onSynced?: (summary: SyncRunSummary) => void
  /** 状态变化回调（与 `onStatus` 订阅二选一，或都用）。 */
  onStatus?: (status: PouchSyncStatus) => void
  /** 注入时钟，测试用。 */
  now?: () => number
}

/** `attach()` 的行为开关。 */
export interface AttachOptions {
  /**
   * 挂上后是否立刻跑首轮（flush → 同步），默认 `true`。
   * `false` 只建立监听与定时器，等第一次写入/触发或手动 `syncNow()` 再同步。
   */
  sync?: boolean
}

/** `createPouchSync()` 返回的句柄。全部方法幂等、可重复调用。 */
export interface PouchSyncHandle {
  readonly status: PouchSyncStatus
  onStatus(listener: (status: PouchSyncStatus) => void): () => void
  /** 挂组：立即返回，flush + 首轮同步在后台跑（进度走 status）。 */
  attach(group: DataGroupLike, options?: AttachOptions): Promise<void>
  /** 等首轮（flush → 同步 → 监听）跑完；测试与「准备就绪」提示用。 */
  whenReady(): Promise<void>
  detach(): void
  /** 双向同步一轮（pull → push）。返回是否真的跑了一轮。 */
  syncNow(): Promise<boolean>
  /** 只让数据组与远端后端同步一轮（把远端文件落到 fs）。 */
  flushGroup(): Promise<boolean>
  destroy(): void
}
