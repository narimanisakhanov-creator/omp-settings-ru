import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { availableParallelism, freemem, tmpdir } from "node:os";
import { join } from "node:path";
import type { ControllerPolicy } from "./contracts";
import { candidatePaths, git, validateBundle, type Candidate } from "./actions-bundle";
import { applyCandidateData, completeSupport, createCandidateWorktree, removeCandidateWorktree, runTrusted, saveCandidateData } from "./actions-candidate";
import { collectSemanticEvidence, semanticPreflight, validateSemantic, type SemanticEvidence } from "./semantic";
import { trustedReleaseDocuments } from "./release-documents";
import { changedEntries, planPaths, intendedTree, commitApproved } from "./tree";
import { CATALOG_PATH } from "./catalog";
import { selectFixedHostAsset } from "../ci/prepare-host";
import { installFrozen } from "./dependency-cache";
import { nativeBytes } from "./native-cache";
import { progress } from "./local-progress";
import { verificationReceipts, type VerificationInputs } from "./verification-receipts";
import { expectedLock } from "./measurement-environment";
import { secretFreeEnvironment } from "./policy";
import { diagnostic } from "./diagnostics";
import { asRecord } from "./json";

// Only the audited, exact local chain can be split. Hooks, a changed manifest
// or a hosted invocation always run the original command, never a partial list.
const localCommands: Record<string, string> = {
  typecheck: "tsc --noEmit", test: "bun test --parallel=1",
  "coverage:check": "bun scripts/check-coverage.ts", "drift:check": "bun scripts/diff-upstream.ts",
  "readme:check": "bun scripts/readme-coverage.ts --check", smoke: "bun scripts/smoke-extension.ts",
  "smoke:panel": "bun scripts/smoke-panel.ts", "release:check": "bun scripts/check-release.ts",
};
const checkSteps = Object.keys(localCommands);
const watcherTest = "test/maintenance-watch.e2e.test.ts";
const checkFailure = /^verify-(check|typecheck|test|coverage-check|drift-check|readme-check|smoke|smoke-panel|release-check)(?:-timeout(?:-tree-unconfirmed)?)?-exit--?\d{1,10}((?:-file-[a-f0-9]{12})?-case-[a-f0-9]{16}(?:-timeout)?)?$/;
export function isLocalCheckFailure(reason: string): boolean {
  const match = checkFailure.exec(reason);
  return !!match && (!match[2] || match[1] === "test");
}

function localCheckTrace(scripts: Record<string, unknown>, command: string) {
  const sequence = command === "check" && typeof scripts.check === "string" ? scripts.check.split(" && ").map(item =>
    checkSteps.find(name => item === `bun run ${name}`)) : [];
  let next = 0, stage = command, file = "", failed = "", testTimeout = false, expectTimeout = false;
  const digest = (value: string, length: number) => createHash("sha256").update(value).digest("hex").slice(0, length);
  return {
    line(raw: string) {
      const line = Bun.stripANSI(raw).trimEnd();
      // Only fixed stage names or one-way identifiers can leave the child's stderr stream.
      if (expectTimeout && line) {
        testTimeout = /^\s*\^ this test timed out after \d+ms\.$/.test(line);
        expectTimeout = false;
      }
      const step = sequence[next];
      if (step && line.startsWith("$ ") && line.slice(2) === scripts?.[step]) {
        stage = step;
        progress(`check-${stage.replaceAll(":", "-")}`);
        next++;
      }
      // Nested scripts may print their own exit messages; they cannot change the active step.
      if (stage !== "test" || failed) return;
      const header = /^(?:\.[\\/])?([^:\r\n]+\.test\.ts):$/.exec(line)?.[1];
      if (header) file = header.replaceAll("\\", "/");
      const title = /^\(fail\) (.+?)(?: \[\d+(?:\.\d+)?(?:ms|s)\])?$/.exec(line)?.[1];
      if (title) { failed = title; expectTimeout = true; }
    },
    reason(code: number, timedOut: boolean, treeUnconfirmed: boolean) {
      const timeout = treeUnconfirmed ? "-timeout-tree-unconfirmed" : timedOut ? "-timeout" : "";
      let reason = `verify-${stage.replaceAll(":", "-")}${timeout}-exit-${code}`;
      if (stage === "test" && failed) {
        if (file) reason += `-file-${digest(file, 12)}`;
        reason += `-case-${digest(failed, 16)}${testTimeout ? "-timeout" : ""}`;
      }
      return reason;
    },
  };
}

// Keep nearby test output, not Bun's often much longer list of skipped tests.
async function checkDiagnostic(stream: ReadableStream<Uint8Array>, signal: AbortSignal, observe?: (line: string) => void): Promise<string> {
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
    if (observe) return observe(line);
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
  // Never fingerprint a partial title (the cut may be in the variable elapsed-time suffix).
  const limit = observe ? 16_384 : 500;
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel(); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const parts = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = parts.pop()!.slice(0, limit + 1);
      for (const line of parts) if (!observe || line.length <= limit) accept(line.slice(0, limit));
    }
    pending += decoder.decode();
    if (!signal.aborted && pending && (!observe || pending.length <= limit)) accept(pending.slice(0, limit));
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  if (!selected.length) { for (const line of errorHead) add(line); for (const line of recent) add(line); }
  return selected.map(line => `| ${line}`).join("\n");
}

export async function runVerificationCheck(
  worktree: string, timeout: number, environment: Record<string, string | undefined>, mode: "local" | "hosted" = "hosted",
  inputs?: VerificationInputs,
): Promise<void> {
  const deadline = performance.now() + timeout;
  const manifest = mode === "local" ? asRecord(await Bun.file(join(worktree, "package.json")).json()) : undefined;
  const scripts = mode === "local" ? asRecord(manifest?.scripts) ?? {} : undefined;
  if (!scripts || !inputs || scripts.check !== checkSteps.map(step => `bun run ${step}`).join(" && ") ||
      checkSteps.some(step => scripts[step] !== localCommands[step]) ||
      ["check", ...checkSteps].some(step => `pre${step}` in scripts || `post${step}` in scripts)) {
    return runCheckCommand(worktree, "check", deadline, environment, scripts);
  }
  const receipts = verificationReceipts(inputs, JSON.stringify(scripts), environment.OMP_UPDATER_HOST_VERSION);
  for (let i = 0; i < checkSteps.length;) {
    const step = checkSteps[i]!;
    if (receipts?.hit(step)) {
      progress(`check-${step}`, "verified-cache-hit");
      i++;
      continue;
    }
    const canSplit = (step === "coverage:check" || step === "test") && availableParallelism() >= 4 && freemem() >= 3 * 1024 ** 3;
    const matrix = canSplit && step === "coverage:check";
    // Only the isolated Windows scheduler fixture never installs dependencies. All
    // package-manager tests stay in the same serial runner, including newly added files.
    const splitTests = canSplit && step === "test" && process.platform === "win32" && await Bun.file(join(worktree, watcherTest)).exists();
    const run = (name: string, ...args: string[]) => runCheckCommand(worktree, name, deadline, environment, scripts, args);
    progress(matrix ? "check-coverage-and-drift" : `check-${step.replaceAll(":", "-")}`,
      splitTests ? "two-test-groups" : !canSplit && (step === "coverage:check" || step === "test") ? "single-worker" : "running");
    if (splitTests || matrix) {
      const results = await Promise.allSettled(splitTests
        ? [run(step, `--path-ignore-patterns=${watcherTest}`), run(step, `./${watcherTest}`)]
        : [run(step), run("drift:check")]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } else await run(step);
    receipts?.passed(step);
    i += matrix ? 2 : 1;
  }
}

async function runCheckCommand(worktree: string, command: string, end: number,
  environment: Record<string, string | undefined>, scripts?: Record<string, unknown>, args: readonly string[] = []): Promise<void> {
  const trace = scripts && localCheckTrace(scripts, command);
  const timeout = Math.ceil(end - performance.now());
  if (timeout <= 0) throw new Error(trace ? trace.reason(-1, true, false) : "verify-build-smoke-failed");
  const child = Bun.spawn(["bun", "run", command, ...args], {
    cwd: worktree, env: { ...secretFreeEnvironment(), ...environment }, stdout: trace ? "ignore" : "pipe", stderr: "pipe",
  });
  const deadline = new AbortController();
  let treeUnconfirmed = false;
  const timer = setTimeout(() => {
    // Only the live verification child is a safe root for Windows process-tree termination.
    const running = child.exitCode === null && !child.signalCode;
    if (trace && process.platform === "win32") {
      treeUnconfirmed = true;
      const system = process.env.SystemRoot;
      if (running && system) {
        try {
          const kill = Bun.spawnSync([join(system, "System32", "taskkill.exe"), "/PID", String(child.pid), "/T", "/F"], {
            stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5000, env: { SystemRoot: system },
          });
          treeUnconfirmed = !kill.success || kill.exitedDueToTimeout || !!kill.signalCode;
        } catch { /* Missing or inaccessible taskkill: retain the explicit unconfirmed status. */ }
      }
    }
    if (running && child.exitCode === null && !child.signalCode) child.kill();
    // Descendants may hold the pipes open even after the runner has exited.
    deadline.abort();
  }, timeout);
  try {
    const [stdout, stderr, code] = await Promise.all([
      child.stdout ? checkDiagnostic(child.stdout, deadline.signal) : "", checkDiagnostic(child.stderr, deadline.signal, trace?.line), child.exited,
    ]);
    if (code !== 0 || child.signalCode || deadline.signal.aborted) {
      if (trace) throw new Error(trace.reason(code, deadline.signal.aborted, treeUnconfirmed));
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

export async function verifyCandidate(
  checkout: string, root: string, policy: ControllerPolicy, readToken?: string, mode: "local" | "hosted" = "hosted",
): Promise<Candidate> {
  const candidate = await validateBundle(root);
  if (candidate.headSha) throw new Error("candidate-already-verified");
  const worktree = await createCandidateWorktree(checkout, candidate.baseSha);
  let nativeRoot: string | undefined;
  let stage = "apply";
  const step = (next: string) => {
    stage = next;
    progress(`verify-${stage}`, "running");
    diagnostic("candidate-verify", { stage, result: "start" });
  };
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
    const semantic = await collectSemanticEvidence(worktree, candidate.baseSha, candidate.upstreamVersion, versions, inputPaths, undefined, {
      deadlineMs: policy.deadlinesMs.verification, previousPreflight: preflight,
    });
    if ("failure" in semantic) throw new Error(semantic.failure);
    const verdict = validateSemantic(semantic, policy, undefined, true);
    if (!verdict.ok) throw new Error(verdict.reason);
    step("install");
    const dependencies = await installFrozen(worktree, async () => {
      const args = ["bun", "install", "--frozen-lockfile", "--ignore-scripts"];
      if (process.env.OMP_LOCAL_CACHE_DIR) args.push("--backend=copyfile");
      await runTrusted(worktree, args, policy.deadlinesMs.verification);
    });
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
    if (!releaseResponse.ok) {
      if (releaseResponse.status === 429 || releaseResponse.status >= 500) throw new Error(`github-http-${releaseResponse.status}`);
      throw new Error("native-release-unavailable");
    }
    const asset = selectFixedHostAsset(await releaseResponse.json(), candidate.upstreamVersion, process.platform, process.arch);
    step("native-download");
    const bytes = await nativeBytes(asset, async () => {
      const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(policy.deadlinesMs.verification) });
      diagnostic("native-download-http", { status: response.status });
      if (!response.ok) throw new Error(`github-http-${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    });
    nativeRoot = await mkdtemp(join(tmpdir(), "omp-actions-native-"));
    const executable = join(nativeRoot, process.platform === "win32" ? "omp.exe" : "omp");
    await writeFile(executable, bytes, { flag: "wx", mode: 0o700 });
    step("build-smoke");
    // The local check runs the entire manifest chain, not a single verification command.
    const checkTimeout = mode === "local" ? policy.deadlinesMs.checks : policy.deadlinesMs.verification;
    // commitApproved recomputes this exact tree after the checks, before committing.
    const tree = intendedTree(worktree, candidate.baseSha, finalPaths);
    await runVerificationCheck(worktree, checkTimeout, {
      OMP_UPDATER_EXECUTABLE: executable, OMP_UPDATER_HOST_VERSION: candidate.upstreamVersion,
    }, mode, { tree, dependencies, native: asset.digest.slice("sha256:".length) });
    step("commit-proof");
    const headSha = commitApproved(worktree, finalPaths, `chore: support OMP ${candidate.upstreamVersion}`, candidate.baseSha, tree);
    git(worktree, ["update-ref", "refs/heads/maintenance-candidate", headSha]);
    git(worktree, ["bundle", "create", join(root, "candidate.bundle"), "refs/heads/maintenance-candidate", `^${candidate.baseSha}`]);
    const patch = Bun.spawnSync(["git", "diff", "--binary", "--full-index", "--no-renames", candidate.baseSha, headSha], { cwd: worktree, env: secretFreeEnvironment(), stdout: "pipe", stderr: "pipe" });
    if (patch.exitCode) throw new Error("candidate-patch-failed");
    await Bun.write(join(root, "candidate.patch"), patch.stdout);
    await Bun.write(join(root, "proof.json"), JSON.stringify({ baseSha: candidate.baseSha, upstreamVersion: candidate.upstreamVersion, releaseVersion: candidate.releaseVersion, semanticReview: "disabled", nativeSmoke: "passed", catalogSha256: createHash("sha256").update(await Bun.file(join(worktree, CATALOG_PATH)).bytes()).digest("hex"), manifestSha256: createHash("sha256").update(await Bun.file(join(worktree, "src/translations/variant-review.json")).bytes()).digest("hex"), semantic: evidence }, null, 2) + "\n");
    const result = { ...candidate, headSha }; await saveCandidateData(worktree, root, result);
    diagnostic("candidate-verify", { stage, result: "success" });
    return result;
  } catch (error) {
    diagnostic("candidate-verify", { stage, result: "failure" });
    if ((stage === "native-release" || stage === "native-download") && error instanceof Error &&
        (error.name === "TimeoutError" || /^(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ConnectionClosed|ConnectionRefused)$/.test((error as NodeJS.ErrnoException).code ?? ""))) {
      throw new Error("github-network-unavailable", { cause: error });
    }
    throw error;
  } finally {
    if (nativeRoot) await rm(nativeRoot, { recursive: true, force: true });
    await removeCandidateWorktree(checkout, worktree);
  }
}
