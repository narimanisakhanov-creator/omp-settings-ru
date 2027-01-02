import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, readlink, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveLiveness, selectLiveOmpRows, type UpdateOptions } from "../scripts/maintenance/updater.ts";
import type { ReleasePin, UpdateReceipt } from "../scripts/maintenance/contracts.ts";
import { updaterTestExecutable } from "../scripts/ci/prepare-host.ts";
import { withWindowsRelease } from "../scripts/owned-temp.ts";

const executable = updaterTestExecutable(process.env, () => Bun.which("omp"));
const versionProbe = Bun.spawnSync([executable, "--version"], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
const hostVersion = /^(?:omp(?: v|\/))?(\d+\.\d+\.\d+)\s*$/.exec(versionProbe.stdout.toString().trim())?.[1];
if (versionProbe.exitCode !== 0 || !hostVersion) throw new Error("updater-native-host-unverifiable");
if (process.env.OMP_UPDATER_HOST_VERSION && process.env.OMP_UPDATER_HOST_VERSION !== hostVersion) throw new Error("updater-native-host-version-mismatch");
const pin: ReleasePin = {
  tag: "v0.2.1", commitSha: "a".repeat(40), assetId: 42, sha256: "b".repeat(64), packageVersion: "0.2.1",
  supportedPairs: [{ hostVersion, platform: process.platform as "win32" | "linux" | "darwin" }],
};
async function removeOwnedFixture(root: string): Promise<void> {
  if (resolve(root, "..") !== resolve(tmpdir()) || !basename(root).startsWith("ompu-")) throw new Error("refusing-unowned-fixture");
  const files: { path: string; mode: number }[] = [];
  const directories: string[] = [];
  const visit = async (path: string): Promise<void> => {
    const stat = await lstat(path);
    let link = stat.isSymbolicLink();
    // Some Windows directory junctions expose directory type; readlink detects
    // the reparse target without opening or traversing the destination.
    if (!link && process.platform === "win32" && stat.isDirectory()) {
      try { await readlink(path); link = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EINVAL") throw error; }
    }
    if (link) {
      await unlink(path);
    } else if (stat.isSocket()) {
      await rm(path, { force: true });
    } else if (stat.isDirectory()) {
      for (const name of await readdir(path)) await visit(join(path, name));
      directories.push(path);
    } else if (stat.isFile()) {
      files.push({ path, mode: stat.mode });
    } else {
      throw new Error("refusing-unknown-fixture-entry");
    }
  };
  await visit(root);
  // Every owned link is gone before changing any owned regular file's mode.
  for (const file of files) {
    if (process.platform === "win32" && !(file.mode & 0o200)) await chmod(file.path, file.mode | 0o200);
    await withWindowsRelease(() => unlink(file.path));
  }
  for (const directory of directories) await withWindowsRelease(() => rmdir(directory));
}
async function fixture(run: (root: string) => Promise<void>) {
  // The owned root is deliberately short: a real native panel session writes deep
  // `run/daemons/<hash>/clients/*.json` paths beneath it, and a long TEMP would push
  // those past the Windows MAX_PATH limit for reasons unrelated to the updater.
  const root = await mkdtemp(join(tmpdir(), "ompu-"));
  try {
    await mkdir(join(root, "home"));
    await mkdir(join(root, "temp"));
    await writeFile(join(root, "candidate.tgz"), "candidate bytes");
    await run(root);
  } catch (error) {
    for (const directory of [root, join(root, "stage")]) {
      const names = await readdir(directory).catch(() => []);
      for (const name of names) if (/^(?:verification|startup-failure-.*)\.json$/.test(name)) console.error(`${name}: ${await readFile(join(directory, name), "utf8")}`);
    }
    throw error;
  } finally { await removeOwnedFixture(root); }
}
const options = (root: string) => ({ pin, executable, stateDirectory: root, packagePath: join(root, "candidate.tgz"), activate: false, accepted: false });
// Each updater invocation and native command uses this test's home, never a personal profile.
const ownedEnvironment = (root: string) => {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT"]) if (process.env[key]) env[key] = process.env[key]!;
  return { ...env, HOME: join(root, "home"), USERPROFILE: join(root, "home"), APPDATA: join(root, "home", "appdata"), LOCALAPPDATA: join(root, "home", "localappdata"), TEMP: join(root, "temp"), TMP: join(root, "temp") };
};
/**
 * Activation liveness is the one thing the tests cannot take from the machine: production
 * only samples it on Windows, and a sampling machine is by definition busy. The integration
 * tests therefore inject the typed `livenessProbe` seam, which answers idle only for the
 * profiles this fixture recorded and fails closed for everything else. The seam exists only
 * for tests; `runUpdate` without it still calls the real sampler.
 */
type LivenessSeam = "owned" | "default";
const probeSource = `
const ownedProbe = async (profile) => {
  let spec;
  try { spec = JSON.parse(await readFile(join(input.stateDirectory, "owned-liveness.json"), "utf8")); } catch { spec = undefined; }
  const profiles = Array.isArray(spec?.profiles) ? spec.profiles : [];
  if (!/^omp-updater-(?:test|target)-[0-9a-f-]{36}$/.test(profile) || !profiles.includes(profile)) return { status: "failed", refusal: "liveness-query-unverifiable" };
  if (spec.verdict === "busy") return { status: "busy", refusal: "active-session-or-liveness-unverifiable" };
  if (spec.verdict === "failed") return { status: "failed", refusal: "liveness-query-unverifiable" };
  return { status: "idle" };
};
if (process.argv[3] === "owned") input.livenessProbe = ownedProbe;
`;
async function updateInOwnedHome(method: "runUpdate" | "runManualUpdate", input: UpdateOptions, liveness: LivenessSeam = "owned"): Promise<UpdateReceipt> {
  const root = input.stateDirectory;
  await mkdir(join(root, "home"), { recursive: true });
  await mkdir(join(root, "temp"), { recursive: true });
  const source = `import {readFile} from "node:fs/promises"; import {join} from "node:path"; import {runUpdate} from "./scripts/maintenance/updater.ts"; import {runManualUpdate} from "./scripts/maintenance.ts"; const input = JSON.parse(process.argv[2]);${probeSource}console.log(JSON.stringify(await (process.argv[1] === "runUpdate" ? runUpdate : runManualUpdate)(input)));`;
  const child = Bun.spawn([process.execPath, "-e", source, method, JSON.stringify(input), liveness], { env: ownedEnvironment(root), stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit !== 0) throw new Error(`owned updater ${method} failed (${exit}): ${stderr}\n${stdout}`);
  return JSON.parse(stdout);
}
const runUpdate = (input: UpdateOptions, liveness: LivenessSeam = "owned") => updateInOwnedHome("runUpdate", input, liveness);
const runManualUpdate = (input: UpdateOptions, liveness: LivenessSeam = "owned") => updateInOwnedHome("runManualUpdate", input, liveness);

/** Record which profiles this fixture owns, so the injected probe can answer for them only. */
async function ownProfiles(root: string, profiles: readonly string[], verdict: "idle" | "busy" | "failed" = "idle"): Promise<void> {
  await writeFile(join(root, "owned-liveness.json"), JSON.stringify({ profiles, verdict }));
}

const livenessProfile = "omp-updater-target-abc";
const busy = { status: "busy", refusal: "active-session-or-liveness-unverifiable" } as const;
const unverifiable = { status: "failed", refusal: "liveness-query-unverifiable" } as const;
const row = (pid: unknown, line: string) => ({ pid, line });
const sample = (live: unknown[], cim: unknown[]) => JSON.stringify({ live, cim });
const scripted = (...samples: string[]) => {
  let calls = 0;
  const query = async () => {
    const stdout = samples[Math.min(calls, samples.length - 1)]!;
    calls += 1;
    return { exit: 0, stdout, stderr: "" };
  };
  return { query, calls: () => calls };
};
const verdict = (live: unknown[], cim: unknown[]) => resolveLiveness(livenessProfile, scripted(sample(live, cim)).query);
test("activation liveness ignores an exited helper that CIM still reports", async () => {
  const cim = [{ pid: 4242, line: `omp.exe --profile ${livenessProfile} plugin list --json` }];
  expect(selectLiveOmpRows({ live: [], cim })).toEqual([]);
  expect(await verdict([], cim)).toEqual({ status: "idle" });
});
test("activation liveness defers for a live process on the target profile", async () => {
  const target = scripted(sample([7], [row(7, `omp.exe --profile ${livenessProfile} --mode rpc`)]));
  expect(await resolveLiveness(livenessProfile, target.query)).toEqual(busy);
  // Known argv never costs a second sample.
  expect(target.calls()).toBe(1);
  const unrelated = scripted(sample([7], [row(7, "omp.exe --profile other-profile --mode rpc")]));
  expect(await resolveLiveness(livenessProfile, unrelated.query)).toEqual({ status: "idle" });
  expect(unrelated.calls()).toBe(1);
});
test("activation liveness resolves a helper that started between snapshots with one re-query", async () => {
  const helper = scripted(
    sample([8, 9], [row(9, "omp.exe --profile unrelated plugin list --json")]),
    sample([8, 9], [row(9, "omp.exe --profile unrelated plugin list --json"), row(8, "omp.exe --profile unrelated --mode rpc")]),
  );
  expect(await resolveLiveness(livenessProfile, helper.query)).toEqual({ status: "idle" });
  expect(helper.calls()).toBe(2);
});
test("activation liveness keeps a target session that only the re-query reveals", async () => {
  const helper = scripted(sample([8], []), sample([8], [row(8, `omp.exe --profile ${livenessProfile} --mode rpc`)]));
  expect(await resolveLiveness(livenessProfile, helper.query)).toEqual(busy);
  expect(helper.calls()).toBe(2);
});
test("activation liveness keeps a persistently unknown live process busy", async () => {
  const absent = scripted(sample([9], []));
  expect(await resolveLiveness(livenessProfile, absent.query)).toEqual(busy);
  expect(absent.calls()).toBe(2);
  const unreadable = scripted(sample([9], []), sample([9], [row(9, "")]));
  expect(await resolveLiveness(livenessProfile, unreadable.query)).toEqual(busy);
  expect(unreadable.calls()).toBe(2);
});
test("activation liveness treats a successful no-process sample as idle", async () => {
  expect(await verdict([], [])).toEqual({ status: "idle" });
});
test("activation liveness is fail-closed for every unverifiable sample", async () => {
  for (const stdout of [
    "", "   ", "{ malformed", '["live","cim"]', '{"live":[]}', '{"cim":[]}',
    '{"live":"7","cim":[]}', '{"live":7,"cim":[]}', '{"live":[7],"cim":"none"}',
    ...[0, -7, 7.5, 9007199254740993, "7", null].map(pid => sample([pid], [])),
    ...[0, -7, 7.5, 9007199254740993, "7", null].map(pid => sample([7], [row(pid, "")])),
    sample([7, 7], []),
    sample([7], [row(7, ""), row(7, "different")]),
    sample([7], [null]),
    sample([7], [7]),
    sample([7], [{ pid: 7 }]),
    sample([7], [{ pid: 7, line: 7 }]),
  ]) {
    const query = scripted(stdout);
    expect(await resolveLiveness(livenessProfile, query.query)).toEqual(unverifiable);
    // A malformed sample is never repaired by sampling again.
    expect(query.calls()).toBe(1);
  }
  const exitFailure = async () => ({ exit: 1, stdout: sample([], []), stderr: "denied" });
  expect(await resolveLiveness(livenessProfile, exitFailure)).toEqual(unverifiable);
});
test("activation liveness treats a failed re-query as unverifiable, never idle", async () => {
  let calls = 0;
  const query = async () => (++calls === 1 ? { exit: 0, stdout: sample([9], []), stderr: "" } : { exit: 1, stdout: "", stderr: "denied" });
  expect(await resolveLiveness(livenessProfile, query)).toEqual(unverifiable);
  expect(calls).toBe(2);
});

test("owned readonly fixture teardown unlinks both junctions without touching external target", async () => {
  const external = await mkdtemp(join(tmpdir(), "omp-updater-external-test-"));
  let root = "";
  try {
    await writeFile(join(external, "sentinel"), "external bytes");
    await chmod(join(external, "sentinel"), 0o444);
    await fixture(async owned => {
      root = owned;
      await mkdir(join(root, "stage", "package", "src"), { recursive: true });
      for (const path of [join(root, "stage", "package", "package.json"), join(root, "stage", "package", "src", "index.ts"), join(root, "readonly-root")]) {
        await writeFile(path, "owned immutable bytes");
        await chmod(path, 0o444);
      }
      await symlink(root, join(root, "staged-link"), "junction");
      await symlink(external, join(root, "external-link"), "junction");
    });
    await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(root, "staged-link"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(root, "external-link"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(external, "sentinel"), "utf8")).toBe("external bytes");
    expect((await lstat(join(external, "sentinel"))).mode & 0o222).toBe(0);
  } finally {
    await chmod(join(external, "sentinel"), 0o644);
    await rm(external, { recursive: true, force: true });
  }
});


test("unavailable host returns safe-pending without changing previous install", () => fixture(async root => {
  const receipt = await runUpdate({ ...options(root), pin: await packageFixture(root), executable: join(root, "missing.exe") });
  expect(receipt.phase).toBe("safe-pending");
  expect(receipt.smokePassed).toBe(false);
  expect(receipt.refusal).toBe("host-unavailable-or-unverifiable");
}));
test("mismatched actual host returns safe-pending without changing previous install", () => fixture(async root => {
  const unsupported = { ...await packageFixture(root), supportedPairs: [{ hostVersion: "0.0.1", platform: process.platform as "win32" }] };
  await writeFile(join(root, "release-pin.json"), JSON.stringify(unsupported));
  const receipt = await runUpdate({ ...options(root), pin: unsupported });
  expect(receipt.phase).toBe("safe-pending");
  expect(receipt.refusal).toBe("host-pair-unsupported");
}));

test("wrong fixed package hash blocks verification and preserves previous install", () => fixture(async root => {
  await writeFile(join(root, "release-pin.json"), JSON.stringify(pin));
  const receipt = await runUpdate(options(root));
  expect(receipt.phase).toBe("blocked");
  expect(receipt.refusal).toBe("package-hash-mismatch");
}));

for (const field of ["tag", "commitSha", "assetId", "sha256"] as const) {
  test(`fixed ${field} discrepancy blocks staging`, () => fixture(async root => {
    await writeFile(join(root, "release-pin.json"), JSON.stringify({ ...pin, [field]: field === "assetId" ? 99 : "different" }));
    const receipt = await runUpdate(options(root));
    expect(receipt.phase).toBe("blocked");
    expect(receipt.refusal).toBe("release-pin-mismatch");
    await expect(lstat(join(root, "stage"))).rejects.toMatchObject({ code: "ENOENT" });
  }));
}
test("a mismatched release is blocked before probing even an unavailable host", () => fixture(async root => {
  await writeFile(join(root, "release-pin.json"), JSON.stringify({ ...pin, assetId: 99 }));
  const result = await runUpdate({ ...options(root), executable: join(root, "missing.exe") });
  expect(result).toMatchObject({ phase: "blocked", refusal: "release-pin-mismatch", smokePassed: false });
}));
test("malformed fixed release identifiers block staging", () => fixture(async root => {
  const invalid = { ...pin, tag: "latest", commitSha: "main", assetId: -1 };
  await writeFile(join(root, "release-pin.json"), JSON.stringify(invalid));
  const receipt = await runUpdate({ ...options(root), pin: invalid });
  expect(receipt.refusal).toBe("release-pin-invalid");
}));

async function packageFixture(root: string, entries?: Record<string, string>) {
  const bytes = await new Bun.Archive(entries ?? {
    "package/package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.2.1", files: ["src"], omp: { extensions: ["./src/index.ts"] } }),
    "package/README.en.md": "# English installation guide",
    "package/src/index.ts": 'export default function(pi) { pi.registerCommand("updater-proof", {description:"owned test",handler:async()=>{}}); }',
  }).bytes();
  const fixed = { ...pin, sha256: createHash("sha256").update(bytes).digest("hex") };
  await writeFile(join(root, "candidate.tgz"), bytes);
  await writeFile(join(root, "release-pin.json"), JSON.stringify(fixed));
  return fixed;
}

test("staging rejects unlisted README variants", () => fixture(async root => {
  const fixed = await packageFixture(root, { "package/README.private.md": "not for distribution" });
  const receipt = await runUpdate({ ...options(root), pin: fixed });
  expect(receipt.phase).toBe("blocked");
  expect(receipt.refusal).toBe("package-unexpected-file");
}));

test("stage verifies native manager in disposable profile without activation", () => fixture(async root => {
  const fixed = await packageFixture(root);
  const receipt = await runUpdate({ ...options(root), pin: fixed });
  expect(receipt.phase, JSON.stringify(receipt)).toBe("staged");
  expect(receipt.smokePassed).toBe(true);
  expect(JSON.parse(await readFile(join(root, "stage", "package", "package.json"), "utf8")).version).toBe("0.2.1");
  expect(await readFile(join(root, "stage", "package", "README.en.md"), "utf8")).toBe("# English installation guide");
}), 60_000);

test("a compatibility refusal cannot be replaced by a second successful startup", () => fixture(async root => {
  const marker = join(root, "first-start");
  const fixed = await packageFixture(root, {
    "package/package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.2.1", files: ["src"], omp: { extensions: ["./src/index.ts"] } }),
    "package/src/index.ts": `import {existsSync,writeFileSync} from "node:fs";
      export default function() {
        const path = ${JSON.stringify(marker)};
        if (!existsSync(path)) {
          writeFileSync(path, "refused");
          process.stderr.write("omp-settings-ru: unsupported host\\n");
        }
      }`,
  });
  const result = await runUpdate({ ...options(root), pin: fixed });
  expect(await readFile(marker, "utf8")).toBe("refused");
  expect(result).toMatchObject({ phase: "staged", smokePassed: false, refusal: "isolated-startup-verification-failed" });
  expect(await Bun.file(join(root, "verification-complete.json")).exists()).toBe(false);
  const attempts = (await readdir(join(root, "stage"))).filter(name => /^startup-.*\.json$/.test(name));
  expect(attempts).toHaveLength(1);
  expect(JSON.parse(await readFile(join(root, "stage", attempts[0]!), "utf8")).refusal).toContain("compatibility-refusal-observed");
}), 60_000);

test("identical owned stage resumes and refuses changed staged bytes", () => fixture(async root => {
  const fixed = await packageFixture(root);
  const first = await runUpdate({ ...options(root), pin: fixed });
  expect(first.phase).toBe("staged");
  const repeated = await runUpdate({ ...options(root), pin: fixed });
  expect(repeated).toEqual(first);
  await chmod(join(root, "stage", "package", "src", "index.ts"), 0o644);
  await writeFile(join(root, "stage", "package", "src", "index.ts"), "foreign bytes");
  const conflict = await runUpdate({ ...options(root), pin: fixed });
  expect(conflict.phase).toBe("blocked");
  expect(conflict.refusal).toBe("immutable-package-conflict");
}), 120_000);

for (const flags of [{ activate: true, accepted: false }, { activate: false, accepted: true }]) {
  test(`activation requires both flags ${JSON.stringify(flags)}`, () => fixture(async root => {
    const fixed = await packageFixture(root);
    const receipt = await runUpdate({ ...options(root), pin: fixed, ...flags });
    expect(receipt.phase).not.toBe("activated");
    expect(receipt.refusal).toBe("activation-not-accepted");
  }), 60_000);
}

test("accepted activation installs durable version in disposable profile", () => fixture(async root => {
  const fixed = await packageFixture(root);
  const targetProfile = `omp-updater-target-${crypto.randomUUID()}`;
  await writeFile(join(root, "activation-target.json"), JSON.stringify({ profile: targetProfile }));
  await ownProfiles(root, [targetProfile]);
  const receipt = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile });
  expect(receipt.phase, JSON.stringify(receipt)).toBe("activated");
  const activated = JSON.parse(await readFile(join(root, "activation.json"), "utf8"));
  expect(activated.profile).toBe(targetProfile);
  const child = Bun.spawn([executable, "--profile", activated.profile, "plugin", "list", "--json"], { env: ownedEnvironment(root), stdout: "pipe", stderr: "pipe" });
  const listing = JSON.parse(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  const plugin = listing.npm.find((entry: { name: string }) => entry.name === "omp-settings-ru");
  expect(plugin.version).toBe("0.2.1");
  expect(activated.target.startsWith(join(root, "home"))).toBe(true);
  expect(activated.target.startsWith(join(root, "temp"))).toBe(false);
  expect(JSON.parse(await readFile(join(activated.target, "package.json"), "utf8")).version).toBe("0.2.1");
  console.log("activation verdict: activated; native list version: " + plugin.version + "; durable target: isolated home outside process temp");
}), 120_000);

test("a busy or unverifiable liveness verdict defers without touching the target profile", () => fixture(async root => {
  const fixed = await packageFixture(root);
  for (const [verdict, refusal] of [["busy", "active-session-or-liveness-unverifiable"], ["failed", "liveness-query-unverifiable"]] as const) {
    const targetProfile = `omp-updater-target-${crypto.randomUUID()}`;
    await rm(join(root, "activation-target.json"), { force: true });
    await writeFile(join(root, "activation-target.json"), JSON.stringify({ profile: targetProfile }));
    await ownProfiles(root, [targetProfile], verdict);
    const receipt = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile });
    expect(receipt.phase).toBe("safe-pending");
    expect(receipt.refusal).toBe(refusal);
    expect(await Bun.file(join(root, "activation.json")).exists()).toBe(false);
    const listed = Bun.spawnSync([executable, "--profile", targetProfile, "plugin", "list", "--json"], { env: ownedEnvironment(root), stdout: "pipe", stderr: "pipe" });
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout.toString()).npm).toEqual([]);
  }
}), 120_000);

// Without the seam the real sampler runs. Off Windows it can never establish liveness, so
// the production default stays fail-closed; on Windows the sampler would read this machine,
// which is exactly the ambient dependency these tests must not have.
test("the production liveness default still fails closed when no probe is injected", () => fixture(async root => {
  if (process.platform === "win32") return;
  const fixed = await packageFixture(root);
  const targetProfile = `omp-updater-target-${crypto.randomUUID()}`;
  await writeFile(join(root, "activation-target.json"), JSON.stringify({ profile: targetProfile }));
  await ownProfiles(root, [targetProfile]);
  const receipt = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile }, "default");
  expect(receipt.phase).toBe("safe-pending");
  expect(receipt.refusal).toBe("active-session-or-liveness-unverifiable");
  expect(await Bun.file(join(root, "activation.json")).exists()).toBe(false);
}), 120_000);

test("archive traversal refuses before extraction", () => fixture(async root => {
  const fixed = await packageFixture(root, { "package/../../escape.txt": "unsafe" });
  const receipt = await runUpdate({ ...options(root), pin: fixed });
  expect(receipt.refusal).toBe("package-unsafe-path");
}));

test("lifecycle scripts refuse before native manager execution", () => fixture(async root => {
  const fixed = await packageFixture(root, { "package/package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.2.1", scripts: { postinstall: "arbitrary" } }) });
  const receipt = await runUpdate({ ...options(root), pin: fixed });
  expect(receipt.refusal).toBe("package-unsafe-manifest");
}));

test("backup and native disposable rollback restore previous bytes and metadata", () => fixture(async root => {
  const fixed = await packageFixture(root);
  const oldBytes = await new Bun.Archive({
    "package/package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.2.0", files: ["src"], omp: { extensions: ["./src/index.ts"] } }),
    "package/src/index.ts": 'export default function(pi) {pi.registerCommand("old-updater-proof",{description:"previous",handler:async()=>{}});}',
  }).bytes();
  const oldHash = createHash("sha256").update(oldBytes).digest("hex");
  await writeFile(join(root, "previous.tgz"), oldBytes);
  const previous = { pluginPath: "previous/package", previousPackageHash: oldHash, hostVersion, platform: process.platform, timestamp: "2026-10-08T00:00:00.000Z", enabled: true };
  await writeFile(join(root, "installed.json"), JSON.stringify(previous));
  const receipt = await runUpdate({ ...options(root), pin: fixed });
  expect(receipt.previousPackageHash).toBe(oldHash);
  expect(await readFile(join(root, "backup", "previous.tgz"))).toEqual(Buffer.from(oldBytes));
  expect(JSON.parse(await readFile(join(root, "backup", "installed.json"), "utf8"))).toEqual(previous);
  const restored = JSON.parse(await readFile(join(root, "rollback-proof.json"), "utf8"));
  expect(restored.previousPackageHash).toBe(oldHash);
  expect(restored.restoredVersion).toBe("0.2.0");
  expect(restored.bytesRestored).toBe(true);
  expect(restored.metadataRestored).toBe(true);
  expect(await readFile(join(root, "previous.tgz"))).toEqual(Buffer.from(oldBytes));
  expect(JSON.parse(await readFile(join(root, "installed.json"), "utf8"))).toEqual(previous);
}), 60_000);

test("ordinary packaged scripts do not prevent safe staging", () => fixture(async root => {
  const fixed = await packageFixture(root, {
    "package/package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.2.1", files: ["src"], scripts: { test: "bun test", typecheck: "tsc --noEmit" }, omp: { extensions: ["./src/index.ts"] } }),
    "package/src/index.ts": 'export default function() {}',
  });
  const receipt = await runUpdate({ ...options(root), pin: fixed });
  expect(receipt.phase).toBe("staged");
}), 180_000);


async function installedFixture(root: string) {
  const profile = `omp-updater-test-${crypto.randomUUID()}`;
  const oldEntries = {
    "package/package.json": JSON.stringify({ name: "omp-settings-ru", version: "0.2.0", files: ["src"], omp: { extensions: ["./src/index.ts"], features: { optional: { description: "optional", default: false } } } }),
    "package/src/index.ts": 'export default function() {}',
  };
  const oldBytes = await new Bun.Archive(oldEntries).bytes();
  const target = join(root, "old-package");
  await mkdir(join(target, "src"), { recursive: true });
  for (const [file, text] of Object.entries(oldEntries)) await writeFile(join(target, file.slice(8)), text);
  const child = Bun.spawn([executable, "--profile", profile, "plugin", "link", target, "--json"], { env: ownedEnvironment(root), stdout: "pipe", stderr: "pipe" });
  await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const sibling = join(root, "sibling");
  await mkdir(sibling);
  await writeFile(join(sibling, "package.json"), JSON.stringify({ name: "sibling-proof", version: "1.0.0", omp: {} }));
  const siblingInstall = Bun.spawn([executable, "--profile", profile, "plugin", "link", sibling, "--json"], { env: ownedEnvironment(root), stdout: "pipe", stderr: "pipe" });
  await new Response(siblingInstall.stdout).text();
  expect(await siblingInstall.exited).toBe(0);
  const helper = Bun.spawn([process.execPath, "-e", 'import {getPluginsLockfile} from "@oh-my-pi/pi-utils/dirs"; console.log(getPluginsLockfile());'], { env: { ...ownedEnvironment(root), OMP_PROFILE: profile }, stdout: "pipe", stderr: "pipe" });
  const registry = (await new Response(helper.stdout).text()).trim();
  expect(await helper.exited).toBe(0);
  const config = JSON.parse(await readFile(registry, "utf8"));
  config.plugins["omp-settings-ru"].enabled = false;
  config.plugins["omp-settings-ru"].enabledFeatures = ["optional"];
  config.settings["omp-settings-ru"] = { language: "ru", retained: 37 };
  // Real unrelated sibling installed by the same native manager.
  config.plugins["sibling-proof"] = { version: "1.0.0", enabled: false, enabledFeatures: [] };
  await writeFile(registry, JSON.stringify(config, null, 2));
  const snapshot = await readFile(registry);
  const previous = { profile, pluginPath: target, previousPackageHash: createHash("sha256").update(oldBytes).digest("hex"), hostVersion, platform: process.platform, timestamp: new Date().toISOString(), enabled: false };
  await writeFile(join(root, "previous.tgz"), oldBytes);
  await writeFile(join(root, "installed.json"), JSON.stringify(previous));
  await writeFile(join(root, "activation-target.json"), JSON.stringify({ profile }));
  return { profile, registry, snapshot, config, target, oldBytes };
}

test("controller trusted target captures actual previous install and activates", () => fixture(async root => {
  const old = await installedFixture(root);
  const fixed = await packageFixture(root);
  await rm(join(root, "installed.json"));
  await rm(join(root, "previous.tgz"));
  await rm(join(root, "activation-target.json"));
  await ownProfiles(root, [old.profile]);
  const receipt = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("controller activation receipt: " + JSON.stringify(receipt) + " root=" + root + " profile=" + old.profile);
  expect(receipt.phase, JSON.stringify(receipt)).toBe("activated");
  const captured = JSON.parse(await readFile(join(root, "installed.json"), "utf8"));
  expect(captured.profile).toBe(old.profile);
  expect(captured.enabled).toBe(false);
  expect(await readFile(join(root, "backup", "registry.json"))).toEqual(old.snapshot);
  expect(JSON.parse(await readFile(old.registry, "utf8"))).toEqual({ ...old.config, plugins: { ...old.config.plugins, "omp-settings-ru": { ...old.config.plugins["omp-settings-ru"], version: "0.2.1" } } });
  await writeFile(join(root, "before-session.lease"), JSON.stringify({pid:process.pid,profile:old.profile}));
  const repeated = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  expect(repeated.phase).toBe("activated");
  expect(repeated.refusal).toBeUndefined();
  expect(await readFile(join(root, "backup", "registry.json"))).toEqual(old.snapshot);
}), 180_000);

test("completed activation replay ignores a held lock and lease and refuses drift", () => fixture(async root => {
  const old = await installedFixture(root);
  const fixed = await packageFixture(root);
  await rm(join(root, "installed.json"));
  await rm(join(root, "previous.tgz"));
  await rm(join(root, "activation-target.json"));
  await ownProfiles(root, [old.profile]);
  const first = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("replay activation first receipt: " + JSON.stringify(first) + " root=" + root + " profile=" + old.profile);
  expect(first.phase, JSON.stringify(first)).toBe("activated");
  const receiptPath = join(root, "activation.json");
  const activatedBytes = await readFile(receiptPath);
  const activated = JSON.parse(activatedBytes.toString());
  const registryBytes = await readFile(old.registry);
  // A foreign activation lock and a held before-session lease must not be re-entered: the receipt is the proof.
  const lock = join(dirname(old.registry), "updater-activation.lock");
  await writeFile(lock, JSON.stringify({ pid: process.pid }));
  await writeFile(join(root, "before-session.lease"), JSON.stringify({ pid: process.pid, profile: old.profile }));
  // A busy liveness verdict is irrelevant once the receipt exists: the replay never re-asks.
  await ownProfiles(root, [old.profile], "busy");
  const repeated = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("replay activation repeat receipt: " + JSON.stringify(repeated));
  expect(repeated.phase).toBe("activated");
  expect(repeated.refusal).toBeUndefined();
  expect(await readFile(old.registry)).toEqual(registryBytes);
  expect(await readFile(receiptPath)).toEqual(activatedBytes);
  expect(await readFile(lock, "utf8")).toBe(JSON.stringify({ pid: process.pid }));
  // Drift in the activated profile registry is a package conflict, never a fresh activation.
  await writeFile(old.registry, registryBytes.toString().replace('"omp-settings-ru"', '"omp-settings-ru-drifted"'));
  const drifted = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("replay activation drifted-registry receipt: " + JSON.stringify(drifted));
  expect(drifted.phase).toBe("blocked");
  expect(drifted.refusal).toBe("activated-package-conflict");
  await writeFile(old.registry, registryBytes);
  // Changed bytes at the receipt target are the same conflict class.
  const installedPath = join(activated.target, "src", "index.ts");
  const installedBytes = await readFile(installedPath);
  const installedMode = (await lstat(installedPath)).mode;
  try {
    await chmod(installedPath, 0o644);
    await writeFile(installedPath, "foreign bytes");
    const tampered = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
    console.log("replay activation tampered-bytes receipt: " + JSON.stringify(tampered));
    expect(tampered.phase).toBe("blocked");
    expect(tampered.refusal).toBe("activated-package-conflict");
  } finally {
    await writeFile(installedPath, installedBytes);
    await chmod(installedPath, installedMode);
  }
  expect(await readFile(installedPath)).toEqual(installedBytes);
  // A receipt bound to another pin, and a malformed receipt, are refused without re-activating.
  await writeFile(receiptPath, JSON.stringify({ ...activated, pin: { ...fixed, sha256: "c".repeat(64) } }));
  const wrongPin = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("replay activation wrong-pin receipt: " + JSON.stringify(wrongPin));
  expect(wrongPin.phase).toBe("blocked");
  expect(wrongPin.refusal).toBe("activation-receipt-conflict");
  await writeFile(receiptPath, "{ malformed");
  const malformed = await runManualUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("replay activation malformed-receipt receipt: " + JSON.stringify(malformed));
  expect(malformed.phase).toBe("blocked");
  expect(malformed.refusal).toBe("activation-receipt-conflict");
  expect(await readFile(old.registry)).toEqual(registryBytes);
}), 180_000);

test("activation preserves disabled feature metadata and sibling registry", () => fixture(async root => {
  const old = await installedFixture(root);
  const fixed = await packageFixture(root);
  await ownProfiles(root, [old.profile]);
  const receipt = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("registry activation receipt: " + JSON.stringify(receipt));
  expect(receipt.phase, JSON.stringify(receipt)).toBe("activated");
  const config = JSON.parse(await readFile(old.registry, "utf8"));
  expect(config).toEqual({ ...old.config, plugins: { ...old.config.plugins, "omp-settings-ru": { ...old.config.plugins["omp-settings-ru"], version: "0.2.1" } } });
  expect(await readFile(join(old.target, "src", "index.ts"), "utf8")).toBe('export default function() {}');
  console.log("registry preservation: enabled=false, features=[optional], settings retained, sibling retained");
}), 180_000);

test("failed real activation rolls back exact registry and previous package", () => fixture(async root => {
  const old = await installedFixture(root);
  const fixed = await packageFixture(root);
  await ownProfiles(root, [old.profile]);
  // Exclusive registry replacement fails after the real native link switch.
  await writeFile(`${old.registry}.new`, "existing replacement must not be overwritten");
  const receipt = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  console.log("rollback activation receipt: " + JSON.stringify(receipt) + " root=" + root + " profile=" + old.profile);
  const rollbackFailure = await Bun.file(join(root, "activation-rollback-failure.json")).json().catch(() => undefined);
  console.log("rollback failure proof: " + JSON.stringify(rollbackFailure ?? { missing: true }));
  expect(receipt.phase, JSON.stringify(receipt)).toBe("rolled-back");
  await rm(`${old.registry}.new`);
  expect(await readFile(old.registry)).toEqual(old.snapshot);
  expect(await readFile(join(root, "previous.tgz"))).toEqual(Buffer.from(old.oldBytes));
  const proof = JSON.parse(await readFile(join(root, "activation-rollback.json"), "utf8"));
  expect(proof.packageRestored).toBe(true);
  expect(proof.rollbackSmoke).toBe(true);
  expect(proof.restoredVersion).toBe("0.2.0");
  expect(proof.registryRestored).toBe(true);
  console.log("real activation rollback: 0.2.0 -> 0.2.1 -> 0.2.0; exact registry bytes restored");
}), 180_000);

test("accepted activation refuses missing trusted target instead of inventing profile", () => fixture(async root => {
  const fixed = await packageFixture(root);
  const receipt = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true });
  expect(receipt.phase).toBe("blocked");
  expect(receipt.refusal).toBe("activation-target-unavailable");
}), 120_000);

test("held before-session lease defers activation without touching registry", () => fixture(async root => {
  const old = await installedFixture(root);
  const fixed = await packageFixture(root);
  await writeFile(join(root, "before-session.lease"), JSON.stringify({ pid: process.pid, profile: old.profile }), { flag: "wx" });
  const receipt = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  expect(receipt.phase).toBe("safe-pending");
  expect(receipt.refusal).toBe("before-session-lease-held");
  expect(await readFile(old.registry)).toEqual(old.snapshot);
}), 180_000);

test("a busy target defers with unchanged previous registry and resumes once idle", () => fixture(async root => {
  const old = await installedFixture(root);
  const fixed = await packageFixture(root);
  await ownProfiles(root, [old.profile], "busy");
  const deferred = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  expect(deferred.phase).toBe("safe-pending");
  expect(deferred.refusal).toBe("active-session-or-liveness-unverifiable");
  expect(await readFile(old.registry)).toEqual(old.snapshot);
  expect(await Bun.file(join(root, "activation.json")).exists()).toBe(false);
  expect(await Bun.file(join(root, "activation-intent.json")).exists()).toBe(false);
  await ownProfiles(root, [old.profile]);
  const resumed = await runUpdate({ ...options(root), pin: fixed, activate: true, accepted: true, targetProfile: old.profile });
  expect(resumed.phase, JSON.stringify(resumed)).toBe("activated");
  const installed = Bun.spawn([executable, "--profile", old.profile, "plugin", "list", "--json"], { env: ownedEnvironment(root), stdout: "pipe", stderr: "pipe" });
  const listing = JSON.parse(await new Response(installed.stdout).text());
  expect(await installed.exited).toBe(0);
  expect(listing.npm.find((p: { name: string }) => p.name === "omp-settings-ru").version).toBe("0.2.1");
}), 180_000);
