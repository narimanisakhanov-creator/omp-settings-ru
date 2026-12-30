import { asRecord, parseStrictJSON } from "./maintenance/json";
import { catalogIdentity, sha256Bytes, validatePrepublicationCatalog, type PrepublicationEvidence } from "./marketplace-catalog";

// Release evidence and reconciliation only. The local publisher owns all writes.

const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const RUN_ID = /^[1-9]\d{0,19}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAIN_BRANCH = "main";
const RELEASE_WORKFLOW = ".github/workflows/release.yml";
const MARKETPLACE_WORKFLOW = ".github/workflows/marketplace-index.yml";
const CATALOG_ASSET = "marketplace.json";
const SUMS_ASSET = "SHA256SUMS";

function record(value: unknown, reason: string): Record<string, unknown> {
  const row = asRecord(value);
  if (!row) throw new Error(reason);
  return row;
}

function sha256(value: string, reason: string): string {
  if (typeof value !== "string" || !SHA.test(value)) throw new Error(reason);
  return value;
}

function hash(value: unknown, reason: string): string {
  if (typeof value !== "string" || !HASH.test(value)) throw new Error(reason);
  return value;
}

function runId(value: unknown, reason: string): string {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !RUN_ID.test(text)) throw new Error(reason);
  return text;
}

function repositoryName(value: string): string {
  if (!REPOSITORY.test(value)) throw new Error("release-repository-invalid");
  return value;
}

/** The single tag contract: an immutable stable `vX.Y.Z`, never a prerelease or a range. */
export function parseReleaseTag(value: string): { tag: string; version: string } {
  if (typeof value !== "string" || !TAG.test(value)) throw new Error("release-tag-invalid");
  return { tag: value, version: value.slice(1) };
}

export function expectedAssetNames(version: string): readonly string[] {
  return [`omp-settings-ru-${version}.tgz`, SUMS_ASSET, CATALOG_ASSET];
}

/** The attempt that uploaded the prepublish receipt, read from its immutable name. */
export function parsePrepublishArtifactName(name: string, tag: string, runId: string): string {
  const prefix = `prepublish-${parseReleaseTag(tag).tag}-${runId}-`;
  const attempt = typeof name === "string" && name.startsWith(prefix) ? name.slice(prefix.length) : "";
  if (!RUN_ID.test(attempt)) throw new Error("release-artifact-name-mismatch");
  return attempt;
}

/**
 * Read the build attempt out of the build artifact's own name.
 *
 * A rerun of only the privileged job increments the run attempt but does not re-run the
 * build, so the attempt can never be taken from the current environment or from a job
 * output that may not survive a partial rerun. The uploaded name is immutable and already
 * carries the attempt that produced the bytes.
 */
export function parseReleaseArtifactName(name: string, tag: string, runId: string): string {
  const prefix = `release-${parseReleaseTag(tag).tag}-${runId}-`;
  const attempt = typeof name === "string" && name.startsWith(prefix) ? name.slice(prefix.length) : "";
  if (!RUN_ID.test(attempt)) throw new Error("release-artifact-name-mismatch");
  return attempt;
}

/**
 * Split the two attempts a prepublication proof depends on.
 *
 * `rerun --failed` moves the run's current attempt without rebuilding the artifact, so the
 * artifact keeps the build attempt that produced its bytes. The artifact name and its `verify`
 * job are proven at the build attempt; the sealed receipt binds the current run attempt, which
 * is what the later promotion compares against. Conflating them made every rerun mismatch.
 */
export function planPrepublishAttempts(input: { readonly currentRunAttempt: string; readonly artifactName: string; readonly tag: string; readonly runId: string }): {
  readonly artifactAttempt: string; readonly evidenceRunAttempt: string; readonly verifyRunAttempt: string;
} {
  const artifactAttempt = parseReleaseArtifactName(input.artifactName, input.tag, input.runId);
  return { artifactAttempt, evidenceRunAttempt: input.currentRunAttempt, verifyRunAttempt: artifactAttempt };
}

/**
 * Bind the downloaded manifest to the artifact that carried it.
 *
 * The manifest's own `runAttempt` must equal the attempt embedded in the artifact name, and
 * both must belong to this run. Anything else is a mismatched pair and is refused before a
 * release is touched.
 */
export function bindReleaseArtifact(rawManifest: unknown, expected: { repository: string; tag: string; version: string; releaseSha: string; runId: string; artifactName: string }): ReleaseManifest {
  const attempt = parseReleaseArtifactName(expected.artifactName, expected.tag, expected.runId);
  return parseReleaseManifest(rawManifest, { ...expected, runAttempt: attempt });
}

export interface ReleaseRunProof {
  readonly id: string;
  readonly attempt: string;
  readonly event: "push" | "workflow_dispatch";
  readonly headSha: string;
  readonly headBranch: string;
}

/**
 * Read one release workflow run against the exact tag commit.
 *
 * The run is the authority for the artifact: repository, workflow path, event, branch and
 * commit are all checked rather than taken from a step output. The draft job runs inside
 * its own still-open run, so `requireSuccess` is reserved for the completed run that
 * prepublish has to observe.
 */
export function parseReleaseRun(raw: unknown, expected: { repository: string; tag: string; tagSha: string; runId?: string; runAttempt?: string; requireSuccess: boolean }): ReleaseRunProof {
  const run = record(raw, "release-run-unreadable");
  const id = runId(run.id, "release-run-id-invalid");
  const attempt = runId(run.run_attempt, "release-run-attempt-invalid");
  if (expected.runId !== undefined && id !== expected.runId) throw new Error("release-run-id-mismatch");
  if (expected.runAttempt !== undefined && attempt !== expected.runAttempt) throw new Error("release-run-attempt-mismatch");
  if (run.path !== RELEASE_WORKFLOW) throw new Error("release-run-workflow-mismatch");
  if (record(run.repository, "release-run-repository-missing").full_name !== expected.repository) throw new Error("release-run-repository-mismatch");
  if (run.event !== "push" && run.event !== "workflow_dispatch") throw new Error("release-run-event-invalid");
  if (run.head_branch !== expected.tag) throw new Error("release-run-tag-mismatch");
  if (run.head_sha !== expected.tagSha) throw new Error("release-run-sha-mismatch");
  if (expected.requireSuccess) {
    if (run.status !== "completed" || run.conclusion !== "success") throw new Error("release-run-not-successful");
  } else if (run.status === "completed" && run.conclusion !== "success") {
    throw new Error("release-run-not-successful");
  }
  return { id, attempt, event: run.event, headSha: expected.tagSha, headBranch: expected.tag };
}

/**
 * Pick the successful release run for a tag commit from one or more run pages.
 *
 * A rerun keeps the run id and increments `run_attempt`; the highest successful attempt is
 * the one whose artifact is allowed to feed the draft. A green run for another commit or
 * another workflow is not evidence at all.
 */
export function selectReleaseRun(rows: unknown, expected: { repository: string; tag: string; tagSha: string }): Record<string, unknown> {
  if (!Array.isArray(rows)) throw new Error("release-runs-unreadable");
  const candidates = rows.flatMap(value => {
    const run = asRecord(value);
    if (!run) return [];
    if (run.path !== RELEASE_WORKFLOW || run.head_sha !== expected.tagSha || run.head_branch !== expected.tag) return [];
    if (asRecord(run.repository)?.full_name !== expected.repository) return [];
    if (run.event !== "push" && run.event !== "workflow_dispatch") return [];
    return [run];
  });
  const successful = candidates.filter(run => run.status === "completed" && run.conclusion === "success");
  if (successful.length === 0) {
    if (candidates.length === 0) throw new Error("release-run-missing");
    if (candidates.some(run => run.status !== "completed")) throw new Error("release-run-pending");
    throw new Error("release-run-not-successful");
  }
  successful.sort((left, right) => Number(right.run_attempt) - Number(left.run_attempt) || Number(right.id) - Number(left.id));
  return successful[0]!;
}

export interface BuildJobProof {
  readonly id: string;
  readonly name: string;
  readonly conclusion: "success";
}

/**
 * Prove the read-only build job completed successfully in this exact run attempt.
 *
 * The draft job runs before the release run itself can be `completed`, so the build job's
 * own API record is the conclusion that authorises reading its artifact. A job from another
 * attempt, another head or a failed conclusion is not evidence. `name` selects which job of
 * that attempt is proven; it defaults to the `verify` job that uploads the artifact.
 */
export function parseBuildJob(raw: unknown, expected: { runId: string; runAttempt: string; tagSha: string; name?: string }): BuildJobProof {
  const name = expected.name ?? "verify";
  const payload = asRecord(raw);
  const jobs = Array.isArray(raw) ? raw : payload?.jobs;
  if (!Array.isArray(jobs)) throw new Error("release-build-jobs-unreadable");
  const matches = jobs.filter(value => {
    const job = asRecord(value);
    return job?.name === name && String(job.run_id) === expected.runId && String(job.run_attempt) === expected.runAttempt && job.head_sha === expected.tagSha;
  });
  if (matches.length === 0) throw new Error("release-build-job-missing");
  if (matches.length > 1) throw new Error("release-build-job-ambiguous");
  const job = matches[0]!;
  if (job.status !== "completed") throw new Error("release-build-job-pending");
  if (job.conclusion !== "success") throw new Error("release-build-job-not-successful");
  return { id: String(job.id), name, conclusion: "success" };
}

export interface ArtifactProof {
  readonly id: number;
  readonly name: string;
  readonly runId: string;
  readonly headSha: string;
  readonly headBranch: string;
}

/**
 * Prove an artifact against the exact originating run.
 *
 * The id is immutable, the name embeds the run id and attempt (so a rerun cannot present an
 * older attempt's artifact), the artifact must not be expired, and its workflow-run metadata
 * must still name the run and commit that produced it.
 */
export function parseArtifact(raw: unknown, expected: { name: string; id: number; runId: string; headSha: string }): ArtifactProof {
  const artifact = record(raw, "release-artifact-unreadable");
  const id = artifact.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new Error("release-artifact-id-invalid");
  if (id !== expected.id) throw new Error("release-artifact-id-mismatch");
  if (artifact.name !== expected.name) throw new Error("release-artifact-name-mismatch");
  if (artifact.expired !== false) throw new Error("release-artifact-expired");
  if (typeof artifact.size_in_bytes !== "number" || !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0) throw new Error("release-artifact-size-invalid");
  if (artifact.digest !== undefined && artifact.digest !== null && (typeof artifact.digest !== "string" || !DIGEST.test(artifact.digest))) throw new Error("release-artifact-digest-invalid");
  const origin = record(artifact.workflow_run, "release-artifact-run-missing");
  if (origin.id === undefined || String(origin.id) !== expected.runId) throw new Error("release-artifact-run-mismatch");
  if (origin.head_sha !== expected.headSha) throw new Error("release-artifact-head-mismatch");
  return { id, name: expected.name, runId: expected.runId, headSha: expected.headSha, headBranch: typeof origin.head_branch === "string" ? origin.head_branch : "" };
}

export interface ReleaseArtifactSelection {
  readonly id: number;
  readonly name: string;
  readonly attempt: string;
}

/**
 * Pick the release artifact this run uploaded, from the run's own artifact list.
 *
 * A rerun of only the privileged `draft` job increments the run attempt without re-running
 * `verify`, so the artifact keeps the attempt that actually produced its bytes; the name,
 * not the current environment, is the authority. Name, run, head and non-expiry are all
 * re-proven, and between two genuine attempts the newest one wins, exactly like a rerun of
 * the whole workflow. An absent artifact is refused rather than downloaded by a guessed name.
 */
export function selectReleaseArtifact(raw: unknown, expected: { tag: string; runId: string; headSha: string }): ReleaseArtifactSelection {
  const payload = asRecord(raw);
  const artifacts = Array.isArray(raw) ? raw : payload?.artifacts;
  if (!Array.isArray(artifacts)) throw new Error("release-artifacts-unreadable");
  const prefix = `release-${parseReleaseTag(expected.tag).tag}-${runId(expected.runId, "release-run-id-invalid")}-`;
  const candidates = artifacts.flatMap(value => {
    const row = asRecord(value);
    const name = row?.name;
    if (!row || typeof name !== "string" || !name.startsWith(prefix)) return [];
    const attempt = name.slice(prefix.length);
    if (!RUN_ID.test(attempt)) return [];
    return [{ row, name, attempt }];
  });
  if (candidates.length === 0) throw new Error("release-artifact-missing");
  const live = candidates.filter(candidate => candidate.row.expired === false);
  if (live.length === 0) throw new Error("release-artifact-expired");
  if (new Set(live.map(candidate => candidate.attempt)).size !== live.length) throw new Error("release-artifact-ambiguous");
  live.sort((left, right) => Number(right.attempt) - Number(left.attempt));
  const chosen = live[0]!;
  const id = chosen.row.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new Error("release-artifact-id-invalid");
  parseArtifact(chosen.row, { name: chosen.name, id, runId: expected.runId, headSha: expected.headSha });
  return { id, name: chosen.name, attempt: chosen.attempt };
}

export interface ReleaseAssetSpec {
  readonly name: string;
  readonly sha256: string;
}

export interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly repository: string;
  readonly tag: string;
  readonly version: string;
  readonly releaseSha: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly assets: readonly ReleaseAssetSpec[];
}

const MANIFEST_KEYS = "assets,releaseSha,repository,runAttempt,runId,schemaVersion,tag,version";

/**
 * Read the asset manifest produced by the read-only build job.
 *
 * The manifest is data, not authentication: trust comes from the successful originating
 * run and the exact tag commit. It exists so the privileged job can refuse a truncated or
 * swapped artifact before touching a release.
 */
export function parseReleaseManifest(raw: unknown, expected: { repository: string; tag: string; version: string; releaseSha: string; runId: string; runAttempt: string }): ReleaseManifest {
  const manifest = record(raw, "release-manifest-invalid");
  if (Object.keys(manifest).sort().join(",") !== MANIFEST_KEYS) throw new Error("release-manifest-invalid");
  if (manifest.schemaVersion !== 1) throw new Error("release-manifest-schema");
  if (manifest.repository !== expected.repository || !REPOSITORY.test(expected.repository)) throw new Error("release-manifest-repository");
  if (manifest.tag !== expected.tag || manifest.version !== expected.version) throw new Error("release-manifest-tag");
  if (manifest.releaseSha !== expected.releaseSha) throw new Error("release-manifest-sha");
  if (manifest.runId !== expected.runId || manifest.runAttempt !== expected.runAttempt) throw new Error("release-manifest-run");
  const names = expectedAssetNames(expected.version);
  const assets = manifest.assets;
  if (!Array.isArray(assets) || assets.length !== names.length) throw new Error("release-manifest-assets");
  const parsed: ReleaseAssetSpec[] = [];
  for (const value of assets) {
    const asset = asRecord(value);
    if (!asset || Object.keys(asset).sort().join(",") !== "name,sha256") throw new Error("release-manifest-assets");
    if (typeof asset.name !== "string" || !names.includes(asset.name)) throw new Error("release-manifest-asset-name");
    if (parsed.some(entry => entry.name === asset.name)) throw new Error("release-manifest-assets");
    parsed.push({ name: asset.name, sha256: hash(asset.sha256, "release-manifest-asset-hash") });
  }
  if (parsed.map(asset => asset.name).sort().join("\0") !== [...names].sort().join("\0")) throw new Error("release-manifest-asset-name");
  return { schemaVersion: 1, repository: expected.repository, tag: expected.tag, version: expected.version, releaseSha: expected.releaseSha, runId: expected.runId, runAttempt: expected.runAttempt, assets: parsed };
}

/** Every manifest asset must be present with exactly the recorded bytes. */
export function verifyManifestAssets(manifest: ReleaseManifest, files: ReadonlyMap<string, Uint8Array>): void {
  for (const asset of manifest.assets) {
    const bytes = files.get(asset.name);
    if (!bytes) throw new Error(`release-asset-missing:${asset.name}`);
    if (sha256Bytes(bytes) !== asset.sha256) throw new Error(`release-asset-hash-mismatch:${asset.name}`);
  }
}

/** The archive hash recorded in `SHA256SUMS`; the manifest must agree with it. */
export function archiveChecksumFromSums(sums: Uint8Array, archiveName: string): string {
  const decoded = new TextDecoder().decode(sums);
  for (const line of decoded.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/, 2);
    if (parts[1] === archiveName) return parts[0] ?? "";
  }
  return "";
}

export interface ExistingReleaseAsset {
  readonly name: string;
  readonly digest: string | null;
}

export interface ReleaseAssetPlan {
  readonly action: "create" | "resume" | "identical";
  readonly upload: readonly ReleaseAssetSpec[];
  readonly skip: readonly string[];
}

/**
 * Decide what a draft reconciliation may do with the release's current assets.
 *
 * Missing assets are uploaded; an identical asset is left untouched; a differing digest is
 * a conflict and is refused before any write. A published release is never modified: it is
 * either byte-identical or refused. Foreign asset names are refused rather than ignored,
 * because a release must not carry assets this workflow did not build.
 */
export function planReleaseAssets(existing: readonly ExistingReleaseAsset[], wanted: readonly ReleaseAssetSpec[], published: boolean, releaseExists: boolean): ReleaseAssetPlan {
  if (wanted.length === 0 || new Set(wanted.map(asset => asset.name)).size !== wanted.length) throw new Error("release-manifest-assets");
  const byName = new Map<string, ExistingReleaseAsset>();
  for (const asset of existing) {
    if (byName.has(asset.name)) throw new Error(`release-assets-ambiguous:${asset.name}`);
    byName.set(asset.name, asset);
  }
  const wantedNames = new Set(wanted.map(asset => asset.name));
  for (const asset of existing) if (!wantedNames.has(asset.name)) throw new Error(`release-asset-foreign:${asset.name}`);
  const upload: ReleaseAssetSpec[] = [];
  const skip: string[] = [];
  for (const asset of wanted) {
    const current = byName.get(asset.name);
    if (!current) {
      if (published) throw new Error(`release-published-asset-missing:${asset.name}`);
      upload.push(asset);
      continue;
    }
    if (typeof current.digest !== "string" || !DIGEST.test(current.digest)) throw new Error(`release-asset-digest-unavailable:${current.name}`);
    if (current.digest.slice(7) !== asset.sha256) throw new Error(`release-asset-conflict:${current.name}`);
    skip.push(asset.name);
  }
  // A draft that already exists but carries no assets must be resumed, not re-created.
  const action: ReleaseAssetPlan["action"] = !releaseExists ? "create" : upload.length === 0 ? "identical" : "resume";
  return { action, upload, skip };
}

export interface PackageIdentity {
  readonly version: string;
  readonly hostVersion: string;
}

/** The tag's own package identity, read from the committed tree rather than the runner. */
export function packageIdentity(raw: unknown, expectedVersion: string): PackageIdentity {
  const pkg = record(raw, "release-package-unreadable");
  const version = pkg.version;
  if (typeof version !== "string" || !STABLE_VERSION.test(version)) throw new Error("release-package-version-invalid");
  if (version !== expectedVersion) throw new Error("release-package-version-mismatch");
  const dependencies = asRecord(pkg.devDependencies);
  const host = dependencies?.["@oh-my-pi/pi-coding-agent"];
  if (typeof host !== "string" || !STABLE_VERSION.test(host)) throw new Error("release-host-version-invalid");
  return { version, hostVersion: host };
}

function gitEnv(): Record<string, string | undefined> {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (/TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION|CREDENTIAL/i.test(key) || key.startsWith("GIT_CONFIG_")) delete environment[key];
  delete environment.GIT_ASKPASS;
  delete environment.SSH_ASKPASS;
  environment.GIT_TERMINAL_PROMPT = "0";
  return environment;
}

function gitResult(checkout: string, args: readonly string[]): { code: number; stdout: string } {
  const child = Bun.spawnSync(["git", ...args], { cwd: checkout, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
  return { code: child.exitCode, stdout: new TextDecoder().decode(child.stdout).trim() };
}

function gitText(checkout: string, args: readonly string[], reason: string): string {
  const result = gitResult(checkout, args);
  if (result.code !== 0) throw new Error(reason);
  return result.stdout;
}

function requireCommit(checkout: string, sha: string): void {
  if (gitResult(checkout, ["cat-file", "-e", `${sha}^{commit}`]).code !== 0) throw new Error("release-commit-unavailable");
}

export function localMainSha(checkout: string): string {
  for (const ref of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const result = gitResult(checkout, ["rev-parse", "--verify", ref]);
    if (result.code === 0 && SHA.test(result.stdout)) return result.stdout;
  }
  throw new Error("trusted-main-reference-missing");
}

/** The privileged jobs only ever execute scripts checked out at the accepted main commit. */
export function assertTrustedMain(checkout: string): string {
  const head = sha256(gitText(checkout, ["rev-parse", "--verify", "HEAD"], "release-checkout-unreadable"), "release-checkout-invalid");
  if (head !== localMainSha(checkout)) throw new Error("trusted-main-checkout-mismatch");
  return head;
}

export function assertReleaseAncestor(checkout: string, releaseSha: string): void {
  sha256(releaseSha, "release-sha-invalid");
  if (gitResult(checkout, ["merge-base", "--is-ancestor", releaseSha, "HEAD"]).code !== 0) throw new Error("release-sha-not-on-main");
}

export function packageAtCommit(checkout: string, releaseSha: string, version: string): PackageIdentity {
  const text = gitText(checkout, ["show", `${sha256(releaseSha, "release-sha-invalid")}:package.json`], "release-package-unavailable");
  return packageIdentity(parseStrictJSON(text), version);
}

export interface PrepublishEvidence {
  readonly schemaVersion: 1;
  readonly repository: string;
  readonly tag: string;
  readonly version: string;
  readonly tagSha: string;
  readonly releaseState: "draft";
  readonly releaseRunId: string;
  readonly releaseRunAttempt: string;
  readonly checkRunId: string;
  readonly catalogSha256: string;
  readonly archiveSha256: string;
  readonly sumsSha256: string;
  readonly hostVersion: string;
}

export interface PrepublishReceipt extends PrepublishEvidence {
  readonly smoke: "distribution-smoke";
  readonly smokePassed: true;
}

const EVIDENCE_KEYS = "archiveSha256,catalogSha256,checkRunId,hostVersion,releaseRunAttempt,releaseRunId,releaseState,repository,schemaVersion,sumsSha256,tag,tagSha,version";
const RECEIPT_KEYS = "archiveSha256,catalogSha256,checkRunId,hostVersion,releaseRunAttempt,releaseRunId,releaseState,repository,schemaVersion,smoke,smokePassed,sumsSha256,tag,tagSha,version";

function evidenceFields(row: Record<string, unknown>): PrepublishEvidence {
  if (row.schemaVersion !== 1 || typeof row.repository !== "string" || typeof row.tag !== "string") throw new Error("prepublish-receipt-invalid");
  const repository = repositoryName(row.repository);
  const tag = parseReleaseTag(row.tag);
  if (row.version !== tag.version) throw new Error("prepublish-receipt-invalid");
  // Prepublication evidence only ever describes a draft: the release state itself is
  // re-observed by the privileged promotion job, never asserted by this receipt.
  if (row.releaseState !== "draft") throw new Error("prepublish-receipt-invalid");
  if (typeof row.hostVersion !== "string" || !STABLE_VERSION.test(row.hostVersion)) throw new Error("prepublish-receipt-invalid");
  return {
    schemaVersion: 1,
    repository,
    tag: tag.tag,
    version: tag.version,
    tagSha: sha256(typeof row.tagSha === "string" ? row.tagSha : "", "prepublish-receipt-invalid"),
    releaseState: "draft",
    releaseRunId: runId(row.releaseRunId, "prepublish-receipt-invalid"),
    releaseRunAttempt: runId(row.releaseRunAttempt, "prepublish-receipt-invalid"),
    checkRunId: runId(row.checkRunId, "prepublish-receipt-invalid"),
    catalogSha256: hash(row.catalogSha256, "prepublish-receipt-invalid"),
    archiveSha256: hash(row.archiveSha256, "prepublish-receipt-invalid"),
    sumsSha256: hash(row.sumsSha256, "prepublish-receipt-invalid"),
    hostVersion: row.hostVersion,
  };
}

export function parsePrepublishEvidence(raw: unknown): PrepublishEvidence {
  const row = record(raw, "prepublish-receipt-invalid");
  if (Object.keys(row).sort().join(",") !== EVIDENCE_KEYS) throw new Error("prepublish-receipt-invalid");
  return evidenceFields(row);
}

export interface ArtifactEvidenceSource {
  readonly repository: string;
  readonly tag: string;
  readonly version: string;
  readonly tagSha: string;
  readonly checkRunId: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly hostVersion: string;
  readonly manifest: ReleaseManifest;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

/**
 * Build the prepublication evidence from the release artifact's own bytes.
 *
 * The draft release API is never read here: the successful release run that produced this
 * artifact is the authority, the manifest is bound to that run's exact repository, tag,
 * commit, id and attempt, and every byte is re-hashed locally. The catalog that the native
 * smoke will install is therefore exactly the catalog the sealed assets carry, not a copy
 * that the release service happened to serve at read time.
 */
export function artifactEvidence(source: ArtifactEvidenceSource): { evidence: PrepublishEvidence; catalogBytes: Uint8Array } {
  const { repository, tag, version, tagSha, manifest, files } = source;
  verifyManifestAssets(manifest, files);
  const archiveName = `omp-settings-ru-${version}.tgz`;
  const archive = manifest.assets.find(asset => asset.name === archiveName);
  if (!archive) throw new Error(`release-asset-missing:${archiveName}`);
  const sums = files.get(SUMS_ASSET);
  const catalogBytes = files.get(CATALOG_ASSET);
  if (!sums || !catalogBytes) throw new Error("release-manifest-assets");
  // The archive must be the one SHA256SUMS describes; the two artifacts cannot disagree.
  const sumsArchiveSha256 = archiveChecksumFromSums(sums, archiveName);
  if (sumsArchiveSha256 !== archive.sha256) throw new Error("release-checksums-mismatch");
  const sumsSha256 = sha256Bytes(sums);
  const catalogSha256 = sha256Bytes(catalogBytes);
  const prepublication: PrepublicationEvidence = {
    tag, version, targetCommitSha: tagSha, draft: true, prerelease: false, published: false,
    checksPassed: true, checksHeadSha: tagSha,
    assets: manifest.assets.map(asset => ({
      name: asset.name,
      digest: `sha256:${asset.sha256}`,
      browserDownloadUrl: `https://github.com/${repository}/releases/download/${tag}/${asset.name}`,
    })),
    archiveSha256: archive.sha256,
    sumsSha256,
    sumsArchiveSha256,
    catalogSha256,
  };
  const catalogText = new TextDecoder().decode(catalogBytes);
  let catalog: unknown;
  try {
    catalog = parseStrictJSON(catalogText);
  } catch {
    throw new Error("marketplace-prepublication-rejected:marketplace-catalog-malformed");
  }
  const errors = validatePrepublicationCatalog(catalog, prepublication, repository);
  if (errors.length > 0) throw new Error(`marketplace-prepublication-rejected:${errors.join(",")}`);
  return {
    catalogBytes,
    evidence: {
      schemaVersion: 1, repository, tag, version, tagSha,
      releaseState: "draft", releaseRunId: source.runId, releaseRunAttempt: source.runAttempt, checkRunId: source.checkRunId,
      catalogSha256, archiveSha256: archive.sha256, sumsSha256, hostVersion: source.hostVersion,
    },
  };
}

/**
 * Seal the evidence only after the native distribution smoke succeeded.
 *
 * The receipt is written by the last prepublish step, so its presence means the smoke step
 * already ran and exited successfully. A failure report, a changed catalog or an untrusted
 * home state makes sealing impossible rather than producing a promotable receipt.
 */
export function sealPrepublishReceipt(rawEvidence: unknown, catalogBytes: Uint8Array, smokeRaw: unknown): PrepublishReceipt {
  const evidence = parsePrepublishEvidence(rawEvidence);
  if (sha256Bytes(catalogBytes) !== evidence.catalogSha256) throw new Error("prepublish-catalog-changed");
  const smoke = record(smokeRaw, "prepublish-smoke-unreadable");
  if (Object.hasOwn(smoke, "failed")) throw new Error("prepublish-smoke-failed");
  if (smoke.personalProfileChanged !== false) throw new Error("prepublish-smoke-untrusted");
  if (!Array.isArray(smoke.observations) || smoke.observations.length === 0) throw new Error("prepublish-smoke-unproven");
  return { ...evidence, smoke: "distribution-smoke", smokePassed: true };
}

export function parsePrepublishReceipt(raw: unknown): PrepublishReceipt {
  const row = record(raw, "prepublish-receipt-invalid");
  if (Object.keys(row).sort().join(",") !== RECEIPT_KEYS) throw new Error("prepublish-receipt-invalid");
  if (row.smoke !== "distribution-smoke" || row.smokePassed !== true) throw new Error("prepublish-smoke-unproven");
  return { ...evidenceFields(row), smoke: "distribution-smoke", smokePassed: true };
}

export interface PromotionExpectation {
  readonly repository: string;
  readonly tag: string;
  readonly tagSha: string;
  readonly releaseRunId: string;
  readonly releaseRunAttempt: string;
  readonly hostVersion: string;
}

/** Every identity the promotion job re-observed must equal the sealed receipt. */
export function promotionErrors(receipt: PrepublishReceipt, expected: PromotionExpectation): readonly string[] {
  const errors: string[] = [];
  if (receipt.repository !== expected.repository) errors.push("promotion-repository-mismatch");
  if (receipt.tag !== expected.tag) errors.push("promotion-tag-mismatch");
  if (receipt.tagSha !== expected.tagSha) errors.push("promotion-sha-mismatch");
  if (receipt.releaseRunId !== expected.releaseRunId || receipt.releaseRunAttempt !== expected.releaseRunAttempt) errors.push("promotion-release-run-mismatch");
  if (receipt.hostVersion !== expected.hostVersion) errors.push("promotion-host-version-mismatch");
  return errors;
}

export interface MarketplaceRunProof {
  readonly id: string;
  readonly attempt: string;
  readonly event: "workflow_run" | "workflow_dispatch";
  readonly headSha: string;
  readonly headBranch: string;
}

/**
 * Prove the current marketplace-index run's origin.
 *
 * A manual dispatch is only accepted from `main`; a `workflow_run` is accepted because the
 * tag is carried by the sealed receipt and re-proven against the release run. The receipt,
 * not the dispatch payload or this run's head fields, remains the tag binding.
 */
export function parseMarketplaceRunOrigin(raw: unknown, expected: { repository: string }): MarketplaceRunProof {
  const run = record(raw, "marketplace-run-unreadable");
  const id = runId(run.id, "marketplace-run-id-invalid");
  const attempt = runId(run.run_attempt, "marketplace-run-attempt-invalid");
  if (run.path !== MARKETPLACE_WORKFLOW) throw new Error("marketplace-run-workflow-mismatch");
  if (record(run.repository, "marketplace-run-repository-missing").full_name !== expected.repository) throw new Error("marketplace-run-repository-mismatch");
  if (run.event === "workflow_run") {
    // The tag binding is the sealed receipt plus the release run proven for that tag. This
    // run's own head follows the triggering-workflow rules, so it is not used as a tag proof.
    sha256(typeof run.head_sha === "string" ? run.head_sha : "", "marketplace-run-sha-invalid");
  } else if (run.event === "workflow_dispatch") {
    if (run.head_branch !== MAIN_BRANCH) throw new Error("marketplace-run-ref-invalid");
    sha256(typeof run.head_sha === "string" ? run.head_sha : "", "marketplace-run-sha-invalid");
  } else {
    throw new Error("marketplace-run-event-invalid");
  }
  return { id, attempt, event: run.event, headSha: String(run.head_sha), headBranch: String(run.head_branch) };
}

/**
 * Post-publication proof: the latest release serves exactly this tag's catalog bytes.
 *
 * This reads the public channel rather than the draft, so a successful promote is not the
 * evidence by itself. A stale tag (a newer release is latest) is refused honestly.
 */
export function servedProofErrors(raw: unknown, catalogBytes: Uint8Array, expected: { repository: string; tag: string; tagSha: string }): readonly string[] {
  const errors: string[] = [];
  const release = asRecord(raw);
  let tag: { tag: string; version: string } | undefined;
  try {
    tag = parseReleaseTag(expected.tag);
  } catch {
    tag = undefined;
  }
  if (!release) return ["marketplace-served-release-unreadable"];
  if (release.tag_name !== expected.tag) errors.push("marketplace-served-release-tag-mismatch");
  if (release.draft !== false) errors.push("marketplace-served-release-draft");
  if (release.prerelease !== false) errors.push("marketplace-served-release-prerelease");
  if (typeof release.published_at !== "string") errors.push("marketplace-served-release-unpublished");
  const assets = Array.isArray(release.assets) ? release.assets.flatMap(value => {
    const asset = asRecord(value);
    return asset && typeof asset.name === "string" ? [{ name: asset.name, digest: typeof asset.digest === "string" ? asset.digest : null }] : [];
  }) : [];
  const catalogAssets = assets.filter(asset => asset.name === CATALOG_ASSET);
  if (catalogAssets.length !== 1) errors.push("marketplace-served-catalog-ambiguous");
  const digest = sha256Bytes(catalogBytes);
  if (catalogAssets.length === 1 && catalogAssets[0]!.digest !== `sha256:${digest}`) errors.push("marketplace-served-catalog-digest-mismatch");
  if (tag && assets.filter(asset => asset.name === `omp-settings-ru-${tag.version}.tgz`).length !== 1) errors.push("marketplace-served-assets-ambiguous");
  if (assets.filter(asset => asset.name === SUMS_ASSET).length !== 1) errors.push("marketplace-served-assets-ambiguous");
  let parsed: unknown;
  try {
    parsed = parseStrictJSON(new TextDecoder().decode(catalogBytes));
  } catch {
    return [...errors, "marketplace-served-catalog-malformed"];
  }
  let identity: { version: string; sha: string };
  try {
    identity = catalogIdentity(parsed, "marketplace-served");
  } catch {
    return [...errors, "marketplace-served-catalog-malformed"];
  }
  const catalogObject = asRecord(parsed);
  const plugins = catalogObject?.plugins;
  const plugin = Array.isArray(plugins) && plugins.length === 1 ? asRecord(plugins[0]) : undefined;
  if (!plugin || plugin.name !== "omp-settings-ru") errors.push("marketplace-served-plugin-mismatch");
  if (catalogObject?.name !== "omp-settings-ru" || asRecord(catalogObject.owner)?.name !== "narimanisakhanov-creator") errors.push("marketplace-served-owner-mismatch");
  const source = asRecord(plugin?.source);
  if (source?.source !== "github" || source.repo !== expected.repository || source.ref !== expected.tag || source.sha !== expected.tagSha) errors.push("marketplace-served-source-mismatch");
  if (tag && identity.version !== tag.version) errors.push("marketplace-served-version-mismatch");
  if (identity.sha !== expected.tagSha) errors.push("marketplace-served-sha-mismatch");
  return errors;
}

export interface ReleaseRow {
  readonly tag: string;
  readonly draft: boolean;
  readonly published: boolean;
  readonly assets: readonly ExistingReleaseAsset[];
}

export function parseReleaseRow(raw: unknown, tag: string): ReleaseRow {
  const release = record(raw, "release-unreadable");
  if (release.tag_name !== tag) throw new Error("release-tag-mismatch");
  if (release.prerelease === true) throw new Error("release-prerelease");
  if (typeof release.draft !== "boolean") throw new Error("release-state-invalid");
  const published = typeof release.published_at === "string";
  if (!release.draft && !published) throw new Error("release-state-invalid");
  const values = release.assets;
  if (!Array.isArray(values)) throw new Error("release-assets-unreadable");
  const assets = values.flatMap(value => {
    const asset = asRecord(value);
    const id = asset?.id;
    if (!asset || typeof asset.name !== "string" || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return [];
    return [{ name: asset.name, digest: typeof asset.digest === "string" ? asset.digest : null }];
  });
  return { tag, draft: release.draft, published, assets };
}

/** A release may carry exactly the three assets this workflow builds, once each. */
export function releaseNamingErrors(release: ReleaseRow, expected: readonly string[]): readonly string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const asset of release.assets) {
    if (!expected.includes(asset.name)) errors.push(`release-asset-foreign:${asset.name}`);
    else if (seen.has(asset.name)) errors.push(`release-assets-ambiguous:${asset.name}`);
    seen.add(asset.name);
  }
  for (const name of expected) if (!seen.has(name)) errors.push(`release-asset-missing:${name}`);
  return errors;
}

export function releaseDigestMatches(release: ReleaseRow, wanted: readonly ReleaseAssetSpec[]): readonly string[] {
  const errors: string[] = [];
  for (const asset of wanted) {
    const row = release.assets.find(candidate => candidate.name === asset.name);
    if (!row) errors.push(`release-asset-missing:${asset.name}`);
    else if (typeof row.digest !== "string" || !DIGEST.test(row.digest) || row.digest.slice(7) !== asset.sha256) errors.push(`release-asset-conflict:${asset.name}`);
  }
  return errors;
}

export const DRAFT_OBSERVABILITY_TIMEOUT_MS = 60_000;
const DRAFT_OBSERVABILITY_INTERVAL_MS = 2_000;

/**
 * Prove the draft by reading it back, not by trusting the write's exit code.
 *
 * GitHub's release write is not immediately readable on the follow-up GET, so a single read
 * after `gh release create` reports a release that exists as missing. The re-read loop is
 * bounded: a draft that never becomes visible fails the job instead of hanging, a draft that
 * is still missing assets reports which ones, and a draft that is already published is a
 * foreign write rather than a slow read.
 */
export async function observeDraftRelease(
  read: () => ReleaseRow | undefined,
  wanted: readonly ReleaseAssetSpec[],
  timeoutMs: number = DRAFT_OBSERVABILITY_TIMEOUT_MS,
  sleep: (ms: number) => Promise<void> = ms => Bun.sleep(ms),
  now: () => number = Date.now,
): Promise<ReleaseRow> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw new Error("release-wait-invalid");
  const deadline = now() + timeoutMs;
  for (;;) {
    const release = read();
    if (release?.published) throw new Error("release-draft-not-observable");
    const remaining = release ? releaseDigestMatches(release, wanted) : [];
    if (release && remaining.length === 0) return release;
    if (now() >= deadline) throw new Error(release ? `release-resume-incomplete:${remaining.join(",")}` : "release-draft-not-observable");
    await sleep(Math.min(DRAFT_OBSERVABILITY_INTERVAL_MS, deadline - now()));
  }
}

