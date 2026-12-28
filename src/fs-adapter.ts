/**
 * 把 zen-fs-config 数据组的文件视图（`group.fs.promises`）适配成
 * universal-sync-v2 需要的 `SyncFs`。
 *
 * 两者差异只有 stat 的形状：zen-fs 给 `{ mode, size, mtimeMs }`，引擎要
 * `{ isFile(), isDirectory(), mtime, size }`。目录判定用 `mode & 0o40000`
 * （S_IFDIR），与 zen-fs-config 内部一致。
 *
 * 路径不做剥离：引擎带 `basePath`（如 `/bookkeeping`），数据组 fs 根 `/` 可写，
 * `bookkeeping/data/...` 自然成为组内目录。
 */
import type { DataGroupLike, GroupPromisesFs, SyncFs } from './types.js'

const S_IFDIR = 0o40000

function normalizePath(p: string): string {
  const withSlash = p.startsWith('/') ? p : `/${p}`
  return withSlash.replace(/\/+/g, '/')
}

/** 取 `group.fs.promises`，缺失时抛错（宿主配置不对，不该静默）。 */
export function requireGroupFs(group: DataGroupLike): GroupPromisesFs {
  const p = group?.fs?.promises
  if (!p) throw new Error('数据组没有可用的 fs.promises，无法适配同步引擎')
  return p
}

export function adaptGroupFs(group: DataGroupLike): SyncFs {
  const p = requireGroupFs(group)

  return {
    async readFile(path, encoding) {
      const data = await p.readFile(normalizePath(path), encoding || 'utf8')
      if (typeof data === 'string') return data
      if (data instanceof Uint8Array) return new TextDecoder().decode(data)
      return String(data)
    },
    async writeFile(path, data) {
      await p.writeFile(normalizePath(path), data)
    },
    async readdir(path) {
      const entries = await p.readdir(normalizePath(path))
      return entries.map((e) => (typeof e === 'string' ? e : String((e as { name?: unknown }).name ?? e)))
    },
    async mkdir(path, options) {
      const full = normalizePath(path)
      if (options?.recursive) {
        // 部分后端（如 InMemory）的 mkdir 不认 recursive，逐级创建并忽略 EEXIST。
        const parts = full.split('/').filter(Boolean)
        let cur = ''
        for (const part of parts) {
          cur += `/${part}`
          try {
            await p.mkdir(cur)
          } catch (e) {
            const code = (e as { code?: string })?.code
            const msg = String((e as { message?: unknown })?.message ?? e)
            if (code !== 'EEXIST' && !/exist/i.test(msg)) throw e
          }
        }
        return
      }
      await p.mkdir(full)
    },
    async stat(path) {
      const s = await p.stat(normalizePath(path))
      const mode = typeof s.mode === 'number' ? s.mode : 0
      const isDir = (mode & S_IFDIR) === S_IFDIR
      const size = typeof s.size === 'number' ? s.size : 0
      return {
        isFile: () => !isDir,
        isDirectory: () => isDir,
        mtime: new Date(typeof s.mtimeMs === 'number' ? s.mtimeMs : Date.now()),
        size,
      }
    },
    async unlink(path) {
      await p.unlink(normalizePath(path))
    },
    async rename(oldPath, newPath) {
      await p.rename(normalizePath(oldPath), normalizePath(newPath))
    },
    async exists(path) {
      return p.exists(normalizePath(path))
    },
    async rmdir(path) {
      if (p.rmdir) await p.rmdir(normalizePath(path))
    },
  }
}
