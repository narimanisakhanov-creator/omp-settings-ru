import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { asRecord, parseStrictJSON } from "./json";
import { stableVersion } from "./actions-bundle";
import { compareVersions } from "./policy";
import { classifyOutcomeReason, isTranslationAccessDenial } from "./outcome";

const stages = ["prepare", "translate", "verify", "check", "push", "publish", "released"] as const;
const sha = /^[a-f0-9]{40}$/;
const bundleName = /^bundle-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hour = 3_600_000;

/** Private, atomic checkpoint. Only a verified head can authorize a subsequent main. */
export interface LocalState {
  schemaVersion: 1;
  anchor: string;
  baseSha: string;
  version: string;
  candidateVersion?: string;
  bundle?: string;
  bundleHash?: string;
  headSha?: string;
  stage: typeof stages[number];
  failures: number;
  retryAt?: number;
  reason?: string;
}

function parseState(text: string): LocalState {
  const row = asRecord(parseStrictJSON(text));
  if (!row || Object.keys(row).some(key => !["schemaVersion", "anchor", "baseSha", "version", "candidateVersion", "bundle", "bundleHash", "headSha", "stage", "failures", "retryAt", "reason"].includes(key)) ||
      row.schemaVersion !== 1 || !stages.some(stage => row.stage === stage) ||
      ![row.anchor, row.baseSha].every(v => typeof v === "string" && sha.test(v)) ||
      typeof row.version !== "string" || !stableVersion.test(row.version) ||
      typeof row.failures !== "number" || !Number.isSafeInteger(row.failures) || row.failures < 0 ||
      (row.headSha !== undefined && (typeof row.headSha !== "string" || !sha.test(row.headSha))) ||
      (row.candidateVersion !== undefined && (typeof row.candidateVersion !== "string" || !stableVersion.test(row.candidateVersion))) ||
      (row.bundle !== undefined && (typeof row.bundle !== "string" || !bundleName.test(row.bundle))) ||
      (row.bundleHash !== undefined && (typeof row.bundleHash !== "string" || !/^[a-f0-9]{64}$/.test(row.bundleHash))) ||
      (row.retryAt !== undefined && (typeof row.retryAt !== "number" || !Number.isSafeInteger(row.retryAt) || row.retryAt <= 0)) ||
      (row.reason !== undefined && (typeof row.reason !== "string" || !/^[a-zA-Z0-9:._-]{1,160}$/.test(row.reason)))) {
    throw new Error("local-state-invalid");
  }
  if (row.stage === "prepare" || row.stage === "translate" || row.stage === "verify") {
    if (!row.candidateVersion || !row.bundle || row.headSha || row.bundleHash) throw new Error("local-state-invalid");
  } else if (!row.headSha || (row.headSha !== row.baseSha && row.stage !== "released" && (!row.bundle || !row.bundleHash || !row.candidateVersion))) {
    throw new Error("local-state-invalid");
  }
  return row as unknown as LocalState;
}

export async function readLocalState(root: string): Promise<LocalState | undefined> {
  const path = join(root, "local-state.json");
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 4096) throw new Error("local-state-invalid");
    return parseState(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function saveLocalState(root: string, state: LocalState): Promise<void> {
  const text = JSON.stringify(state) + "\n";
  parseState(text);
  const path = join(root, `local-state-${randomUUID()}.tmp`);
  const file = await open(path, "wx", 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.sync();
    } finally { await file.close(); }
    await rename(path, join(root, "local-state.json"));
  } catch (error) {
    try { await rm(path, { force: true }); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "local-checkpoint-cleanup-failed"); }
    throw error;
  }
}

/** A manual CLI invocation and the scheduled task share the same exclusion boundary. */
export async function withLocalLock<T>(root: string, run: () => Promise<T>): Promise<T | undefined> {
  // An OS-backed lock is released on process death. No stale PID to guess or delete after a power loss.
  const db = new Database(join(root, "local-tick.sqlite"), { create: true });
  try {
    try { db.run("BEGIN IMMEDIATE"); }
    catch (error) {
      if (asRecord(error)?.code === "SQLITE_BUSY") return undefined;
      throw error;
    }
    return await run();
  } finally { db.close(); }
}

export function failureState(state: LocalState, reason: string, now: number): LocalState {
  if (reason === "maintenance-paused") return { ...state, reason, retryAt: now };
  // Before verification, retry only explicitly classified failures. Do not silently buy a new translation.
  const stage = state.stage === "check" || state.stage === "push" || state.stage === "released" ? "publish" : state.stage;
  const denied = isTranslationAccessDenial(reason, stage);
  const failures = state.failures + (denied ? 0 : 1);
  const retryAt = denied ? now + 6 * hour : stage === "publish" ? now + (failures >= 3 ? 24 : 1) * hour
    : failures < 2 && classifyOutcomeReason(reason, stage) ? now + hour : undefined;
  return { ...state, reason, failures, retryAt };
}

export interface TickPlan {
  decision: "no-work" | "resume" | "recover" | "prepare" | "cooldown" | "blocked";
  version: string;
  candidateVersion?: string;
  reason?: string;
}

export async function planLocalTick(
  baseSha: string, version: string, served: { version: string; sha: string }, previous: LocalState | undefined,
  next: () => Promise<string | undefined>, now: number, retryBlocked: boolean,
): Promise<TickPlan> {
  const order = compareVersions(version, served.version);
  if (order < 0) throw new Error("marketplace-index-downgrade");
  if (previous?.stage === "released" && previous.headSha === baseSha && (order !== 0 || served.sha !== baseSha)) throw new Error("marketplace-index-conflict");
  const pending = previous && previous.stage !== "released" && (previous.baseSha === baseSha || previous.headSha === baseSha) ? previous : undefined;
  // A candidate for the *next* minor was admitted only while this base was published.
  // A stale or regressed channel must not replace its checkpoint with a release of the base.
  if (order > 0 && pending && pending.version !== version) throw new Error("marketplace-index-conflict");
  if (pending && !retryBlocked) {
    if (pending.retryAt && pending.retryAt > now) return { decision: "cooldown", version: pending.version, reason: pending.reason };
    // An interrupted paid stage has no known outcome. Only an explicit retry can reopen it.
    if (!pending.headSha && !pending.reason) return { decision: "blocked", version: pending.version, reason: "preparation-interrupted" };
  }
  // A push or publish may have succeeded even if the previous process never received the response.
  if (order > 0 || pending?.headSha === baseSha) {
    if (order === 0 && served.sha !== baseSha) throw new Error("marketplace-index-conflict");
    return { decision: "resume", version };
  }
  if (pending?.headSha) return { decision: "recover", version: pending.version, candidateVersion: pending.candidateVersion };
  const candidateVersion = await next();
  if (!candidateVersion) return { decision: "no-work", version };
  if (!retryBlocked && pending?.candidateVersion === candidateVersion && !pending.retryAt) {
    return { decision: "blocked", version: pending.version, candidateVersion, reason: pending.reason };
  }
  const [major, minor] = version.split(".");
  return { decision: "prepare", version: `${major}.${BigInt(minor!) + 1n}.0`, candidateVersion };
}
