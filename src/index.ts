export { createPouchSync } from './binder.js'
export { createSyncSafeDb } from './db-guard.js'
export { adaptGroupFs, requireGroupFs } from './fs-adapter.js'
export { withExclusiveLock } from './lock.js'
export type {
  ChangeFeed,
  DataGroupLike,
  EngineFactory,
  EngineLike,
  EngineOptions,
  GroupPromisesFs,
  PouchChange,
  PouchLike,
  PouchSyncHandle,
  PouchSyncOptions,
  PouchSyncPhase,
  PouchSyncStatus,
  SyncFs,
  SyncRunSummary,
} from './types.js'
