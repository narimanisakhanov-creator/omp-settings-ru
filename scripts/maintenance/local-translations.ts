import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { parseStrictJSON } from "./json";
import type { TranslationInput } from "./translate";
import { cacheSeal } from "./local-cache-seal";

export interface TranslationCache {
  ledger?: string;
  progress: NonNullable<TranslationInput["progress"]>;
  close(): void;
}

type Row = {base: string; version: string; path: string; source: string; failures: number; accepted: string | null; digest: string};

function rowDigest(row: Omit<Row, "digest">, legacy: boolean): string {
  const bytes = JSON.stringify([row.base, row.version, row.path, row.source, row.failures, row.accepted]);
  if (legacy) return createHash("sha256").update(bytes).digest("hex");
  const seal = cacheSeal("local-translation-v2", bytes);
  if (!seal) throw new Error("translation-cache-invalid");
  return `v2:${seal}`;
}

// One writer (the tick lock), one model request at a time. A missing ledger is not an
// empty cache once a signed state references it. No raw drafts, messages or credentials.
export function openTranslations(root: string, base: string, version: string, retryBlocked: boolean,
  options: { from?: string; ledger?: string; proveIntermediate?: (base: string) => void } = {}): TranslationCache {
  const file = join(root, "local-translations.sqlite");
  if (!isAbsolute(root) || relative(root, realpathSync(root))) throw new Error("translation-cache-invalid");
  for (const suffix of ["", "-journal", "-shm", "-wal"]) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("translation-cache-invalid");
  }
  const exists = lstatSync(file, { throwIfNoEntry: false });
  if (!exists && (options.ledger || options.from)) throw new Error("translation-cache-invalid");
  const db = new Database(file, { create: true });
  try {
    db.run("PRAGMA trusted_schema = OFF");
    db.run("PRAGMA synchronous = FULL");
    db.run(`CREATE TABLE IF NOT EXISTS translations (
      base TEXT NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL,
      failures INTEGER NOT NULL, accepted TEXT, digest TEXT NOT NULL,
      PRIMARY KEY (base, version, path, source)
    ) STRICT`);
    db.run(`CREATE TABLE IF NOT EXISTS pending (
      id INTEGER PRIMARY KEY CHECK(id = 1), base TEXT NOT NULL, version TEXT NOT NULL,
      path TEXT NOT NULL, source TEXT NOT NULL, failures INTEGER NOT NULL
    ) STRICT`);
    db.run(`CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id = 1), identity TEXT NOT NULL, seal TEXT NOT NULL) STRICT`);
    const existing = db.query<{identity: string; seal: string}, []>("SELECT identity, seal FROM ledger WHERE id=1").get();
    const signed = cacheSeal("local-ledger-v1", "") !== undefined;
    if ((existing && !signed) || (options.ledger && existing?.identity !== options.ledger)) throw new Error("translation-cache-invalid");
    const ledger = existing?.identity ?? (signed ? randomBytes(32).toString("hex") : undefined);
    // The inventory also covers legacy digests: replacing a signed row with an unsigned
    // SHA-256, deleting a paid row, or dropping the outstanding reservation is not a miss.
    const inventory = db.query<Pick<Row, "base" | "version" | "path" | "source" | "digest">, []>(
      "SELECT base, version, path, source, digest FROM translations ORDER BY base, version, path, source");
    const reservation = db.query("SELECT base, version, path, source, failures FROM pending WHERE id=1");
    const inventorySeal = () => cacheSeal("local-ledger-v1", JSON.stringify([ledger, inventory.values(), reservation.values()]));
    const stamp = () => {
      if (ledger) db.run("INSERT OR REPLACE INTO ledger(id, identity, seal) VALUES(1, ?, ?)", [ledger, inventorySeal()!]);
    };
    if (existing && existing.seal !== inventorySeal()) throw new Error("translation-cache-invalid");
    if (reservation.get()) throw new Error("model-result-unconfirmed");
    const lookup = db.query<Row, [string, string, string, string]>(
      "SELECT * FROM translations WHERE base=? AND version=? AND path=? AND source=?");
    const validate = (row: Row) => {
      if (!Number.isSafeInteger(row.failures) || row.failures < 0 || row.digest !== rowDigest(row, !row.digest.startsWith("v2:"))) throw new Error("translation-cache-invalid");
    };
    // Verify the complete legacy source before changing the state pointer. Strict source
    // validation and copying happen later, only for identities in the live snapshots.
    if (options.from) {
      const source = db.query<Row, [string, string]>("SELECT * FROM translations WHERE base=? AND version=?").all(options.from, version);
      // Only a signed state pointing at this exact authenticated inventory can
      // prove that no draft was needed (or that none had been dispatched yet).
      if (!source.length && !options.ledger) throw new Error("translation-cache-invalid");
      for (const row of source) validate(row);
    }
    if (ledger && !existing) {
      for (const row of db.query<Row, []>("SELECT * FROM translations").all()) {
        if (row.digest.startsWith("v2:")) throw new Error("translation-cache-invalid");
        validate(row);
      }
      stamp();
    }
    const intermediate = options.from && db.query<Row, [string, string, string, string, string]>(
      "SELECT * FROM translations WHERE version=? AND path=? AND source=? AND base NOT IN (?, ?)");
    const write: TranslationCache["progress"]["save"] = (path, source, failures, accepted) => {
      const text = accepted === undefined ? null : JSON.stringify(accepted);
      const digest = rowDigest({ base, version, path, source, failures, accepted: text }, !signed);
      db.run(`INSERT INTO translations(base, version, path, source, failures, accepted, digest) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(base, version, path, source) DO UPDATE SET failures=excluded.failures, accepted=excluded.accepted, digest=excluded.digest`,
        [base, version, path, source, failures, text, digest]);
    };
    const progress: TranslationCache["progress"] = {
      read(path, source) {
        const current = lookup.get(base, version, path, source);
        if (current) validate(current);
        const prior = options.from && current?.accepted == null ? lookup.get(options.from, version, path, source) : undefined;
        if (prior) validate(prior);
        let row = current;
        if (prior && (!row || prior.accepted !== null || prior.failures > row.failures)) row = prior;
        // A -> B -> C may leave an older rejection at A and an accepted body
        // or a stricter rejection budget at B. A missing proof is never a miss.
        if (row?.accepted == null && options.from && intermediate) {
          for (const other of intermediate.all(version, path, source, base, options.from)) {
            validate(other);
            if (!options.ledger || !other.digest.startsWith("v2:") || !options.proveIntermediate || !/^[a-f0-9]{40}$/.test(other.base)) {
              throw new Error("translation-cache-invalid");
            }
            options.proveIntermediate(other.base);
            if (!row || other.accepted !== null || other.failures > row.failures) row = other;
            if (row.accepted !== null) break;
          }
        }
        if (!row) return;
        return {
          failures: retryBlocked && row.accepted === null && row.failures >= 3 ? 0 : row.failures,
          accepted: row.accepted === null ? undefined : parseStrictJSON(row.accepted),
          migrate: row.base !== base || (signed && !row.digest.startsWith("v2:")),
        };
      },
      // This transaction contains only prevalidated copies. No network request
      // or pending reservation can be part of a migration or its rollback.
      migrate: db.transaction(rows => {
        for (const row of rows) write(row.path, row.sourceHash, row.failures, row.accepted);
        stamp();
      }),
      begin: db.transaction((path: string, source: string, failures: number) => {
        db.run("INSERT INTO pending(id,base,version,path,source,failures) VALUES(1,?,?,?,?,?)", [base, version, path, source, failures]);
        stamp();
      }),
      save: db.transaction((path, source, failures, accepted) => {
        write(path, source, failures, accepted);
        db.run("DELETE FROM pending WHERE id=1 AND base=? AND version=? AND path=? AND source=?", [base, version, path, source]);
        stamp();
      }),
    };
    return { ledger, progress, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
