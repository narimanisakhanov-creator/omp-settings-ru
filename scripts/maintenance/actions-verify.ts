import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControllerPolicy } from "./contracts";
import { candidatePaths, git, validateBundle, type Candidate } from "./actions-bundle";
import { applyCandidateData, completeSupport, createCandidateWorktree, removeCandidateWorktree, runTrusted, saveCandidateData } from "./actions-candidate";
import { collectSemanticEvidence, semanticPreflight, validateSemantic, type SemanticEvidence } from "./semantic";
import { trustedReleaseDocuments } from "./release-documents";
import { changedEntries, planPaths, intendedTree, commitApproved } from "./tree";
import { CATALOG_PATH } from "./catalog";
import { selectFixedHostAsset, verifyFixedHostBytes } from "../ci/prepare-host";
import { expectedLock } from "./measurement-environment";
import { secretFreeEnvironment } from "./policy";
import { diagnostic } from "./diagnostics";

// Keep nearby test output, not Bun's often much longer list of skipped tests.
async function checkDiagnostic(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let pending = "";
  let recent: string[] = [];
  let errorHead: string[] = [];
  const selected: string[] = [];
  let size = 0;
  const add = (line: string) => {
    if (size >= 6000) return;
    const safe = JSON.stringify(line.slice(0, 300)).slice(1, -1).replace(/[\u007f-\u009f\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).slice(0, 6000 - size);
    selected.push(safe); size += safe.length + 3;
  };
  const accept = (line: string) => {
    if (/\(skip\)/.test(line)) return;
    if (/\(fail\)/.test(line)) {
      for (const first of errorHead) add(first);
      add(line);
      for (const previous of recent) add(previous);
      errorHead = []; recent = [];
    } else {
      if (!errorHead.length && /(?:^|\s)(?:error:|(?:\w*Error|AssertionError):)/i.test(line)) errorHead.push(line);
      else if (errorHead.length > 0 && errorHead.length < 4) errorHead.push(line);
      recent.push(line);
      if (recent.length > 8) recent.shift();
    }
  };
  for await (const bytes of stream) {
    const parts = (pending + decoder.decode(bytes, { stream: true })).split("\n");
    pending = parts.pop()!.slice(0, 500);
    for (const line of parts) accept(line.slice(0, 500));
  }
  pending += decoder.decode();
  if (pending) accept(pending);
  if (!selected.length) { for (const line of errorHead) add(line); for (const line of recent) add(line); }
  return selected.map(line => `| ${line}`).join("\n");
}

export async function runVerificationCheck(worktree: string, timeout: number, environment: Record<string, string | undefined>): Promise<void> {
  const child = Bun.spawn(["bun", "run", "check"], { cwd: worktree, env: { ...secretFreeEnvironment(), ...environment }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), timeout);
  try {
    const [stdout, stderr, code] = await Promise.all([checkDiagnostic(child.stdout), checkDiagnostic(child.stderr), child.exited]);
    if (code !== 0) {
      if (!process.env.OMP_LOCAL_ACCEPTED_SHA) console.error(`verify-build-smoke-failed\n${[stderr, stdout].filter(Boolean).join("\n")}`);
      throw new Error("verify-build-smoke-failed");
    }
  } finally { clearTimeout(timer); }
}

/** Изменения рабочего дерева против политики: посторонний путь блокирует кандидата, а не игнорируется. */
function policyPaths(worktree: string, policy: ControllerPolicy, candidate: Candidate): readonly string[] {
  const paths = planPaths(changedEntries(worktree), policy, candidate.upstreamVersion);
  if (paths.rejected.length || paths.approved.some(path => !candidatePaths(candidate.upstreamVersion).includes(path))) throw new Error("candidate-path-outside-policy");
  return paths.approved;
}

export async function verifyCandidate(checkout: string, root: string, policy: ControllerPolicy, readToken?: string): Promise<Candidate> {
  const candidate = await validateBundle(root);
  if (candidate.headSha) throw new Error("candidate-already-verified");
  const worktree = await createCandidateWorktree(checkout, candidate.baseSha);
  let nativeRoot: string | undefined;
  let stage = "apply";
  const step = (next: string) => { stage = next; diagnostic("candidate-verify", { stage, result: "start" }); };
  try {
    step("apply");
    await applyCandidateData(root, worktree, candidate);
    const versions = await completeSupport(worktree, candidate);
    step("preflight");
    // Reject all candidate-controlled package, support/history and measurement inputs before resolution.
    const inputPaths = policyPaths(worktree, policy, candidate);
    const preflight = await semanticPreflight(worktree, candidate.baseSha, candidate.upstreamVersion);
    if ("failure" in preflight) throw new Error(preflight.failure);
    step("lock");
    const lockRoot = await mkdtemp(join(tmpdir(), "omp-actions-lock-"));
    try {
      const lock = await expectedLock({
        acceptedManifest: preflight.acceptedManifest,
        acceptedLock: git(worktree, ["show", `${candidate.baseSha}:bun.lock`]),
        delta: preflight.delta, scratch: join(lockRoot, "scratch"), cacheDir: join(lockRoot, "cache"),
        deadline: Date.now() + policy.deadlinesMs.verification,
      });
      if ("failure" in lock) throw new Error(lock.failure);
      await Bun.write(join(worktree, "bun.lock"), lock.lock);
    } finally { await rm(lockRoot, { recursive: true, force: true }); }
    step("semantic");
    const semantic = await collectSemanticEvidence(worktree, candidate.baseSha, candidate.upstreamVersion, versions, inputPaths, undefined, { deadlineMs: policy.deadlinesMs.verification });
    if ("failure" in semantic) throw new Error(semantic.failure);
    const verdict = validateSemantic(semantic, policy, undefined, true);
    if (!verdict.ok) throw new Error(verdict.reason);
    step("install");
    await runTrusted(worktree, ["bun", "install", "--frozen-lockfile", "--ignore-scripts"], policy.deadlinesMs.verification);
    step("documents");
    // Пользовательские документы строятся из уже измеренного: README — от измеренного покрытия, CHANGELOG и
    // отчёт — от каталогов базы/кандидата и снимков старой и новой версии. Ошибка генерации блокирует
    // кандидата, а не подменяется общей строкой выпуска.
    const documents = await trustedReleaseDocuments({ candidate, versions, coverage: semantic.coverage, source: { kind: "worktree", worktree } });
    await Bun.write(join(worktree, "README.md"), documents.readme);
    await Bun.write(join(worktree, "CHANGELOG.md"), documents.changelog);
    await Bun.write(join(worktree, "upgrade-report.md"), documents.report);
    // Окончательный набор путей — уже с тремя документами; второго измерения нет, потому что после первого
    // изменялись только эти документы, а их байты сверяет финальная проверка публикации.
    const finalPaths = policyPaths(worktree, policy, candidate);
    const evidence: SemanticEvidence = { ...semantic, changedPaths: finalPaths };
    const finalVerdict = validateSemantic(evidence, policy, undefined, true);
    if (!finalVerdict.ok) throw new Error(finalVerdict.reason);
    step("native-release");
    const releaseResponse = await fetch(`https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v${candidate.upstreamVersion}`, { headers: { Accept: "application/vnd.github+json", ...(readToken ? { Authorization: `Bearer ${readToken}` } : {}) }, signal: AbortSignal.timeout(policy.deadlinesMs.command), redirect: "error" });
    diagnostic("native-release-http", { status: releaseResponse.status });
    if (!releaseResponse.ok) throw new Error("native-release-unavailable");
    const asset = selectFixedHostAsset(await releaseResponse.json(), candidate.upstreamVersion, process.platform, process.arch);
    step("native-download");
    const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(policy.deadlinesMs.verification) });
    diagnostic("native-download-http", { status: response.status });
    if (!response.ok) throw new Error(`github-http-${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer()); verifyFixedHostBytes(bytes, asset);
    nativeRoot = await mkdtemp(join(tmpdir(), "omp-actions-native-"));
    const executable = join(nativeRoot, process.platform === "win32" ? "omp.exe" : "omp");
    await writeFile(executable, bytes, { flag: "wx", mode: 0o700 });
    step("build-smoke");
    await runVerificationCheck(worktree, policy.deadlinesMs.verification, { OMP_UPDATER_EXECUTABLE: executable, OMP_UPDATER_HOST_VERSION: candidate.upstreamVersion });
    step("commit-proof");
    const tree = intendedTree(worktree, candidate.baseSha, finalPaths);
    const headSha = commitApproved(worktree, finalPaths, `chore: support OMP ${candidate.upstreamVersion}`, candidate.baseSha, tree);
    git(worktree, ["update-ref", "refs/heads/maintenance-candidate", headSha]);
    git(worktree, ["bundle", "create", join(root, "candidate.bundle"), "refs/heads/maintenance-candidate", `^${candidate.baseSha}`]);
    const patch = Bun.spawnSync(["git", "diff", "--binary", "--full-index", "--no-renames", candidate.baseSha, headSha], { cwd: worktree, stdout: "pipe", stderr: "pipe" });
    if (patch.exitCode) throw new Error("candidate-patch-failed");
    await Bun.write(join(root, "candidate.patch"), patch.stdout);
    await Bun.write(join(root, "proof.json"), JSON.stringify({ baseSha: candidate.baseSha, upstreamVersion: candidate.upstreamVersion, releaseVersion: candidate.releaseVersion, semanticReview: "disabled", nativeSmoke: "passed", catalogSha256: createHash("sha256").update(await Bun.file(join(worktree, CATALOG_PATH)).bytes()).digest("hex"), manifestSha256: createHash("sha256").update(await Bun.file(join(worktree, "src/translations/variant-review.json")).bytes()).digest("hex"), semantic: evidence }, null, 2) + "\n");
    const result = { ...candidate, headSha }; await saveCandidateData(worktree, root, result);
    diagnostic("candidate-verify", { stage, result: "success" });
    return result;
  } catch (error) {
    diagnostic("candidate-verify", { stage, result: "failure" });
    throw error;
  } finally {
    if (nativeRoot) await rm(nativeRoot, { recursive: true, force: true });
    await removeCandidateWorktree(checkout, worktree);
  }
}
