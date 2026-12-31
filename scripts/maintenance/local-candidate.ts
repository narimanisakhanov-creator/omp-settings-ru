import { lstatSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import config from "../../maintenance.config.json";
import { fixedHostAssetName, selectFixedHostAsset } from "../ci/prepare-host";
import { git, stableVersion, validateBundle, writeBundleManifest, type Candidate } from "./actions-bundle";
import { prepareCandidate, PreparationError, validatePublishedCandidate } from "./actions-candidate";
import { isLocalCheckFailure, verifyCandidate } from "./actions-verify";
import { CATALOG_PATH, parseCatalogJSON } from "./catalog";
import type { ControllerPolicy } from "./contracts";
import { asRecord, parseStrictJSON, readPath } from "./json";
import { ModelRequestError, requestModelJSON } from "./model";
import { SNAPSHOT_PLATFORMS, validateSupportedHostsManifest } from "./paths";
import { compareVersions, GIT_NULL_CONFIG, validatePolicy } from "./policy";
import { openTranslations, type TranslationCache } from "./local-translations";
import { snapshotValue } from "./snapshots";
import { translateCandidate } from "./translate";
import { pendingWindowVersions, selectUpstreamWindow } from "./upstream-window";

const NPM = "https://registry.npmjs.org/@oh-my-pi%2F";
const METADATA_LIMIT = 32 * 1024 * 1024;
const REPOSITORY = "narimanisakhanov-creator/omp-settings-ru";
const MODEL_NAMES = ["MAINTENANCE_API_KEY", "MAINTENANCE_BASE_URL", "MAINTENANCE_MODEL"] as const;
type Model = Readonly<Record<string, string | undefined>>;
type Progress = { root: string; retryBlocked: boolean; paused: () => Promise<boolean> };
type Stage = "prepare" | "translate" | "verify";
type WorkerStage = "prepare" | "verify" | "recover";
const workerPolicy = validatePolicy(config);

// Only fixed codes leave this module. In particular, do not propagate a cause containing paths,
// command output, untrusted JSON or the name of the setting rejected by the translator.
class Refusal extends Error {}
function failure(error: unknown, fallback: string): Error {
  if (error instanceof Refusal || error instanceof PreparationError || error instanceof ModelRequestError) return new Error(error.message);
  if (error instanceof Error && (isLocalCheckFailure(error.message) || /^(?:github-http-[1-5]\d\d|native-release-unavailable)$/.test(error.message))) return new Error(error.message);
  return new Error(fallback);
}

async function publicMetadata(url: string, kind: "window" | "companion" | "native"): Promise<unknown> {
  const source = kind === "native" ? "github" : "registry";
  const signal = AbortSignal.timeout(30_000);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    const response = await fetch(url, { signal, redirect: "error", credentials: "omit" });
    if (response.status === 404 && kind === "companion") throw new Refusal("companion-package-unavailable");
    if (response.status === 404 && kind === "native") throw new Refusal("native-asset-unavailable");
    if (!response.ok) throw new Refusal(`${source}-http-${response.status}`);
    if (!response.body) throw new Refusal(`${source}-response-invalid`);
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > METADATA_LIMIT) throw new Refusal(`${source}-response-too-large`);
      text += decoder.decode(chunk, { stream: true });
    }
  } catch (error) {
    if (error instanceof Refusal) throw error;
    const timeout = signal.aborted || error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new Refusal(timeout ? `${source}-timeout` : `${source}-network-unconfirmed`);
  }
  try { return parseStrictJSON(text + decoder.decode()); }
  catch { throw new Refusal(kind === "window" ? "registry-window-invalid" : kind === "companion" ? "companion-package-invalid" : "native-asset-invalid"); }
}

function acceptedPin(manifest: unknown): string {
  const pinned = readPath(manifest, "devDependencies", "@oh-my-pi/pi-coding-agent");
  if (!pinned || !stableVersion.test(pinned)) throw new Refusal("accepted-pin-invalid");
  return pinned;
}

/** A poll needs only two accepted JSON documents, not a local clone or a GitHub credential. */
export async function nextLocalVersion(manifest: unknown, support: unknown): Promise<string | undefined> {
  const pinned = acceptedPin(manifest);
  let active: Set<string>;
  try { active = new Set(validateSupportedHostsManifest(support).versions.map(row => row.version)); }
  catch { throw new Refusal("supported-hosts-invalid"); }
  const metadata = await publicMetadata(`${NPM}pi-coding-agent`, "window");
  const target = selectUpstreamWindow(metadata);
  const latest = readPath(metadata, "dist-tags", "latest")!; // validated by selectUpstreamWindow
  if (compareVersions(latest, pinned) < 0) throw new Refusal("registry-latest-regressed");
  for (const version of target) {
    if (compareVersions(version, pinned) <= 0 && !active.has(version)) throw new Refusal("support-window-backfill-required");
  }
  const next = pendingWindowVersions(target, pinned).find(version => !active.has(version));
  if (!next) return undefined;
  for (const name of ["pi-coding-agent", "pi-natives", "pi-tui", "pi-utils"]) {
    const companion = await publicMetadata(`${NPM}${name}/${next}`, "companion");
    if (asRecord(companion)?.version !== next || !readPath(companion, "dist", "integrity")?.trim()) throw new Refusal("companion-package-invalid");
  }
  const release = await publicMetadata(`https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v${next}`, "native");
  const assets = asRecord(release)?.assets;
  for (const platform of SNAPSHOT_PLATFORMS) {
    const name = fixedHostAssetName(next, platform, "x64");
    if (Array.isArray(assets) && !assets.some(asset => asRecord(asset)?.name === name)) throw new Refusal("native-asset-unavailable");
    try { selectFixedHostAsset(release, next, platform, "x64"); }
    catch { throw new Refusal("native-asset-invalid"); }
  }
  return next;
}

// Git for Windows expands 8.3 temp paths that Bun's realpathSync can preserve.
const canonicalPath = process.platform === "win32" ? realpathSync.native : realpathSync;

function localPaths(checkout: string, root: string, existing: boolean, temp = canonicalPath(tmpdir())): { checkout: string; root: string } {
  if (!isAbsolute(checkout) || !lstatSync(checkout).isDirectory()) throw new Refusal("candidate-checkout-invalid");
  checkout = canonicalPath(checkout);
  const parts = relative(temp, checkout).split(sep);
  if (parts.length !== 2 || !/^omp-local-tick-[A-Za-z0-9_-]+$/.test(parts[0]!) || parts[1] !== "checkout" ||
      !lstatSync(join(checkout, ".git"), { throwIfNoEntry: false })?.isDirectory()) throw new Refusal("candidate-checkout-invalid");
  if (!isAbsolute(root)) throw new Refusal("candidate-root-invalid");
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (existing ? !stat?.isDirectory() : stat !== undefined) throw new Refusal("candidate-root-invalid");
  root = existing ? canonicalPath(root) : join(canonicalPath(dirname(root)), basename(root));
  for (const path of [relative(checkout, root), relative(root, checkout)]) {
    if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) throw new Refusal("candidate-root-invalid");
  }
  return { checkout, root };
}

// verifyCandidate updates refs/heads/maintenance-candidate and validation fetches a local bundle.
// Neither operation may be pointed at the user's repository by a linked worktree or Git environment.
function assertClone(checkout: string, baseSha: string, policy: ControllerPolicy, preparing: boolean): void {
  if (policy.repository !== REPOSITORY || !/^[a-f0-9]{40}$/.test(baseSha)) throw new Refusal("candidate-origin-invalid");
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GH_TOKEN", "GITHUB_TOKEN", "MAINTENANCE_GH_TOKEN", ...MODEL_NAMES]) {
    if (process.env[key] !== undefined) throw new Refusal("candidate-environment-invalid");
  }
  const [common, top, head, main] = git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel", "HEAD", "refs/remotes/origin/main"]).split(/\r?\n/);
  if (!common || !top || relative(join(checkout, ".git"), common) || relative(checkout, top) || head !== baseSha || main !== baseSha ||
      git(checkout, ["symbolic-ref", "HEAD"]) !== "refs/heads/main" || git(checkout, ["remote", "get-url", "--all", "origin"]) !== `https://github.com/${REPOSITORY}.git` ||
      preparing && git(checkout, ["for-each-ref", "--format=%(refname)", "refs/heads/maintenance-candidate"])) throw new Refusal("candidate-checkout-invalid");
}

async function readBundle(root: string, baseSha: string, version: string, policy: ControllerPolicy): Promise<Candidate> {
  let candidate: Candidate;
  try { candidate = await validateBundle(root); }
  catch { throw new Refusal("candidate-bundle-invalid"); }
  if (candidate.repository !== policy.repository) throw new Refusal("candidate-repository-mismatch");
  if (candidate.baseSha !== baseSha) throw new Refusal("candidate-base-mismatch");
  if (candidate.upstreamVersion !== version) throw new Refusal("candidate-version-mismatch");
  if (candidate.runAttempt !== "1" || candidate.files.some(file => file.path === "requests.json" || file.path === "responses.json")) throw new Refusal("candidate-bundle-invalid");
  return candidate;
}

async function translate(root: string, candidate: Candidate, model: Model, progress: Progress): Promise<void> {
  let step = "input";
  let cache: TranslationCache | undefined;
  try {
    const input = asRecord(parseStrictJSON(await Bun.file(join(root, "input.json")).text()));
    if (!input || Object.keys(input).join(",") !== "snapshots" || !Array.isArray(input.snapshots)) throw new Error("translation-input-invalid");
    const snapshots = input.snapshots.map(value => snapshotValue(value));
    const catalogPath = join(root, "data", CATALOG_PATH);
    const catalog = parseCatalogJSON(await Bun.file(catalogPath).text());
    const reviewPath = join(root, "data/src/translations/variant-review.json");
    const review = asRecord(parseStrictJSON(await Bun.file(reviewPath).text()));
    if (!review || !Array.isArray(review.variants)) throw new Error("variant-review-manifest-invalid");
    step = "translate";
    cache = openTranslations(progress.root, candidate.baseSha, candidate.upstreamVersion, progress.retryBlocked);
    const beforeAttempt = async () => {
      if (await progress.paused()) throw new Refusal("maintenance-paused");
    };
    const result = await translateCandidate({
      candidateVersion: candidate.upstreamVersion, snapshots, catalog, progress: cache.progress,
      async request(messages) {
        if (MODEL_NAMES.some(name => process.env[name] !== undefined)) throw new Refusal("candidate-environment-invalid");
        const response = await requestModelJSON(messages, { config: model, beforeAttempt });
        const key = model.MAINTENANCE_API_KEY;
        if (key && JSON.stringify(response.value).includes(JSON.stringify(key).slice(1, -1))) throw new Refusal("model-response-unsafe");
        return response;
      },
    });
    // Unlike the hosted hand-off, a durable local bundle never contains raw requests or responses.
    step = "output";
    review.semanticReview = "disabled";
    await Bun.write(catalogPath, JSON.stringify(result.catalog, null, 2) + "\n");
    await Bun.write(reviewPath, JSON.stringify(review, null, 2) + "\n");
    await writeBundleManifest(root, candidate);
  } catch (error) {
    if (error instanceof ModelRequestError || error instanceof Refusal) throw error;
    const code = error instanceof Error && /^(translation-(?:cache-invalid|attempts-exhausted|technical-literal-mismatch|marker-mismatch|input-invalid|missing|response-(?:invalid|fields|warning|options|option-keys|option)))(?=:|$)/.exec(error.message)?.[1];
    throw new Refusal(`translate-failed:${step}:${code || "Error"}`);
  } finally { cache?.close(); }
}

// Measurement, worktree and commit helpers also launch processes without an explicit env. Give
// their entire process tree a fresh profile instead of mutating the controller's process.env.
async function isolatedStage(stage: WorkerStage, checkout: string, root: string, baseSha: string, version: string, runId: string, policy: ControllerPolicy): Promise<string> {
  const anchor = process.env.OMP_LOCAL_ACCEPTED_SHA;
  if (!anchor || !/^[a-f0-9]{40}$/.test(anchor) || !Bun.deepEquals(policy, workerPolicy)) throw new Refusal("candidate-origin-invalid");
  const home = await mkdtemp(join(dirname(checkout), "profile-"));
  const env: Record<string, string> = {};
  for (const key of Object.keys(process.env)) {
    if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC)$/i.test(key)) env[key.toUpperCase()] = process.env[key]!;
  }
  const paths = (env.PATH ?? "").split(delimiter).filter(path => isAbsolute(path));
  Object.assign(env, {
    PATH: [dirname(process.execPath), ...paths].join(delimiter),
    HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata"),
    TMPDIR: home, TMP: home, TEMP: home, PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
    BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"), npm_config_cache: join(home, "npm-cache"),
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG, GIT_NO_REPLACE_OBJECTS: "1",
    OMP_LOCAL_ACCEPTED_SHA: anchor,
  });
  let result: unknown;
  // Verification runs both the build checks and independent validation of the sealed candidate.
  const deadline = AbortSignal.timeout(stage === "verify" ? policy.deadlinesMs.release : policy.deadlinesMs.verification);
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", import.meta.path, "--candidate-worker", stage, root, baseSha, version, runId], {
    cwd: home, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", signal: deadline, killSignal: "SIGKILL",
    ipc(message: unknown, worker) {
      result = message;
      worker.disconnect();
    },
  });
  const code = await child.exited;
  if (deadline.aborted) throw new Refusal("candidate-worker-timeout");
  const reply = asRecord(result);
  if (!child.signalCode && reply && Object.keys(reply).length === 1) {
    if (code === 0 && typeof reply.value === "string" && (stage === "prepare" ? stableVersion.test(reply.value) : /^[a-f0-9]{40}$/.test(reply.value))) return reply.value;
    if (code === 1 && isWorkerReason(reply.reason)) throw new Refusal(reply.reason);
  }
  throw new Refusal("candidate-worker-failed");
}

const workerReasons: Readonly<Record<string, true>> = {
  "candidate-origin-invalid": true, "candidate-checkout-invalid": true, "candidate-environment-invalid": true,
  "candidate-root-invalid": true, "candidate-version-mismatch": true, "candidate-head-missing": true,
  "candidate-bundle-invalid": true, "candidate-repository-mismatch": true, "candidate-base-mismatch": true,
  "candidate-validation-failed": true, "accepted-pin-invalid": true, "accepted-version-invalid": true,
  "native-release-unavailable": true, "verify-failed": true,
};
function isWorkerReason(reason: unknown): reason is string {
  if (typeof reason !== "string") return false;
  if (Object.hasOwn(workerReasons, reason) || isLocalCheckFailure(reason) || /^github-http-[1-5]\d\d$/.test(reason)) return true;
  const detail = /^prepare-failed:(?:preflight|output|worktree|install|upgrade|manifest|export|snapshot|input|save|cleanup):(.+)$/.exec(reason)?.[1];
  return !!detail && /^(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EEXIST|ENOSPC|EMFILE|ENAMETOOLONG|EIO|ERR_INVALID_ARG_TYPE|ERR_OUT_OF_RANGE|(?:Syntax|Type|Range)?Error|unclassified|retained-source-drift:\d+\.\d+\.\d+-(?:win32|darwin|linux))$/.test(detail);
}

async function runWorker(args: readonly string[]): Promise<string> {
  const [flag, stage, directory, baseSha, version, runId] = args;
  const home = canonicalPath(process.cwd());
  const tick = dirname(home);
  if (args.length !== 6 || flag !== "--candidate-worker" || (stage !== "prepare" && stage !== "verify" && stage !== "recover") ||
      !directory || !baseSha || !/^[a-f0-9]{40}$/.test(baseSha) || !version || !stableVersion.test(version) || !runId || !/^[1-9]\d{0,19}$/.test(runId) ||
      !/^profile-[A-Za-z0-9_-]+$/.test(basename(home)) || relative(canonicalPath(tmpdir()), home) || !process.env.OMP_LOCAL_ACCEPTED_SHA) throw new Refusal("candidate-origin-invalid");
  // tmpdir() in this process is deliberately inside the tick. The controller checked its own
  // tmpdir before creating this sibling of checkout; recheck the sibling and its real .git here.
  const { checkout, root } = localPaths(join(tick, "checkout"), directory, stage !== "prepare", dirname(tick));
  if (relative(tick, dirname(checkout))) throw new Refusal("candidate-checkout-invalid");
  if (stage === "prepare") {
    assertClone(checkout, baseSha, workerPolicy, true);
    const manifest = parseStrictJSON(git(checkout, ["show", `${baseSha}:package.json`]));
    if (compareVersions(version, acceptedPin(manifest)) <= 0) throw new Refusal("candidate-version-mismatch");
    const release = readPath(manifest, "version");
    if (!release || !stableVersion.test(release)) throw new Refusal("accepted-version-invalid");
    const [major, minor] = release.split(".");
    const releaseVersion = `${major}.${BigInt(minor!) + 1n}.0`;
    await prepareCandidate(checkout, root, {
      schemaVersion: 1, repository: workerPolicy.repository, runId, runAttempt: "1", baseSha, upstreamVersion: version,
      releaseVersion, semanticReview: "disabled", files: [],
    }, workerPolicy);
    return releaseVersion;
  }
  const saved = await readBundle(root, baseSha, version, workerPolicy);
  if (saved.runId !== runId || (stage === "verify" && saved.headSha)) throw new Refusal("candidate-origin-invalid");
  if (stage === "recover" && !saved.headSha) throw new Refusal("candidate-head-missing");
  assertClone(checkout, baseSha, workerPolicy, stage === "verify");
  const verified = stage === "verify" ? await verifyCandidate(checkout, root, workerPolicy, undefined, "local") : saved;
  const published = await validatePublishedCandidate(checkout, root, workerPolicy);
  // verifyCandidate rewrites files[] on disk, but its return value still has the input file list.
  // Only a sealed recovery manifest can be compared in full with independently validated bytes.
  if (!published.headSha || verified.headSha !== published.headSha || published.baseSha !== baseSha || published.upstreamVersion !== version ||
      published.runId !== runId || published.runAttempt !== "1" || published.releaseVersion !== saved.releaseVersion ||
      (stage === "recover" && !Bun.deepEquals(saved, published))) throw new Refusal("candidate-origin-invalid");
  return published.headSha;
}

export async function prepareLocalCandidate(
  checkout: string, root: string, baseSha: string, upstreamVersion: string, policy: ControllerPolicy,
  onStage: (stage: Stage) => Promise<void>, model: Model, progress: Progress,
): Promise<string> {
  const enter = async (stage: Stage) => {
    try { await onStage(stage); }
    catch (error) {
      if (error instanceof Error && error.message === "maintenance-paused") throw new Refusal("maintenance-paused");
      throw new Refusal(`candidate-stage-failed:${stage}`);
    }
  };
  try {
    ({ checkout, root } = localPaths(checkout, root, false));
    if (!stableVersion.test(upstreamVersion)) throw new Refusal("candidate-version-invalid");
    await enter("prepare");
    const runId = String(Date.now());
    const release = await isolatedStage("prepare", checkout, root, baseSha, upstreamVersion, runId, policy);
    await enter("translate");
    const prepared = await readBundle(root, baseSha, upstreamVersion, policy);
    if (prepared.headSha || prepared.runId !== runId || prepared.releaseVersion !== release) throw new Refusal("candidate-origin-invalid");
    await translate(root, prepared, model, progress);
    await enter("verify");
    return await isolatedStage("verify", checkout, root, baseSha, upstreamVersion, runId, policy);
  } catch (error) { throw failure(error, "candidate-worker-failed"); }
}

export async function recoverLocalCandidate(checkout: string, root: string, baseSha: string, upstreamVersion: string, policy: ControllerPolicy): Promise<string> {
  try {
    ({ checkout, root } = localPaths(checkout, root, true));
    // Reject stale or incomplete state before even probing Git. Validation below imports the exact
    // head into this fresh clone, then independently compares the commit, patch, data and proof.
    const saved = await readBundle(root, baseSha, upstreamVersion, policy);
    if (!saved.headSha) throw new Refusal("candidate-head-missing");
    const head = await isolatedStage("recover", checkout, root, baseSha, upstreamVersion, saved.runId, policy);
    if (head !== saved.headSha) throw new Refusal("candidate-origin-invalid");
    return head;
  } catch (error) { throw failure(error, "candidate-worker-failed"); }
}

if (import.meta.main) {
  if (!process.connected || !process.send) process.exit(1);
  // Disconnect acknowledges receipt or terminates the worker if the controller (lock owner) died.
  let status = 1;
  process.once("disconnect", () => process.exit(status));
  const args = process.argv.slice(2);
  let reply: { value: string } | { reason: string };
  try { reply = { value: await runWorker(args) }; }
  catch (error) {
    const fallback = args[1] === "prepare" ? "prepare-failed:preflight:Error" : args[1] === "verify" ? "verify-failed" : "candidate-validation-failed";
    const reason = failure(error, fallback).message;
    reply = { reason: isWorkerReason(reason) ? reason : fallback };
  }
  status = "value" in reply ? 0 : 1;
  process.exitCode = status;
  process.send(reply);
}
