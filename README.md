# zen-fs-pouch-sync

把**一个 PouchDB** 绑到 **zen-fs-config 的一个数据组**上，让它自动同步。

链路是这样的：

```
PouchDB ──universal-sync-v2──▶ 数据组 fs ──数据组 SyncPair──▶ 后端（WebDAV / 本地目录 / 其他）
```

- **数据组 fs 就是"远端"**：引擎把 PouchDB 的文档写成文件、把文件读回 PouchDB，diff 交给 `universal-sync-v2`；
- **数据组自己那一层同步**（fs ↔ 后端）由 zen-fs-config 负责，本包只负责在合适的时机 `flush()` 它；
- **生命周期**（触发时机、`update_seq` 水位、多页互斥锁、状态机、错误上报）由本包负责，应用只写"接线"。

## 安装

```bash
npm i zen-fs-pouch-sync
```

`pouchdb-browser`、`universal-sync-v2`、`react` 都是 **optional peer dependency**：
本包不直接 import 它们（原因见文末「为什么引擎是注入的」），用到哪个装哪个。

## 快速开始

```ts
import PouchDB from 'pouchdb-browser'
import { createPouchSync } from 'zen-fs-pouch-sync'

// ① 引擎由宿主注入：静态 import 会写在这一层，Vite 能正确解析裸模块名
const engine = async (db, fs, options) => {
  const { SyncEngine } = await import('universal-sync-v2/browser')
  return new SyncEngine(db, fs, options)
}

// ② 建句柄（此时还没连组，phase = 'idle'）
const db = new PouchDB('my-app')
const sync = createPouchSync({
  db,
  engine,
  basePath: '/my-app',   // 数据组内目录，同时是引擎的 basePath
  label: 'my-app',       // 锁名 / 日志用
  idPrefix: 'app:',      // 只关心这个前缀的文档变化；不传则任何变化都触发
  onStatus: (s) => console.log('[sync]', s.phase, s.syncing, s.lastError),
  onSynced: (summary) => console.log('[sync] 完成', summary),
})

// ③ 把 config-ui 交出来的数据组挂上：立即返回，flush + 首轮同步在后台跑
await sync.attach(group)
```

`group` 从哪来：zen-fs-config-ui 连上后端后会通过 `onConnected` 回调把 `AppDataGroup` 交给你（live 引用），直接传进来即可。本包只依赖它的 `fs.promises`、`flush()`、`onSyncEvent()` 三样东西（结构类型 `DataGroupLike`），不 import zen-fs-config。

## 一轮同步做了什么

1. `group.flush()` —— 让数据组先和后端双向同步一轮，远端文件落到 `group.fs`
2. `engine.initialize()`（首次）/ `engine.sync()` —— pull（fs → PouchDB）再 push（PouchDB → fs）
3. 记录 `db.info().update_seq` 水位 —— 之后 `seq ≤ 水位` 的 change 是引擎自己拉回来的，不触发新的一轮

## 什么时候会同步

| 触发源 | 说明 |
| --- | --- |
| PouchDB live `changes` | 带 debounce（默认 1500ms），连续写入合并成一轮 |
| 数据组 `sync:end` / `conflict` 事件 | 300ms 后跑一轮（远端刚有新东西） |
| 定时同步 | 默认 5 分钟一轮，`pullIntervalMs: 0` 关闭 |
| `visibilitychange` 回前台 / `online` | 立刻跑一轮 |
| `syncNow()` / `flushGroup()` | 手动触发 |

## 多页互斥

同一站点开着多个页面（各自持有同一份本地库、同一个数据组）时，同时跑引擎会重复上传、把对方刚写的文档当远端新增再拉一遍。所以每轮同步都包在命名锁里：

```
pouch-sync:<label>:<basePath>
```

优先用 `navigator.locks`（同源跨页面）；**拿不到锁就跳过本轮**（`ifAvailable`），靠写入 debounce 或定时 pull 补上，绝不排队堵页面。不支持 Web Locks 的环境退化为进程内串行。

## 状态机

```ts
type PouchSyncPhase = 'idle' | 'preparing' | 'syncing' | 'ready' | 'error'
```

`status` 是**不可变快照**，可直接喂 `useSyncExternalStore`：

```ts
{
  phase, groupId, syncing,
  lastSyncAt,          // 最近一轮成功的完成时刻
  lastError,           // 只有失败才写，成功会清空
  lastResult,          // { at, filesCreated, filesUpdated, filesDeleted, conflicts }
}
```

## React

```tsx
import { usePouchSync } from 'zen-fs-pouch-sync/react'

const { status, syncing, error, syncNow, flushGroup } = usePouchSync({
  db, engine, basePath: '/my-app', idPrefix: 'app:',
  group,   // 已连上的数据组；传 null = 还没连，句柄保持 idle
})
```

`usePouchSync` 刻意做薄：不渲染任何面板、不去连组，只把"会自动同步的句柄 + 状态"给你。面板长什么样是宿主的事。

## API

| 导出 | 作用 |
| --- | --- |
| `createPouchSync(options)` | 建句柄。`attach(group)` / `whenReady()` / `detach()` / `syncNow()` / `flushGroup()` / `onStatus()` / `destroy()`，全部幂等 |
| `usePouchSync(options)` | React 绑定（`zen-fs-pouch-sync/react`） |
| `createSyncSafeDb(db)` | 守卫：修 `allDocs({include_docs:true})` 返回缺 `_id` 的脏文档，其余方法原样转发。引擎内部已自动套一层，也可以在别处单独用 |
| `adaptGroupFs(fs)` / `requireGroupFs(group)` | 把数据组 fs 转成引擎要的 `SyncFs` 形状；`requireGroupFs` 在组没连上时直接抛错 |
| `withExclusiveLock(name, fn)` | 上面那把锁，单独用也行（返回 `{ ran, value }`，`ran === false` 表示这轮被别的页面占着） |

主要选项：

```ts
interface PouchSyncOptions {
  db: PouchLike                 // 只需 allDocs/get/put/bulkDocs/changes/info
  engine: EngineFactory         // (db, fs, options) => EngineLike
  basePath: string              // 组内目录 = 引擎 basePath
  label?: string                // 默认取 basePath
  idPrefix?: string             // 只看这个前缀的文档
  debounceMs?: number           // 默认 1500
  pullIntervalMs?: number       // 默认 300000（5 分钟），0 关闭
  maxFileSize?: number          // 默认 512KB
  mergeThreshold?: number       // 默认 50KB
  autoMerge?: boolean           // 默认 false
  conflictResolver?: unknown    // 透传给引擎
  onSynced?: (summary) => void
  onStatus?: (status) => void
}
```

`attach(group, { sync: false })` 只建立监听与定时器，不立刻跑首轮，等第一次写入或手动 `syncNow()`。

## 为什么引擎是注入的

`universal-sync-v2/browser` 只能**字面量静态/动态 import**。如果在包内部写 `await import('universal-sync-v2/browser')`，Vite 打包后会把这个裸模块名原样留在产物里，浏览器解析不了。

所以依赖方向是：

```
应用 ──▶ zen-fs-pouch-sync ──▶ 宿主注入的 SyncEngine 实例
```

包内不出现任何 PouchDB / universal-sync-v2 / zen-fs-config 的 import，传 `pouchdb-browser`、`pouchdb`（Node）、甚至一个手写 mock 都能跑。

## 开发

```bash
npm run check   # tsc --noEmit
npm test        # vitest（fake-indexeddb）
npm run build   # tsc -> dist
```

发布：推 `v*` tag 触发 `.github/workflows/publish.yml`，走 npm **Trusted Publisher + OIDC**，不需要本地登录，也不需要 `NPM_TOKEN`。tag 版本必须与 `package.json` 的 `version` 一致。

## License

MIT
