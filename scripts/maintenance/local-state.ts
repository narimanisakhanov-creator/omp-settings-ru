import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { lstat, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { asRecord, parseStrictJSON } from "./json";
import { stableVersion, validateBundle, type Candidate } from "./actions-bundle";
import { cacheSeal } from "./local-cache-seal";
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
  /** Present only on the authenticated, immutable stage layout. */
  runId?: string;
  /** The original signer of an unfinished bundle can differ after a controller reinstall. */
  receiptAnchor?: string;
  /** A technical commit may change base without changing the paid source. */
  fromBase?: string;
  ledger?: string;
  headSha?: string;
  stage: typeof stages[number];
  failures: number;
  retryAt?: number;
  reason?: string;
}

function parseState(text: string): LocalState {
  const row = asRecord(parseStrictJSON(text));
  if (!row || Object.keys(row).some(key => !["schemaVersion", "anchor", "baseSha", "version", "candidateVersion", "bundle", "bundleHash", "headSha", "stage", "failures", "retryAt", "reason", "runId", "receiptAnchor", "fromBase", "ledger", "seal"].includes(key)) ||
      row.schemaVersion !== 1 || !stages.some(stage => row.stage === stage) ||
      ![row.anchor, row.baseSha].every(v => typeof v === "string" && sha.test(v)) ||
      typeof row.version !== "string" || !stableVersion.test(row.version) ||
      typeof row.failures !== "number" || !Number.isSafeInteger(row.failures) || row.failures < 0 ||
      (row.headSha !== undefined && (typeof row.headSha !== "string" || !sha.test(row.headSha))) ||
      (row.candidateVersion !== undefined && (typeof row.candidateVersion !== "string" || !stableVersion.test(row.candidateVersion))) ||
      (row.bundle !== undefined && (typeof row.bundle !== "string" || !bundleName.test(row.bundle))) ||
      (row.runId !== undefined && (typeof row.runId !== "string" || !/^[1-9]\d{0,19}$/.test(row.runId) || !row.bundle)) ||
      (row.receiptAnchor !== undefined && (typeof row.receiptAnchor !== "string" || !sha.test(row.receiptAnchor) || !row.runId)) ||
      (row.fromBase !== undefined && (typeof row.fromBase !== "string" || !sha.test(row.fromBase) || !row.runId)) ||
      (row.ledger !== undefined && (typeof row.ledger !== "string" || !/^[a-f0-9]{64}$/.test(row.ledger) || !row.runId)) ||
      (row.bundleHash !== undefined && (typeof row.bundleHash !== "string" || !/^[a-f0-9]{64}$/.test(row.bundleHash))) ||
      (row.retryAt !== undefined && (typeof row.retryAt !== "number" || !Number.isSafeInteger(row.retryAt) || row.retryAt <= 0)) ||
      (row.reason !== undefined && (typeof row.reason !== "string" || !/^[a-zA-Z0-9:._-]{1,160}$/.test(row.reason)))) {
    throw new Error("local-state-invalid");
  }
  const { seal, ...state } = row;
  if (seal !== undefined || row.runId) {
    if (typeof seal !== "string" || seal !== cacheSeal("local-state-v1", JSON.stringify(state))) throw new Error("local-state-seal-invalid");
  }
  if (row.stage === "prepare" || row.stage === "translate" || row.stage === "verify") {
    if (!row.candidateVersion || !row.bundle || row.headSha ||
        Boolean(row.bundleHash) !== Boolean(row.runId && row.stage !== "prepare") || Boolean(row.runId) !== Boolean(row.ledger)) throw new Error("local-state-invalid");
  } else if (!row.headSha || (row.headSha !== row.baseSha && row.stage !== "released" && (!row.bundle || !row.bundleHash || !row.candidateVersion))) {
    throw new Error("local-state-invalid");
  }
  return state as unknown as LocalState;
}

export async function readLocalState(root: string): Promise<LocalState | undefined> {
  const path = join(root, "local-state.json");
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error("local-state-invalid");
    return parseState(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function saveLocalState(root: string, state: LocalState): Promise<void> {
  const seal = cacheSeal("local-state-v1", JSON.stringify(state));
  const text = JSON.stringify({ ...state, seal }) + "\n";
  if (Buffer.byteLength(text) > 4096) throw new Error("local-state-invalid");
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

export type CandidateStage = "prepare" | "translate" | "verify";
export type StageCursor = { stage: CandidateStage; runId: string; bundleHash?: string; version: string; anchor?: string };

async function plainDirectory(path: string): Promise<boolean> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return false;
  if (!stat.isDirectory() || relative(path, await realpath(path))) throw new Error("local-bundle-unsafe");
  return true;
}

// A reinstalled controller can resume a bundle owned by a previous authenticated anchor.
async function stageManifest(directory: string, stage: CandidateStage, anchor = process.env.OMP_LOCAL_ACCEPTED_SHA) {
  const root = join(directory, "candidate");
  if (!await plainDirectory(root)) throw new Error("local-candidate-missing");
  const path = join(root, "candidate.json");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error("local-candidate-manifest-invalid");
  const bytes = await readFile(path);
  const candidate = await validateBundle(root);
  if (!Bun.deepEquals(candidate, parseStrictJSON(bytes.toString("utf8"))) || candidate.runAttempt !== "1" ||
      Boolean(candidate.headSha) !== (stage === "verify") || !candidate.files.some(file => file.path === "input.json") ||
      candidate.files.some(file => file.path !== "input.json" && !file.path.startsWith("data/") &&
        !(stage === "verify" && ["candidate.bundle", "candidate.patch", "proof.json"].includes(file.path)))) throw new Error("local-candidate-manifest-invalid");
  for (const file of candidate.files) if ((await lstat(join(root, file.path))).nlink !== 1) throw new Error("local-bundle-unsafe");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const bundle = basename(dirname(directory));
  if (!anchor || !sha.test(anchor) || !bundleName.test(bundle)) throw new Error("local-candidate-origin-invalid");
  const seal = cacheSeal("local-stage-v1", JSON.stringify([anchor, bundle, stage, hash]));
  if (!seal) throw new Error("local-cache-key-unavailable");
  return { root, candidate, hash, seal };
}

/** A worker publishes an entire immutable directory, including the receipt, before IPC.
 * Partial writes stay under an unguessable work-* sibling, never at a resumable path. */
export async function publishStage(work: string, stage: CandidateStage, anchor?: string): Promise<void> {
  const directory = dirname(work);
  const container = dirname(directory);
  if (basename(work) !== "candidate" || !/^work-[\w-]+$/.test(basename(directory)) || !await plainDirectory(container) ||
      !await plainDirectory(directory) || await plainDirectory(join(container, stage))) throw new Error("local-bundle-unsafe");
  const { seal, candidate } = await stageManifest(directory, stage, anchor);
  for (const path of ["candidate.json", ...candidate.files.map(file => file.path)]) {
    const handle = await open(join(work, path), "r+");
    try { await handle.sync(); } finally { await handle.close(); }
  }
  const file = await open(join(directory, "seal"), "wx", 0o600);
  try { await file.writeFile(seal); await file.sync(); } finally { await file.close(); }
  await rename(directory, join(container, stage));
}

export async function readStage(container: string, stage: CandidateStage, expected: {
  repository: string; baseSha: string; upstreamVersion: string; version: string; runId: string; anchor?: string;
}): Promise<{ root: string; candidate: Candidate; hash: string } | undefined> {
  const directory = join(container, stage);
  if (!await plainDirectory(container) || !await plainDirectory(directory)) return;
  const path = join(directory, "seal");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64 || (await readdir(directory)).sort().join(",") !== "candidate,seal") throw new Error("local-bundle-unsafe");
  const { root, candidate, hash, seal } = await stageManifest(directory, stage, expected.anchor);
  if (seal !== await readFile(path, "utf8")) throw new Error("local-candidate-seal-invalid");
  if (candidate.repository !== expected.repository || candidate.baseSha !== expected.baseSha || candidate.upstreamVersion !== expected.upstreamVersion ||
      candidate.releaseVersion !== expected.version || candidate.runId !== expected.runId) throw new Error("local-candidate-origin-invalid");
  return { root, candidate, hash };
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
  const transient = /^(?:(?:github|registry)-network-unavailable|marketplace-github-api-failed:(?:429|5\d\d|dns|connection-refused|connection-reset|timeout))$/.test(reason);
  if (stage !== "publish" && (reason === "model-result-unconfirmed" || /^model-http-(?:408|5\d\d)$/.test(reason))) {
    return { ...state, reason: "model-result-unconfirmed", failures, retryAt: undefined };
  }
  const retryAt = denied ? now + 6 * hour : stage === "publish" ? now + (failures >= 3 ? 24 : 1) * hour
    : failures < 2 && (transient || classifyOutcomeReason(reason, stage)) ? now + hour : undefined;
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
  next: (pinned?: string) => Promise<string | undefined>, now: number, retryBlocked: boolean,
): Promise<TickPlan> {
  const order = compareVersions(version, served.version);
  if (order < 0) throw new Error("marketplace-index-downgrade");
  if (previous?.stage === "released" && previous.headSha === baseSha && (order !== 0 || served.sha !== baseSha)) throw new Error("marketplace-index-conflict");
  const pending = previous && previous.stage !== "released" && (previous.baseSha === baseSha || previous.headSha === baseSha) ? previous : undefined;
  const [major, minor] = version.split(".");
  const release = `${major}.${BigInt(minor!) + 1n}.0`;
  // A preflight failure still owns the queue, even though its commit must be rebuilt
  // on the new base. A possibly completed push must instead be reconciled first.
  if (!pending && previous?.headSha && previous.stage !== "released" &&
      (previous.stage !== "check" || !previous.runId || previous.version !== release)) {
    throw new Error("local-release-ref-mismatch");
  }
  const technical = !pending && previous?.version === release && previous.stage !== "released" ? previous : undefined;
  // A candidate for the *next* minor was admitted only while this base was published.
  // A stale or regressed channel must not replace its checkpoint with a release of the base.
  if (order > 0 && pending && pending.version !== version) throw new Error("marketplace-index-conflict");
  if (pending && !retryBlocked && pending.retryAt && pending.retryAt > now) return { decision: "cooldown", version: pending.version, reason: pending.reason };
  if (pending && !pending.headSha && !pending.runId && !pending.reason && (!retryBlocked || pending.stage === "translate")) {
    return { decision: "blocked", version: pending.version, reason: "preparation-interrupted" };
  }
  // A push or publish may have succeeded even if the previous process never received the response.
  if (order > 0 || pending?.headSha === baseSha) {
    if (order === 0 && served.sha !== baseSha) throw new Error("marketplace-index-conflict");
    return { decision: "resume", version };
  }
  const prior = pending ?? technical;
  // A signed candidate pins selection, but not availability. Check live metadata only
  // after cooldown and payment gates, and never fall through to a newer version.
  const confirmPinned = async () => {
    if (prior?.runId && (!prior.candidateVersion || await next(prior.candidateVersion) !== prior.candidateVersion)) {
      throw new Error("local-release-identity-mismatch");
    }
  };
  if (pending?.headSha) {
    await confirmPinned();
    return { decision: "recover", version: pending.version, candidateVersion: pending.candidateVersion };
  }
  const candidateVersion = prior?.runId ? prior.candidateVersion : await next();
  if (!candidateVersion) return { decision: "no-work", version };
  if (prior?.candidateVersion === candidateVersion) {
    if (prior.version !== release) throw new Error("local-release-identity-mismatch");
    if (!retryBlocked && prior.retryAt && prior.retryAt > now) return { decision: "cooldown", version: release, reason: prior.reason };
    if (prior.reason === "model-result-unconfirmed" || (prior.stage === "translate" && /^model-http-(?:408|5\d\d)$/.test(prior.reason ?? "")) ||
        (!prior.runId && !prior.reason && prior.stage === "translate") ||
        (!retryBlocked && !prior.retryAt && (prior.reason || !prior.runId))) {
      return { decision: "blocked", version: release, candidateVersion, reason: prior.reason ?? "preparation-interrupted" };
    }
  }
  await confirmPinned();
  return { decision: "prepare", version: release, candidateVersion };
}
