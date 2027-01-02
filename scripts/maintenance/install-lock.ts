import { constants, Database } from "bun:sqlite";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

const MAX_WAIT = 120_000;

// Trusted workers have private TEMP directories but receive the same canonical cache root.
// A bad controller binding must not silently partition their exclusion domain. A standalone
// invocation with a disabled/unsafe cache can still use its usual temporary directory.
function lockDirectory(): string {
  const shared = process.env.OMP_LOCAL_CACHE_DIR;
  if (shared) {
    try {
      if (isAbsolute(shared) && resolve(shared) === shared && lstatSync(shared).isDirectory() &&
          !relative(shared, realpathSync.native(shared))) return shared;
    } catch { /* Missing or inaccessible is not a trusted directory. */ }
    if (process.env.OMP_LOCAL_ACCEPTED_SHA) throw new Error("measurement-install-lock-invalid");
  }
  const temp = tmpdir();
  if (!isAbsolute(temp) || !lstatSync(temp).isDirectory()) throw new Error("measurement-install-lock-invalid");
  return realpathSync.native(temp);
}

// A lock-only SQLite file stays empty: never commit a page, recover a journal, or
// delete the file. In particular, two contenders must always open the same inode.
function lockFile(): string {
  const path = join(lockDirectory(), "omp-measurement-install.sqlite");
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new Error("measurement-install-lock-invalid");
  }
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    try { writeFileSync(path, "", { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || file.size !== 0 ||
      (process.platform !== "win32" && (file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0))) {
    throw new Error("measurement-install-lock-invalid");
  }
  return path;
}

/** A missing result means the waiting budget expired, even when the action itself returns void.
 * SQLite owns the OS lock until close (implicit rollback) or process death. No PID or stale lease. */
export async function serializedInstall<T>(
  action: () => T | Promise<T>, deadline: number | "immediate" = Date.now() + MAX_WAIT,
): Promise<{ value: T } | undefined> {
  if (deadline !== "immediate" && (!Number.isSafeInteger(deadline) || deadline <= Date.now())) return;
  const until = deadline === "immediate" ? undefined : Math.min(deadline, Date.now() + MAX_WAIT);
  const db = new Database(lockFile(), constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_NOFOLLOW);
  try {
    db.run("PRAGMA busy_timeout = 0");
    while (until === undefined || Date.now() < until) {
      try {
        db.run("PRAGMA journal_mode = MEMORY");
        db.run("BEGIN IMMEDIATE");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "SQLITE_BUSY") throw error;
        if (until === undefined) return;
        const remaining = until - Date.now();
        if (remaining > 0) await Bun.sleep(Math.min(50, remaining));
        continue;
      }
      if (until !== undefined && Date.now() >= until) return;
      return { value: await action() };
    }
  } finally { db.close(); }
}
