import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import config from "../maintenance.config.json";
import { repositoryViolations } from "./check-repository";
import { fixedHostAssetName, selectFixedHostAsset, verifyFixedHostBytes } from "./ci/prepare-host";
import { extractPackageArchive, runInstalledSmoke, verifyArtifactBinding } from "./installed-smoke";
import { buildLocalReleaseAssets, type LocalReleaseAssets } from "./local-release-assets";
import { runTrusted } from "./maintenance/actions-candidate";
import { isLocalCheckFailure, runVerificationCheck } from "./maintenance/actions-verify";
import { asRecord, parseStrictJSON } from "./maintenance/json";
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
  const metadata = await fetch(`https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v${version}`, {
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(deadlines.command), headers: { Accept: "application/vnd.github+json" },
  });
  if (metadata.status !== 200) throw new Error("fixed-host-release-unavailable");
  const asset = selectFixedHostAsset(await metadata.json(), version, process.platform, process.arch);
  const response = await fetch(asset.browser_download_url, { credentials: "omit", signal: AbortSignal.timeout(300_000) });
  if (response.status !== 200) throw new Error("fixed-host-download-failed");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const executableSha256 = verifyFixedHostBytes(bytes, asset);
  const directory = join(scratch, version);
  await mkdir(directory, { mode: 0o700 });
  const executable = join(directory, executableName);
  await writeFile(executable, bytes, { flag: "wx", mode: 0o700 });
  return { executable, executableSha256 };
}

async function verifyHost(scratch: string, version: string, host: NativeHost): Promise<void> {
  fixedHostAssetName(version, process.platform, process.arch);
  const path = join(scratch, version, executableName);
  if (host.executable !== path || !(await lstat(path)).isFile() || relative(path, await realpath(path))) throw new Error("fixed-host-path-invalid");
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
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0 || child.signalCode) throw new Error(catalog ? "distribution-catalog-failed" : "distribution-source-failed");
  distributionProof(output, home, version, contentHash, catalog?.release);
  await verifyHost(scratch, version, host);
}

async function verify(checkout: string, staging: string, scratch: string, commitSha: string, scanner: string, alreadyVerified: boolean): Promise<CheckedLocalRelease> {
  const env = isolatedEnvironment(scratch);
  const treeHash = cleanTree(checkout, commitSha, env, false);
  const pkg = asRecord(parseStrictJSON(await readFile(join(checkout, "package.json"), "utf8")));
  if (pkg?.packageManager !== `bun@${Bun.version}`) throw new Error("local-bun-version-mismatch");
  const manifest = validateSupportedHostsManifest(parseStrictJSON(await readFile(join(checkout, SUPPORTED_HOSTS), "utf8")));
  if (manifest.versions.length !== SUPPORT_WINDOW_SIZE) throw new Error("local-support-window-incomplete");
  scan(scanner, checkout, env, commitSha);
  const release = await buildLocalReleaseAssets(checkout, staging, commitSha);
  if (release.hostVersion !== manifest.versions.at(-1)?.version) throw new Error("release-host-version-mismatch");
  const archive = release.assets.find(asset => asset.name === `omp-settings-ru-${release.version}.tgz`);
  if (!archive) throw new Error("release-archive-missing");
  const archivePath = join(staging, archive.name);
  const binding = await verifyArtifactBinding({ sourceDirectory: checkout, headSha: commitSha, treeHash, archivePath, archiveSha256: archive.sha256 });
  const plugin = await extractPackageArchive({ archivePath, targetDirectory: join(scratch, "package"), archiveSha256: archive.sha256, contentHash: binding.contentHash });
  scan(scanner, plugin.directory, env);
  cleanTree(checkout, commitSha, env, false);

  try { await runTrusted(checkout, [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], deadlines.verification, env); }
  catch { throw new Error("local-dependency-install-failed"); }
  cleanTree(checkout, commitSha, env, true);
  const pinned = await prepareHost(scratch, release.hostVersion);
  if (!alreadyVerified) {
    await verifyHost(scratch, release.hostVersion, pinned);
    await runVerificationCheck(checkout, deadlines.verification, {
      ...env, OMP_UPDATER_EXECUTABLE: pinned.executable, OMP_UPDATER_HOST_VERSION: release.hostVersion,
    }, "local");
    cleanTree(checkout, commitSha, env, true);
  }
  for (const { version } of manifest.versions) {
    const host = version === release.hostVersion ? pinned : await prepareHost(scratch, version);
    await verifyHost(scratch, version, host);
    const home = join(scratch, version, "installed");
    await mkdir(home, { mode: 0o700 });
    const proof = await runInstalledSmoke({ executable: host.executable, pluginPath: plugin.directory, isolatedCwd: home,
      ownedProfile: `omp-settings-ru-proof-local-${version.replaceAll(".", "-")}`, mode: "pre-activation" });
    if (proof.passed !== true || proof.installedPanel !== true || proof.hostVersion !== version || proof.platform !== process.platform ||
        proof.contentHash !== binding.contentHash || proof.executableSha256 !== host.executableSha256 || proof.isolation?.homeIsolated !== true ||
        proof.isolation.ambientCredentialInherited !== false || proof.isolation.providerRoundTrip !== false || !Array.isArray(proof.observations) ||
        ["ru-panel", "en-panel", "ru-reapplied", "fresh-english-no-extensions"].some(kind => !proof.observations.some(item => item.kind === kind && item.output))) {
      throw new Error("installed-panel-proof-invalid");
    }
    cleanTree(checkout, commitSha, env, true);
    await distribution(checkout, scratch, version, host, binding.contentHash);
    cleanTree(checkout, commitSha, env, true);
  }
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
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", worker, "--isolated", assets, commitSha, alreadyVerified ? "verified" : "check"], {
    // Bun otherwise populates HOME/.bun while loading imports, before the worker can verify that work is empty.
    cwd: work, env: { ...env, OMP_LOCAL_GITLEAKS: scanner, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: deadlines.release,
  });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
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
  const { release } = checked;
  const { root, assets, work } = await directories(checkout, release.directory, scratch, false);
  const env = isolatedEnvironment(work);
  const catalog = join(assets, CATALOG_ASSET);
  cleanTree(root, release.commitSha, env, true);
  await verifyCatalog(release, catalog);
  await distribution(root, work, release.hostVersion, checked, checked.contentHash, { path: catalog, release });
  await verifyCatalog(release, catalog);
  cleanTree(root, release.commitSha, env, true);
}

if (import.meta.main) {
  const [mode, staging, commit, suite] = process.argv.slice(2);
  if (mode !== "--isolated" || !staging || !commit || !process.env.OMP_LOCAL_GITLEAKS || (suite !== "verified" && suite !== "check")) {
    throw new Error("local-release-worker-only");
  }
  try {
    const { root, assets, work } = await directories(dirname(import.meta.dir), staging, process.cwd(), true);
    if (process.env.HOME !== work || process.env.USERPROFILE !== work || process.env.TEMP !== work) throw new Error("local-release-worker-not-isolated");
    const scanner = process.env.OMP_LOCAL_GITLEAKS;
    delete process.env.OMP_LOCAL_GITLEAKS;
    const result = await verify(root, assets, work, commit, scanner, suite === "verified");
    console.log(JSON.stringify(result));
  } catch (error) {
    console.log(workerRefusal(error instanceof Error ? error.message : ""));
    process.exitCode = 1;
  }
}
