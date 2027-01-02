import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { checkLocalRelease, checkPublishedSource, requireLocalGitleaks } from "./local-release-check";
import { preflightLocalRelease, publishLocalRelease, readPublicChannel } from "./local-publish";
import { git, validateBundle } from "./maintenance/actions-bundle";
import { confirmLocalVersion, nextLocalVersion, prepareLocalCandidate, recoverLocalCandidate } from "./maintenance/local-candidate";
import { acceptedJSON, checkPublisher, cloneAccepted, mainSha, pushReleaseRefs, releaseRefs, REPOSITORY } from "./maintenance/local-git";
import { failureState, planLocalTick, readLocalState, readStage, saveLocalState, withLocalLock, type LocalState, type TickPlan } from "./maintenance/local-state";
import { openTranslations } from "./maintenance/local-translations";
import { progress, startProgress } from "./maintenance/local-progress";
import { asRecord, parseStrictJSON } from "./maintenance/json";
import { SUPPORTED_HOSTS } from "./maintenance/paths";
import { GIT_NULL_CONFIG } from "./maintenance/policy";
import { sha256Bytes } from "./marketplace-catalog";
import { removeOwnedTemp, withOwnedTemp } from "./owned-temp";
import { packageIdentity } from "./release-actions";

interface Options { apply: boolean; retryBlocked: boolean; root: string }
interface Result {
  decision: TickPlan["decision"] | "released" | "identical" | "busy" | "paused" | "error";
  baseSha?: string;
  version?: string;
  candidateVersion?: string;
  reason?: string;
  headSha?: string;
}
const modelKeys = ["MAINTENANCE_BASE_URL", "MAINTENANCE_MODEL", "MAINTENANCE_API_KEY"];

export function localOptions(args: readonly string[]): Options {
  const options = new Set<string>();
  const runtime = join(process.env.LOCALAPPDATA || join(homedir(), ".local", "state"), "omp-settings-ru", "maintenance");
  let root = runtime;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (options.has(flag) || !["--apply", "--dry-run", "--retry-blocked", "--state-dir"].includes(flag)) throw new Error("local-options-invalid");
    options.add(flag);
    if (flag === "--state-dir") {
      const path = args[++i];
      if (!path || !isAbsolute(path)) throw new Error("local-state-dir-invalid");
      root = resolve(path);
    }
  }
  const apply = options.has("--apply");
  const retryBlocked = options.has("--retry-blocked");
  if ((apply && options.has("--dry-run")) || (!apply && retryBlocked)) throw new Error("local-options-conflict");
  if (apply && resolve(root) !== resolve(runtime)) throw new Error("local-state-dir-mismatch");
  return { apply, retryBlocked, root };
}

async function paused(root: string) {
  const flag = process.env.MAINTENANCE_PAUSED;
  if (flag && flag !== "true" && flag !== "false") throw new Error("maintenance-pause-invalid");
  if (flag === "true") return true;
  try { await lstat(join(root, "PAUSED")); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function sanitize(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^(?:local|maintenance|marketplace|release|candidate|model|prepare|translate|registry|native|companion|lock|support|git|verification|verify|trusted|fixed|distribution|installed|artifact|package|snapshot|gitleaks|measurement|accepted|source|repository|updater|github)-[a-zA-Z0-9:._-]{1,140}$/.test(message) ? message : "local-operation-failed";
}

function isolatedEnvironment() {
  if (process.env.GITHUB_ACTIONS || process.env.CI) throw new Error("local-controller-required");
  const model = Object.fromEntries(modelKeys.map(key => [key, process.env[key]]));
  delete process.env.OMP_LOCAL_PROGRESS_DIR;
  delete process.env.OMP_LOCAL_CACHE_DIR;
  // Only the translator receives model credentials. Git and gh use the signed-in desktop account.
  for (const key of Object.keys(process.env)) {
    if (key !== "MAINTENANCE_PAUSED" && /TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION|CREDENTIAL|^(?:MAINTENANCE_|GH_|GITHUB_|GIT_|SSH_ASKPASS|NODE_OPTIONS|BUN_OPTIONS|NPM_CONFIG_|BUN_CONFIG_)/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "false", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG, GIT_NO_REPLACE_OBJECTS: "1" });
  return model;
}

async function acceptedAnchor(root: string): Promise<string> {
  const installed = process.env.OMP_LOCAL_ACCEPTED_SHA;
  const directory = resolve(import.meta.dir, "../..");
  const digest = basename(directory);
  if (!installed || !/^[a-f0-9]{40}$/.test(installed) || !/^[a-f0-9]{64}$/.test(digest) ||
      relative(join(root, "trusted", digest, "snapshot", "scripts"), import.meta.dir)) throw new Error("local-installed-controller-required");
  const bytes = await readFile(join(directory, "config.json"));
  if (sha256Bytes(bytes) !== digest) throw new Error("local-controller-anchor-invalid");
  const config = asRecord(parseStrictJSON(bytes.toString("utf8")));
  if (config?.schemaVersion !== 2 || config.repository !== REPOSITORY || config.branch !== "main" || config.acceptedSha !== installed ||
      asRecord(config.files)?.["scripts/maintenance-local.ts"] !== sha256Bytes(await readFile(import.meta.path))) throw new Error("local-controller-anchor-invalid");
  return installed;
}

export function requireAcceptedBase(anchor: string, base: string, previous: LocalState | undefined): void {
  if (previous?.anchor !== anchor) {
    if (base !== anchor) throw new Error("local-controller-update-required");
    return;
  }
  // Only a recorded push may advance main. Never follow unrelated code or a rollback after publication.
  if (previous.baseSha === base && previous.stage !== "released" && previous.stage !== "publish") return;
  if (previous.headSha !== base || !["push", "publish", "released"].includes(previous.stage)) throw new Error("local-controller-update-required");
}

async function bundleDirectory(root: string, bundle: string): Promise<string | undefined> {
  const container = join(root, bundle);
  const directory = join(container, "candidate");
  for (const path of [container, directory]) {
    try {
      if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) throw new Error("local-bundle-unsafe");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  return directory;
}

// A worker can seal an archive and die before its IPC reply. This only selects recovery:
// the independent recovery worker must still revalidate the commit, patch, proof and inputs.
async function sealedCheckpoint(root: string, state: LocalState): Promise<LocalState> {
  if (state.runId && (state.stage === "prepare" || state.stage === "translate" || state.stage === "verify")) {
    const container = join(root, state.bundle!);
    const expected = { repository: REPOSITORY, baseSha: state.baseSha, upstreamVersion: state.candidateVersion!, version: state.version,
      runId: state.runId, anchor: state.receiptAnchor ?? state.anchor };
    if (state.stage !== "prepare") {
      const input = await readStage(container, state.stage === "translate" ? "prepare" : "translate", expected);
      if (!input || input.hash !== state.bundleHash) throw new Error("local-candidate-hash-mismatch");
    }
    // A receipt can close the narrow window between publishing the stage and acknowledging
    // it to the lock owner. It must never override an already recorded refusal.
    if (state.reason) return state;
    const done = await readStage(container, state.stage, expected);
    if (!done) return state;
    const stage = state.stage === "prepare" ? "translate" : state.stage === "translate" ? "verify" : "check";
    return { ...state, stage, bundleHash: done.hash, headSha: done.candidate.headSha };
  }
  // Legacy layouts have no authenticated intermediate snapshot. Only a complete head can
  // enter independent recovery, never the alreadyVerified fast path.
  if (state.stage !== "verify" || !state.bundle || state.reason) return state;
  const directory = await bundleDirectory(root, state.bundle);
  if (!directory) return state;
  const path = join(directory, "candidate.json");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("local-candidate-manifest-invalid");
  const bytes = await readFile(path);
  if (!asRecord(parseStrictJSON(bytes.toString("utf8")))?.headSha) return state;
  const candidate = await validateBundle(directory);
  if (!candidate.headSha || candidate.baseSha !== state.baseSha || candidate.repository !== REPOSITORY ||
      candidate.releaseVersion !== state.version || candidate.upstreamVersion !== state.candidateVersion || candidate.runAttempt !== "1") {
    throw new Error("local-candidate-head-mismatch");
  }
  return { ...state, stage: "check", headSha: candidate.headSha, bundleHash: sha256Bytes(bytes) };
}

// A missing archive is harmless once the exact commit is already in main.
async function reclaimBundle(root: string, state: LocalState): Promise<void> {
  if (!state.bundle || !state.bundleHash) return;
  if (state.runId) {
    const container = join(root, state.bundle);
    if (!(await lstat(container)).isDirectory() || relative(container, await realpath(container))) throw new Error("local-bundle-unsafe");
    const directory = await bundleDirectory(container, "verify");
    if (!directory) return;
    const candidate = await validateBundle(directory);
    if (candidate.headSha !== state.headSha) throw new Error("local-candidate-head-mismatch");
    const expected = { repository: REPOSITORY, baseSha: candidate.baseSha, upstreamVersion: candidate.upstreamVersion, version: state.version,
      runId: state.runId, anchor: state.receiptAnchor ?? state.anchor };
    for (const stage of ["verify", "translate", "prepare"] as const) {
      const saved = await readStage(container, stage, expected);
      if (!saved || stage === "verify" && saved.hash !== state.bundleHash) throw new Error("local-candidate-hash-mismatch");
      await removeOwnedTemp(join(container, stage));
    }
    await rmdir(container);
    return;
  }
  const directory = await bundleDirectory(root, state.bundle);
  if (!directory) return;
  const manifest = join(directory, "candidate.json");
  if (!(await lstat(manifest)).isFile() || sha256Bytes(await readFile(manifest)) !== state.bundleHash) throw new Error("local-candidate-hash-mismatch");
  const candidate = await validateBundle(directory);
  if (candidate.repository !== REPOSITORY || candidate.headSha !== state.headSha || candidate.releaseVersion !== state.version) throw new Error("local-candidate-head-mismatch");
  await removeOwnedTemp(directory);
  await rmdir(join(root, state.bundle));
}

function translationLineage(checkout: string, from: string, target: string): (base: string) => void {
  const proven = new Set<string>();
  const prove = (base: string) => {
    if (proven.has(base)) return;
    if (base !== from) git(checkout, ["merge-base", "--is-ancestor", from, base]);
    git(checkout, ["merge-base", "--is-ancestor", base, target]);
    if (git(checkout, ["diff", "--name-only", "--no-renames", base, target, "--", "docs/glossary.md", "src/source.ts", "src/source-templates.ts", "src/translations/ru-catalog.json"])) {
      throw new Error("local-translation-inputs-changed");
    }
    proven.add(base);
  };
  prove(from);
  return prove;
}

async function tick(options: Options, model: Readonly<Record<string, string | undefined>>, installed?: string): Promise<Result> {
  const { root, apply, retryBlocked } = options;
  if (await paused(root)) return { decision: "paused" };
  const saved = await readLocalState(root);
  const baseSha = mainSha();
  const anchor = installed ?? process.env.OMP_LOCAL_ACCEPTED_SHA ?? baseSha;
  if (apply) requireAcceptedBase(anchor, baseSha, saved);
  // Reinstalling at the very same base must not reset a pending translation or a retry budget.
  const previous = saved?.baseSha === baseSha ? await sealedCheckpoint(root, saved) : saved;
  const manifest = asRecord(acceptedJSON(baseSha, "package.json"));
  if (!manifest || manifest.name !== "omp-settings-ru" || manifest.private !== true || typeof manifest.version !== "string") throw new Error("local-manifest-invalid");
  const { version } = packageIdentity(manifest, manifest.version);
  const served = await readPublicChannel(REPOSITORY);
  const plan = await planLocalTick(baseSha, version, served, previous, async pinned => {
    if (!pinned) return nextLocalVersion(manifest, acceptedJSON(baseSha, SUPPORTED_HOSTS));
    await confirmLocalVersion(pinned);
    return pinned;
  }, Date.now(), retryBlocked);
  if (!apply || ["blocked", "cooldown", "no-work"].includes(plan.decision)) return { ...plan, baseSha };
  if (manifest.packageManager !== `bun@${Bun.version}`) throw new Error("local-bun-version-mismatch");
  await startProgress(root, plan.version);
  progress("preflight", "waiting-publisher");
  requireLocalGitleaks();
  checkPublisher();
  const guard = async (target: string, tag?: string, checkout?: string) => {
    if (await paused(root)) throw new Error("maintenance-paused");
    if (mainSha() !== target) throw new Error("local-base-drift");
    if (tag && checkout) {
      const live = releaseRefs(checkout, tag);
      if (live.mainSha !== target || live.tagSha !== target) throw new Error("local-release-ref-mismatch");
    }
    checkPublisher();
    if (await paused(root)) throw new Error("maintenance-paused");
  };
  return withOwnedTemp("omp-local-tick-", async scratch => {
    progress("clone", "waiting-remote");
    const { checkout, policy } = await cloneAccepted(scratch, baseSha, anchor, served.sha);
    const candidateVersion = plan.candidateVersion;
    const live = releaseRefs(checkout, `v${plan.version}`);
    if (live.mainSha !== baseSha) throw new Error("local-base-drift");
    if (live.tagSha && (candidateVersion || live.tagSha !== baseSha)) throw new Error("local-release-tag-conflict");
    const matching = previous?.version === plan.version && previous.stage !== "released" &&
      (candidateVersion ? previous.candidateVersion === candidateVersion : previous.headSha === baseSha);
    // An authenticated old receipt may belong to a controller that already
    // advanced main. A new installation still needs a fresh proof of descent.
    if (matching && candidateVersion && previous.runId && previous.baseSha === baseSha && previous.anchor !== anchor) {
      git(checkout, ["merge-base", "--is-ancestor", previous.anchor, baseSha]);
    }
    const continuation = matching && previous.baseSha === baseSha && previous.runId && !previous.headSha ? previous : undefined;
    const bundle = candidateVersion ? (plan.decision === "recover" ? previous!.bundle! : continuation?.bundle ?? `bundle-${randomUUID()}`) : undefined;
    const retained = plan.decision === "resume" && matching && previous.headSha === baseSha ? previous.bundle : undefined;
    let guardFailure: unknown;
    let checkpointFailed = false;
    let state: LocalState = {
      schemaVersion: 1, anchor, baseSha, version: plan.version,
      failures: matching && !retryBlocked ? previous.failures : 0,
      stage: "check", headSha: baseSha,
    };
    const record = async (update: Partial<LocalState>) => {
      const next = { ...state, ...update };
      try { await saveLocalState(root, next); }
      catch (error) { checkpointFailed = true; throw error; }
      state = next;
    };
    try {
      let headSha = baseSha;
      if (candidateVersion && bundle) {
        const container = join(root, bundle);
        const path = join(container, "candidate");
        const manifestPath = join(path, "candidate.json");
        if (plan.decision === "recover") {
          progress("recover", "validating-bundle");
          const prior = previous!;
          let archive = path;
          if (prior.runId) {
            const sealed = await readStage(container, "verify", { repository: REPOSITORY, baseSha, upstreamVersion: candidateVersion,
              version: plan.version, runId: prior.runId, anchor: prior.receiptAnchor ?? prior.anchor });
            if (!sealed || sealed.hash !== prior.bundleHash || sealed.candidate.headSha !== prior.headSha) throw new Error("local-candidate-hash-mismatch");
            archive = sealed.root;
          } else if (!await bundleDirectory(root, bundle) || !(await lstat(manifestPath)).isFile() ||
              sha256Bytes(await readFile(manifestPath)) !== prior.bundleHash) throw new Error("local-candidate-hash-mismatch");
          state = { ...prior, stage: "check", reason: undefined, retryAt: undefined };
          await guard(baseSha);
          headSha = await recoverLocalCandidate(checkout, archive, baseSha, candidateVersion, policy, state.bundleHash);
          if (headSha !== state.headSha || sha256Bytes(await readFile(join(archive, "candidate.json"))) !== state.bundleHash) throw new Error("local-candidate-head-mismatch");
          await record({});
        } else {
          const from = matching ? previous.fromBase ?? (previous.baseSha !== baseSha && (previous.runId || previous.stage !== "prepare") ? previous.baseSha : undefined) : undefined;
          // A receipt on B is not proof of A -> B -> C. Verify both edges in
          // this clone, and compare the actual translation inputs at every base.
          const proveIntermediate = from ? translationLineage(checkout, from, baseSha) : undefined;
          if (matching && previous.baseSha !== baseSha) proveIntermediate?.(previous.baseSha);
          const cache = openTranslations(root, baseSha, candidateVersion, false, { from, ledger: matching ? previous.ledger : undefined, proveIntermediate });
          const ledger = cache.ledger;
          cache.close();
          if (!ledger) throw new Error("local-cache-key-unavailable");
          const stage = continuation?.stage ?? "prepare";
          if (stage !== "prepare" && stage !== "translate" && stage !== "verify") throw new Error("local-state-invalid");
          const runId = continuation?.runId ?? String(Date.now());
          if (!continuation) await mkdir(container, { mode: 0o700 });
          await record({ stage, candidateVersion, bundle, headSha: undefined, bundleHash: continuation?.bundleHash, runId, fromBase: from, ledger,
            anchor: continuation?.anchor ?? anchor, receiptAnchor: continuation?.receiptAnchor });
          headSha = await prepareLocalCandidate(checkout, path, baseSha, candidateVersion, policy, async next => {
            if (state.stage !== next) {
              const advanced = await sealedCheckpoint(root, state);
              if (advanced.stage !== next) throw new Error("local-candidate-stage-mismatch");
              await record(advanced);
            }
            progress(next, "waiting-refs");
            try { await guard(baseSha); }
            catch (error) { guardFailure = error; throw error; }
            progress(next);
          }, model, { root, retryBlocked, paused: () => paused(root), checkpoint: { stage, version: plan.version, runId, bundleHash: state.bundleHash,
            anchor: state.receiptAnchor ?? state.anchor, ledger, from, proveIntermediate } });
          const checked = await sealedCheckpoint(root, state);
          if (checked.stage !== "check" || checked.headSha !== headSha) throw new Error("local-candidate-head-mismatch");
          await record(checked);
        }
        git(checkout, ["checkout", "--detach", "--quiet", headSha]);
      } else {
        // The clone, not a local archive, is now the source of truth for resuming a pushed release.
        await record({ bundle: retained, bundleHash: retained ? previous?.bundleHash : undefined, runId: retained ? previous?.runId : undefined,
          receiptAnchor: retained && previous?.runId ? previous.receiptAnchor ?? previous.anchor : undefined });
      }
      progress("check");
      await guard(baseSha);
      const staging = join(scratch, "assets");
      const checks = join(scratch, "checks");
      await Promise.all([mkdir(staging), mkdir(checks)]);
      const checked = await checkLocalRelease(checkout, staging, checks, headSha, plan.decision === "prepare");
      const { release } = checked;
      if (release.version !== plan.version || release.commitSha !== headSha || (candidateVersion && release.hostVersion !== candidateVersion)) throw new Error("local-release-identity-mismatch");
      progress("check", "waiting-preflight");
      await preflightLocalRelease(release);
      await guard(baseSha);
      progress("push", "waiting-refs");
      // Only after independent verification and live ref checks may the new
      // controller own the push. Keep the signer for recovery and safe cleanup.
      await record({ stage: "push", anchor, receiptAnchor: state.runId && state.anchor !== anchor ? state.receiptAnchor ?? state.anchor : state.receiptAnchor });
      if (await paused(root)) throw new Error("maintenance-paused");
      await pushReleaseRefs(checkout, baseSha, headSha, release.tag);
      const confirmed = () => guard(headSha, release.tag, checkout);
      await confirmed();
      await record({ stage: "publish" });
      progress("publish", "waiting-source");
      await checkPublishedSource(checkout, checked, checks);
      progress("publish", "waiting-remote");
      const decision = await publishLocalRelease(release, confirmed);
      const published = state;
      await record({ stage: "released", failures: 0, bundle: undefined, bundleHash: undefined, runId: undefined,
        ledger: undefined, fromBase: undefined, receiptAnchor: undefined });
      const result = { decision, baseSha, headSha, version: release.version, candidateVersion: release.hostVersion };
      try { await reclaimBundle(root, published); }
      catch { return { ...result, reason: "local-bundle-cleanup-failed" }; }
      return result;
    } catch (error) {
      // An uncertain checkpoint is not permission to overwrite it again, or to discard its archive.
      if (checkpointFailed) return { decision: "error", baseSha, reason: "local-checkpoint-failed", version: plan.version };
      const reason = sanitize(guardFailure ?? error);
      // A failed migration or missing ledger must not destroy the last pointer or its budget.
      if (candidateVersion && !state.bundle) {
        // A death during dispatch leaves only the SQLite reservation. Surface that refusal
        // to the next precheck without replacing the old base, receipt, or budget.
        if (reason === "model-result-unconfirmed" && matching && previous.reason !== reason) {
          await saveLocalState(root, { ...previous, reason, retryAt: undefined });
        }
        return { decision: reason === "model-result-unconfirmed" ? "blocked" : "error", baseSha, reason, version: plan.version };
      }
      const checkpoint = await sealedCheckpoint(root, state);
      const lostAck = checkpoint.stage !== state.stage && (reason === "candidate-worker-failed" || reason === "candidate-worker-timeout");
      await saveLocalState(root, lostAck && !checkpoint.headSha ? checkpoint : failureState(checkpoint, reason, Date.now()));
      return { decision: reason === "maintenance-paused" ? "paused" : "error", baseSha, reason, version: plan.version };
    }
  });
}

async function main(): Promise<Result> {
  const options = localOptions(process.argv.slice(2));
  const model = isolatedEnvironment();
  if (!options.apply) return tick(options, model);
  if (await paused(options.root)) return { decision: "paused" };
  const installed = await acceptedAnchor(options.root);
  if (!(await lstat(options.root)).isDirectory() || relative(options.root, await realpath(options.root))) throw new Error("local-state-dir-invalid");
  return (await withLocalLock(options.root, async () => {
    try {
      const result = await tick(options, model, installed);
      progress(result.decision, result.reason);
      return result;
    } catch (error) {
      progress("error", sanitize(error));
      throw error;
    }
  })) ?? { decision: "busy" };
}

if (import.meta.main) {
  const result = await main().catch((error): Result => ({ decision: "error", reason: sanitize(error) }));
  console.log(JSON.stringify(result));
  if (result.decision === "error" || result.decision === "blocked") process.exitCode = 1;
}
