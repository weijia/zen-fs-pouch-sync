/**
 * 跨页面互斥。
 *
 * 一个站点下同时开着记账 / 冰箱 / 点菜 / 生活记录四个独立 HTML，它们各自持有同一份
 * 本地库、同一个数据组。若同时跑引擎，push 侧会重复上传、pull 侧会把对方刚写的文档
 * 当成远端新增再写一遍（`new_edits:false` 幂等，但会白跑一轮并拉高 seq 水位）。
 *
 * 首选 Web Locks（`navigator.locks`，同源跨页面），拿不到锁就**跳过本轮**（`ifAvailable`），
 * 由写入触发的 debounce 或 5 分钟定时 pull 补上；不支持 Web Locks 的环境退化为进程内串行。
 */
const localQueues = new Map<string, Promise<unknown>>()

export interface LockResult<T> {
  /** 是否真的执行了 `fn`。false 表示锁被别的页面占着，本轮跳过。 */
  ran: boolean
  value?: T
}

function hasWebLocks(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.locks && typeof navigator.locks.request === 'function'
}

/** 进程内串行（Web Locks 不可用时的降级实现）。 */
async function withLocalLock<T>(name: string, fn: () => Promise<T>): Promise<LockResult<T>> {
  const prev = localQueues.get(name) ?? Promise.resolve()
  let value: T | undefined
  const run = prev.then(async () => {
    value = await fn()
  })
  localQueues.set(
    name,
    run.catch(() => undefined),
  )
  await run
  return { ran: true, value }
}

export async function withExclusiveLock<T>(
  name: string,
  fn: () => Promise<T>,
): Promise<LockResult<T>> {
  if (!hasWebLocks()) return withLocalLock(name, fn)

  let value: T | undefined
  try {
    const result = await navigator.locks.request(
      name,
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        // 拿不到锁时回调仍会以 null 执行一次（ifAvailable 语义）
        if (!lock) return { ran: false } as LockResult<T>
        value = await fn()
        return { ran: true, value } as LockResult<T>
      },
    )
    return (result as LockResult<T>) ?? { ran: false }
  } catch (e) {
    // 老浏览器 / 被禁用时退回进程内互斥，不把同步整体废掉
    console.warn('[pouch-sync] Web Locks 不可用，退回进程内互斥:', e)
    return withLocalLock(name, fn)
  }
}
