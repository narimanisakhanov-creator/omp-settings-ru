import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, lstatSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { availableParallelism, freemem } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import config from "../maintenance.config.json";
import { repositoryViolations } from "./check-repository";
import { fixedHostAssetName, selectFixedHostAsset } from "./ci/prepare-host";
import { extractPackageArchive, runInstalledSmoke, verifyArtifactBinding } from "./installed-smoke";
import { buildLocalReleaseAssets, type LocalReleaseAssets } from "./local-release-assets";
import { runTrusted } from "./maintenance/actions-candidate";
import { isLocalCheckFailure, runVerificationCheck } from "./maintenance/actions-verify";
import { installFrozen } from "./maintenance/dependency-cache";
import { asRecord, parseStrictJSON } from "./maintenance/json";
import { cacheWorkerEnv } from "./maintenance/local-cache-seal";
import { progress } from "./maintenance/local-progress";
import { nativeBytes } from "./maintenance/native-cache";
import { SUPPORTED_HOSTS, SUPPORT_WINDOW_SIZE, validateSupportedHostsManifest } from "./maintenance/paths";
import { GIT_NULL_CONFIG, secretFreeEnvironment, validatePolicy } from "./maintenance/policy";
import { CATALOG_ASSET, catalogIdentity, sha256Bytes } from "./marketplace-catalog";

interface NativeHost {
  readonly executable: string;
  readonly executableSha256: string;
}

export interface CheckedLocalRelease extends NativeHost {
  readonly release: LocalReleaseAssets;
  readonly contentHash: string;
}

const policy = validatePolicy(config);
const deadlines = policy.deadlinesMs;
const executableName = process.platform === "win32" ? "omp.exe" : "omp";
const sha = /^[a-f0-9]{40}$/;

/** An explicit installation pin must never silently fall back to another scanner on PATH. */
export function requireLocalGitleaks(configured = process.env.OMP_LOCAL_GITLEAKS): string {
  const path = configured ?? Bun.which("gitleaks");
  if (path && isAbsolute(path)) {
    try {
      const file = realpathSync(path);
      accessSync(file, constants.X_OK);
      if (lstatSync(file).isFile() && (process.platform !== "win32" || /\.exe$/i.test(file))) {
        const probe = Bun.spawnSync([file, "version"], {
          cwd: dirname(file), env: isolatedEnvironment(dirname(file)), stdout: "pipe", stderr: "ignore", timeout: deadlines.command,
        });
        const match = /^v?8\.(\d+)\.\d+$/.exec(probe.stdout.toString().trim());
        // git and dir are separate modes starting with gitleaks 8.19.
        if (probe.success && !probe.exitedDueToTimeout && match && Number(match[1]) >= 19) return file;
      }
    } catch { /* Missing or inaccessible is the same refusal. */ }
  }
  throw new Error("local-gitleaks-required");
}

// Even helpers that spawn git, tar or npm with their default environment must start in a clean
// process. In particular, changing process.env in the controller is not a child-process boundary.
function isolatedEnvironment(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(secretFreeEnvironment())) {
    if (value && /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC)$/i.test(key)) env[key.toUpperCase()] = value;
  }
  const paths = (env.PATH ?? "").split(delimiter).filter(path => isAbsolute(path));
  return {
    ...env, PATH: [dirname(process.execPath), ...paths].join(delimiter),
    HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "localappdata"), APPDATA: join(home, "appdata"),
    TMPDIR: home, TMP: home, TEMP: home, BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GIT_NULL_CONFIG,
    AWS_EC2_METADATA_DISABLED: "true",
  };
}

async function directories(checkout: string, staging: string, scratch: string, fresh: boolean) {
  async function directory(path: string) {
    if (!isAbsolute(path) || !(await lstat(path)).isDirectory()) throw new Error("local-release-directory-invalid");
    return realpath(path);
  }
  const [root, assets, work] = await Promise.all([directory(checkout), directory(staging), directory(scratch)]);
  const paths = [root, assets, work];
  for (const [i, parent] of paths.entries()) {
    for (const [j, child] of paths.entries()) {
      if (i === j) continue;
      const path = relative(parent, child);
      if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) throw new Error("local-release-directories-overlap");
    }
  }
  if (fresh && ((await readdir(assets)).length || (await readdir(work)).length)) throw new Error("local-release-directory-not-empty");
  if (!(await lstat(join(root, ".git"))).isDirectory()) throw new Error("local-release-clone-required");
  return { root, assets, work };
}

function git(checkout: string, env: Record<string, string>, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd: checkout, env, stdout: "pipe", stderr: "ignore", timeout: deadlines.command,
  });
  if (!result.success || result.exitedDueToTimeout || result.exitedDueToMaxBuffer) throw new Error("local-release-git-failed");
  return result.stdout.toString();
}

function cleanTree(checkout: string, commitSha: string, env: Record<string, string>, installed: boolean): string {
  const [head, tree, shallow] = git(checkout, env, "rev-parse", "HEAD", "HEAD^{tree}", "--is-shallow-repository").trim().split(/\r?\n/);
  if (!sha.test(commitSha) || head !== commitSha) throw new Error("source-head-mismatch");
  if (!tree || !sha.test(tree)) throw new Error("source-tree-mismatch");
  if (shallow !== "false") throw new Error("local-release-history-incomplete");
  // A clean status alone does not prove a file marked assume-unchanged or skip-worktree.
  const tracked = git(checkout, env, "ls-files", "-v", "-z").split("\0");
  if (tracked.pop() !== "" || !tracked.length || tracked.some(row => !row.startsWith("H "))) throw new Error("local-release-checkout-dirty");
  // Include ignored inputs such as .env.local, without traversing the installed dependency graph.
  const status = git(checkout, env, "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal");
  if (status !== (installed ? "!! node_modules/\0" : "")) throw new Error("local-release-checkout-dirty");
  if (installed && !lstatSync(join(checkout, "node_modules")).isDirectory()) throw new Error("local-dependency-install-failed");
  if (!installed && repositoryViolations(tracked.map(row => row.slice(2))).length) throw new Error("repository-composition-invalid");
  return tree;
}

function scan(scanner: string, cwd: string, env: Record<string, string>, commitSha?: string): void {
  const mode = commitSha ? "git" : "dir";
  // Scan the explicit HEAD, including detached commits not reachable through refs in a fresh clone.
  const history = commitSha ? [`--log-opts=--full-history -m ${commitSha}`] : [];
  const result = Bun.spawnSync([scanner, mode, "--redact", ...history, "."], {
    cwd, env, stdout: "ignore", stderr: "ignore", timeout: deadlines.verification,
  });
  if (!result.success || result.exitCode !== 0 || result.exitedDueToTimeout) throw new Error(`gitleaks-${mode}-failed`);
}

async function prepareHost(scratch: string, version: string): Promise<NativeHost> {
  fixedHostAssetName(version, process.platform, process.arch);
  progress("release-host-metadata");
  const metadata = await fetch(`https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v${version}`, {
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(deadlines.command),
    headers: { Accept: "application/vnd.github+json", "Cache-Control": "no-cache" },
  });
  if (metadata.status !== 200) throw new Error("fixed-host-release-unavailable");
  const asset = selectFixedHostAsset(await metadata.json(), version, process.platform, process.arch);
  const bytes = await nativeBytes(asset, async () => {
    const response = await fetch(asset.browser_download_url, { credentials: "omit", signal: AbortSignal.timeout(300_000) });
    if (response.status !== 200) throw new Error("fixed-host-download-failed");
    return new Uint8Array(await response.arrayBuffer());
  });
  progress("release-host-stage");
  const executableSha256 = asset.digest.slice("sha256:".length);
  const directory = join(scratch, version);
  await mkdir(directory, { mode: 0o700 });
  const executable = join(directory, executableName);
  await writeFile(executable, bytes, { flag: "wx", mode: 0o700 });
  return { executable, executableSha256 };
}

async function verifyHost(scratch: string, version: string, host: NativeHost): Promise<void> {
  fixedHostAssetName(version, process.platform, process.arch);
  const path = join(scratch, version, executableName);
  const file = await lstat(path);
  if (host.executable !== path || !file.isFile() || file.nlink !== 1 || relative(path, await realpath(path))) throw new Error("fixed-host-path-invalid");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== host.executableSha256) throw new Error("fixed-host-integrity-failed");
}

const sourceSteps = ["source-marketplace-add", "source-marketplace-install", "source-panel-ru", "source-uninstall-english"];
const catalogSteps = [
  "marketplace-add", "marketplace-install", "marketplace-panel-ru", "invalid-sha-refused", "legacy-npm-precondition-install",
  "collision-refused", "migration-missing-catalog-refused", "migration-invalid-sha-refused", "migration-version-conflict-refused",
  "migration-npm-to-marketplace-features-empty", "legacy-npm-precondition-features-null", "migration-npm-to-marketplace-features-null",
  "marketplace-panel-ru-after-migration", "uninstall-english", "marketplace-install-older", "auto-off", "auto-notify", "auto-auto",
  "marketplace-identity-after-auto", "marketplace-panel-ru-after-auto", "uninstall-english-final",
];

function distributionProof(text: string, home: string, version: string, contentHash: string, release?: LocalReleaseAssets): void {
  const source = !release;
  const invalid = new Error("distribution-proof-invalid");
  let report;
  try { report = asRecord(parseStrictJSON(text)); } catch { throw invalid; }
  if (!report || Object.hasOwn(report, "failed") || report.personalProfileChanged !== false || report.home !== home ||
      typeof report.profile !== "string" || !/^omp-settings-ru-proof-[a-zA-Z0-9-]+$/.test(report.profile) || !Array.isArray(report.observations)) throw invalid;
  const steps = new Map<string, string>();
  for (const item of report.observations) {
    const row = asRecord(item);
    if (row?.status !== "ok" || typeof row.step !== "string" || typeof row.detail !== "string" || steps.has(row.step)) throw invalid;
    if (row.step === "marketplace-identity-after-auto" && (!steps.has("auto-auto") || steps.has("marketplace-panel-ru-after-auto"))) throw invalid;
    steps.set(row.step, row.detail);
  }
  if (steps.get("host-version") !== `omp/${version}` || (source ? sourceSteps : catalogSteps).some(step => !steps.has(step))) throw invalid;
  // --source creates its own local proof commit. Its SHA is not the release commit; the package
  // content must still match. --catalog checks the real clone HEAD against the pinned catalog SHA.
  let install;
  try { install = asRecord(parseStrictJSON(steps.get(source ? "source-marketplace-install" : "marketplace-install")!)); } catch { throw invalid; }
  if (install?.source !== "marketplace" || install.contentHash !== contentHash ||
      (source && (typeof install.sourceSha !== "string" || !sha.test(install.sourceSha)))) throw invalid;
  if (release) {
    let updated;
    try { updated = asRecord(parseStrictJSON(steps.get("marketplace-identity-after-auto")!)); } catch { throw invalid; }
    if (updated?.source !== "marketplace" || updated.version !== release.version || updated.sha !== release.commitSha ||
        updated.contentHash !== contentHash) throw invalid;
  }
}

// A pipe failure must not release a profile (or the whole checkout) under a still-running child.
async function workerOutput(child: { exited: Promise<number>; stdout: ReadableStream<Uint8Array> }) {
  const [exit, output] = await Promise.allSettled([child.exited, new Response(child.stdout).text()]);
  if (exit.status === "rejected" && output.status === "rejected") throw new AggregateError([exit.reason, output.reason], "local-worker-output-failed");
  if (exit.status === "rejected") throw exit.reason;
  if (output.status === "rejected") throw output.reason;
  return [exit.value, output.value] as const;
}

// runInstalledSmoke contains synchronous native/PTY spawns. A separate process keeps each
// pair truly concurrent without sharing TEMP, sentinel variables, or a writable plugin tree.
async function installed(scratch: string, version: string, host: NativeHost, plugin: string, contentHash: string) {
  const directory = join(scratch, version);
  if (!(await lstat(directory)).isDirectory() || relative(directory, await realpath(directory))) throw new Error("fixed-host-path-invalid");
  const home = join(directory, "installed");
  await mkdir(home, { mode: 0o700 });
  await cp(plugin, join(home, "package"), { recursive: true, force: false, errorOnExist: true });
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", import.meta.path, "--installed", version, host.executableSha256], {
    cwd: home, env: isolatedEnvironment(home), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: deadlines.verification,
  });
  const [code, output] = await workerOutput(child);
  if (code !== 0 || child.signalCode) throw new Error(workerRefusal(output.trim()));
  const invalid = new Error("installed-panel-proof-invalid");
  let proof;
  try { proof = asRecord(parseStrictJSON(output)); } catch { throw invalid; }
  const isolation = asRecord(proof?.isolation);
  if (proof?.passed !== true || proof.installedPanel !== true || proof.hostVersion !== version || proof.platform !== process.platform ||
      proof.contentHash !== contentHash || proof.executableSha256 !== host.executableSha256 || isolation?.homeIsolated !== true ||
      isolation.ambientCredentialInherited !== false || isolation.providerRoundTrip !== false || !Array.isArray(proof.observations)) throw invalid;
  const observed = new Set<string>();
  for (const raw of proof.observations) {
    const item = asRecord(raw);
    if (typeof item?.kind !== "string" || typeof item.output !== "string") throw invalid;
    if (item.output) observed.add(item.kind);
  }
  if (["ru-panel", "en-panel", "ru-reapplied", "fresh-english-no-extensions"].some(kind => !observed.has(kind))) throw invalid;
}

async function distribution(checkout: string, scratch: string, version: string, host: NativeHost, contentHash: string,
  catalog?: { path: string; release: LocalReleaseAssets }): Promise<void> {
  await verifyHost(scratch, version, host);
  const home = join(scratch, version, catalog ? "catalog" : "source");
  await mkdir(home, { mode: 0o700 });
  const target = catalog ? ["--catalog", catalog.path] : ["--source"];
  const command = [process.execPath, "--no-install", "--no-env-file", join(checkout, "scripts/distribution-smoke.ts"), ...target, "--executable", host.executable, "--home", home];
  // The smoke also uses tmpdir() for its two fixture repositories. Own them from the start;
  // never remove a directory named by a child report.
  const child = Bun.spawn(command, { cwd: home, env: isolatedEnvironment(home), stdout: "pipe", stderr: "ignore", timeout: deadlines.verification });
  const [code, output] = await workerOutput(child);
  if (code !== 0 || child.signalCode) throw new Error(catalog ? "distribution-catalog-failed" : "distribution-source-failed");
  distributionProof(output, home, version, contentHash, catalog?.release);
  await verifyHost(scratch, version, host);
}

/** Run complete host batches with a barrier between installed and source checks. Keep at
 * least two logical cores per native session and headroom for two PTY/host process trees. */
export async function runHostChecks<T>(hosts: readonly T[], checkInstalled: (host: T) => Promise<void>, checkSource: (host: T) => Promise<void>,
  cpus = availableParallelism(), memory = freemem()): Promise<void> {
  const width = cpus >= 4 && memory >= 4 * 1024 ** 3 ? 2 : 1;
  for (let offset = 0; offset < hosts.length; offset += width) {
    const batch = hosts.slice(offset, offset + width);
    const reason = batch.length === 2 ? "parallel-pair" : width === 2 ? "single-host" : cpus < 4 ? "limited-cpu" : "low-memory";
    for (const [stage, check] of [["release-host-installed", checkInstalled], ["release-host-source", checkSource]] as const) {
      progress(stage, reason);
      const results = await Promise.allSettled(batch.map(async host => check(host)));
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        const reasons = failures.map(error => workerRefusal(error instanceof Error ? error.message : ""));
        throw new AggregateError(failures, `local-host-pair-${reasons.join("-and-")}`);
      }
    }
  }
}

const workerKeys = ["OMP_LOCAL_CACHE_DIR", "OMP_LOCAL_PROGRESS_DIR", "OMP_LOCAL_ACCEPTED_SHA", "OMP_LOCAL_INSTALLATION_ID"] as const;

// npm pack, tar and the artifact's git probes inherit the worker's environment. Keep the
// controller bindings out of that entire serial phase; the seal was consumed at import.
async function preparePackage(checkout: string, staging: string, scratch: string, commitSha: string, treeHash: string, version: string) {
  const bindings: Record<string, string> = {};
  for (const key of workerKeys) {
    const value = process.env[key];
    if (value !== undefined) bindings[key] = value;
    delete process.env[key];
  }
  try {
    const release = await buildLocalReleaseAssets(checkout, staging, commitSha);
    if (release.hostVersion !== version) throw new Error("release-host-version-mismatch");
    const archive = release.assets.find(asset => asset.name === `omp-settings-ru-${release.version}.tgz`);
    if (!archive) throw new Error("release-archive-missing");
    const archivePath = join(staging, archive.name);
    const binding = await verifyArtifactBinding({ sourceDirectory: checkout, headSha: commitSha, treeHash, archivePath, archiveSha256: archive.sha256 });
    const plugin = await extractPackageArchive({ archivePath, targetDirectory: join(scratch, "package"), archiveSha256: archive.sha256, contentHash: binding.contentHash });
    return { release, binding, plugin };
  } finally { Object.assign(process.env, bindings); }
}

async function verify(checkout: string, staging: string, scratch: string, commitSha: string, scanner: string, alreadyVerified: boolean): Promise<CheckedLocalRelease> {
  const env = isolatedEnvironment(scratch);
  const treeHash = cleanTree(checkout, commitSha, env, false);
  const pkg = asRecord(parseStrictJSON(await readFile(join(checkout, "package.json"), "utf8")));
  if (pkg?.packageManager !== `bun@${Bun.version}`) throw new Error("local-bun-version-mismatch");
  const manifest = validateSupportedHostsManifest(parseStrictJSON(await readFile(join(checkout, SUPPORTED_HOSTS), "utf8")));
  if (manifest.versions.length !== SUPPORT_WINDOW_SIZE) throw new Error("local-support-window-incomplete");
  progress("release-scan-history");
  scan(scanner, checkout, env, commitSha);
  progress("release-package");
  const { release, binding, plugin } = await preparePackage(checkout, staging, scratch, commitSha, treeHash, manifest.versions.at(-1)!.version);
  progress("release-scan-package");
  scan(scanner, plugin.directory, env);
  cleanTree(checkout, commitSha, env, false);

  progress("release-install");
  let dependencies: string | undefined;
  try {
    dependencies = await installFrozen(checkout, async () => {
      const args = [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"];
      if (process.env.OMP_LOCAL_CACHE_DIR) args.push("--backend=copyfile");
      await runTrusted(checkout, args, deadlines.verification, env);
    }, alreadyVerified ? "restore-only" : "read-write");
  } catch { throw new Error("local-dependency-install-failed"); }
  cleanTree(checkout, commitSha, env, true);
  const pinned = await prepareHost(scratch, release.hostVersion);
  if (!alreadyVerified) {
    progress("release-check");
    await verifyHost(scratch, release.hostVersion, pinned);
    await runVerificationCheck(checkout, deadlines.checks, {
      ...env, OMP_UPDATER_EXECUTABLE: pinned.executable, OMP_UPDATER_HOST_VERSION: release.hostVersion,
    }, "local", { tree: treeHash, dependencies, native: pinned.executableSha256 });
    cleanTree(checkout, commitSha, env, true);
  }
  const hosts: { version: string; host: NativeHost }[] = [];
  for (const { version } of manifest.versions) {
    const host = version === release.hostVersion ? pinned : await prepareHost(scratch, version);
    hosts.push({ version, host });
  }
  await runHostChecks(hosts, async ({ version, host }) => {
    await installed(scratch, version, host, plugin.directory, binding.contentHash);
    cleanTree(checkout, commitSha, env, true);
  }, async ({ version, host }) => {
    await distribution(checkout, scratch, version, host, binding.contentHash);
    cleanTree(checkout, commitSha, env, true);
  });
  progress("release-hosts-verified");
  return { release, ...pinned, contentHash: binding.contentHash };
}

function workerRefusal(reason: string): string {
  const allowed = reason.startsWith("verify-") ? isLocalCheckFailure(reason) : /^[a-z][a-z0-9-]{1,100}$/.test(reason);
  return allowed ? reason : "local-release-check-failed";
}

export async function checkLocalRelease(checkout: string, staging: string, scratch: string, commitSha: string, alreadyVerified: boolean): Promise<CheckedLocalRelease> {
  const { root, assets, work } = await directories(checkout, staging, scratch, true);
  const env = isolatedEnvironment(work);
  cleanTree(root, commitSha, env, false);
  const scanner = requireLocalGitleaks();
  // The controller snapshot deliberately lacks node_modules. Execute the worker from the accepted
  // clone: runInstalledSmoke resolves its PTY driver (and hence pi-natives) relative to that module.
  const worker = join(root, "scripts/local-release-check.ts");
  if (!(await lstat(worker)).isFile() || relative(worker, await realpath(worker))) throw new Error("local-release-worker-invalid");
  const bindings: Record<string, string> = {};
  for (const key of workerKeys) {
    const value = process.env[key];
    if (!value) continue;
    if (key === "OMP_LOCAL_ACCEPTED_SHA" && !sha.test(value)) continue;
    if (key === "OMP_LOCAL_INSTALLATION_ID" && !/^[a-f0-9]{32}$/.test(value)) continue;
    bindings[key] = value;
  }
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", worker, "--isolated", assets, commitSha, alreadyVerified ? "verified" : "check"], {
    // Bun otherwise populates HOME/.bun while loading imports, before the worker can verify that work is empty.
    cwd: work, env: { ...env, ...bindings, ...cacheWorkerEnv(), OMP_LOCAL_GITLEAKS: scanner, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: deadlines.release,
  });
  const [code, output] = await workerOutput(child);
  if (code !== 0 || child.signalCode) {
    throw new Error(workerRefusal(output.trim()));
  }
  let checked: CheckedLocalRelease;
  try { checked = parseStrictJSON(output) as CheckedLocalRelease; } catch { throw new Error("local-release-proof-invalid"); }
  if (checked?.release?.commitSha !== commitSha || checked.release.directory !== assets || !/^[a-f0-9]{64}$/.test(checked.contentHash) ||
      !/^[a-f0-9]{64}$/.test(checked.executableSha256)) throw new Error("local-release-proof-invalid");
  cleanTree(root, commitSha, env, true);
  return checked;
}

async function verifyCatalog(release: LocalReleaseAssets, path: string): Promise<void> {
  const identity = catalogIdentity(release.catalog, "release");
  const source = release.catalog.plugins[0]!.source;
  if (identity.sha !== release.commitSha || identity.version !== release.version || release.repository !== policy.repository ||
      source.source !== "github" || source.repo !== release.repository || source.ref !== release.tag || release.tag !== `v${release.version}` ||
      !(await lstat(path)).isFile()) throw new Error("release-catalog-mismatch");
  const bytes = await readFile(path);
  if (sha256Bytes(bytes) !== release.assets.find(asset => asset.name === CATALOG_ASSET)?.sha256 ||
      bytes.toString() !== `${JSON.stringify(release.catalog, null, 2)}\n`) throw new Error("release-catalog-mismatch");
}

export async function checkPublishedSource(checkout: string, checked: CheckedLocalRelease, scratch: string): Promise<void> {
  progress("release-post-push-check");
  const { release } = checked;
  const { root, assets, work } = await directories(checkout, release.directory, scratch, false);
  const env = isolatedEnvironment(work);
  const catalog = join(assets, CATALOG_ASSET);
  cleanTree(root, release.commitSha, env, true);
  await verifyCatalog(release, catalog);
  await distribution(root, work, release.hostVersion, checked, checked.contentHash, { path: catalog, release });
  await verifyCatalog(release, catalog);
  cleanTree(root, release.commitSha, env, true);
  progress("release-post-push-verified");
}

if (import.meta.main) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === "--installed") {
      const [version, executableSha256] = args;
      if (args.length !== 2 || !version || !executableSha256 || !/^[a-f0-9]{64}$/.test(executableSha256)) throw new Error("local-release-worker-only");
      const home = process.cwd(), scratch = dirname(dirname(home));
      if (process.env.HOME !== home || process.env.USERPROFILE !== home || process.env.TEMP !== home || process.env.TMP !== home ||
          join(scratch, version, "installed") !== home) throw new Error("local-release-worker-not-isolated");
      const host = { executable: join(scratch, version, executableName), executableSha256 };
      await verifyHost(scratch, version, host);
      const proof = await runInstalledSmoke({ executable: host.executable, pluginPath: join(home, "package"), isolatedCwd: home,
        ownedProfile: `omp-settings-ru-proof-local-${version.replaceAll(".", "-")}`, mode: "pre-activation" });
      console.log(JSON.stringify(proof));
    } else {
      const [staging, commit, suite] = args;
      if (mode !== "--isolated" || args.length !== 3 || !staging || !commit || !process.env.OMP_LOCAL_GITLEAKS || (suite !== "verified" && suite !== "check")) {
        throw new Error("local-release-worker-only");
      }
      const { root, assets, work } = await directories(dirname(import.meta.dir), staging, process.cwd(), true);
      if (process.env.HOME !== work || process.env.USERPROFILE !== work || process.env.TEMP !== work) throw new Error("local-release-worker-not-isolated");
      const scanner = process.env.OMP_LOCAL_GITLEAKS;
      delete process.env.OMP_LOCAL_GITLEAKS;
      const result = await verify(root, assets, work, commit, scanner, suite === "verified");
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    console.log(workerRefusal(error instanceof Error ? error.message : ""));
    process.exitCode = 1;
  }
}
