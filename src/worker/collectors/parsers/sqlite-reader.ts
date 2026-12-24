/**
 * Shared read-only SQLite probe and query helper for parser metadata enrichment.
 * Prefers built-in `node:sqlite`, falls back to `sqlite3 -readonly -json`, or `'none'`.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type SqliteMode = 'node:sqlite' | 'sqlite3-cli' | 'none'

type NodeSqliteCtor = new (
  dbPath: string,
  opts?: { readOnly?: boolean }
) => {
  prepare(sql: string): { all(): unknown[] }
  close(): void
}

let sqliteModeCache: SqliteMode | null = null
let sqliteModeProbeInFlight: Promise<SqliteMode> | null = null
let nodeSqliteCtorCache: NodeSqliteCtor | null = null

export function getSqliteMode(): SqliteMode {
  return sqliteModeCache ?? 'none'
}

export async function probeSqliteMode(): Promise<SqliteMode> {
  if (sqliteModeCache !== null) return sqliteModeCache
  if (sqliteModeProbeInFlight) return sqliteModeProbeInFlight
  sqliteModeProbeInFlight = (async () => {
    try {
      const mod = (await import('node:sqlite')) as { DatabaseSync?: NodeSqliteCtor }
      if (typeof mod?.DatabaseSync === 'function') {
        nodeSqliteCtorCache = mod.DatabaseSync
        sqliteModeCache = 'node:sqlite'
        return sqliteModeCache
      }
    } catch {
      // Fallback below
    }
    try {
      await execFileAsync('sqlite3', ['--version'], { encoding: 'utf8', timeout: 1500 })
      sqliteModeCache = 'sqlite3-cli'
      return sqliteModeCache
    } catch {
      sqliteModeCache = 'none'
      return sqliteModeCache
    } finally {
      sqliteModeProbeInFlight = null
    }
  })()
  return sqliteModeProbeInFlight
}

export async function getSqliteVersionKey(dbPath: string): Promise<string | null> {
  try {
    const st = await fs.stat(dbPath)
    let walPart = '0:0'
    try {
      const walSt = await fs.stat(`${dbPath}-wal`)
      walPart = `${walSt.mtimeMs}:${walSt.size}`
    } catch {
      // no WAL sidecar
    }
    return `${st.mtimeMs}:${st.size}:${walPart}`
  } catch {
    return null
  }
}

export async function querySqliteRows(dbPath: string, mode: SqliteMode, sql: string): Promise<unknown[]> {
  if (mode === 'node:sqlite' && nodeSqliteCtorCache) {
    const db = new nodeSqliteCtorCache(dbPath, { readOnly: true })
    try {
      return db.prepare(sql).all()
    } finally {
      db.close()
    }
  }
  if (mode === 'sqlite3-cli') {
    const { stdout } = await execFileAsync('sqlite3', ['-readonly', '-json', dbPath, sql], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout.trim() ? (JSON.parse(stdout) as unknown[]) : []
  }
  return []
}
