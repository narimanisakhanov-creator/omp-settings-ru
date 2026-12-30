import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { parseStrictJSON } from "./json";
import type { TranslationInput } from "./translate";

export interface TranslationCache {
  progress: NonNullable<TranslationInput["progress"]>;
  close(): void;
}

// A fresh clone and even a fresh bundle are expected after a failed preparation. Persist only
// approved fields or the rejected-draft count. The caller holds the lock for this runtime.
export function openTranslations(root: string, base: string, version: string, retryBlocked: boolean): TranslationCache {
  const file = join(root, "local-translations.sqlite");
  if (!isAbsolute(root) || relative(root, realpathSync(root))) throw new Error("translation-cache-invalid");
  for (const suffix of ["", "-journal", "-shm", "-wal"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("translation-cache-invalid");
  }
  const db = new Database(file, { create: true });
  try {
    db.run("PRAGMA trusted_schema = OFF");
    db.run(`CREATE TABLE IF NOT EXISTS translations (
      base TEXT NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL,
      failures INTEGER NOT NULL, accepted TEXT, digest TEXT NOT NULL,
      PRIMARY KEY (base, version, path, source)
    ) STRICT`);
    db.run("DELETE FROM translations WHERE base <> ? OR version <> ?", [base, version]);
    if (retryBlocked) db.run("DELETE FROM translations WHERE accepted IS NULL");
    const lookup = db.query<{ failures: number; accepted: string | null; digest: string }, [string, string, string, string]>(
      "SELECT failures, accepted, digest FROM translations WHERE base = ? AND version = ? AND path = ? AND source = ?");
    const digest = (path: string, source: string, failures: number, body: string | null) =>
      createHash("sha256").update(JSON.stringify([base, version, path, source, failures, body])).digest("hex");
    const progress: NonNullable<TranslationInput["progress"]> = {
      read(path, source) {
        const row = lookup.get(base, version, path, source);
        if (!row) return;
        if (!Number.isSafeInteger(row.failures) || row.failures < 0 ||
            row.digest !== digest(path, source, row.failures, row.accepted)) throw new Error("translation-cache-invalid");
        return { failures: row.failures, accepted: row.accepted === null ? undefined : parseStrictJSON(row.accepted) };
      },
      save(path, source, failures, accepted) {
        const text = accepted === undefined ? null : JSON.stringify(accepted);
        // Autocommit before requesting another row, not one transaction spanning all HTTP calls.
        db.run(`INSERT INTO translations(base, version, path, source, failures, accepted, digest) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(base, version, path, source) DO UPDATE SET failures=excluded.failures, accepted=excluded.accepted, digest=excluded.digest`,
          [base, version, path, source, failures, text, digest(path, source, failures, text)]);
      },
    };
    return { progress, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
