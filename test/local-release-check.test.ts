import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { GIT_NULL_CONFIG } from "../scripts/maintenance/policy";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { checkLocalRelease, checkPublishedSource, requireLocalGitleaks, runHostChecks, type CheckedLocalRelease } from "../scripts/local-release-check";
import { buildMarketplaceCatalog } from "../scripts/marketplace-catalog";
import { withOwnedTemp } from "../scripts/owned-temp";

function git(cwd: string, ...args: string[]): string {
  const child = Bun.spawnSync(["git", "-c", "user.name=Proof", "-c", "user.email=proof@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, stdout: "pipe", stderr: "ignore", timeout: 10_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, USERPROFILE: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG },
  });
  if (!child.success) throw new Error(`fixture-git-failed:${args[0]}`);
  return child.stdout.toString().trim();
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const hostVersion = "19.8.14";
const repository = "narimanisakhanov-creator/omp-settings-ru";
const contentHash = digest("installed package");

// The distribution CLI is the network boundary. Exercise the real child process, Git and files,
// but supply its machine-readable evidence locally; no OMP binary or remote exists in this repo.
const distribution = `
const option = key => process.argv[process.argv.indexOf(key) + 1];
const home = option("--home");
if (process.env.HOME !== home || process.env.USERPROFILE !== home || process.env.TEMP !== home || process.env.TMP !== home) throw Error("ambient home");
if (Object.keys(process.env).some(key => /^(?:GH_TOKEN|GITHUB_TOKEN|MAINTENANCE_|OMP_LOCAL_)/i.test(key))) throw Error("controller environment inherited");
const catalog = await Bun.file(option("--catalog")).json();
const steps = ["host-version", "marketplace-add", "marketplace-install", "marketplace-panel-ru", "invalid-sha-refused",
  "legacy-npm-precondition-install", "collision-refused", "migration-missing-catalog-refused", "migration-invalid-sha-refused",
  "migration-version-conflict-refused", "migration-npm-to-marketplace-features-empty", "legacy-npm-precondition-features-null",
  "migration-npm-to-marketplace-features-null", "marketplace-panel-ru-after-migration", "uninstall-english",
  "marketplace-install-older", "auto-off", "auto-notify", "auto-auto", "marketplace-identity-after-auto", "marketplace-panel-ru-after-auto", "uninstall-english-final"];
const updated = {source: "marketplace", version: catalog.plugins[0].version, sha: catalog.plugins[0].source.sha, contentHash: "${contentHash}"};
const report = {home, profile: "omp-settings-ru-proof-01234567", personalProfileChanged: false,
  observations: steps.map(step => ({step, status: "ok", detail: step === "host-version" ? "omp/19.8.14" :
    step === "marketplace-identity-after-auto" ? JSON.stringify(updated) :
    step === "marketplace-install" ? JSON.stringify({source:"marketplace", contentHash: "${contentHash}", installPath: home}) : "ok"}))};
`;

async function fixture(root: string, behavior = "") {
  root = await realpath(root);
  const checkout = join(root, "checkout");
  const staging = join(root, "assets");
  const scratch = join(root, "checks");
  await mkdir(join(checkout, "scripts"), { recursive: true });
  await mkdir(staging);
  await mkdir(scratch);
  git(checkout, "init", "-q");
  await writeFile(join(checkout, ".gitignore"), ".env*\nnode_modules/\n");
  await writeFile(join(checkout, "scripts/distribution-smoke.ts"), `${distribution}\n${behavior}\nconsole.log(JSON.stringify(report));`);
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "owned fixture");
  const sha = git(checkout, "rev-parse", "HEAD");
  async function checked(catalogSha = sha): Promise<CheckedLocalRelease> {
    await mkdir(join(checkout, "node_modules"));
    await writeFile(join(checkout, "node_modules/dependency"), "installed");
    const version = "0.1.0";
    const catalog = buildMarketplaceCatalog({ version, repository, commitSha: catalogSha, description: "Русский перевод панели /settings OMP" });
    const bytes = JSON.stringify(catalog, null, 2) + "\n";
    await writeFile(join(staging, "marketplace.json"), bytes);
    const executable = join(scratch, hostVersion, process.platform === "win32" ? "omp.exe" : "omp");
    await mkdir(join(scratch, hostVersion));
    await writeFile(executable, "verified host");
    return {
      release: { repository, hostVersion, version, tag: "v0.1.0", commitSha: sha, notes: "Release", directory: staging, catalog,
        assets: [{ name: "marketplace.json", sha256: digest(bytes) }] },
      executable, executableSha256: digest("verified host"), contentHash,
    };
  }
  return { checkout, staging, scratch, sha, checked };
}

test("a missing or relative pinned scanner never falls back to PATH", () => withOwnedTemp("local-gate-", root => {
  for (const path of ["", "gitleaks", root, join(root, "absent.exe")]) {
    expect(() => requireLocalGitleaks(path)).toThrow("local-gitleaks-required");
  }
}));

test("refuses an ignored dotenv and a staged change even for an already verified candidate", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, staging, scratch, sha } = await fixture(root);
  const env = join(checkout, ".env.local");
  await writeFile(env, "TEST_ONLY=private\n");
  await expect(checkLocalRelease(checkout, staging, scratch, sha, true)).rejects.toThrow("local-release-checkout-dirty");
  git(checkout, "add", "--force", ".env.local");
  await expect(checkLocalRelease(checkout, staging, scratch, sha, true)).rejects.toThrow("local-release-checkout-dirty");
  expect(await readFile(env, "utf8")).toBe("TEST_ONLY=private\n");
}));

test("an assume-unchanged flag cannot hide a replaced gate script from publication", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, scratch, checked } = await fixture(root);
  git(checkout, "update-index", "--assume-unchanged", "scripts/distribution-smoke.ts");
  await writeFile(join(checkout, "scripts/distribution-smoke.ts"), "throw new Error('must not execute');");
  await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("local-release-checkout-dirty");
}));

test("a tracked personal file fails repository hygiene before dependency resolution", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, staging, scratch } = await fixture(root);
  await writeFile(join(checkout, "private.log"), "not for publication");
  git(checkout, "add", "private.log");
  git(checkout, "commit", "-qm", "private artifact");
  await expect(checkLocalRelease(checkout, staging, scratch, git(checkout, "rev-parse", "HEAD"), false)).rejects.toThrow("repository-composition-invalid");
}));

test("an identical tree at a different commit cannot authorize either gate", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, staging, scratch, sha, checked } = await fixture(root);
  git(checkout, "commit", "--allow-empty", "-qm", "same bytes, different commit");
  await expect(checkLocalRelease(checkout, staging, scratch, sha, true)).rejects.toThrow("source-head-mismatch");
  await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("source-head-mismatch");
}));

test("scratch must be empty and disjoint from both the checkout and staging", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, staging, scratch, sha } = await fixture(root);
  const check = (path: string) => checkLocalRelease(checkout, staging, path, sha, false);
  await expect(check(staging)).rejects.toThrow("local-release-directories-overlap");
  const nested = join(checkout, "empty");
  await mkdir(nested);
  await expect(check(nested)).rejects.toThrow("local-release-directories-overlap");
  await writeFile(join(scratch, "caller"), "keep");
  await expect(check(scratch)).rejects.toThrow("local-release-directory-not-empty");
  expect(await readFile(join(scratch, "caller"), "utf8")).toBe("keep");
}));

async function withScanner(run: () => Promise<void>) {
  const scanner = await realpath(process.execPath);
  const original = process.env.OMP_LOCAL_GITLEAKS;
  const spawn = Bun.spawnSync;
  const probe = spyOn(Bun, "spawnSync").mockImplementation(((args: string[], options: object) => {
    if (args[0] === scanner && args[1] === "version") return { success: true, stdout: Buffer.from("8.30.1") };
    return spawn(args, options);
  }) as unknown as typeof Bun.spawnSync);
  try {
    process.env.OMP_LOCAL_GITLEAKS = scanner;
    await run();
  } finally {
    probe.mockRestore();
    if (original === undefined) delete process.env.OMP_LOCAL_GITLEAKS;
    else process.env.OMP_LOCAL_GITLEAKS = original;
  }
}

for (const [sent, received] of [
  ["verify-test-exit-1-file-123456abcdef-case-1234567890abcdef-timeout", "verify-test-exit-1-file-123456abcdef-case-1234567890abcdef-timeout"],
  ["verify-private-response-exit-1", "local-release-check-failed"],
] as const) test(`release worker only accepts closed check diagnostics: ${sent}`, () => withOwnedTemp("local-gate-", async root => {
  const { checkout, staging, scratch } = await fixture(root);
  await writeFile(join(checkout, "scripts/local-release-check.ts"), `console.log(${JSON.stringify(sent)});process.exit(1);`);
  git(checkout, "add", "scripts/local-release-check.ts");
  git(checkout, "commit", "-qm", "worker refusal");
  const sha = git(checkout, "rev-parse", "HEAD");
  await withScanner(async () => {
    await expect(checkLocalRelease(checkout, staging, scratch, sha, false)).rejects.toMatchObject({ message: received });
  });
}), 15_000);

test("the trusted gate receives only its cache binding and timing paths; catalog smoke inherits none", () => withOwnedTemp("local-gate-", async root => {
  root = await realpath(root);
  const { checkout, staging, scratch } = await fixture(root);
  const overrides = {
    OMP_LOCAL_CACHE_DIR: join(root, "cache"), OMP_LOCAL_PROGRESS_DIR: join(root, "progress"),
    OMP_LOCAL_ACCEPTED_SHA: "a".repeat(40), OMP_LOCAL_INSTALLATION_ID: "b".repeat(32), OMP_LOCAL_PRIVATE: "private",
  };
  await mkdir(overrides.OMP_LOCAL_CACHE_DIR);
  await mkdir(overrides.OMP_LOCAL_PROGRESS_DIR);
  const { OMP_LOCAL_PRIVATE, ...forwarded } = overrides;
  await writeFile(join(checkout, "scripts/local-release-check.ts"), `
    const expected = ${JSON.stringify(forwarded)};
    if (!process.env.OMP_LOCAL_PRIVATE && Object.entries(expected).every(([key, value]) => process.env[key] === value)) {
      console.log("trusted-worker-isolated");
    }
    process.exitCode = 1;`);
  git(checkout, "add", "scripts/local-release-check.ts");
  git(checkout, "commit", "-qm", "trusted worker");
  const sha = git(checkout, "rev-parse", "HEAD");
  const prior = Object.keys(overrides).map(key => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, overrides);
    await withScanner(async () => {
      await expect(checkLocalRelease(checkout, staging, scratch, sha, false)).rejects.toThrow("trusted-worker-isolated");
    });
    await mkdir(join(root, "published"));
    const published = await fixture(join(root, "published"));
    await checkPublishedSource(published.checkout, await published.checked(), published.scratch);
    const timeline = await readFile(join(overrides.OMP_LOCAL_PROGRESS_DIR, "timings.jsonl"), "utf8");
    expect(timeline.trim().split("\n").map(line => JSON.parse(line).stage)).toEqual(["release-post-push-check", "release-post-push-verified"]);
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}), 15_000);

for (const [cpus, gib, parallelism] of [[2, 16, 1], [16, 1, 1], [16, 16, 2]] as const) {
  test(`host checks respect ${cpus} CPUs and ${gib} GiB available without skipping either proof`, async () => {
    const events: string[] = [];
    let active = 0, peak = 0;
    async function record(step: string, version: string) {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      events.push(`${version}:${step}`);
      active--;
    }
    await runHostChecks(["first", "second", "pinned"], version => record("installed", version), version => record("source", version), cpus, gib * 1024 ** 3);
    expect(peak).toBe(parallelism);
    expect(events).toEqual(parallelism === 1 ? [
      "first:installed", "first:source", "second:installed", "second:source", "pinned:installed", "pinned:source",
    ] : [
      "first:installed", "second:installed", "first:source", "second:source", "pinned:installed", "pinned:source",
    ]);
  });
}

test("a failed pair drains both checks, reports one shared stage and never starts another proof", () => withOwnedTemp("local-gate-", async root => {
  const seen: string[] = [];
  const prior = process.env.OMP_LOCAL_PROGRESS_DIR;
  try {
    process.env.OMP_LOCAL_PROGRESS_DIR = await realpath(root);
    const run = runHostChecks(["first", "second", "pinned"], async host => {
      if (host === "second") await setImmediate();
      seen.push(host);
      throw new Error(`installed-${host}-failed`);
    }, async host => { seen.push(`source-${host}`); }, 16, 16 * 1024 ** 3);
    const failure: unknown = await run.catch(error => error);
    expect(failure).toBeInstanceOf(AggregateError);
    if (failure instanceof AggregateError) expect(failure.errors.map(error => error.message)).toEqual(["installed-first-failed", "installed-second-failed"]);
    expect(seen).toEqual(["first", "second"]);
    const progress = JSON.parse(await readFile(join(root, "timings.jsonl"), "utf8"));
    expect(progress).toMatchObject({ stage: "release-host-installed", reason: "parallel-pair" });
  } finally {
    if (prior === undefined) delete process.env.OMP_LOCAL_PROGRESS_DIR;
    else process.env.OMP_LOCAL_PROGRESS_DIR = prior;
  }
}));

test("the installed profile worker refuses replaced host bytes before loading the package", () => withOwnedTemp("local-gate-", async root => {
  const home = join(await realpath(root), hostVersion, "installed");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "..", process.platform === "win32" ? "omp.exe" : "omp"), "replaced host");
  const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "../scripts/local-release-check.ts"),
    "--installed", hostVersion, digest("verified host")], {
    cwd: home, stdout: "pipe", stderr: "ignore", timeout: 10_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home },
  });
  expect(child.exitCode).toBe(1);
  expect(child.stdout.toString().trim()).toBe("fixed-host-integrity-failed");
}), 15_000);

test("a cold release worker reaches the pinned Bun check without populating its fresh HOME", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, staging, scratch } = await fixture(root);
  for (const path of ["scripts", "src", "maintenance.config.json"]) {
    await cp(join(import.meta.dir, "..", path), join(checkout, path), { recursive: true });
  }
  // Stop the real worker immediately after the second directory and Git checks, before scanning or installing.
  await writeFile(join(checkout, "package.json"), JSON.stringify({ packageManager: "bun@0.0.0" }));
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "cold worker");
  const sha = git(checkout, "rev-parse", "HEAD");
  await withScanner(async () => {
    await expect(checkLocalRelease(checkout, staging, scratch, sha, false)).rejects.toThrow("local-bun-version-mismatch");
    expect(await readdir(scratch)).toEqual([]);
    expect(await readdir(staging)).toEqual([]);
  });
}), 15_000);

test("a self-consistent catalog for a foreign commit cannot reach distribution", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, scratch, checked } = await fixture(root);
  await expect(checkPublishedSource(checkout, await checked("b".repeat(40)), scratch)).rejects.toThrow("release-catalog-mismatch");
}));

test("prepublication rechecks the verified host bytes, not just its pathname", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, scratch, checked } = await fixture(root);
  const proof = await checked();
  await writeFile(proof.executable, "replaced host");
  await expect(checkPublishedSource(checkout, proof, scratch)).rejects.toThrow("fixed-host-integrity-failed");
}));

test("distribution exit zero cannot excuse a failed step, missing proof or a different installed package", async () => {
  for (const behavior of [
    'report.observations.find(row => row.step === "auto-auto").status = "failed";',
    'report.observations.pop();',
    'report.observations[2].detail = JSON.stringify({source: "marketplace", contentHash: "0".repeat(64)});',
    'report.personalProfileChanged = true;',
  ]) {
    await withOwnedTemp("local-gate-", async root => {
      const { checkout, scratch, checked } = await fixture(root, behavior);
      await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("distribution-proof-invalid");
    });
  }
}, 15_000);

test("a correct first install and a green panel cannot mask missing or substituted auto-update evidence", async () => {
  for (const change of [
    'report.observations.splice(index, 1);',
    'report.observations.splice(index - 1, 0, report.observations.splice(index, 1)[0]);',
    'row.detail = row.detail.slice(0, -1);',
    'row.detail = JSON.stringify({...updated, source: "npm"});',
    'row.detail = JSON.stringify({...updated, version: "0.3.0"});',
    'row.detail = JSON.stringify({...updated, sha: "a".repeat(40)});',
    'row.detail = JSON.stringify({...updated, contentHash: "b".repeat(64)});',
  ]) {
    await withOwnedTemp("local-gate-", async root => {
      const { checkout, scratch, checked } = await fixture(root, `
        const index = report.observations.findIndex(row => row.step === "marketplace-identity-after-auto");
        const row = report.observations[index];
        ${change}`);
      await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("distribution-proof-invalid");
    });
  }
}, 20_000);

test("a good report from a failing distribution process is not proof", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, scratch, checked } = await fixture(root, 'process.exitCode = 1;');
  await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("distribution-catalog-failed");
}));

test("the caller owns cleanup even when a successful report names a foreign fixture", () => withOwnedTemp("local-gate-", async root => {
  const keep = join(root, "caller");
  await mkdir(keep);
  await writeFile(join(keep, "marker"), "preserve");
  const { checkout, scratch, checked } = await fixture(root, `report.fixture = ${JSON.stringify(keep)};`);
  await checkPublishedSource(checkout, await checked(), scratch);
  expect(await readFile(join(keep, "marker"), "utf8")).toBe("preserve");
}));

test("the approved catalog must survive a successful distribution run byte for byte", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, scratch, checked } = await fixture(root, 'await Bun.write(option("--catalog"), JSON.stringify(catalog));');
  await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("release-catalog-mismatch");
}));

test("a swapped host during catalog smoke invalidates the run", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, scratch, checked } = await fixture(root, 'await Bun.write(option("--executable"), "different host");');
  await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("fixed-host-integrity-failed");
}));

test("a successful report cannot hide new ignored source files", () => withOwnedTemp("local-gate-", async root => {
  const { checkout, scratch, checked } = await fixture(root, 'await Bun.write(new URL("../.env", import.meta.url), "unexpected");');
  await expect(checkPublishedSource(checkout, await checked(), scratch)).rejects.toThrow("local-release-checkout-dirty");
}));
