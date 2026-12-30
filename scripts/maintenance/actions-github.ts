import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ControllerPolicy } from "./contracts";
import { GitHub } from "./github";
import { secretFreeEnvironment } from "./policy";
import { asRecord, parseStrictJSON } from "./json";
import { isTranslationAccessDenial, outcomeArtifactName, parseOutcome, type MaintenanceOutcome } from "./outcome";
import { parseCandidate, validateBundle, type Candidate } from "./actions-bundle";
import { diagnostic, githubCommandMetadata, githubFailure, githubStreamFailure } from "./diagnostics";
export interface MaintenanceIdentity {
  readonly schemaVersion: 1; readonly repository: string; readonly upstreamVersion: string; readonly releaseVersion: string;
  readonly baseSha: string; readonly headSha: string; readonly runId: string; readonly runAttempt: string;
  readonly artifactId: string; readonly manifestSha256: string;
}
const begin = "<!-- omp-maintenance:v1 -->";
const end = "<!-- /omp-maintenance -->";
const markers = /<!-- (?:omp-maintenance:v1|\/omp-maintenance) -->/gi;

// Timing comes only from the verified GitHub attempt, never from artifact JSON.
export type ObservedOutcome = MaintenanceOutcome & { readonly retryAfter?: number };
const TRANSLATION_ACCESS_DELAY_MS = 6 * 60 * 60 * 1000;

/** A successful, conditional step in the failed translate job survives outcome artifact expiry. */
function translationAccessDenial(
  run: Record<string, unknown>, jobs: readonly Record<string, unknown>[], baseSha: string, candidateVersion: string,
): MaintenanceOutcome | undefined {
  if (run.conclusion !== "failure") return;
  const translations = jobs.filter(job => job.name === "translate");
  const job = translations[0];
  if (translations.length !== 1 || !job || job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== baseSha || job.status !== "completed" || job.conclusion !== "failure" || !Array.isArray(job.steps)) return;
  // Keep the exact name in sync with the conditional step in upstream-watch.yml.
  const prefix = "Record translate model-http-";
  // Actions lists both conditional steps; exactly one must have executed successfully.
  const markers = job.steps.map(asRecord).filter(step => typeof step?.name === "string" && step.conclusion !== "skipped" && /^Record translate model-http-40[23] /.test(step.name));
  const marker = markers[0];
  if (markers.length !== 1 || marker?.status !== "completed" || marker.conclusion !== "success") return;
  const reason = String(marker.name).slice("Record translate ".length, prefix.length + 3);
  const name = `Record translate ${reason} ${candidateVersion} attempt=${run.run_attempt} retry_blocked=`;
  const match = /^(false|true)(?: ordinary_failures=([01]))?$/.exec(String(marker.name).slice(name.length));
  if (!String(marker.name).startsWith(name) || !match) return;
  const retryBlocked = match[1] === "true";
  const ordinaryFailures = match[2] === "0" ? 0 : match[2] === "1" ? 1 : undefined;
  if (retryBlocked && (run.event !== "workflow_dispatch" || ordinaryFailures === 1)) return;
  return parseOutcome({ schemaVersion: 1, baseSha, candidateVersion, stage: "translate", outcome: "blocked", reason, retryable: true, ...(retryBlocked ? { retryBlocked: true } : {}), ...(ordinaryFailures !== undefined ? { ordinaryFailures } : {}) });
}
export function maintenanceBody(identity: MaintenanceIdentity): string {
  const { schemaVersion, repository, upstreamVersion, releaseVersion, baseSha, headSha, runId, runAttempt, artifactId, manifestSha256 } = identity;
  return `Автоматически проверенная поддержка OMP ${upstreamVersion}.\n\n${begin}\n${JSON.stringify({ schemaVersion, repository, upstreamVersion, releaseVersion, baseSha, headSha, runId, runAttempt, artifactId, manifestSha256 })}\n${end}`;
}
export function parseMaintenanceBlock(body: string): MaintenanceIdentity {
  const matches = body.matchAll(markers);
  const first = matches.next().value;
  const second = matches.next().value;
  if (first?.[0] !== begin || second?.[0] !== end || !matches.next().done) throw new Error("maintenance-block-ambiguous");
  const raw = asRecord(parseStrictJSON(body.slice(first.index + begin.length, second.index).trim()));
  if (!raw || Object.keys(raw).sort().join(",") !== "artifactId,baseSha,headSha,manifestSha256,releaseVersion,repository,runAttempt,runId,schemaVersion,upstreamVersion") throw new Error("maintenance-block-invalid");
  const { artifactId, manifestSha256, ...candidate } = raw;
  parseCandidate({ ...candidate, semanticReview: "disabled", files: [] });
  if (typeof raw.headSha !== "string" || typeof artifactId !== "string" || !/^[1-9]\d*$/.test(artifactId) || typeof manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifestSha256)) throw new Error("maintenance-block-invalid");
  return raw as unknown as MaintenanceIdentity;
}
export function validateOrigin(candidate: Candidate, runValue: unknown, artifactValue: unknown, artifactId: string): void {
  const run = asRecord(runValue); const artifact = asRecord(artifactValue);
  const repo = asRecord(run?.repository); const origin = asRecord(artifact?.workflow_run);
  if (!run || !artifact || String(run.id) !== candidate.runId || String(run.run_attempt) !== candidate.runAttempt || run.path !== ".github/workflows/upstream-watch.yml" || !["schedule", "workflow_dispatch"].includes(String(run.event)) || run.head_branch !== "main" || run.head_sha !== candidate.baseSha || repo?.full_name !== candidate.repository || String(artifact.id) !== artifactId || artifact.expired !== false || artifact.name !== `maintenance-${candidate.upstreamVersion}-${candidate.runId}-${candidate.runAttempt}` || String(origin?.id) !== candidate.runId || origin?.head_sha !== candidate.baseSha) throw new Error("artifact-origin-invalid");
}
// Windows bsdtar understands other formats too. Accept only a PKZIP local header, never
// a tarball masquerading as a GitHub artifact, and bound the listing before parsing it.
async function zipListing(zip: string, timeout: number, reason: string): Promise<string[]> {
  const file = await open(zip, "r");
  try {
    const signature = Buffer.alloc(4);
    if ((await file.stat()).size > 256 * 1024 * 1024 || (await file.read(signature)).bytesRead !== 4 || signature.readUInt32LE() !== 0x04034b50) throw new Error(reason);
  } finally { await file.close(); }
  const listing = Bun.spawnSync(zipCommand(zip), { env: secretFreeEnvironment(), stdout: "pipe", stderr: "ignore", timeout, maxBuffer: 1024 * 1024 });
  if (!listing.success || listing.exitedDueToMaxBuffer || listing.exitedDueToTimeout) throw new Error(reason);
  return listing.stdout.toString().replace(/\r?\n$/, "").split(/\r?\n/);
}

// The local Windows release runs the historical evidence tests with the same restricted PATH.
// bsdtar reads ZIP entries to stdout; never extract an untrusted archive into a directory.
function zipCommand(zip: string, entry?: string): string[] {
  if (process.platform === "win32") {
    const tar = join(process.env.SystemRoot!, "System32", "tar.exe");
    return entry ? [tar, "-xOf", zip, "--", entry] : [tar, "-tf", zip];
  }
  return entry ? ["unzip", "-p", zip, entry] : ["unzip", "-Z1", zip];
}
export class HostedGitHub {
  readonly checks: GitHub;
  constructor(readonly policy: ControllerPolicy, private readonly token: string) { this.checks = new GitHub(policy, token); }
  async command(args: readonly string[], write = false): Promise<string> {
    if (write) await this.checks.assertIdentity();
    const started = performance.now(); let timedOut = false;
    const child = Bun.spawn(["gh", ...args], { env: { ...secretFreeEnvironment(), GH_TOKEN: this.token }, stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, this.policy.deadlinesMs.command);
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      diagnostic("github-command", { ...githubCommandMetadata(args), elapsedMs: Math.round(performance.now() - started), exitCode: code, timedOut, ...(code === 0 ? {} : githubFailure(stderr)) });
      if (code !== 0) {
        const status = args[0] === "api" ? /\(HTTP (\d{3})\)/.exec(stderr)?.[1] : undefined;
        throw new Error(status ? `github-http-${status}` : `github-command-refused:${args[0]}`);
      }
      if (stdout.length > 16 * 1024 * 1024) throw new Error("github-response-too-large");
      return stdout;
    } finally { clearTimeout(timer); }
  }
  async api(path: string, fields?: Readonly<Record<string, string | boolean>>, method = "POST"): Promise<unknown> {
    const args = ["api", path];
    if (fields) { args.push("--method", method); for (const [key, value] of Object.entries(fields)) args.push(typeof value === "boolean" ? "-F" : "-f", `${key}=${value}`); }
    return parseStrictJSON(await this.command(args, fields !== undefined));
  }
  async list(path: string, key?: string): Promise<readonly Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (let page = 1; page <= 100; page++) {
      const raw = await this.api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const values = key ? asRecord(raw)?.[key] : raw;
      if (!Array.isArray(values) || values.some(row => !asRecord(row))) throw new Error("github-list-invalid");
      rows.push(...values as Record<string, unknown>[]);
      if (values.length < 100) return rows;
    }
    throw new Error("github-pagination-exhausted");
  }
  async ownedPulls(): Promise<readonly { pr: Record<string, unknown>; identity: MaintenanceIdentity }[]> {
    const prs = await this.list(`repos/${this.policy.repository}/pulls?state=all&sort=updated&direction=desc`);
    const result: { pr: Record<string, unknown>; identity: MaintenanceIdentity }[] = [];
    for (const pr of prs) {
      const head = asRecord(pr.head); const user = asRecord(pr.user); const base = asRecord(pr.base);
      if (!String(head?.ref).startsWith("upgrade/omp-")) continue;
      if (pr.state === "closed" && !pr.merged_at) continue;
      if (user?.login !== this.policy.controllerLogin || user.type !== this.policy.controllerType || base?.ref !== "main" || asRecord(base.repo)?.full_name !== this.policy.repository || asRecord(head?.repo)?.full_name !== this.policy.repository) throw new Error("maintenance-pr-ownership-conflict");
      const body = String(pr.body ?? "");
      if (pr.merged_at && body.search(markers) < 0) continue;
      const identity = parseMaintenanceBlock(body);
      if (identity.repository !== this.policy.repository || head?.ref !== `upgrade/omp-${identity.upstreamVersion}` || head?.sha !== identity.headSha) throw new Error("maintenance-pr-identity-conflict");
      result.push({ pr, identity });
    }
    return result;
  }
  async origin(candidate: Candidate, artifactId: string): Promise<void> {
    const root = `repos/${this.policy.repository}`;
    const [run, artifact] = await Promise.all([this.api(`${root}/actions/runs/${candidate.runId}/attempts/${candidate.runAttempt}`), this.api(`${root}/actions/artifacts/${artifactId}`)]);
    validateOrigin(candidate, run, artifact, artifactId);
    const jobs = await this.list(`${root}/actions/runs/${candidate.runId}/attempts/${candidate.runAttempt}/jobs?filter=all`, "jobs");
    const verified = jobs.filter(job => job.name === "verify" && String(job.run_id) === candidate.runId && job.head_sha === candidate.baseSha);
    if (verified.length !== 1 || verified[0]?.status !== "completed" || verified[0]?.conclusion !== "success") throw new Error("artifact-verification-job-not-successful");
  }
  private async *outcomeRuns(path: string): AsyncGenerator<Record<string, unknown>, boolean> {
    // GitHub caps filtered workflow runs at 1,000, even if more runs match.
    const pageSize = 100;
    const cap = 1000;
    let count = 0;
    let previousId = Infinity;
    let expected: unknown;
    for (let page = 1; count < cap; page++) {
      const raw = asRecord(await this.api(`${path}&per_page=${pageSize}&page=${page}`));
      const rows = raw?.workflow_runs;
      const total = raw?.total_count;
      if (!Array.isArray(rows) || rows.length > pageSize || typeof total !== "number" || !Number.isSafeInteger(total) || total < count + rows.length || (page !== 1 && expected !== total)) throw new Error("maintenance-outcome-unavailable");
      expected = total;
      // A changed page boundary must not skip newer evidence before a checkpoint.
      const runs = rows.map(asRecord);
      for (const run of runs) {
        const id = run?.id;
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || id >= previousId) throw new Error("maintenance-outcome-origin-invalid");
        previousId = id;
      }
      for (const run of runs) yield run!;
      count += runs.length;
      if (count === total && count < cap) return true;
      if (rows.length !== pageSize) break;
    }
    return false;
  }
  async readOutcomes(baseSha: string, candidateVersion: string): Promise<readonly ObservedOutcome[]> {
    const root = `repos/${this.policy.repository}`;
    const runs = this.outcomeRuns(`${root}/actions/workflows/upstream-watch.yml/runs?branch=main&head_sha=${baseSha}`);
    const outcomes: ObservedOutcome[] = [];
    const validRun = (run: Record<string, unknown>, id: number, attempt: number) => run.id === id && run.run_attempt === attempt && run.path === ".github/workflows/upstream-watch.yml" && run.head_branch === "main" && run.head_sha === baseSha && asRecord(run.repository)?.full_name === this.policy.repository && (run.event === "schedule" || run.event === "workflow_dispatch");
    const attemptCount = (run: Record<string, unknown>) => {
      const attempts = run.run_attempt;
      if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 1000 || !validRun(run, run.id as number, attempts)) throw new Error("maintenance-outcome-origin-invalid");
      return attempts;
    };
    let olderRuns: Record<string, unknown>[] | undefined;
    let oldestRerunId = Infinity;
    let complete = false;
    let reset: { id: number; started: number; index: number } | undefined;
    const lateOutcomes: ObservedOutcome[] = [];
    const loadOlderRuns = async () => {
      if (olderRuns) return;
      olderRuns = [];
      for (let next = await runs.next(); ; next = await runs.next()) {
        if (next.done) { complete = next.value; break; }
        const older = next.value;
        if (attemptCount(older) > 1) oldestRerunId = older.id as number;
        olderRuns.push(older);
      }
    };
    const historyRuns = async function* () {
      for (let next = await runs.next(); ; next = await runs.next()) {
        if (next.done) { complete = next.value; break; }
        yield next.value;
        // Replay metadata looked ahead by the checkpoint guard in run order.
        if (olderRuns) { yield* olderRuns; break; }
      }
      if (!complete) throw new Error("maintenance-outcome-unavailable");
    };
    const retain = async (record: MaintenanceOutcome, run: Record<string, unknown>, id: number, attempt: number) => {
      const started = typeof run.run_started_at === "string" ? Date.parse(run.run_started_at) : NaN;
      const outcome: ObservedOutcome = record.outcome === "blocked" && isTranslationAccessDenial(record.reason, record.stage) && Number.isFinite(started)
        ? { ...record, retryAfter: started + TRANSLATION_ACCESS_DELAY_MS }
        : record;
      if (reset) {
        // A reset on a late attempt cannot safely replace a boundary selected in run-ID order.
        if (outcome.retryBlocked) throw new Error("maintenance-outcome-unavailable");
        const { ordinaryFailures: _, ...afterReset } = outcome;
        lateOutcomes.push(afterReset);
        return false;
      }
      if (outcome.retryBlocked) {
        await loadOlderRuns();
        if (!complete) throw new Error("maintenance-outcome-unavailable");
        reset = { id, started, index: outcomes.length };
        outcomes.push(outcome);
        return false;
      }
      if (outcome.ordinaryFailures !== undefined && attempt === 1) {
        await loadOlderRuns();
        if (complete && oldestRerunId >= id) {
          outcomes.push(outcome);
          return true;
        }
      }
      // The reducer must not stop at (or add debt from) a discarded snapshot.
      const { ordinaryFailures: _, ...withoutCheckpoint } = outcome;
      outcomes.push(withoutCheckpoint);
      return false;
    };
    for await (const latest of historyRuns()) {
      const id = latest.id as number; const attempts = attemptCount(latest);
      if (reset && (id >= reset.id || attempts === 1)) continue;
      const artifacts = await this.list(`${root}/actions/runs/${id}/artifacts`, "artifacts");
      for (let number = attempts; number >= 1; number--) {
        if (reset && (id >= reset.id || number === 1)) break;
        const attempt = String(number);
        if (String(id) === process.env.GITHUB_RUN_ID && attempt === process.env.GITHUB_RUN_ATTEMPT) continue;
        const run = asRecord(await this.api(`${root}/actions/runs/${id}/attempts/${attempt}`));
        if (!run || !validRun(run, id, number)) throw new Error("maintenance-outcome-origin-invalid");
        if (run.status !== "completed") continue;
        if (reset) {
          const started = typeof run.run_started_at === "string" ? Date.parse(run.run_started_at) : NaN;
          if (!Number.isFinite(started) || !Number.isFinite(reset.started) || started === reset.started) throw new Error("maintenance-outcome-unavailable");
          if (started < reset.started) continue;
        }
        const selectedName = `maintenance-selection-${candidateVersion}-${id}-${attempt}`;
        const selected = artifacts.some(artifact => artifact.name === selectedName);
        const matches = artifacts.filter(artifact => artifact.name === outcomeArtifactName(String(id), attempt));
        const otherSelection = artifacts.some(artifact => typeof artifact.name === "string" && artifact.name.startsWith("maintenance-selection-") && artifact.name.endsWith(`-${id}-${attempt}`) && artifact.name !== selectedName);
        if (!selected && otherSelection) continue;
        if (matches.length > 1) throw new Error("maintenance-outcome-unavailable");
        const artifact = matches[0];
        let expired = false;
        if (artifact) {
          const origin = asRecord(artifact.workflow_run);
          if (!/^[1-9]\d*$/.test(String(artifact.id)) || String(origin?.id) !== String(id) || origin?.head_sha !== baseSha || origin?.head_branch !== "main" || origin?.repository_id !== asRecord(run.repository)?.id || origin?.head_repository_id !== asRecord(run.repository)?.id) throw new Error("maintenance-outcome-origin-invalid");
          const expiresAt = typeof artifact.expires_at === "string" ? Date.parse(artifact.expires_at) : NaN;
          if (typeof artifact.expired !== "boolean" || !Number.isFinite(expiresAt) || typeof artifact.size_in_bytes !== "number" || artifact.size_in_bytes < 1 || artifact.size_in_bytes > 128 * 1024) throw new Error("maintenance-outcome-unavailable");
          expired = artifact.expired || expiresAt <= Date.now();
        }
        if (!artifact || expired) {
          const jobs = await this.list(`${root}/actions/runs/${id}/attempts/${attempt}/jobs?filter=all`, "jobs");
          const denial = translationAccessDenial(run, jobs, baseSha, candidateVersion);
          if (denial && !otherSelection) {
            if (await retain(denial, run, id, number)) return outcomes.reverse();
            continue;
          }
          // Failed discovery before selection must remain harmless, but started preparation cannot disappear.
          const matchingSelectionStep = jobs.some(job => Array.isArray(job.steps) && job.steps.some(step => asRecord(step)?.name === `Record selected candidate ${candidateVersion}` && asRecord(step)?.conclusion !== "skipped"));
          if (artifact || selected || matchingSelectionStep || jobs.some(job => (job.name === "prepare" || job.name === "translate") && job.conclusion !== "skipped")) throw new Error("maintenance-outcome-unavailable");
          continue;
        }
        const directory = await mkdtemp(join(tmpdir(), "omp-outcome-"));
        try {
          const zip = join(directory, "artifact.zip");
          const started = performance.now(); let timedOut = false;
          const child = Bun.spawn(["gh", "api", `${root}/actions/artifacts/${artifact.id}/zip`], { env: { ...secretFreeEnvironment(), GH_TOKEN: this.token }, stdout: "pipe", stderr: "pipe" });
          const timer = setTimeout(() => { timedOut = true; child.kill(); }, this.policy.deadlinesMs.command);
          const transportFailure = githubStreamFailure(child.stderr);
          const chunks: Uint8Array[] = []; let size = 0;
          try {
            for await (const chunk of child.stdout) { size += chunk.length; if (size > 128 * 1024) { child.kill(); throw new Error("maintenance-outcome-invalid"); } chunks.push(chunk); }
            const [code, failure] = await Promise.all([child.exited, transportFailure]);
            diagnostic("github-command", { ...failure, route: "repos/{owner}/{repo}/actions/artifacts/{artifact_id}/zip", method: "GET", elapsedMs: Math.round(performance.now() - started), exitCode: code, timedOut });
            if (code !== 0) throw new Error("maintenance-outcome-unavailable");
          } finally { clearTimeout(timer); }
          await writeFile(zip, Buffer.concat(chunks, size));
          const listing = await zipListing(zip, this.policy.deadlinesMs.command, "maintenance-outcome-invalid");
          if (listing.length !== 1 || listing[0] !== "maintenance-outcome.json") throw new Error("maintenance-outcome-invalid");
          const entry = Bun.spawn(zipCommand(zip, "maintenance-outcome.json"), { env: secretFreeEnvironment(), stdout: "pipe", stderr: "ignore" });
          const entryTimer = setTimeout(() => entry.kill(), this.policy.deadlinesMs.command);
          const bytes: Uint8Array[] = []; let length = 0;
          try {
            for await (const chunk of entry.stdout) { length += chunk.length; if (length > 64 * 1024) { entry.kill(); throw new Error("maintenance-outcome-invalid"); } bytes.push(chunk); }
            if (await entry.exited !== 0) throw new Error("maintenance-outcome-invalid");
          } finally { clearTimeout(entryTimer); }
          const outcome = parseOutcome(parseStrictJSON(Buffer.concat(bytes, length).toString("utf8")));
          if (outcome.baseSha !== baseSha || (selected && outcome.candidateVersion !== candidateVersion)) throw new Error("maintenance-outcome-origin-invalid");
          if (outcome.retryBlocked && run.event !== "workflow_dispatch") throw new Error("maintenance-outcome-origin-invalid");
          if (outcome.ordinaryFailures !== undefined && run.conclusion !== "failure") throw new Error("maintenance-outcome-origin-invalid");
          if (outcome.candidateVersion === candidateVersion && await retain(outcome, run, id, number)) return outcomes.reverse();
        } finally { await rm(directory, { recursive: true, force: true }); }
      }
    }
    if (reset) return [...outcomes.slice(0, reset.index), ...lateOutcomes, outcomes[reset.index]!].reverse();
    return outcomes.reverse();
  }
  async download(identity: MaintenanceIdentity): Promise<string> {
    const extract = async (zip: string, path: string, limit: number): Promise<Uint8Array> => {
      const child = Bun.spawn(zipCommand(zip, path), { env: secretFreeEnvironment(), stdout: "pipe", stderr: "ignore" });
      const timer = setTimeout(() => child.kill(), this.policy.deadlinesMs.command);
      const chunks: Uint8Array[] = []; let size = 0;
      try {
        for await (const chunk of child.stdout) {
          size += chunk.length;
          if (size > limit) { child.kill(); throw new Error("artifact-entry-too-large"); }
          chunks.push(chunk);
        }
        if (await child.exited !== 0) throw new Error("artifact-entry-invalid");
        return Buffer.concat(chunks, size);
      } finally { clearTimeout(timer); }
    };
    const root = await mkdtemp(join(tmpdir(), "omp-hosted-proof-"));
    try {
      const metadata = asRecord(await this.api(`repos/${this.policy.repository}/actions/artifacts/${identity.artifactId}`));
      if (!metadata || metadata.expired !== false || typeof metadata.size_in_bytes !== "number" || metadata.size_in_bytes > 256 * 1024 * 1024) throw new Error("artifact-expired-or-too-large");
      const zip = join(root, "artifact.zip");
      const started = performance.now(); let timedOut = false;
      const proc = Bun.spawn(["gh", "api", `repos/${this.policy.repository}/actions/artifacts/${identity.artifactId}/zip`], { env: { ...secretFreeEnvironment(), GH_TOKEN: this.token }, stdout: Bun.file(zip), stderr: "pipe" });
      const timer = setTimeout(() => { timedOut = true; proc.kill(); }, this.policy.deadlinesMs.command);
      try {
        const [code, failure] = await Promise.all([proc.exited, githubStreamFailure(proc.stderr)]);
        diagnostic("github-command", { ...failure, route: "repos/{owner}/{repo}/actions/artifacts/{artifact_id}/zip", method: "GET", elapsedMs: Math.round(performance.now() - started), exitCode: code, timedOut });
        if (code !== 0) throw new Error("artifact-download-refused");
      } finally { clearTimeout(timer); }
      const listing = await zipListing(zip, this.policy.deadlinesMs.command, "artifact-zip-invalid");
      const paths = listing.filter(path => !path.endsWith("/"));
      if (paths.length > 2001 || new Set(paths).size !== paths.length || !paths.includes("candidate.json")) throw new Error("artifact-zip-invalid");
      const manifest = await extract(zip, "candidate.json", 1024 * 1024);
      if (createHash("sha256").update(manifest).digest("hex") !== identity.manifestSha256) throw new Error("artifact-manifest-mismatch");
      const candidate = parseCandidate(parseStrictJSON(new TextDecoder().decode(manifest)));
      await this.origin(candidate, identity.artifactId);
      if (paths.sort().join("\0") !== ["candidate.json", ...candidate.files.map(file => file.path)].sort().join("\0")) throw new Error("artifact-zip-unlisted");
      const output = join(root, "bundle"); await mkdir(output);
      let total = 0;
      for (const path of paths) {
        const entry = path === "candidate.json" ? manifest : await extract(zip, path, 64 * 1024 * 1024);
        if (path !== "candidate.json" && (total += entry.length) > 256 * 1024 * 1024) throw new Error("artifact-size-exceeded");
        await mkdir(dirname(join(output, path)), { recursive: true }); await writeFile(join(output, path), entry, {flag: "wx"});
      }
      await validateBundle(output); return output;
    } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
  }
  async push(checkout: string, head: string, branch: string): Promise<void> {
    await this.checks.assertIdentity();
    const directory = await mkdtemp(join(tmpdir(), "omp-hosted-askpass-"));
    try {
      const askpass = join(directory, "askpass.sh");
      await writeFile(askpass, '#!/bin/sh\ncase "$1" in *Username*) printf "%s\\n" "x-access-token";; *Password*) printf "%s\\n" "$MAINTENANCE_GIT_TOKEN";; *) exit 1;; esac\n', { mode: 0o700 });
      const started = performance.now(); let timedOut = false;
      const proc = Bun.spawn(["git", "-c", "credential.helper=", "push", `https://github.com/${this.policy.repository}.git`, `${head}:refs/heads/${branch}`], { cwd: checkout, env: { ...secretFreeEnvironment(), GIT_ASKPASS: askpass, MAINTENANCE_GIT_TOKEN: this.token }, stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => { timedOut = true; proc.kill(); }, this.policy.deadlinesMs.command);
      try {
        const code = await proc.exited;
        diagnostic("github-command", { route: "git-push", method: "COMMAND", elapsedMs: Math.round(performance.now() - started), exitCode: code, timedOut });
        if (code !== 0) throw new Error("candidate-push-refused");
      } finally { clearTimeout(timer); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
}
