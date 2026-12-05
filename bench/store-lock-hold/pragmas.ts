import { DatabaseSync } from "node:sqlite"

// What the store does not let a caller choose, for one bench run only: `LOCK_BENCH_SYNCHRONOUS=NORMAL` and
// `LOCK_BENCH_AUTOCHECKPOINT=0` are added after the store's own pragmas on every connection this process opens.
export const benchPragmas = (): string[] => {
  const extra = [
    ...(process.env.LOCK_BENCH_SYNCHRONOUS ? [`PRAGMA synchronous = ${process.env.LOCK_BENCH_SYNCHRONOUS}`] : []),
    ...(process.env.LOCK_BENCH_AUTOCHECKPOINT
      ? [`PRAGMA wal_autocheckpoint = ${Number(process.env.LOCK_BENCH_AUTOCHECKPOINT)}`]
      : []),
  ]
  if (!extra.length) return []
  const exec = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    exec.call(this, sql)
    if (/journal_mode\s*=\s*WAL/i.test(sql)) exec.call(this, extra.join("; "))
  }
  return extra
}
