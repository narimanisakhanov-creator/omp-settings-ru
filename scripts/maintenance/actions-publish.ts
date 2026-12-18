import { ensureCheckRun } from "./check-recovery";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { asRecord, parseStrictJSON } from "./json";
import { git, stableVersion, validateBundle } from "./actions-bundle";
import { HostedGitHub, maintenanceBody, type MaintenanceIdentity } from "./actions-github";
import { SUPPORTED_HOSTS } from "./paths";
import { validatePublishedCandidate } from "./actions-candidate";
import { parseArtifact, parseMarketplaceRunOrigin, parsePrepublishArtifactName, parsePrepublishReceipt } from "../release-actions";
import { diagnostic, diagnosticDownload } from "./diagnostics";

export async function publishCandidate(checkout: string, root: string, github: HostedGitHub, artifactId: string): Promise<void> {
  diagnostic("publish-candidate", { stage: "validate-artifact" });
  const candidate = await validateBundle(root);
  if (candidate.runId !== process.env.GITHUB_RUN_ID || candidate.runAttempt !== process.env.GITHUB_RUN_ATTEMPT) throw new Error("publish-run-mismatch");
  diagnostic("publish-candidate", { stage: "validate-origin" });
  await github.origin(candidate, artifactId);
  diagnostic("publish-candidate", { stage: "validate-candidate" });
  await validatePublishedCandidate(checkout, root, github.policy);
  const identity: MaintenanceIdentity = { schemaVersion: 1, repository: candidate.repository, upstreamVersion: candidate.upstreamVersion, releaseVersion: candidate.releaseVersion, baseSha: candidate.baseSha, headSha: candidate.headSha!, runId: candidate.runId, runAttempt: candidate.runAttempt, artifactId, manifestSha256: createHash("sha256").update(await readFile(join(root, "candidate.json"))).digest("hex") };
  const branch = `upgrade/omp-${candidate.upstreamVersion}`;
  diagnostic("publish-candidate", { stage: "read-candidate" });
  const prs = await github.ownedPulls();
  const own = prs.find(row => row.identity.upstreamVersion === candidate.upstreamVersion);
  if (prs.some(row => row.pr.state === "open" && row !== own)) throw new Error("multiple-maintenance-prs");
  if (own) {
    diagnostic("publish-candidate", { stage: "resume-candidate" });
    if (JSON.stringify(own.identity) !== JSON.stringify(identity)) throw new Error("existing-pr-proof-conflict");
    if (own.pr.merged_at) return;
    if (await github.checks.remoteBranchHead(branch) !== candidate.headSha) throw new Error("existing-branch-conflict");
    if (own.pr.draft) await github.checks.markReady(Number(own.pr.number), candidate.headSha!);
    return;
  }
  diagnostic("publish-candidate", { stage: "new-candidate-read-main" });
  if (await github.checks.mainSha() !== candidate.baseSha) throw new Error("candidate-base-drift");
  diagnostic("publish-candidate", { stage: "read-head" });
  const remote = await github.checks.remoteBranchHead(branch);
  if (remote && remote !== candidate.headSha) throw new Error("unowned-upgrade-branch");
  // The authenticated exact artifact head can be this generation's completed push before PR creation.
  if (!remote) {
    diagnostic("publish-candidate", { stage: "push-head" });
    await github.push(checkout, candidate.headSha!, branch);
  }
  let observed = await github.checks.remoteBranchHead(branch);
  if (!remote) {
    for (const delay of [500, 1000, 2000]) {
      if (observed) break;
      await Bun.sleep(delay);
      observed = await github.checks.remoteBranchHead(branch);
    }
  }
  if (observed !== candidate.headSha) throw new Error("candidate-push-not-observed");
  diagnostic("publish-candidate", { stage: "create-pr" });
  const created = asRecord(await github.api(`repos/${candidate.repository}/pulls`, { head: branch, base: "main", title: `Поддержка OMP ${candidate.upstreamVersion}`, body: maintenanceBody(identity), draft: true }));
  if (!created || typeof created.number !== "number" || asRecord(created.head)?.sha !== candidate.headSha || asRecord(created.base)?.sha !== candidate.baseSha) throw new Error("candidate-pr-not-observed");
  diagnostic("publish-candidate", { stage: "mark-ready" });
  await github.checks.markReady(created.number, candidate.headSha!);
  diagnostic("publish-candidate", { stage: "published" });
}
async function waitChecks(github: HostedGitHub, sha: string, versions: readonly string[], branch: string): Promise<void> {
  await ensureCheckRun(github, sha, versions, branch);
}

type PublicationWorkflow = "release.yml" | "marketplace-index.yml";
// One finalization of one tag/SHA. Each workflow gets its own earliest dispatch time;
// once observed or dispatched, a transiently empty listing must not start another run.
type RecoveryState = {
  deadline: number;
  reruns: Set<string>;
  pendingPublishers?: Map<string, { artifactId: number; jobId: number; headSha: string }>;
  publisherSucceeded?: boolean;
} & Partial<Record<PublicationWorkflow, number | "handled">>;
const triggerGraceMs = 60_000;

function publisherActive(row: Record<string, unknown> | undefined): boolean {
  if (row?.conclusion !== null) return false;
  const status = row.status;
  return status === "queued" || status === "in_progress" || status === "waiting" || status === "pending" || status === "requested";
}

export async function workflowRecovery(github: HostedGitHub, path: PublicationWorkflow, tag: string, sha: string, state: RecoveryState): Promise<boolean> {
  if (state.publisherSucceeded) return false;
  const root = `repos/${github.policy.repository}`;
  const query = path === "release.yml" ? `head_sha=${sha}` : "";
  diagnostic("workflow-recovery", { stage: "read-runs", workflow: path === "release.yml" ? "release" : "marketplace" });
  const polledAt = Date.now();
  const listed = await github.list(`${root}/actions/workflows/${path}/runs${query ? `?${query}` : ""}`, "workflow_runs");
  const tagBound = new Set<string>();
  let unknownBinding = false;
  let newestUnknownRun = 0;
  if (path === "marketplace-index.yml") for (const run of listed) {
    if (run.path !== ".github/workflows/marketplace-index.yml" || asRecord(run.repository)?.full_name !== github.policy.repository) continue;
    const origin = parseMarketplaceRunOrigin(run, { repository: github.policy.repository });
    const artifacts = await github.list(`${root}/actions/runs/${run.id}/artifacts`, "artifacts");
    const matching = artifacts.filter(artifact => typeof artifact.name === "string" && artifact.name.startsWith(`prepublish-${tag}-${origin.id}-`));
    for (const artifact of matching) {
      diagnostic("workflow-recovery", { stage: "validate-artifact", workflow: "marketplace" });
      const attempt = parsePrepublishArtifactName(String(artifact.name), tag, origin.id);
      if (Number(attempt) > Number(origin.attempt)) throw new Error("publisher-artifact-attempt-invalid");
      const proof = parseArtifact(artifact, { name: String(artifact.name), id: Number(artifact.id), runId: origin.id, headSha: origin.headSha });
      const key = `${origin.id}:${attempt}`;
      const pending = state.pendingPublishers?.get(key);
      if (pending && (pending.artifactId !== proof.id || pending.headSha !== origin.headSha)) throw new Error("publisher-artifact-origin-invalid");
      const producer = asRecord(await github.api(`${root}/actions/runs/${origin.id}/attempts/${attempt}`));
      const producerOrigin = parseMarketplaceRunOrigin(producer, { repository: github.policy.repository });
      if (producerOrigin.id !== origin.id || producerOrigin.attempt !== attempt || producerOrigin.event !== origin.event
        || producerOrigin.headSha !== origin.headSha || producerOrigin.headBranch !== origin.headBranch) throw new Error("publisher-artifact-origin-invalid");
      const jobs = await github.list(`${root}/actions/runs/${origin.id}/attempts/${attempt}/jobs?filter=all`, "jobs");
      const prepublish = jobs.filter(job => job.name === "prepublish" && String(job.run_id) === origin.id
        && String(job.run_attempt) === attempt && job.head_sha === origin.headSha);
      const producerJob = prepublish[0];
      if (prepublish.length !== 1 || typeof producerJob?.id !== "number" || !Number.isSafeInteger(producerJob.id) || producerJob.id <= 0
        || (pending && pending.jobId !== producerJob.id)) throw new Error("publisher-prepublish-job-not-successful");
      // An upload may be visible before the job finishes. Pin its producer through promotion:
      // a listing gap must not send an older failed publisher back to work.
      if (attempt === origin.attempt && publisherActive(producerJob) && publisherActive(producer) && publisherActive(run)) {
        if (!pending) (state.pendingPublishers ??= new Map()).set(key, { artifactId: proof.id, jobId: producerJob.id, headSha: origin.headSha });
        state[path] = "handled";
        diagnostic("workflow-recovery", { stage: "await-prepublish", workflow: "marketplace", runId: origin.id, attempt });
        continue;
      }
      if (producerJob.status !== "completed" || producerJob.conclusion !== "success") throw new Error("publisher-prepublish-job-not-successful");
      const directory = await mkdtemp(join(tmpdir(), "omp-prepublish-proof-"));
      try {
        await github.command(["run", "download", origin.id, "--repo", github.policy.repository, "--name", String(artifact.name), "--dir", directory]);
        const receipt = parsePrepublishReceipt(parseStrictJSON(await readFile(join(directory, "receipt.json"), "utf8")));
        if (receipt.repository !== github.policy.repository || receipt.tag !== tag || receipt.tagSha !== sha) throw new Error("publisher-receipt-binding-invalid");
        const release = asRecord(await github.api(`${root}/actions/runs/${receipt.releaseRunId}/attempts/${receipt.releaseRunAttempt}`));
        if (!release || String(release.id) !== receipt.releaseRunId || String(release.run_attempt) !== receipt.releaseRunAttempt
          || release.path !== ".github/workflows/release.yml" || asRecord(release.repository)?.full_name !== github.policy.repository
          || release.head_sha !== sha || release.head_branch !== tag || !["push", "workflow_dispatch"].includes(String(release.event))
          || release.status !== "completed" || release.conclusion !== "success") throw new Error("publisher-receipt-release-invalid");
      } finally { await rm(directory, { recursive: true, force: true }); }
      tagBound.add(origin.id);
      if (pending && run.status === "completed") state.pendingPublishers?.delete(key);
    }
    // A title is only a deduplication hint, never publication proof.
    const sameTitle = run.display_title === `marketplace-index ${tag}`;
    if (sameTitle) state[path] = "handled";
    if (!tagBound.has(origin.id) && (sameTitle || artifacts.length === 0)) {
      unknownBinding = true;
      newestUnknownRun = Math.max(newestUnknownRun, Number(origin.id));
    }
  }
  if (path === "marketplace-index.yml" && state.pendingPublishers?.size) return false;
  const runs = listed.filter(run => {
    if (run.path !== `.github/workflows/${path}` || asRecord(run.repository)?.full_name !== github.policy.repository || !["push", "workflow_dispatch", "workflow_run"].includes(String(run.event))) return false;
    if (path === "release.yml") return run.head_sha === sha && run.head_branch === tag;
    return tagBound.has(String(run.id));
  });
  runs.sort((a, b) => Number(b.id) - Number(a.id));
  const run = runs[0];
  if (run) state[path] = "handled";
  if (run && newestUnknownRun > Number(run.id)) {
    diagnostic("workflow-recovery", { stage: "await-unknown-run", workflow: path === "release.yml" ? "release" : "marketplace" });
    return false;
  }
  if (!run) {
    const dispatchAfter = state[path];
    if (unknownBinding || dispatchAfter === "handled") return false;
    // Tag age is unknown on resume. Require a fresh poll after grace in both cases,
    // not an old GET that happened to finish after the cutoff.
    if (dispatchAfter === undefined || polledAt < dispatchAfter) {
      state[path] = dispatchAfter ?? polledAt + triggerGraceMs;
      diagnostic("workflow-recovery", { stage: "await-trigger", workflow: path === "release.yml" ? "release" : "marketplace" });
      return false;
    }
    if (Date.now() >= state.deadline) return false;
    diagnostic("workflow-recovery", { stage: "dispatch", workflow: path === "release.yml" ? "release" : "marketplace" });
    await github.command(path === "release.yml" ? ["workflow", "run", path, "--repo", github.policy.repository, "--ref", tag] : ["workflow", "run", path, "--repo", github.policy.repository, "--ref", "main", "-f", `tag=${tag}`], true);
    state[path] = "handled";
    return false;
  }
  if (run.status !== "completed") diagnostic("workflow-recovery", { stage: "wait-run", workflow: path === "release.yml" ? "release" : "marketplace" });
  if (run.status !== "completed") return false;
  if (run.conclusion !== "success") {
    if (!["failure", "cancelled", "timed_out"].includes(String(run.conclusion))) throw new Error(`publisher-checks-blocked:${run.id}`);
    const attempt = Number(run.run_attempt);
    if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt >= 3) throw new Error(`publisher-checks-retries-exhausted:${run.id}`);
    const key = `${path}:${run.id}:${attempt}`;
    if (!state.reruns.has(key) && Date.now() < state.deadline) {
      diagnostic("workflow-recovery", { stage: "rerun-failed", workflow: path === "release.yml" ? "release" : "marketplace", attempt });
      await github.command(["run", "rerun", String(run.id), "--repo", github.policy.repository, "--failed"], true);
      state.reruns.add(key);
    }
    return false;
  }
  if (path === "marketplace-index.yml") {
    // The draft snapshot predates this run lookup. Only a fresh public proof can finish now.
    state.publisherSucceeded = true;
    diagnostic("workflow-recovery", { stage: "await-published-proof", workflow: "marketplace" });
    return false;
  }
  diagnostic("workflow-recovery", { stage: "release-run-success", workflow: "release" });
  return true;
}
async function assertAncestor(github: HostedGitHub, sha: string, mainSha: string): Promise<void> {
  let status: unknown;
  try {
    status = asRecord(await github.api(`repos/${github.policy.repository}/compare/${sha}...${mainSha}`))?.status;
  } catch { throw new Error("release-tag-ancestry-unverifiable"); }
  if (status === "ahead" || status === "identical") return;
  if (status === "behind" || status === "diverged") throw new Error("release-tag-not-ancestor");
  throw new Error("release-tag-ancestry-unverifiable");
}
export async function finalizeCandidate(checkout: string, version: string, github: HostedGitHub): Promise<"released" | "retired"> {
  if (!stableVersion.test(version)) throw new Error("finalize-version-invalid");
  diagnostic("finalize", { stage: "read-candidate" });
  const rows = await github.ownedPulls();
  const relevant = rows.filter(row => row.identity.upstreamVersion === version);
  if (relevant.length !== 1 || rows.filter(row => row.pr.state === "open").length > 1) throw new Error("maintenance-candidate-ambiguous");
  const { pr, identity } = relevant[0]!;
  diagnostic("finalize", { stage: "candidate-selected", pr: Number(pr.number), baseSha: identity.baseSha, headSha: identity.headSha, runId: identity.runId, artifactId: identity.artifactId });
  let mergeSha = typeof pr.merge_commit_sha === "string" && pr.merged_at ? pr.merge_commit_sha : undefined;
  let versions: readonly string[];
  if (!mergeSha) {
    diagnostic("finalize", { stage: "read-artifact" });
    const artifact = asRecord(await github.api(`repos/${identity.repository}/actions/artifacts/${identity.artifactId}`));
    diagnostic("finalize", { stage: "read-main" });
    if (await github.checks.mainSha() !== identity.baseSha || artifact?.expired === true) {
      diagnostic("finalize", { stage: "retire-validate-origin" });
      const run = asRecord(await github.api(`repos/${identity.repository}/actions/runs/${identity.runId}/attempts/${identity.runAttempt}`));
      if (!run || String(run.run_attempt) !== identity.runAttempt || run.path !== ".github/workflows/upstream-watch.yml" || run.head_sha !== identity.baseSha || run.head_branch !== "main" || asRecord(run.repository)?.full_name !== identity.repository) throw new Error("retirement-origin-invalid");
      diagnostic("finalize", { stage: "retire-read-head" });
      if (await github.checks.remoteBranchHead(`upgrade/omp-${version}`) !== identity.headSha) throw new Error("retirement-head-conflict");
      diagnostic("finalize", { stage: "retire-mutation" });
      await github.api(`repos/${identity.repository}/pulls/${pr.number}`, { state: "closed" }, "PATCH");
      await github.checks.deleteBranch(`upgrade/omp-${version}`);
      diagnostic("finalize", { stage: "retired" });
      return "retired";
    }
  }
  if (!mergeSha) {
    diagnostic("finalize", { stage: "download-candidate" });
    const root = await github.download(identity);
    try {
      diagnostic("finalize", { stage: "validate-candidate" });
      const candidate = await validatePublishedCandidate(checkout, root, github.policy);
      if (candidate.headSha !== identity.headSha || candidate.baseSha !== identity.baseSha || candidate.releaseVersion !== identity.releaseVersion) throw new Error("resume-candidate-conflict");
      const manifest = asRecord(parseStrictJSON(git(checkout, ["show", `${candidate.headSha}:${SUPPORTED_HOSTS}`])));
      if (!Array.isArray(manifest?.versions)) throw new Error("candidate-support-invalid");
      versions = manifest.versions.map(row => String(asRecord(row)?.version));
      diagnostic("finalize", { stage: "wait-candidate-checks" });
      await waitChecks(github, identity.headSha, versions, `upgrade/omp-${version}`);
      diagnostic("finalize", { stage: "read-main-and-head" });
      if (await github.checks.mainSha() !== identity.baseSha || await github.checks.remoteBranchHead(`upgrade/omp-${version}`) !== identity.headSha) throw new Error("candidate-base-or-head-drift");
      diagnostic("finalize", { stage: "merge-candidate" });
      if (pr.draft) await github.checks.markReady(Number(pr.number), identity.headSha);
      mergeSha = (await github.checks.merge(Number(pr.number), identity.headSha)).mergeSha;
    } finally { await rm(dirname(root), { recursive: true, force: true }); }
  } else {
    diagnostic("finalize", { stage: "resume-merged-validate-origin" });
    const run = asRecord(await github.api(`repos/${identity.repository}/actions/runs/${identity.runId}/attempts/${identity.runAttempt}`));
    if (!run || String(run.run_attempt) !== identity.runAttempt || run.path !== ".github/workflows/upstream-watch.yml" || run.head_sha !== identity.baseSha || run.head_branch !== "main" || !["schedule", "workflow_dispatch"].includes(String(run.event)) || asRecord(run.repository)?.full_name !== identity.repository) throw new Error("resume-origin-invalid");
    diagnostic("finalize", { stage: "resume-merged-validate-commit" });
    git(checkout, ["fetch", "--no-tags", "origin", mergeSha]);
    const parents = git(checkout, ["rev-list", "--parents", "-n", "1", mergeSha]).split(" ");
    if (parents.length !== 3 || parents[1] !== identity.baseSha || parents[2] !== identity.headSha || git(checkout, ["rev-parse", `${mergeSha}^{tree}`]) !== git(checkout, ["rev-parse", `${identity.headSha}^{tree}`])) throw new Error("merged-candidate-ancestry-mismatch");
    const pkg = asRecord(parseStrictJSON(git(checkout, ["show", `${mergeSha}:package.json`])));
    const manifest = asRecord(parseStrictJSON(git(checkout, ["show", `${mergeSha}:${SUPPORTED_HOSTS}`])));
    if (pkg?.version !== identity.releaseVersion || !Array.isArray(manifest?.versions)) throw new Error("merged-release-identity-mismatch");
    versions = manifest.versions.map(row => String(asRecord(row)?.version));
  }
  const tag = `v${identity.releaseVersion}`;
  diagnostic("finalize", { stage: "wait-main-checks", tag });
  await waitChecks(github, mergeSha, versions, github.policy.baseBranch);
  diagnostic("finalize", { stage: "read-tag", tag });
  const currentTag = await github.checks.tagTarget(tag);
  if (currentTag && currentTag !== mergeSha) throw new Error("release-tag-conflict");
  if (!currentTag) {
    diagnostic("finalize", { stage: "create-tag", tag });
    // Тег ставится на проверенный merge-коммит, а не на верхушку main: main мог уйти вперёд
    // между merge и тегом, и это не повод терять уже смерженный и проверенный кандидат.
    const mainSha = await github.checks.mainSha();
    if (mainSha !== mergeSha) await assertAncestor(github, mergeSha, mainSha);
    await github.checks.tag(tag, mergeSha);
  }
  diagnostic("finalize", { stage: "cleanup-read-head" });
  const branch = `upgrade/omp-${version}`;
  const branchHead = await github.checks.remoteBranchHead(branch);
  if (branchHead && branchHead !== identity.headSha) throw new Error("cleanup-branch-head-conflict");
  if (branchHead) diagnostic("finalize", { stage: "cleanup-delete-branch" });
  if (branchHead) await github.checks.deleteBranch(branch);
  const deadline = Date.now() + github.policy.deadlinesMs.release;
  const recovery: RecoveryState = { deadline, reruns: new Set() };
  diagnostic("finalize", { stage: "wait-publication", tag });
  while (Date.now() < deadline) {
    const checkRun = await github.checks.checkWorkflowRun(mergeSha);
    if (checkRun.kind !== "found") throw new Error("release-check-run-unavailable");
    diagnostic("finalize", { stage: "validate-published-release", tag });
    const proof = await github.checks.verifyPublishedRelease(tag, checkRun.runId, mergeSha);
    if (proof.kind === "found") {
      const latest = asRecord(await github.api(`repos/${identity.repository}/releases/latest`));
      if (latest?.tag_name !== tag || latest.draft !== false) throw new Error("published-release-not-latest");
      const response = await diagnosticDownload("published-latest-catalog", `https://github.com/${identity.repository}/releases/latest/download/marketplace.json`, { signal: AbortSignal.timeout(github.policy.deadlinesMs.command) });
      if (!response.ok) throw new Error("published-latest-catalog-unavailable");
      const catalog = asRecord(parseStrictJSON(await response.text()));
      const plugins = catalog?.plugins;
      if (!Array.isArray(plugins) || plugins.length !== 1 || asRecord(plugins[0])?.version !== identity.releaseVersion || asRecord(asRecord(plugins[0])?.source)?.sha !== mergeSha) throw new Error("published-latest-catalog-mismatch");
      diagnostic("finalize", { stage: "released", tag });
      return "released";
    }
    if (proof.kind === "blocked") throw new Error(proof.reason);
    if (!recovery.publisherSucceeded) {
      diagnostic("finalize", { stage: "recover-publication", tag });
      const release = await github.checks.releaseState(tag);
      if (!release || release.draft) {
        const releaseReady = await workflowRecovery(github, "release.yml", tag, mergeSha, recovery);
        if (release && release.assets.length >= 3 && releaseReady) await workflowRecovery(github, "marketplace-index.yml", tag, mergeSha, recovery);
        if (recovery.publisherSucceeded) continue; // One immediate recheck, then normal bounded polling.
      }
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await Bun.sleep(Math.min(15_000, remaining));
  }
  diagnostic("finalize", { stage: "publication-timeout", tag });
  throw new Error(recovery.publisherSucceeded ? "publisher-success-without-published-proof" : "release-publication-timeout");
}
