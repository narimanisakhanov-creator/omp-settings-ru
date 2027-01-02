import { afterEach, describe, expect, test, spyOn, mock } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { candidatePaths, gitFile, parseCandidate, validateBundle, validateCandidateTree, writeBundleManifest, type Candidate } from "../scripts/maintenance/actions-bundle";
import { HostedGitHub, parseMaintenanceBlock, maintenanceBody, validateOrigin } from "../scripts/maintenance/actions-github";
import { compareVersions, validatePolicy } from "../scripts/maintenance/policy";
import { parseStrictJSON } from "../scripts/maintenance/json";
import rawPolicy from "../maintenance.config.json";
import { finalizeCandidate, publishCandidate } from "../scripts/maintenance/actions-publish";
import { snapshotValue } from "../scripts/maintenance/snapshots";
import { validatePublishedCandidate, verifyCommittedArtifacts } from "../scripts/maintenance/actions-candidate";
import * as candidateValidation from "../scripts/maintenance/actions-candidate";
import { verifyCandidate } from "../scripts/maintenance/actions-verify";
import { trustedReleaseDocuments, verifyReleaseDocuments } from "../scripts/maintenance/release-documents";
import { SNAPSHOT_DIR, SUPPORTED_HOSTS, snapshotPath } from "../scripts/maintenance/paths";
import { identitiesOf, markerPairsOf, catalogDelta, readCatalogAtCommit, translationIdentitiesOf } from "../scripts/maintenance/semantic";
import type { BaselineSnapshot } from "../src/report";
import { computeSourceHash } from "../src/source";
import { ensureCheckRun } from "../scripts/maintenance/check-recovery";
import { recoveryFixture } from "./maintenance-actions-fixture";
import { FIXTURE_PLATFORMS, fixtureGit, semanticRuntimeFixture } from "./maintenance-runtime-fixture";
import { runVerificationCheck } from "../scripts/maintenance/actions-verify";
import { outcomeFromJobs } from "../scripts/maintenance/outcome";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function directory() { const root = await mkdtemp(join(tmpdir(), "hosted-actions-")); temporary.push(root); return root; }
function git(cwd: string, ...args: string[]) { const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" } }); if (p.exitCode) throw new Error(p.stderr.toString()); return p.stdout.toString().trim(); }
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function manifest(baseSha = "a".repeat(40), headSha?: string) { return { schemaVersion: 1 as const, repository: "narimanisakhanov-creator/omp-settings-ru", runId: "123", runAttempt: "2", baseSha, upstreamVersion: "18.9.0", releaseVersion: "0.6.0", semanticReview: "disabled" as const, ...(headSha ? { headSha } : {}), files: [] }; }

test("removes a candidate worktree with long untracked dependency paths without changing Git config", async () => {
  const root = await directory();
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "--local", "core.longpaths", "false");
  git(root, "commit", "--allow-empty", "-qm", "base");
  const baseSha = git(root, "rev-parse", "HEAD");
  const registrations = git(root, "worktree", "list", "--porcelain");
  const worktree = await candidateValidation.createCandidateWorktree(root, baseSha);
  const parent = dirname(worktree);
  temporary.push(parent);
  const dependency = join("node_modules", "dependency-" + "x".repeat(80));
  const file = join(worktree, dependency, dependency, dependency, "index.js");
  expect(file.length).toBeGreaterThan(300);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "export default 1;");
  expect((await stat(file)).isFile()).toBe(true);

  await candidateValidation.removeCandidateWorktree(root, worktree);
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(parent)).rejects.toMatchObject({ code: "ENOENT" });
  expect(git(root, "worktree", "list", "--porcelain")).toBe(registrations);
  expect(git(root, "config", "--local", "--get", "core.longpaths")).toBe("false");
  expect(git(root, "rev-parse", "HEAD")).toBe(baseSha);
}, 30000);

describe("prepareCandidate re-exports the target support window", () => {
  function snapshot(version: string, platform: string, values: string[]): BaselineSnapshot {
    const options = values.map(value => ({ value, label: value, description: null }));
    const source = { tab: "General", group: null, label: "Mode", description: `${version} ${platform}`, warning: null, options };
    return { version, platform, settings: { mode: { sourceHash: computeSourceHash(source), ...source } } };
  }

  async function fixture(drift?: string) {
    const root = await directory();
    await mkdir(join(root, SNAPSHOT_DIR), { recursive: true });
    await mkdir(join(root, "scripts"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "prepare-fixture", version: "0.5.0", private: true }));
    const registry: Record<string, BaselineSnapshot> = {};
    async function host(version: string) {
      const alias = `omp-host-${version.replaceAll(".", "")}`;
      const baselines: Record<string, string> = {};
      for (const platform of FIXTURE_PLATFORMS) {
        const baseline = snapshot(version, platform, ["auto", "legacy"]);
        const bytes = JSON.stringify(baseline, null, 2) + "\n";
        await writeFile(join(root, snapshotPath(version, platform)), bytes);
        baselines[platform] = sha(bytes);
        if (version === "18.8.4") continue;
        const changed = version === "18.8.5" || drift === `${version}-${platform}`;
        registry[`${alias}-${platform}`] = changed ? snapshot(version, platform, ["auto"]) : baseline;
      }
      return { version, package: alias, platforms: FIXTURE_PLATFORMS, baselines };
    }
    const versions = [await host("18.8.5"), await host("18.8.6"), await host("18.8.7")];
    await writeFile(join(root, SUPPORTED_HOSTS), JSON.stringify({ schemaVersion: 1, versions, historical: [await host("18.8.4")] }));
    for (const platform of FIXTURE_PLATFORMS) registry[`omp-host-1890-${platform}`] = snapshot("18.9.0", platform, ["auto", "new"]);
    await writeFile(join(root, "scripts/upgrade-host.ts"), `await Bun.write("registry.json", ${JSON.stringify(JSON.stringify(registry))});`);
    await writeFile(join(root, "scripts/matrix-registry-worker.ts"), `
      import { writeFile } from "node:fs/promises";
      const [alias, version, platform, output] = process.argv.slice(2);
      const snapshot = (await Bun.file("registry.json").json())[alias + "-" + platform];
      if (snapshot.version !== version) throw new Error("wrong host");
      await writeFile(output, JSON.stringify(snapshot), { encoding: "utf8", flag: "wx" });
    `);
    fixtureGit(root, ["init", "-q", "-b", "main"]);
    fixtureGit(root, ["config", "--local", "core.autocrlf", "false"]);
    fixtureGit(root, ["add", "."]); fixtureGit(root, ["commit", "-qm", "support window"]);
    const candidate = manifest(fixtureGit(root, ["rev-parse", "HEAD"]));
    const output = join(root, "artifact");
    return { output, prepare: () => candidateValidation.prepareCandidate(root, output, candidate, validatePolicy(rawPolicy)) };
  }

  for (const pair of ["18.8.6-win32", "18.8.7-linux"]) {
    test(`blocks changed options on ${pair} before handing off translation input`, async () => {
      const { output, prepare } = await fixture(pair);
      await expect(prepare()).rejects.toMatchObject({ message: `prepare-failed:snapshot:retained-source-drift:${pair}` });
      for (const file of ["input.json", "candidate.json"]) expect(await Bun.file(join(output, file)).exists()).toBe(false);
    }, 30000);
  }

  test("keeps both retained hosts and the candidate, ignoring evicted drift and history", async () => {
    const { output, prepare } = await fixture();
    await prepare();
    const { snapshots } = await Bun.file(join(output, "input.json")).json();
    const expected = ["18.8.6", "18.8.7", "18.9.0"].flatMap(version => FIXTURE_PLATFORMS.map(platform =>
      snapshot(version, platform, ["auto", version === "18.9.0" ? "new" : "legacy"])));
    expect(snapshots).toHaveLength(9);
    expect(snapshots).toEqual(expect.arrayContaining(expected));
  }, 30000);
});

test("prepare CLI keeps failures private and preserves primary failure when cleanup fails", async () => {
  const root = await directory();
  const sentinel = "private-prepare-output-and-lock-reason";
  await mkdir(join(root, "scripts"));
  await writeFile(join(root, "maintenance.config.json"), JSON.stringify(rawPolicy));
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "prepare-fixture", version: "0.5.0", private: true }));
  await writeFile(join(root, "scripts/upgrade-host.ts"), `console.log(${JSON.stringify(sentinel)}); console.error(${JSON.stringify(sentinel)}); const locked = Bun.spawnSync(["git", "worktree", "lock", "--reason", ${JSON.stringify(sentinel)}, process.cwd()], { stdout: "pipe", stderr: "pipe" }); if (locked.exitCode !== 0) throw new Error("fixture-lock-failed"); process.exit(1);`);
  fixtureGit(root, ["init", "-q", "-b", "main"]);
  fixtureGit(root, ["add", "."]); fixtureGit(root, ["commit", "-qm", "prepare fixture"]);
  const base = fixtureGit(root, ["rev-parse", "HEAD"]);
  fixtureGit(root, ["update-ref", "refs/remotes/origin/main", base]);
  const cli = join(import.meta.dir, "../scripts/maintenance-actions.ts");
  const output = join(root, "github-output"); const summary = join(root, "github-summary");
  const environment = { ...process.env, GITHUB_ACTIONS: "false", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, MAINTENANCE_GH_TOKEN: undefined, MAINTENANCE_API_KEY: undefined };
  try {
    const child = Bun.spawn([process.execPath, cli, "prepare", "--version", "18.9.0", "--base", base, "--output", join(root, "artifact")], { cwd: root, env: environment, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("prepare-failed:cleanup:Error\nprepare-failed:upgrade:Error\n");
    const githubOutput = await Bun.file(output).text(); const githubSummary = await Bun.file(summary).text();
    const outputFields = Object.fromEntries(githubOutput.trim().split("\n").map(line => line.split("=")));
    expect(githubOutput).toBe("reason=prepare-failed:upgrade:Error\nretryable=false\n");
    expect(githubSummary).toBe("\nBlocked: prepare-failed:upgrade:Error\n");
    const collector = Bun.spawn([process.execPath, join(import.meta.dir, "../scripts/maintenance/outcome.ts")], { cwd: root, env: { ...environment, GITHUB_OUTPUT: undefined, GITHUB_STEP_SUMMARY: undefined, OUTCOME_NEEDS: JSON.stringify({ discover: { result: "success", outputs: { base, version: "18.9.0", mode: "prepare" } }, prepare: { result: "failure", outputs: outputFields } }) }, stdout: "pipe", stderr: "pipe" });
    const collectorStderr = await new Response(collector.stderr).text();
    expect(await collector.exited, collectorStderr).toBe(0);
    const outcome = await Bun.file(join(root, "maintenance-outcome.json")).text();
    expect(JSON.parse(outcome)).toMatchObject({ stage: "prepare", outcome: "blocked", reason: "prepare-failed:upgrade:Error", retryable: false });
    for (const text of [stdout, stderr, githubOutput, githubSummary, outcome]) {
      expect(text).not.toContain(sentinel);
      expect(text).not.toContain(root);
    }
    const preflight = Bun.spawn([process.execPath, cli, "prepare", "--version", "18.9.0", "--base", "invalid", "--output", join(root, "unused")], { cwd: root, env: { ...environment, GITHUB_OUTPUT: undefined, GITHUB_STEP_SUMMARY: undefined }, stdout: "pipe", stderr: "pipe" });
    expect(await new Response(preflight.stderr).text()).toBe("prepare-failed:preflight:prepare-version-or-base-invalid\n");
    expect(await preflight.exited).not.toBe(0);
  } finally {
    for (const line of fixtureGit(root, ["worktree", "list", "--porcelain"]).split("\n").filter(line => line.startsWith("worktree ")).slice(1)) {
      const worktree = line.slice("worktree ".length);
      fixtureGit(root, ["worktree", "unlock", worktree]);
      fixtureGit(root, ["worktree", "remove", "--force", worktree]);
    }
  }
}, 30000);

test("verification preserves the failed assertion without putting subprocess output in the outcome", async () => {
  const root = await directory();
  await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { check: "bun test next.test.ts fail.test.ts" } }));
  await writeFile(join(root, "fail.test.ts"), `import { test } from "bun:test";\ntest("panel smoke completes for the installed root host", () => { throw new Error("expected panel marker\\n" + Array.from({ length: 30 }, (_, i) => "trace line " + i).join("\\n")); });\nfor (let i = 0; i < 30; i++) test.skip("installer case " + i, () => {});`);
  // Run a second pair without code frames between the first failure and the next error.
  await writeFile(join(root, "next.test.ts"), `import { test } from "bun:test";\nError.stackTraceLimit = 0;\ntest("first adjacent failure", () => { throw new Error("first adjacent marker"); });\ntest("second adjacent failure", () => { throw new Error("second adjacent marker\\n" + Array.from({ length: 30 }, (_, i) => "second trace line " + i).join("\\n")); });`);
  const logs: string[] = [];
  const logger = spyOn(console, "error").mockImplementation((...args) => { logs.push(args.join(" ")); });
  let reason = "";
  try { await runVerificationCheck(root, 30000, {}); } catch (error) { reason = (error as Error).message; } finally { logger.mockRestore(); }
  expect(reason).toBe("verify-build-smoke-failed");
  const log = logs.join("\n");
  expect(log).toContain("expected panel marker");
  expect(log).toContain("panel smoke completes for the installed root host");
  expect(log).toContain("first adjacent marker");
  expect(log).toContain("second adjacent marker");
  expect(log).toContain("second adjacent failure");
  expect(log.length).toBeLessThan(10000);
  expect(log).not.toMatch(/^::warning::/m);
  const outcome = outcomeFromJobs({ baseSha: "a".repeat(40), candidateVersion: "18.9.0", mode: "prepare", discover: { result: "success" }, verify: { result: "failure", reason, retryable: "false" } });
  expect(outcome).toMatchObject({ stage: "verify", outcome: "blocked", reason: "verify-build-smoke-failed", retryable: false });
  expect(JSON.stringify(outcome)).not.toContain("panel");
  expect(JSON.stringify(outcome)).not.toContain("skip");
}, 30000);

describe("local verification", () => {
  const chain = {
    check: "bun run typecheck && bun run test && bun run smoke:panel",
    typecheck: `bun -e "await Bun.write('typecheck.done', 'ok')"`,
    test: "bun test --parallel=1",
    "smoke:panel": `bun -e "await Bun.write('panel.done', 'ok')"`,
  };

  async function run(root: string, scripts: Record<string, string>, timeout = 15000) {
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts }));
    const logger = spyOn(console, "error").mockImplementation(() => {});
    try {
      await runVerificationCheck(root, timeout, {}, "local");
    } finally {
      const calls = logger.mock.calls.length;
      logger.mockRestore();
      expect(calls).toBe(0);
    }
  }

  test("hashes a single failed test and stops before panel smoke", async () => {
    const root = await directory();
    const file = "test/private.test.ts";
    const title = "private case marker";
    await mkdir(join(root, "test"));
    await writeFile(join(root, file), `import { test } from "bun:test";\ntest("${title}", () => { throw new Error("private assertion text"); });`);
    await expect(run(root, chain)).rejects.toMatchObject({
      message: `verify-test-exit-1-file-${sha(file).slice(0, 12)}-case-${sha(title).slice(0, 16)}`,
    });
    expect(await Bun.file(join(root, "panel.done")).exists()).toBe(false);
  }, 30000);

  const timedTitle = "private timed case";
  // The child Bun runner must emit its own timeout diagnostic; parent fake timers cannot trigger it.
  const timedCase = `test("${timedTitle}", async () => { await Bun.sleep(300); }, 40);`;
  const timedFile = "timing.test.ts";
  const testOnly = { check: "bun run test", test: chain.test };

  test("keeps the full first failure name without borrowing a later timeout", async () => {
    const root = await directory();
    const title = "private first case " + "x".repeat(520) + " end";
    await writeFile(join(root, timedFile), `import { test } from "bun:test";
      test("${title}", () => { throw new Error("private assertion text"); });
      ${timedCase}`);
    await expect(run(root, testOnly)).rejects.toMatchObject({
      message: `verify-test-exit-1-file-${sha(timedFile).slice(0, 12)}-case-${sha(title).slice(0, 16)}`,
    });
  }, 30000);

  test("marks a single Bun test timeout on the failed case", async () => {
    const root = await directory();
    const file = "сбой таймера.test.ts";
    await writeFile(join(root, file), `import { test } from "bun:test";\n${timedCase}`);
    await expect(run(root, testOnly)).rejects.toMatchObject({
      message: `verify-test-exit-1-file-${sha(file).slice(0, 12)}-case-${sha(timedTitle).slice(0, 16)}-timeout`,
    });
  }, 30000);

  test("reports panel smoke exit without private stderr", async () => {
    const root = await directory();
    await expect(run(root, {
      check: "bun run smoke:panel",
      "smoke:panel": `bun -e "console.error('private panel details'); process.exit(7)"`,
    })).rejects.toMatchObject({ message: "verify-smoke-panel-exit-7" });
  }, 30000);

  test("attributes a timeout to the started typecheck without private output", async () => {
    const root = await directory();
    await writeFile(join(root, "typecheck.ts"), `
      import { writeFileSync } from "node:fs";
      writeFileSync("typecheck.started", String(process.pid));
      console.error("private typecheck details");
      console.error('error: script "smoke:panel" exited with code 7');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    `);
    let reason = "";
    try {
      await run(root, {
        check: "bun run typecheck && bun run smoke:panel",
        typecheck: "bun typecheck.ts",
        "smoke:panel": chain["smoke:panel"],
      }, 1500);
    } catch (error) { reason = (error as Error).message; }
    const pidFile = Bun.file(join(root, "typecheck.started"));
    const started = await pidFile.exists();
    if (started && process.platform === "win32") {
      const pid = Number(await pidFile.text());
      expect(pid).toBeGreaterThan(0);
      let probeError: unknown;
      try { process.kill(pid, 0); } catch (error) { probeError = error; }
      expect(probeError).toMatchObject({ code: "ESRCH" });
    }
    expect(reason).toMatch(started ? /^verify-typecheck-timeout-exit-\d+$/ : /^verify-(check|typecheck)-timeout-exit-\d+$/);
  }, 15000);

  test("runs panel smoke after passing tests", async () => {
    const root = await directory();
    await writeFile(join(root, "pass.test.ts"), `import { test, expect } from "bun:test";
      test("typecheck finished before tests", async () => {
        expect(await Bun.file("typecheck.done").text()).toBe("ok");
        expect(await Bun.file("panel.done").exists()).toBe(false);
      });`);
    await run(root, chain);
    expect(await readFile(join(root, "panel.done"), "utf8")).toBe("ok");
  }, 30000);
});

describe("hosted artifact boundary", () => {
  test("rejects duplicate keys, traversal, unexpected fields and prereleases", () => {
    expect(() => parseStrictJSON('{"a":1,"a":2}')).toThrow();
    expect(() => parseCandidate({ ...manifest(), files: [{ path: "../secret", sha256: sha("x") }] })).toThrow();
    expect(() => parseCandidate({ ...manifest(), command: "execute" })).toThrow();
    expect(() => parseCandidate({ ...manifest(), upstreamVersion: "18.9.0-rc.1" })).toThrow();
    expect(compareVersions("18.10.0", "18.9.9")).toBeGreaterThan(0);
    expect(compareVersions("18.9.0", "18.9.0")).toBe(0);
  });
  test("validates actual artifact bytes and refuses unlisted files and symlinks", async () => {
    const root = await directory();
    await writeFile(join(root, "candidate.patch"), "patch");
    await writeBundleManifest(root, manifest());
    expect((await validateBundle(root)).files).toEqual([{ path: "candidate.patch", sha256: sha("patch") }]);
    await writeFile(join(root, "candidate.patch"), "tampered");
    await expect(validateBundle(root)).rejects.toThrow("artifact-hash-mismatch");
    await writeFile(join(root, "candidate.patch"), "patch");
    await writeFile(join(root, "unlisted"), "secret");
    await expect(validateBundle(root)).rejects.toThrow("artifact-unlisted");
  });
  test("accepts only one exact-parent candidate ref and byte-identical patch in a bare-git bundle", async () => {
    const root = await directory(); const repo = join(root, "repo"); const artifact = join(root, "artifact");
    await mkdir(repo); await mkdir(artifact); git(repo, "init", "-b", "main");
    await writeFile(join(repo, "CHANGELOG.md"), "base\n"); git(repo, "add", "CHANGELOG.md"); git(repo, "commit", "-m", "base"); const base = git(repo, "rev-parse", "HEAD");
    await writeFile(join(repo, "CHANGELOG.md"), "base\ncandidate\n"); git(repo, "add", "CHANGELOG.md"); git(repo, "commit", "-m", "chore: support OMP 18.9.0"); const head = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "refs/heads/maintenance-candidate", head);
    git(repo, "bundle", "create", join(artifact, "candidate.bundle"), "refs/heads/maintenance-candidate", `^${base}`);
    const patch = Bun.spawnSync(["git", "diff", "--binary", "--full-index", "--no-renames", base, head], { cwd: repo, stdout: "pipe" }).stdout;
    await writeFile(join(artifact, "candidate.patch"), patch);
    const candidate = manifest(base, head);
    expect(validateCandidateTree(repo, artifact, candidate, ["CHANGELOG.md"])).toEqual(["CHANGELOG.md"]);
    await writeFile(join(artifact, "candidate.patch"), "not the candidate patch");
    expect(() => validateCandidateTree(repo, artifact, candidate, ["CHANGELOG.md"])).toThrow("candidate-patch-mismatch");
    await writeFile(join(artifact, "candidate.patch"), patch);
    expect(() => validateCandidateTree(repo, artifact, candidate, ["package.json"])).toThrow("candidate-path-forbidden");
  });
});

describe("origin and durable PR identity", () => {
  test("machine body is data with one unambiguous block", () => {
    const identity = { ...manifest("a".repeat(40), "b".repeat(40)), headSha: "b".repeat(40), artifactId: "42", manifestSha256: "c".repeat(64) };
    const body = maintenanceBody(identity);
    expect(parseMaintenanceBlock(body)).toMatchObject({ runId: "123", artifactId: "42", releaseVersion: "0.6.0" });
    expect(() => parseMaintenanceBlock(body + body)).toThrow();
    expect(() => parseMaintenanceBlock("human text")).toThrow();
  });
  test("rejects ambiguous marker ordering and extra delimiters", () => {
    const identity = { ...manifest("a".repeat(40), "b".repeat(40)), headSha: "b".repeat(40), artifactId: "42", manifestSha256: "c".repeat(64) };
    const body = maintenanceBody(identity);
    const begin = "<!-- omp-maintenance:v1 -->";
    const end = "<!-- /omp-maintenance -->";
    expect(() => parseMaintenanceBlock(`${end}\n${begin}${JSON.stringify(identity)}`)).toThrow("maintenance-block-ambiguous");
    expect(() => parseMaintenanceBlock(`${body}\n${end}`)).toThrow("maintenance-block-ambiguous");
    expect(() => parseMaintenanceBlock(`${body}\n${begin}`)).toThrow("maintenance-block-ambiguous");
    expect(() => parseMaintenanceBlock(body.replace(begin, begin.toUpperCase()))).toThrow("maintenance-block-ambiguous");
  });
  test("hashes alone cannot authorize a foreign workflow, ref, run attempt or expired artifact", () => {
    const candidate = manifest();
    const run = { id: 123, run_attempt: 2, event: "workflow_dispatch", path: ".github/workflows/upstream-watch.yml", head_branch: "main", head_sha: candidate.baseSha, repository: { full_name: candidate.repository } };
    const artifact = { id: 42, name: "maintenance-18.9.0-123-2", expired: false, workflow_run: { id: 123, head_sha: candidate.baseSha } };
    expect(() => validateOrigin(candidate, run, artifact, "42")).not.toThrow();
    for (const changed of [{ ...run, head_branch: "other" }, { ...run, run_attempt: 1 }, { ...run, path: ".github/workflows/check.yml" }, { ...run, repository: { full_name: "foreign/repo" } }]) expect(() => validateOrigin(candidate, changed, artifact, "42")).toThrow();
    expect(() => validateOrigin(candidate, run, { ...artifact, expired: true }, "42")).toThrow();
  });
});

test("snapshot input validates full normalized source and rejects hash tampering", () => {
  const source = { tab: "General", group: null, label: "Label", description: "Description", warning: null, options: null };
  const snapshot = { version: "18.9.0", platform: "linux", settings: { fixture: { sourceHash: computeSourceHash(source), ...source } } };
  expect(snapshotValue(snapshot).settings.fixture?.label).toBe("Label");
  expect(() => snapshotValue({ ...snapshot, settings: { fixture: { ...snapshot.settings.fixture, label: "Changed" } } })).toThrow("snapshot-source-hash-mismatch");
});

describe("release documents travel through the candidate commit", () => {
  const PREVIOUS = "18.8.7";
  const UPSTREAM = "18.9.0";
  const VERSIONS = [PREVIOUS, UPSTREAM] as const;
  const PLATFORMS = ["win32", "linux", "darwin"] as const;
  const README_BASE = [
    "# omp-settings-ru", "",
    "<!-- omp-badges:start -->", "<img>", "<!-- omp-badges:end -->",
    "<!-- omp-coverage:start -->", "<img>", "<!-- omp-coverage:end -->", "",
    "## установка", "", "```text", "omp plugin install omp-settings-ru@omp-settings-ru", "```", "",
    "<!-- omp-supported:start -->", "## устаревшая таблица", "", "| OMP | настройки |", "| --- | ---: |", "| 18.8.4 | 404/404 |",
    "<!-- omp-supported:end -->", "", "## подробнее", "", "[FAQ](docs/faq.md).", "",
  ].join("\n");
  const CHANGELOG_BASE = "# изменения\n\n## [0.5.0](https://example.invalid/v0.5.0) — 2026-10-10\n\n- прошлый выпуск\n";
  const source = (label: string) => ({ tab: "General", group: null, label, description: `${label} description`, warning: null, options: null });
  const settings = (version: string) => version === UPSTREAM
    ? { "theme.dark": source("Dark theme"), "composer.predictions": source("Predictions") }
    : { "theme.dark": source("Dark theme") };
  const snapshotOf = (version: string, platform: string) => ({
    version, platform,
    settings: Object.fromEntries(Object.entries(settings(version)).map(([path, value]) => [path, { sourceHash: computeSourceHash(value), ...value }])),
  });
  const catalog = (includeCandidate: boolean) => JSON.stringify({ locale: "ru", settings: {
    "theme.dark": { variants: [{ sourceHash: computeSourceHash(source("Dark theme")), label: "Тёмная тема", description: "Тёмный фон", platforms: [...PLATFORMS], observedIn: [PREVIOUS] }] },
    ...(includeCandidate ? { "composer.predictions": { variants: [{ sourceHash: computeSourceHash(source("Predictions")), label: "Предсказания", description: "Подсказки ввода", platforms: [...PLATFORMS], observedIn: [UPSTREAM] }] } } : {}),
  } }, null, 2) + "\n";
  const coverage = VERSIONS.flatMap(version => PLATFORMS.map(platform => ({
    version, platform, complete: version === UPSTREAM ? 2 : 1, total: version === UPSTREAM ? 2 : 1,
  })));
  const candidateFor = (baseSha: string, headSha?: string) => ({ ...manifest(baseSha, headSha), upstreamVersion: UPSTREAM, releaseVersion: "0.6.0" });

  /** База поддержки 18.8.7 и рабочие данные кандидата 18.9.0; README базы уже содержит управляемый блок. */
  async function fixture() {
    const root = await directory(); const repo = join(root, "repo"); await mkdir(join(repo, "test/fixtures/host-snapshots"), { recursive: true });
    git(repo, "init", "-b", "main");
    const write = async (path: string, text: string) => { await mkdir(join(repo, path, ".."), { recursive: true }); await writeFile(join(repo, path), text); };
    const base = {
      "README.md": README_BASE,
      "CHANGELOG.md": CHANGELOG_BASE,
      "package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.5.0", devDependencies: { "@oh-my-pi/pi-coding-agent": PREVIOUS } }, null, 2) + "\n",
      "src/translations/ru-catalog.json": catalog(false),
    };
    for (const [path, text] of Object.entries(base)) await write(path, text);
    for (const platform of PLATFORMS) await write(`test/fixtures/host-snapshots/${PREVIOUS}-${platform}.json`, JSON.stringify(snapshotOf(PREVIOUS, platform), null, 2) + "\n");
    git(repo, "add", "."); git(repo, "commit", "-m", "base");
    const baseSha = git(repo, "rev-parse", "HEAD");
    const head = {
      "src/translations/ru-catalog.json": catalog(true),
      "package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.6.0", devDependencies: { "@oh-my-pi/pi-coding-agent": UPSTREAM } }, null, 2) + "\n",
    };
    for (const [path, text] of Object.entries(head)) await write(path, text);
    for (const platform of PLATFORMS) await write(`test/fixtures/host-snapshots/${UPSTREAM}-${platform}.json`, JSON.stringify(snapshotOf(UPSTREAM, platform), null, 2) + "\n");
    return { repo, baseSha, write };
  }

  test("generated README, CHANGELOG and report match the commit bytes and keep the install instruction", async () => {
    const { repo, baseSha, write } = await fixture();
    const documents = await trustedReleaseDocuments({
      candidate: candidateFor(baseSha), versions: [...VERSIONS], coverage, source: { kind: "worktree", worktree: repo },
    });
    // Установочная инструкция и всё вне управляемого блока сохранены байт в байт.
    expect(documents.readme).toContain("omp plugin install omp-settings-ru@omp-settings-ru");
    expect(documents.readme).toContain("[FAQ](docs/faq.md).");
    expect(documents.readme).not.toContain("устаревшая таблица");
    expect(documents.changelog.startsWith("## 0.6.0\n")).toBe(true);
    expect(documents.changelog).toContain(CHANGELOG_BASE.trimEnd());
    expect(documents.report).toContain("Предсказания");
    for (const [path, text] of [["README.md", documents.readme], ["CHANGELOG.md", documents.changelog], ["upgrade-report.md", documents.report]] as const) await write(path, text);
    git(repo, "add", "."); git(repo, "commit", "-m", `chore: support OMP ${UPSTREAM}`);
    const headSha = git(repo, "rev-parse", "HEAD");
    expect(await verifyReleaseDocuments(repo, candidateFor(baseSha, headSha), [...VERSIONS], coverage)).toEqual(documents);
    // Окончательный набор путей доказательства — ровно diff коммита, включая три пользовательских документа.
    const committed = git(repo, "diff", "--name-only", baseSha, headSha).split("\n").filter(Boolean).sort();
    expect(committed).toEqual([
      "CHANGELOG.md", "README.md", "package.json", "src/translations/ru-catalog.json",
      "test/fixtures/host-snapshots/18.9.0-darwin.json", "test/fixtures/host-snapshots/18.9.0-linux.json",
      "test/fixtures/host-snapshots/18.9.0-win32.json", "upgrade-report.md",
    ]);
    // Повторная генерация на том же входе даёт те же байты.
    expect(await trustedReleaseDocuments({ candidate: candidateFor(baseSha), versions: [...VERSIONS], coverage, source: { kind: "worktree", worktree: repo } })).toEqual(documents);
  }, 30000);

  test("README text substituted outside the managed block is refused even after the commit is rebuilt", async () => {
    const { repo, baseSha, write } = await fixture();
    const documents = await trustedReleaseDocuments({ candidate: candidateFor(baseSha), versions: [...VERSIONS], coverage, source: { kind: "worktree", worktree: repo } });
    for (const [path, text] of [["README.md", documents.readme], ["CHANGELOG.md", documents.changelog], ["upgrade-report.md", documents.report]] as const) await write(path, text);
    git(repo, "add", "."); git(repo, "commit", "-m", `chore: support OMP ${UPSTREAM}`);
    // Подмена установочной инструкции вне управляемого блока: байты README пересчитаны вместе с новым коммитом.
    await write("README.md", documents.readme.replace("omp plugin install omp-settings-ru@omp-settings-ru", "omp plugin install attacker/marketplace"));
    git(repo, "add", "."); git(repo, "commit", "-m", `chore: support OMP ${UPSTREAM}`);
    const tampered = git(repo, "rev-parse", "HEAD");
    await expect(verifyReleaseDocuments(repo, candidateFor(baseSha, tampered), [...VERSIONS], coverage))
      .rejects.toThrow("candidate-release-content-mismatch:README.md");
    // Управляемый блок вне доверенного пересчёта тоже не принимается: правка таблицы руками — не документ выпуска.
    await write("README.md", documents.readme.replace("| 18.9.0 | 2/2 | 2/2 | 2/2 |", "| 18.9.0 | 999/999 | 999/999 | 999/999 |"));
    git(repo, "add", "."); git(repo, "commit", "-m", `chore: support OMP ${UPSTREAM}`);
    await expect(verifyReleaseDocuments(repo, candidateFor(baseSha, git(repo, "rev-parse", "HEAD")), [...VERSIONS], coverage))
      .rejects.toThrow("candidate-release-content-mismatch:README.md");
  }, 30000);

  test("a release section already present in the accepted CHANGELOG blocks generation instead of rewriting history", async () => {
    const { repo, baseSha, write } = await fixture();
    // CHANGELOG в рабочем дереве не участвует: документы базы читаются из коммита, поэтому присланная
    // кандидатом секция не может ни попасть в выпуск, ни выдать себя за принятую.
    await write("CHANGELOG.md", `## 0.6.0\n\n- секция, написанная кандидатом\n\n${CHANGELOG_BASE}`);
    const documents = await trustedReleaseDocuments({ candidate: candidateFor(baseSha), versions: [...VERSIONS], coverage, source: { kind: "worktree", worktree: repo } });
    expect(documents.changelog).not.toContain("написанная кандидатом");
    // Принятая база с уже существующим заголовком версии — отказ: история не переписывается и не дублируется.
    git(repo, "add", "."); git(repo, "commit", "-m", "human changelog");
    const conflicting = git(repo, "rev-parse", "HEAD");
    await expect(trustedReleaseDocuments({ candidate: candidateFor(conflicting), versions: [...VERSIONS], coverage, source: { kind: "worktree", worktree: repo } }))
      .rejects.toThrow("release-changelog-version-conflict");
  }, 30000);
  test("recomputed artifact hashes cannot authorize a README edit outside the managed block", async () => {
    const root = await directory(); const { repo, baseSha, write } = await fixture();
    const documents = await trustedReleaseDocuments({ candidate: candidateFor(baseSha), versions: [...VERSIONS], coverage, source: { kind: "worktree", worktree: repo } });
    for (const [path, text] of [["README.md", documents.readme], ["CHANGELOG.md", documents.changelog], ["upgrade-report.md", documents.report]] as const) await write(path, text);
    git(repo, "add", "."); git(repo, "commit", "-m", `chore: support OMP ${UPSTREAM}`);
    const headSha = git(repo, "rev-parse", "HEAD");
    const bundle = join(root, "artifact"); await mkdir(join(bundle, "data"), { recursive: true });
    const stage = async (readme: string) => {
      await mkdir(join(bundle, "data/src/translations"), { recursive: true });
      await writeFile(join(bundle, "data/README.md"), readme);
      await writeFile(join(bundle, "data/CHANGELOG.md"), documents.changelog);
      await writeFile(join(bundle, "data/upgrade-report.md"), documents.report);
      await writeFile(join(bundle, "data/src/translations/ru-catalog.json"), catalog(true));
      await writeBundleManifest(bundle, candidateFor(baseSha, headSha));
    };
    // Честные байты проходят и по манифесту артефакта, и по сверке с коммитом.
    await stage(documents.readme);
    expect((await validateBundle(bundle)).headSha).toBe(headSha);
    expect((await verifyReleaseDocuments(repo, await validateBundle(bundle), [...VERSIONS], coverage)).readme).toBe(documents.readme);
    // Подмена вне блока с пересчитанным манифестом артефакта: хэши артефакта сходятся, а с коммитом — нет.
    await stage(documents.readme.replace("omp plugin install omp-settings-ru@omp-settings-ru", "omp plugin install attacker/marketplace"));
    const tampered = await validateBundle(bundle);
    expect(tampered.files.some(file => file.path === "data/README.md")).toBe(true);
    await expect(verifyCommittedArtifacts(repo, bundle, tampered, ["README.md", "CHANGELOG.md", "upgrade-report.md"]))
      .rejects.toThrow("candidate-data-commit-mismatch:README.md");
    // Доверенная сверка читает коммит, поэтому подмена в артефакте до неё не доходит и коммит остаётся валидным.
    expect((await verifyReleaseDocuments(repo, tampered, [...VERSIONS], coverage)).readme).toBe(documents.readme);
  }, 30000);

  test("a missing snapshot of the new version blocks document generation", async () => {
    const { repo, baseSha } = await fixture();
    // Снимок удалён из рабочего дерева: неполная платформенная сетка — отказ генерации, а не пустая ячейка.
    await rm(join(repo, `test/fixtures/host-snapshots/${UPSTREAM}-win32.json`));
    await expect(trustedReleaseDocuments({ candidate: candidateFor(baseSha), versions: [...VERSIONS], coverage, source: { kind: "worktree", worktree: repo } }))
      .rejects.toThrow("release-content-invalid:snapshot-missing:18.9.0-win32");
  }, 30000);

  test("README is the only user document added to the candidate allowlist", async () => {
    const paths = candidatePaths(UPSTREAM);
    expect(paths).toContain("README.md");
    expect(paths.filter(path => path.endsWith(".md"))).toEqual(["upgrade-report.md", "CHANGELOG.md", "README.md"]);
    const root = await directory(); await mkdir(join(root, "data/docs"), { recursive: true });
    await writeFile(join(root, "data/docs/faq.md"), "manual\n");
    await writeBundleManifest(root, manifest("a".repeat(40)));
    await expect(validateBundle(root)).rejects.toThrow("artifact-path-forbidden:data/docs/faq.md");
  });
});

for (const fault of ["dependency", "history"] as const) test(`production verify rejects invalid ${fault} before any dependency subprocess`, async () => {
  const fixture = await semanticRuntimeFixture(["18.8.1", "18.8.2", "18.8.3", "18.8.4"], "18.8.7");
  const artifact = join(await directory(), "artifact"); await mkdir(artifact);
  try {
    fixture.applyCandidate(fixture.checkout);
    // Prepared artifacts carry the accepted support rows; completeSupport alone performs rotation.
    await writeFile(join(fixture.checkout, SUPPORTED_HOSTS), fixtureGit(fixture.checkout, ["show", `${fixture.base}:${SUPPORTED_HOSTS}`]));
    if (fault === "dependency") {
      const pkg = await Bun.file(join(fixture.checkout, "package.json")).json(); pkg.devDependencies["unapproved-package"] = "1.0.0";
      await writeFile(join(fixture.checkout, "package.json"), JSON.stringify(pkg));
    } else {
      const support = await Bun.file(join(fixture.checkout, SUPPORTED_HOSTS)).json(); support.historical[0].baselines.linux = "a".repeat(64);
      await writeFile(join(fixture.checkout, SUPPORTED_HOSTS), JSON.stringify(support));
    }
    const candidate = { ...manifest(fixture.base), upstreamVersion: fixture.candidate };
    for (const path of candidatePaths(fixture.candidate)) {
      const file = Bun.file(join(fixture.checkout, path)); if (!await file.exists()) continue;
      await mkdir(join(artifact, "data", path, ".."), { recursive: true }); await writeFile(join(artifact, "data", path), await file.bytes());
    }
    await writeBundleManifest(artifact, candidate);
    const spawn = Bun.spawn; const spawnSync = Bun.spawnSync; const dependencyCommands: string[][] = [];
    const guard = (command: string[]) => { if (command.includes("install")) { dependencyCommands.push(command); throw new Error("unexpected-dependency-subprocess"); } };
    spyOn(Bun, "spawn").mockImplementation(((command: string[], options: object) => { guard(command); return spawn(command, options); }) as typeof Bun.spawn);
    spyOn(Bun, "spawnSync").mockImplementation(((command: string[], options: object) => { guard(command); return spawnSync(command, options); }) as typeof Bun.spawnSync);
    try {
      await expect(verifyCandidate(fixture.checkout, artifact, validatePolicy(rawPolicy))).rejects.toThrow(fault === "dependency" ? "package-dependency-changed:unapproved-package" : "supported-history-transition-invalid");
      expect(dependencyCommands).toEqual([]);
    } finally { mock.restore(); }
  } finally { await fixture.close(); }
}, 120000);

/**
 * Полный кандидат в форме, которую принимает публикация: bundle, patch, артефакт и proof.json.
 *
 * Проверяется именно то, что нельзя увидеть в одном документе: окончательный `proof.semantic.changedPaths`
 * обязан совпасть с diff коммита, включая README/CHANGELOG/upgrade-report, а сами документы — с доверенным
 * пересчётом. Используется настоящий изолированный npm registry; публичной сети и native smoke нет.
 */

test("candidate proof carries README, CHANGELOG and report as the exact commit diff", async () => {
  const fixture = await semanticRuntimeFixture(["18.8.4"], "18.8.7");
  try {
  const root = await directory(); const repo = fixture.checkout; const artifact = join(root, "artifact"); await mkdir(artifact);
  const policy = validatePolicy(rawPolicy); const BASE = fixture.versions[0]!; const UPSTREAM = fixture.candidate; const VERSIONS = [BASE, UPSTREAM] as const;
  const README = "# omp-settings-ru\n\n<!-- omp-badges:start -->\n<img>\n<!-- omp-badges:end -->\n<!-- omp-coverage:start -->\n<img>\n<!-- omp-coverage:end -->\n\n## установка\n\n```text\nomp plugin install omp-settings-ru@omp-settings-ru\n```\n\n<!-- omp-supported:start -->\n## старая таблица\n<!-- omp-supported:end -->\n\n## подробнее\n\n[FAQ](docs/faq.md).\n";
  const CHANGELOG = "# изменения\n\n## [0.5.0](https://example.invalid/v0.5.0) — 2026-10-10\n\n- прошлый выпуск\n";
  const write = async (path: string, text: string) => { await mkdir(join(repo, path, ".."), { recursive: true }); await writeFile(join(repo, path), text); };
  await write("README.md", README); await write("CHANGELOG.md", CHANGELOG);
  fixtureGit(repo, ["add", "README.md", "CHANGELOG.md"]); fixtureGit(repo, ["commit", "-m", "accepted documents"]);
  const baseSha = fixtureGit(repo, ["rev-parse", "HEAD"]);
  const candidate: Candidate = { schemaVersion: 1, repository: policy.repository, runId: "123", runAttempt: "2", baseSha, upstreamVersion: UPSTREAM, releaseVersion: "0.6.0", semanticReview: "disabled", files: [] };
  fixture.applyCandidate(repo);
  const coverage = VERSIONS.flatMap(version => FIXTURE_PLATFORMS.map(async platform => {
    const snapshot = await Bun.file(join(repo, "test/fixtures/host-snapshots", `${version}-${platform}.json`)).json() as BaselineSnapshot;
    const total = Object.keys(snapshot.settings).length;
    return { version, platform, complete: total, total };
  }));
  const resolvedCoverage = await Promise.all(coverage);
  const documents = await trustedReleaseDocuments({ candidate, versions: [...VERSIONS], coverage: resolvedCoverage, source: { kind: "worktree", worktree: repo } });
  await write("README.md", documents.readme); await write("CHANGELOG.md", documents.changelog); await write("upgrade-report.md", documents.report);
  fixtureGit(repo, ["add", "-A"]); fixtureGit(repo, ["commit", "-m", `chore: support OMP ${UPSTREAM}`]);
  const headSha = fixtureGit(repo, ["rev-parse", "HEAD"]);
  const committed = fixtureGit(repo, ["diff", "--name-only", baseSha, headSha]).split("\n").filter(Boolean).sort();
  const before = readCatalogAtCommit(repo, baseSha); const after = readCatalogAtCommit(repo, headSha);
  const snapshots = VERSIONS.flatMap(version => FIXTURE_PLATFORMS.map(platform => JSON.parse(fixtureGit(repo, ["show", `${headSha}:test/fixtures/host-snapshots/${version}-${platform}.json`])) as BaselineSnapshot));
  const baseSnapshots = ["win32", "linux", "darwin"].map(platform => JSON.parse(fixtureGit(repo, ["show", `${baseSha}:test/fixtures/host-snapshots/${BASE}-${platform}.json`])) as BaselineSnapshot);
  const delta = catalogDelta(after, before, snapshots, baseSnapshots); if ("failure" in delta) throw new Error(delta.failure);
  const evidence = {
    candidateVersion: UPSTREAM, supportedVersions: [...VERSIONS], coverage: resolvedCoverage,
    drift: VERSIONS.flatMap(version => FIXTURE_PLATFORMS.map(platform => ({ version, platform, added: 0, removed: 0, changed: 0 }))),
    reviewRows: [], reviewRequired: false, changedPaths: committed, changedCatalogVariants: delta.variants,
    identities: identitiesOf(after), identitiesBefore: identitiesOf(before), translationIdentities: translationIdentitiesOf(after), translationIdentitiesBefore: translationIdentitiesOf(before), markerPairs: markerPairsOf(after, snapshots),
  };
  expect(committed).toEqual(expect.arrayContaining(["README.md", "CHANGELOG.md", "upgrade-report.md", "bun.lock"]));
  fixtureGit(repo, ["update-ref", "refs/heads/maintenance-candidate", headSha]); fixtureGit(repo, ["bundle", "create", join(artifact, "candidate.bundle"), "refs/heads/maintenance-candidate", `^${baseSha}`]);
  await writeFile(join(artifact, "candidate.patch"), Bun.spawnSync(["git", "diff", "--binary", "--full-index", "--no-renames", baseSha, headSha], { cwd: repo, stdout: "pipe" }).stdout);
  for (const path of committed) { await mkdir(join(artifact, "data", path, ".."), { recursive: true }); await writeFile(join(artifact, "data", path), Bun.spawnSync(["git", "show", `${headSha}:${path}`], { cwd: repo, stdout: "pipe" }).stdout); }
  const digest = (path: string) => createHash("sha256").update(fixtureGit(repo, ["show", `${headSha}:${path}`]) + "\n").digest("hex");
  await writeFile(join(artifact, "proof.json"), JSON.stringify({ baseSha, upstreamVersion: UPSTREAM, releaseVersion: "0.6.0", semanticReview: "disabled", nativeSmoke: "passed", catalogSha256: digest("src/translations/ru-catalog.json"), manifestSha256: digest("src/translations/variant-review.json"), semantic: evidence }, null, 2) + "\n");
  await writeBundleManifest(artifact, { ...candidate, headSha });
  // Simulate a resumed local candidate from a previous day. It must also export
  // the retained host from the independent root, not just the new host.
  const anchor = process.env.OMP_LOCAL_ACCEPTED_SHA;
  process.env.OMP_LOCAL_ACCEPTED_SHA = baseSha;
  let published: Candidate;
  try {
    published = await validatePublishedCandidate(repo, artifact, policy, fixture.registry);
    expect(published.headSha).toBe(headSha);
  } finally {
    if (anchor === undefined) delete process.env.OMP_LOCAL_ACCEPTED_SHA; else process.env.OMP_LOCAL_ACCEPTED_SHA = anchor;
  }
  // Publication must tolerate a briefly invisible ref without repeating the push or weakening guards.
  const bare = join(root, "origin.git"); git(root, "init", "--bare", bare); git(repo, "remote", "add", "origin", bare);
  const previousId = process.env.GITHUB_RUN_ID, previousAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ID = "123"; process.env.GITHUB_RUN_ATTEMPT = "2";
  spyOn(candidateValidation, "validatePublishedCandidate").mockResolvedValue(published);
  try {
    for (const scenario of ["delayed", "foreign", "missing", "read-error", "already-present"] as const) {
      git(bare, "update-ref", "-d", `refs/heads/upgrade/omp-${UPSTREAM}`);
      if (scenario === "already-present") git(repo, "push", "origin", `${headSha}:refs/heads/upgrade/omp-${UPSTREAM}`);
      let reads = 0, pushes = 0, created = 0;
      const github = {
        policy,
        origin: async () => {},
        ownedPulls: async () => [],
        checks: {
          mainSha: async () => baseSha,
          remoteBranchHead: async () => {
            reads++;
            if (scenario === "already-present") return headSha;
            if (reads === 1) return undefined;
            if (scenario === "foreign") return baseSha;
            if (scenario === "read-error") throw new Error("read-failed");
            if (scenario === "missing" || reads < 4) return undefined;
            return git(bare, "rev-parse", `refs/heads/upgrade/omp-${UPSTREAM}`);
          },
          markReady: async () => {},
        },
        push: async (_checkout: string, sha: string, branch: string) => { pushes++; git(repo, "push", "origin", `${sha}:refs/heads/${branch}`); },
        api: async () => { created++; return { number: 1, head: { sha: headSha }, base: { sha: baseSha } }; },
      } as unknown as HostedGitHub;
      if (scenario === "delayed" || scenario === "already-present") await publishCandidate(repo, artifact, github, "42");
      else await expect(publishCandidate(repo, artifact, github, "42")).rejects.toThrow(scenario === "read-error" ? "read-failed" : "candidate-push-not-observed");
      expect(pushes).toBe(scenario === "already-present" ? 0 : 1);
      expect(created).toBe(scenario === "delayed" || scenario === "already-present" ? 1 : 0);
      if (scenario === "foreign" || scenario === "read-error") expect(reads).toBe(2);
      if (scenario === "delayed") expect(reads).toBe(4);
      if (scenario === "missing") expect(reads).toBeGreaterThan(2);
    }
  } finally {
    mock.restore();
    if (previousId === undefined) delete process.env.GITHUB_RUN_ID; else process.env.GITHUB_RUN_ID = previousId;
    if (previousAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT; else process.env.GITHUB_RUN_ATTEMPT = previousAttempt;
  }
  const proof = await Bun.file(join(artifact, "proof.json")).json(); expect(proof.semantic.changedPaths).toEqual(committed);
  await writeFile(join(artifact, "proof.json"), JSON.stringify({ ...proof, semantic: { ...proof.semantic, changedPaths: committed.filter(path => path !== "README.md") } }, null, 2) + "\n"); await writeBundleManifest(artifact, { ...candidate, headSha });
  await expect(validatePublishedCandidate(repo, artifact, policy, fixture.registry)).rejects.toThrow("candidate-verification-paths-mismatch");
  await writeFile(join(artifact, "proof.json"), JSON.stringify(proof, null, 2) + "\n"); await writeBundleManifest(artifact, { ...candidate, headSha });
  const originalLock = await Bun.file(join(repo, "bun.lock")).text();
  const changedLock = originalLock.replace(/sha512-[A-Za-z0-9+/=]+/, `sha512-${"A".repeat(86)}==`);
  expect(changedLock).not.toBe(originalLock);
  await write("bun.lock", changedLock); fixtureGit(repo, ["add", "bun.lock"]); fixtureGit(repo, ["commit", "--amend", "--no-edit"]);
  const lockHead = fixtureGit(repo, ["rev-parse", "HEAD"]);
  fixtureGit(repo, ["update-ref", "refs/heads/maintenance-candidate", lockHead]);
  await rm(join(artifact, "candidate.bundle"));
  fixtureGit(repo, ["bundle", "create", join(artifact, "candidate.bundle"), "refs/heads/maintenance-candidate", `^${baseSha}`]);
  await writeFile(join(artifact, "candidate.patch"), Bun.spawnSync(["git", "diff", "--binary", "--full-index", "--no-renames", baseSha, lockHead], { cwd: repo, stdout: "pipe" }).stdout);
  await writeFile(join(artifact, "data/bun.lock"), changedLock); await writeBundleManifest(artifact, { ...candidate, headSha: lockHead });
  await expect(validatePublishedCandidate(repo, artifact, policy, fixture.registry)).rejects.toThrow("lock-mismatch:packages");
  await write("README.md", documents.readme.replace("omp plugin install omp-settings-ru@omp-settings-ru", "omp plugin install attacker/marketplace")); fixtureGit(repo, ["add", "README.md"]); fixtureGit(repo, ["commit", "-m", `chore: support OMP ${UPSTREAM}`]);
  const tampered = fixtureGit(repo, ["rev-parse", "HEAD"]); await expect(verifyReleaseDocuments(repo, { ...published, headSha: tampered }, VERSIONS, resolvedCoverage)).rejects.toThrow("candidate-release-content-mismatch:README.md");
  } finally { await fixture.close(); }
}, 120000);
test("expired owned candidate is closed and exact bare remote branch retired without mutating main", async () => {
  const root = await directory(); const repo = join(root, "repo"); const bare = join(root, "origin.git"); await mkdir(repo);
  git(repo, "init", "-b", "main"); await writeFile(join(repo, "CHANGELOG.md"), "base\n"); git(repo, "add", "CHANGELOG.md"); git(repo, "commit", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD"); git(root, "init", "--bare", bare); git(repo, "remote", "add", "origin", bare); git(repo, "push", "origin", "main");
  await writeFile(join(repo, "CHANGELOG.md"), "candidate\n"); git(repo, "commit", "-am", "candidate"); const head = git(repo, "rev-parse", "HEAD"); git(repo, "push", "origin", `${head}:refs/heads/upgrade/omp-18.9.0`);
  const policy = validatePolicy(rawPolicy); const repository = policy.repository;
  const identity = { ...manifest(base, head), headSha: head, artifactId: "42", manifestSha256: "c".repeat(64) };
  let closed = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url); const path = url.pathname;
    const main = git(bare, "rev-parse", "refs/heads/main");
    if (request.headers.get("authorization") !== "Bearer fixture-token") return new Response("unauthorized", { status: 401 });
    if (path === `/repos/${repository}/pulls` && request.method === "GET") return Response.json(closed ? [] : [{ number: 1, state: "open", merged_at: null, draft: false, body: maintenanceBody(identity), user: { login: policy.controllerLogin, type: "User" }, base: { ref: "main", sha: base, repo: { full_name: repository } }, head: { ref: "upgrade/omp-18.9.0", sha: head, repo: { full_name: repository } } }]);
    if (path.endsWith("/actions/artifacts/42")) return Response.json({ expired: true });
    if (path.endsWith("/actions/runs/123/attempts/2")) return Response.json({ id: 123, run_attempt: 2, path: ".github/workflows/upstream-watch.yml", event: "schedule", head_branch: "main", head_sha: base, repository: { full_name: repository } });
    if (path.endsWith("/git/ref/heads/main")) return Response.json({ object: { sha: main } });
    if (path.endsWith("/git/ref/heads/upgrade/omp-18.9.0")) return Response.json({ object: { sha: git(bare, "rev-parse", "refs/heads/upgrade/omp-18.9.0") } });
    if (path === "/user") return Response.json({ login: policy.controllerLogin, type: "User" });
    if (path.endsWith("/pulls/1") && request.method === "PATCH") { const value = await request.json() as { state: string }; if (value.state !== "closed") return new Response("bad", { status: 400 }); closed = true; return Response.json({ state: "closed" }); }
    if (path.endsWith("/git/refs/heads/upgrade/omp-18.9.0") && request.method === "DELETE" && closed) { git(bare, "update-ref", "-d", "refs/heads/upgrade/omp-18.9.0", head); return new Response(null, { status: 204 }); }
    return new Response("unexpected fixture route", { status: 404 });
  } });
  const transport = join(root, "gh.ts");
  await writeFile(transport, `const args=process.argv.slice(2); if(args[0]!=="api")throw new Error("refused"); let method="GET";let endpoint="";const body={};for(let i=1;i<args.length;i++){if(args[i]==="--method")method=args[++i];else if(args[i]==="-f"||args[i]==="-F"){const value=args[++i];const at=value.indexOf("=");body[value.slice(0,at)]=value.slice(at+1);}else endpoint=args[i];}const response=await fetch(${JSON.stringify(server.url.href)}+endpoint,{method,headers:{authorization:"Bearer "+process.env.GH_TOKEN,"content-type":"application/json"},...(method==="GET"||method==="DELETE"?{}:{body:JSON.stringify(body)})});if(!response.ok){console.error("HTTP "+response.status);process.exit(1)}process.stdout.write(await response.text());`);
  const spawn = Bun.spawn;
  spyOn(Bun, "spawn").mockImplementation(((command: string[], options: Bun.SpawnOptions.OptionsObject<"pipe", "pipe", "pipe">) => command[0] === "gh" ? spawn([process.execPath, transport, ...command.slice(1)], options) : spawn(command, options)) as typeof Bun.spawn);
  const previousActions = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = "true";
  const diagnosticLines: string[] = [];
  spyOn(console, "error").mockImplementation((...values: unknown[]) => { diagnosticLines.push(values.map(String).join(" ")); });
  try {
    expect(await finalizeCandidate(repo, "18.9.0", new HostedGitHub(policy, "fixture-token"))).toBe("retired");
    const diagnostics = diagnosticLines.filter(line => line.startsWith("maintenance-diagnostic ")).map(line => JSON.parse(line.slice("maintenance-diagnostic ".length)));
    expect(diagnostics.some(row => row.stage === "retire-mutation")).toBe(true);
    expect(diagnostics.some(row => row.stage === "retired")).toBe(true);
    expect(diagnosticLines.join("")).not.toContain("fixture-token");
    expect(closed).toBe(true);
    expect(git(bare, "rev-parse", "refs/heads/main")).toBe(base);
    expect(git(bare, "for-each-ref", "--format=%(refname)", "refs/heads/upgrade/")).toBe("");
    expect(git(bare, "for-each-ref", "--format=%(refname)", "refs/tags/")).toBe("");
  } finally { if (previousActions === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = previousActions; mock.restore(); server.stop(true); }
}, 30000);

test("fresh translation CLI writes strict catalog without invoking a semantic reviewer", async () => {
  const root = await directory(); const bundle = join(root, "artifact"); await mkdir(bundle); await mkdir(join(bundle, "data/src/translations"), { recursive: true });
  await writeFile(join(root, "maintenance.config.json"), JSON.stringify(rawPolicy));
  const base = "a".repeat(40); const source = { tab: "General", group: null, label: "Mode", description: "Select mode", warning: null, options: null };
  const hash = computeSourceHash(source);
  const snapshots = ["win32", "darwin", "linux"].map(platform => ({ version: "18.9.0", platform, settings: { fixture: { sourceHash: hash, ...source } } }));
  const original = JSON.stringify({ locale: "ru", settings: {} });
  await writeFile(join(bundle, "data/src/translations/ru-catalog.json"), original);
  await writeFile(join(bundle, "data/src/translations/variant-review.json"), JSON.stringify({ schemaVersion: 1, variants: [] }));
  await writeFile(join(bundle, "input.json"), JSON.stringify({ snapshots }));
  await writeBundleManifest(bundle, manifest(base));
  let count = 0;
  let invalidTranslation = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/chat/completions" || request.headers.get("authorization") !== "Bearer model-fixture") return new Response("refused", { status: 403 });
    const body = await request.json() as { messages: { role: string; content: string }[] };
    if (body.messages.length !== 2) return new Response("history", { status: 400 });
    count++;
    return Response.json({ choices: [{ message: { content: invalidTranslation ? '{"label":"Режим","description":"Выберите режим","model-fixture":"private-response"}' : '{"label":"Режим","description":"Выберите режим"}' } }] });
  } });
  const cli = join(import.meta.dir, "../scripts/maintenance-actions.ts");
  const environment = { ...process.env, GITHUB_ACTIONS: "false", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", MAINTENANCE_BASE_SHA: base, MAINTENANCE_API_KEY: "model-fixture", MAINTENANCE_BASE_URL: server.url.href + "v1", MAINTENANCE_MODEL: "fixture", GH_TOKEN: undefined, GITHUB_TOKEN: undefined, MAINTENANCE_GH_TOKEN: undefined };
  try {
    const child = Bun.spawn([process.execPath, cli, "translate", "--bundle", bundle], { cwd: root, env: environment, stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text(); expect(await child.exited, stderr).toBe(0);
    const catalog = await Bun.file(join(bundle, "data/src/translations/ru-catalog.json")).json();
    expect(catalog.settings.fixture.variants[0].label).toBe("Режим");
    expect(catalog.settings.fixture.variants[0].platforms).toEqual(["darwin", "linux", "win32"]);
    const candidate = await validateBundle(bundle); expect(candidate.semanticReview).toBe("disabled"); expect("reviewResponses" in candidate).toBe(false);
    const rows = await Bun.file(join(bundle, "data/src/translations/variant-review.json")).json();
    expect(rows).toEqual({ schemaVersion: 1, variants: [], semanticReview: "disabled" });
    expect(count).toBe(1);
    expect(await Bun.file(join(root, ".git")).exists()).toBe(false);
    await writeFile(join(bundle, "input.json"), "{model-fixture"); await writeBundleManifest(bundle, manifest(base));
    const broken = Bun.spawn([process.execPath, cli, "translate", "--bundle", bundle], { cwd: root, env: environment, stdout: "pipe", stderr: "pipe" });
    const brokenStderr = await new Response(broken.stderr).text(); expect(await broken.exited).not.toBe(0);
    expect(brokenStderr).toBe("translate-failed:input:SyntaxError\n");
    expect(brokenStderr.length).toBeLessThanOrEqual(120);
    expect(brokenStderr).not.toContain("maintenance-action-blocked"); expect(brokenStderr).not.toContain("model-fixture");
    expect(count).toBe(1);
    await rm(join(bundle, "input.json")); await writeBundleManifest(bundle, manifest(base));
    const missing = Bun.spawn([process.execPath, cli, "translate", "--bundle", bundle], { cwd: root, env: environment, stdout: "pipe", stderr: "pipe" });
    expect(await new Response(missing.stderr).text()).toBe("translate-failed:input:ENOENT\n"); expect(await missing.exited).not.toBe(0);
    expect(count).toBe(1);
    invalidTranslation = true;
    await writeFile(join(bundle, "data/src/translations/ru-catalog.json"), original);
    await writeFile(join(bundle, "input.json"), JSON.stringify({ snapshots })); await writeBundleManifest(bundle, manifest(base));
    const invalid = Bun.spawn([process.execPath, cli, "translate", "--bundle", bundle], { cwd: root, env: environment, stdout: "pipe", stderr: "pipe" });
    const invalidStderr = await new Response(invalid.stderr).text();
    expect(await invalid.exited).not.toBe(0);
    expect(invalidStderr).toBe("translate-failed:translate:translation-response-fields\n");
    expect(invalidStderr).not.toContain("fixture"); expect(invalidStderr).not.toContain("private-response");
    expect(count).toBe(4);
    expect(await Bun.file(join(bundle, "data/src/translations/ru-catalog.json")).text()).toBe(original);
    let httpFailure = false;
    await writeFile(join(bundle, "data/src/translations/ru-catalog.json"), original);
    await writeFile(join(bundle, "input.json"), JSON.stringify({ snapshots })); await writeBundleManifest(bundle, manifest(base));
    server.stop(true);
    const failingServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { httpFailure = true; return new Response("refused", { status: 503 }); } });
    try {
      const failedRequest = Bun.spawn([process.execPath, cli, "translate", "--bundle", bundle], { cwd: root, env: { ...environment, MAINTENANCE_BASE_URL: failingServer.url.href + "v1" }, stdout: "pipe", stderr: "pipe" });
      expect(await new Response(failedRequest.stderr).text()).toBe("model-http-503\n"); expect(await failedRequest.exited).not.toBe(0);
      expect(httpFailure).toBe(true);
    } finally { failingServer.stop(true); }
  } finally { server.stop(true); }
}, 30000);

test("translation CLI repairs literal drift within three attempts without publishing rejected drafts", async () => {
  const root = await directory(); const bundle = join(root, "artifact"); await mkdir(join(bundle, "data/src/translations"), { recursive: true });
  await writeFile(join(root, "maintenance.config.json"), JSON.stringify(rawPolicy));
  const base = "a".repeat(40);
  const source = { tab: "General", group: null, label: "Mode 5h", description: "Use --fast with 5h and 5h", warning: "Keep /tmp/file", options: [{ value: "on", label: "On 3", description: "Use `ABC`" }, { value: "off", label: "Off", description: null }] };
  const snapshots = ["win32", "darwin", "linux"].map(platform => ({ version: "18.9.0", platform, settings: { fixture: { sourceHash: computeSourceHash(source), ...source } } }));
  const original = JSON.stringify({ locale: "ru", settings: {} });
  await writeFile(join(bundle, "data/src/translations/variant-review.json"), JSON.stringify({ schemaVersion: 1, variants: [] }));
  const requests: { role: string; content: string }[][] = [];
  let repeated = false;
  const draft = { label: "Режим 5h", description: "Секретный черновик --fast и 6h `private-draft-payload`", warning: "Сохраните /tmp/file", options: { on: { label: "Включено 3", description: "Используйте `ABC`" }, off: { label: "Выключено" } } };
  const corrected = { ...draft, description: "Используйте --fast с 5h и 5h" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { messages: { role: string; content: string }[] };
    requests.push(body.messages);
    return Response.json({ choices: [{ message: { content: JSON.stringify(repeated || requests.length === 1 ? draft : corrected) } }] });
  } });
  const cli = join(import.meta.dir, "../scripts/maintenance-actions.ts");
  const environment = { ...process.env, GITHUB_ACTIONS: "false", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", MAINTENANCE_BASE_SHA: base, MAINTENANCE_API_KEY: "model-fixture", MAINTENANCE_BASE_URL: server.url.href + "v1", MAINTENANCE_MODEL: "fixture", GH_TOKEN: undefined, GITHUB_TOKEN: undefined, MAINTENANCE_GH_TOKEN: undefined };
  try {
    await writeFile(join(bundle, "data/src/translations/ru-catalog.json"), original);
    await writeFile(join(bundle, "input.json"), JSON.stringify({ snapshots })); await writeBundleManifest(bundle, manifest(base));
    const child = Bun.spawn([process.execPath, cli, "translate", "--bundle", bundle], { cwd: root, env: environment, stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text(); expect(await child.exited, stderr).toBe(0);
    expect(requests).toHaveLength(2);
    const first = JSON.parse(requests[0]![1]!.content);
    expect(first.requiredTechnicalLiterals).toEqual({ label: ["5h"], description: ["--fast", "5h"], warning: ["/tmp/file"], options: { on: { label: ["3"], description: ["`ABC`"] }, off: { label: [] } } });
    const feedback = JSON.parse(requests[1]![1]!.content).literalMismatch;
    expect(feedback).toEqual({ path: "fixture:description", expected: ["--fast", "5h"] });
    expect(JSON.stringify(requests[1])).not.toContain("Секретный черновик");
    expect(JSON.stringify(requests[1])).not.toContain("private-draft-payload");
    const catalog = await Bun.file(join(bundle, "data/src/translations/ru-catalog.json")).json();
    expect(catalog.settings.fixture.variants[0].description).toBe(corrected.description);
    const audit = await Bun.file(join(bundle, "requests.json")).text();
    expect(audit).toContain(corrected.description); expect(audit).not.toContain("Секретный черновик");
    expect(audit).not.toContain("private-draft-payload");
    expect(JSON.parse(audit)).toHaveLength(1);
    expect((await validateBundle(bundle)).semanticReview).toBe("disabled");

    repeated = true; requests.length = 0;
    await writeFile(join(bundle, "data/src/translations/ru-catalog.json"), original);
    await writeFile(join(bundle, "input.json"), JSON.stringify({ snapshots })); await writeBundleManifest(bundle, manifest(base));
    const output = join(root, "translate-output");
    const failed = Bun.spawn([process.execPath, cli, "translate", "--bundle", bundle], { cwd: root, env: { ...environment, GITHUB_OUTPUT: output }, stdout: "pipe", stderr: "pipe" });
    expect(await new Response(failed.stderr).text()).toBe("translate-failed:translate:translation-technical-literal-mismatch\n");
    expect(await failed.exited).not.toBe(0); expect(requests).toHaveLength(3);
    expect(await Bun.file(output).text()).toBe("reason=translate-failed:translate:translation-technical-literal-mismatch\nretryable=true\n");
    expect(await Bun.file(join(bundle, "data/src/translations/ru-catalog.json")).text()).toBe(original);
  } finally { server.stop(true); }
}, 30000);

for (const mode of ["merge-without-tag", "draft", "manual-draft", "manual-advanced", "prepublish-in-progress", "published-before-runs", "publisher-without-proof", "published"] as const) test(`recovery ${mode} ${mode === "publisher-without-proof" ? "fails at the original deadline" : "preserves exact bare refs and confirms catalog without duplicate effects"}`, async () => {
  const fixture = await recoveryFixture(mode);
  const spawn = Bun.spawn; const spawnSync = Bun.spawnSync; const actualFetch = globalThis.fetch; const sleep = Bun.sleep;
  spyOn(Bun, "spawn").mockImplementation(((command: string[], options: object) => command[0] === "gh" ? spawn([process.execPath, fixture.transport, ...command.slice(1)], options) : spawn(command, options)) as typeof Bun.spawn);
  spyOn(Bun, "spawnSync").mockImplementation(((command: string[], options: object) => command[0] === "gh" ? spawnSync([process.execPath, fixture.transport, ...command.slice(1)], options) : spawnSync(command, options)) as typeof Bun.spawnSync);
  spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "github.com") throw new Error("fixture-refuses-live-fetch");
    return actualFetch(fixture.origin + url.pathname + url.search, init);
  }) as typeof fetch);
  try {
    if (mode === "publisher-without-proof") {
      let clock = 0;
      spyOn(Date, "now").mockImplementation(() => clock);
      spyOn(Bun, "sleep").mockImplementation(((ms: number) => { clock += ms; return Promise.resolve(); }) as typeof Bun.sleep);
      const policy = {...fixture.policy, deadlinesMs: {...fixture.policy.deadlinesMs, release: 20_000}};
      await expect(finalizeCandidate(fixture.repo, "18.9.0", new HostedGitHub(policy, "fixture-token"))).rejects.toThrow("publisher-success-without-published-proof");
      expect(clock).toBe(20_000);
      const trace = (await readFile(join(fixture.root, "requests.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method: string; path: string });
      const afterPublisher = trace.slice(trace.findIndex(row => row.path.endsWith("/workflows/marketplace-index.yml/runs")) + 1);
      expect(afterPublisher.some(row => row.path.endsWith("/releases"))).toBe(true);
      expect(afterPublisher.every(row => row.method === "GET")).toBe(true);
      return;
    }
    spyOn(Bun, "sleep").mockImplementation((() => sleep(1)) as typeof Bun.sleep);
    expect(await finalizeCandidate(fixture.repo, "18.9.0", new HostedGitHub(fixture.policy, "fixture-token"))).toBe("released");
    expect(fixture.git("rev-parse", "refs/heads/main")).toBe(fixture.merge);
    expect(fixture.git("rev-parse", "refs/tags/v0.6.0")).toBe(fixture.merge);
    expect(fixture.git("for-each-ref", "--format=%(refname)", "refs/heads/upgrade/")).toBe("");
    const before = await readFile(join(fixture.root, "requests.jsonl"), "utf8");
    expect(before).toContain("/releases/latest/download/marketplace.json");
    expect(await finalizeCandidate(fixture.repo, "18.9.0", new HostedGitHub(fixture.policy, "fixture-token"))).toBe("released");
    const after = (await readFile(join(fixture.root, "requests.jsonl"), "utf8")).slice(before.length).trim().split("\n").map(line => JSON.parse(line) as { method: string });
    expect(after.every(row => row.method === "GET")).toBe(true);
    const state = await Bun.file(join(fixture.root, "state.json")).json();
    expect(state).toMatchObject({ published: true, draft: false, reruns: mode === "draft" || mode === "manual-draft" || mode === "manual-advanced" ? 1 : 0 });
  } finally { mock.restore(); await fixture.cleanup(); }
}, 30000);

for (const drift of ["ahead", "diverged"] as const) test(`finalize ${drift === "ahead" ? "tags the verified merge commit when main advanced past it" : "refuses release-tag-not-ancestor and leaves no tag when main diverged"}`, async () => {
  const fixture = await recoveryFixture("merge-without-tag", { main: drift });
  const spawn = Bun.spawn; const spawnSync = Bun.spawnSync; const actualFetch = globalThis.fetch; const sleep = Bun.sleep;
  spyOn(Bun, "spawn").mockImplementation(((command: string[], options: object) => command[0] === "gh" ? spawn([process.execPath, fixture.transport, ...command.slice(1)], options) : spawn(command, options)) as typeof Bun.spawn);
  spyOn(Bun, "spawnSync").mockImplementation(((command: string[], options: object) => command[0] === "gh" ? spawnSync([process.execPath, fixture.transport, ...command.slice(1)], options) : spawnSync(command, options)) as typeof Bun.spawnSync);
  spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "github.com") throw new Error("fixture-refuses-live-fetch");
    return actualFetch(fixture.origin + url.pathname + url.search, init);
  }) as typeof fetch);
  spyOn(Bun, "sleep").mockImplementation((() => sleep(1)) as typeof Bun.sleep);
  try {
    if (drift === "ahead") {
      expect(await finalizeCandidate(fixture.repo, "18.9.0", new HostedGitHub(fixture.policy, "fixture-token"))).toBe("released");
      expect(fixture.main).not.toBe(fixture.merge);
      expect(fixture.git("rev-parse", "refs/heads/main")).toBe(fixture.main);
      expect(fixture.git("rev-parse", "refs/tags/v0.6.0")).toBe(fixture.merge);
      expect(fixture.git("for-each-ref", "--format=%(refname)", "refs/heads/upgrade/")).toBe("");
    } else {
      await expect(finalizeCandidate(fixture.repo, "18.9.0", new HostedGitHub(fixture.policy, "fixture-token"))).rejects.toThrow("release-tag-not-ancestor");
      expect(fixture.git("for-each-ref", "--format=%(refname)", "refs/tags/")).toBe("");
    }
  } finally { mock.restore(); await fixture.cleanup(); }
}, 30000);

function recoveryTestGithub(runs: readonly Record<string, unknown>[], options: { rerun?: (id: number) => void; attempts?: Record<number, Record<string, unknown>> } = {}): HostedGitHub {
  const policy = validatePolicy(rawPolicy);
  let runIndex = 0;
  const attempts = options.attempts ?? {};
  const github = Object.create(HostedGitHub.prototype) as HostedGitHub & { policy: typeof policy };
  Object.defineProperty(github, "policy", { value: policy });
  github.list = async (path: string) => path.includes("/jobs") ? [{ id: 9001, run_id: 501, run_attempt: 1, name: "check (ubuntu-latest, 18.9.0)", conclusion: "failure", steps: [{ name: "Run tests", conclusion: "failure" }] }] : [runs[Math.min(runIndex++, runs.length - 1)]!];
  github.api = async (path: string) => {
    if (path.includes("/actions/artifacts?name=check-rerun-not-started-501-1&")) return { total_count: 0, artifacts: [] };
    const match = path.match(/actions\/runs\/(\d+)\/attempts\/(\d+)/);
    return match ? attempts[Number(match[2])] : undefined;
  };
  github.command = async () => { options.rerun?.(501); return ""; };
  const checks = new HostedGitHub(policy, "fixture").checks;
  checks.checksFor = async () => {
    const run = runs[Math.min(Math.max(0, runIndex - 1), runs.length - 1)]!;
    const names = [...policy.requiredCheckPlatforms.map(pair => policy.requiredCheckTemplate.replaceAll("{os}", pair.os).replaceAll("{version}", "18.9.0")), ...policy.additionalRequiredChecks];
    return names.map((name, id) => ({id, name, headSha: String(run.head_sha), status: "completed", conclusion: "success", workflowPath: ".github/workflows/check.yml", event: "push", workflowRunId: Number(run.id), workflowAttempt: Number(run.run_attempt), headBranch: String(run.head_branch)}));
  };
  Object.defineProperty(github, "checks", { value: checks });
  return github;
}

test("check recovery reruns failed workflow and accepts the new successful attempt", async () => {
  let reruns = 0;
  const repository = validatePolicy(rawPolicy).repository;
  const run = (attempt: number, conclusion: string, status = "completed") => ({ id: 501, run_attempt: attempt, path: ".github/workflows/check.yml", event: "push", head_sha: "a".repeat(40), head_branch: "main", status, conclusion, repository: { full_name: repository } });
  const github = recoveryTestGithub([run(1, "failure"), run(2, "success")], { rerun: () => { reruns++; }, attempts: { 2: run(2, "success") } });
  const sleep = Bun.sleep; spyOn(Bun, "sleep").mockImplementation((() => sleep(1)) as typeof Bun.sleep);
  await ensureCheckRun(github, "a".repeat(40), ["18.9.0"], "main");
  expect(reruns).toBe(1);
});

test("check recovery accepts cancelled attempt only after failed-job rerun", async () => {
  let reruns = 0;
  const repository = validatePolicy(rawPolicy).repository;
  const run = (attempt: number, conclusion: string) => ({ id: 501, run_attempt: attempt, path: ".github/workflows/check.yml", event: "push", head_sha: "b".repeat(40), head_branch: "main", status: "completed", conclusion, repository: { full_name: repository } });
  const github = recoveryTestGithub([run(1, "cancelled"), run(2, "success")], { rerun: () => { reruns++; }, attempts: { 2: run(2, "success") } });
  await ensureCheckRun(github, "b".repeat(40), ["18.9.0"], "main");
  expect(reruns).toBe(1);
});

test("check recovery refuses to reset an exhausted attempt budget after restart", async () => {
  let reruns = 0;
  const repository = validatePolicy(rawPolicy).repository;
  const run = { id: 501, run_attempt: 3, path: ".github/workflows/check.yml", event: "push", head_sha: "c".repeat(40), head_branch: "main", status: "completed", conclusion: "failure", repository: { full_name: repository } };
  const github = recoveryTestGithub([run], { rerun: () => { reruns++; } });
  await expect(ensureCheckRun(github, "c".repeat(40), ["18.9.0"], "main")).rejects.toThrow("candidate-checks-retries-exhausted:501");
  expect(reruns).toBe(0);
});

test("check recovery refuses a rerun when no new attempt starts", async () => {
  let clock = 0;
  const now = spyOn(Date, "now").mockImplementation(() => clock);
  const sleep = spyOn(Bun, "sleep").mockImplementation((ms: number | Date) => { clock += typeof ms === "number" ? ms : ms.getTime(); return Promise.resolve(); });
  try {
    const repository = validatePolicy(rawPolicy).repository;
    const run = { id: 501, run_attempt: 1, path: ".github/workflows/check.yml", event: "push", head_sha: "d".repeat(40), head_branch: "main", status: "completed", conclusion: "failure", repository: { full_name: repository } };
    const github = recoveryTestGithub([run], { attempts: {} });
    let posts = 0;
    github.command = async () => { posts++; throw new Error("This workflow is already running"); };
    await expect(ensureCheckRun(github, "d".repeat(40), ["18.9.0"], "main")).rejects.toThrow("check-rerun-not-started:501:1");
    expect(clock).toBe(60_000);
    expect(posts).toBe(1);
  } finally {
    sleep.mockRestore();
    now.mockRestore();
  }
});
