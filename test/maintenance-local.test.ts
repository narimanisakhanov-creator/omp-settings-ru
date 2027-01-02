import { expect, spyOn, test } from "bun:test";
import { cp, mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { localOptions, requireAcceptedBase } from "../scripts/maintenance-local";
import { failureState, planLocalTick, readLocalState, saveLocalState, withLocalLock, type LocalState } from "../scripts/maintenance/local-state";
import { checkPublisher, cloneAccepted, pushReleaseRefs, releaseRefs, requireReleaseChain, REPOSITORY } from "../scripts/maintenance/local-git";
import { runVerificationCheck } from "../scripts/maintenance/actions-verify";
import { runTrusted } from "../scripts/maintenance/actions-candidate";
import { withOwnedTemp } from "../scripts/owned-temp";
import { downloadReleaseAsset, runGh } from "../scripts/marketplace-catalog";
import { fixtureGit } from "./maintenance-runtime-fixture";

const base = "b".repeat(40), head = "a".repeat(40);
const served = { version: "0.9.0", sha: base };
const now = 1_800_000_000_000;
const candidate: LocalState = {
  schemaVersion: 1, anchor: base, baseSha: base, stage: "translate", failures: 0,
  version: "0.10.0", candidateVersion: "19.9.0", bundle: "bundle-11111111-2222-3333-4444-555555555555",
};
const verified: LocalState = { ...candidate, stage: "push", headSha: head, bundleHash: "a".repeat(64) };
const noLookup = async (): Promise<never> => { throw new Error("must not call registry or model during recovery"); };

test("default is read-only; apply cannot be hidden behind another mode or a second state directory", () => {
  expect(localOptions([]).apply).toBe(false);
  expect(localOptions(["--dry-run"]).apply).toBe(false);
  for (const flags of [["--apply", "--dry-run"], ["--force"], ["--apply", "--apply"], ["--retry-blocked"], ["--apply", "--state-dir", tmpdir()]]) {
    expect(() => localOptions(flags)).toThrow();
  }
});

test("paused dry-run and apply never call GitHub, create state, or leak model credentials", async () => {
  const local = await mkdtemp(join(tmpdir(), "local-tick-"));
  try {
    const root = join(local, "omp-settings-ru", "maintenance");
    await mkdir(root, {recursive: true});
    await writeFile(join(root, "PAUSED"), "");
    for (const args of [[], ["--apply"]]) {
      const env: Record<string, string | undefined> = {...process.env, LOCALAPPDATA: local, PATH: local, MAINTENANCE_API_KEY: "not-for-output"};
      delete env.CI; delete env.GITHUB_ACTIONS; delete env.MAINTENANCE_PAUSED;
      const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "../scripts/maintenance-local.ts"), ...args], {env, cwd: local, stdout: "pipe", stderr: "pipe"});
      expect(child.exitCode).toBe(0);
      expect(JSON.parse(child.stdout.toString())).toEqual({decision: "paused"});
      expect(child.stderr.toString()).not.toContain("not-for-output");
      expect(await readdir(root)).toEqual(["PAUSED"]);
    }
  } finally { await rm(local, {recursive: true, force: true}); }
});

test("the installed import graph needs no node_modules; an anchor alone cannot authorize a checkout", () => withOwnedTemp("local-snapshot-", async local => {
  const snapshot = join(local, "snapshot");
  const root = join(local, "omp-settings-ru", "maintenance");
  await mkdir(root, {recursive: true});
  await mkdir(snapshot);
  for (const path of ["scripts", "src", "maintenance.config.json", "docs/glossary.md", "package.json", "bun.lock", "tsconfig.json", "test/fixtures/host-snapshots/supported-hosts.json"]) {
    await mkdir(dirname(join(snapshot, path)), { recursive: true });
    await cp(join(import.meta.dir, "..", path), join(snapshot, path), { recursive: true });
  }
  const run = (paused: boolean) => Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", "scripts/maintenance-local.ts", "--apply"], {
    cwd: snapshot, stdout: "pipe", stderr: "pipe", timeout: 5000,
    env: { PATH: local, SystemRoot: process.env.SystemRoot, LOCALAPPDATA: local, USERPROFILE: local, HOME: local,
      OMP_LOCAL_ACCEPTED_SHA: base, MAINTENANCE_PAUSED: String(paused), MAINTENANCE_API_KEY: "not-for-output" },
  });
  const paused = run(true);
  expect(paused.exitCode, paused.stderr.toString()).toBe(0);
  expect(JSON.parse(paused.stdout.toString())).toEqual({ decision: "paused" });
  const rejected = run(false);
  expect(rejected.exitCode).toBe(1);
  expect(JSON.parse(rejected.stdout.toString())).toEqual({ decision: "error", reason: "local-installed-controller-required" });
  expect(await readdir(root)).toEqual([]);
}), 15_000);

test("verification subprocesses do not receive controller capabilities, credentials or user Git settings", () => withOwnedTemp("local-check-env-", async root => {
  await writeFile(join(root, "package.json"), JSON.stringify({scripts:{check:"bun verify.ts"}}));
  await writeFile(join(root, "verify.ts"), `
    const env = process.env;
    if (Object.keys(env).some(name => /^OMP_LOCAL_/i.test(name)) || env.MAINTENANCE_API_KEY || env.GH_TOKEN || env.GIT_CONFIG_COUNT ||
        env.GIT_CONFIG_NOSYSTEM !== "1" || !env.GIT_CONFIG_GLOBAL) process.exit(1);
    const probe = Bun.spawnSync(["git", "config", "--get", "user.name"], {env, cwd: process.cwd(), stdout: "pipe", stderr: "pipe"});
    if (probe.exitCode !== 1 || probe.stdout.length || probe.stderr.length) process.exit(2);
    await Bun.write("proof", env.GIT_CONFIG_GLOBAL);
  `);
  const inputs = {OMP_LOCAL_ACCEPTED_SHA: base, OMP_LOCAL_GITLEAKS: "fixture", MAINTENANCE_API_KEY: "never-forward", GH_TOKEN:"private", GIT_CONFIG_COUNT:"2",
    OMP_LOCAL_CACHE_SECRET: "fixture", OMP_LOCAL_CACHE_DIR: root, OMP_LOCAL_PROGRESS_DIR: root, OMP_LOCAL_INSTALLATION_ID: "fixture"};
  const original = Object.entries(inputs).map(([key]) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, inputs);
    await writeFile(join(root, ".gitconfig"), "[user]\nname = fixture-profile\n");
    await runVerificationCheck(root, 5000, { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root });
    expect(await Bun.file(join(root, "proof")).text()).toBe(process.platform === "win32" ? "NUL" : "/dev/null");
    await expect(runTrusted(root, [process.execPath, "-e", 'console.error("private-diagnostics"); process.exit(1)'], 5000)).rejects.toThrow(/^trusted-command-failed$/);
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}));

test("local GitHub metadata and asset calls receive no signing credentials, paths or model secret", async () => {
  const inputs = { OMP_LOCAL_ACCEPTED_SHA: base, OMP_LOCAL_CACHE_SECRET: "fixture", OMP_LOCAL_PROGRESS_DIR: "private", GH_TOKEN: "private", MAINTENANCE_API_KEY: "private" };
  const prior = Object.keys(inputs).map(key => [key, process.env[key]] as const);
  const transport = spyOn(Bun, "spawnSync").mockImplementation(((args: string[], options: { env: Record<string, string> }) => {
    expect(args.slice(0, 2)).toEqual(["gh", "api"]);
    expect(Object.keys(options.env).filter(k => /^(?:OMP_LOCAL_|MAINTENANCE_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(k))).toEqual([]);
    return { exitCode: 0, stdout: Buffer.from("proof") };
  }) as unknown as typeof Bun.spawnSync);
  try {
    Object.assign(process.env, inputs);
    expect(runGh(["user"])).toBe("proof");
    expect(await downloadReleaseAsset(REPOSITORY, 123)).toEqual(new Uint8Array(Buffer.from("proof")));
  } finally {
    transport.mockRestore();
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("only unambiguous registry transport failures get a retryable install refusal", () => withOwnedTemp("network-", async cwd => {
  const original = process.env.OMP_LOCAL_ACCEPTED_SHA;
  let diagnostic = "error: ECONNRESET downloading a package";
  const transport = spyOn(Bun, "spawn").mockImplementation((() => ({ stdout: new Response("").body, stderr: new Response(diagnostic).body, exited: Promise.resolve(1) })) as unknown as typeof Bun.spawn);
  try {
    process.env.OMP_LOCAL_ACCEPTED_SHA = base;
    const args = ["bun", "install", "--frozen-lockfile", "--ignore-scripts"];
    await expect(runTrusted(cwd, args, 5_000)).rejects.toThrow(/^registry-network-unavailable$/);
    diagnostic = "error: integrity failure after ECONNRESET";
    await expect(runTrusted(cwd, args, 5_000)).rejects.toThrow(/^trusted-command-failed$/);
  } finally {
    transport.mockRestore();
    if (original === undefined) delete process.env.OMP_LOCAL_ACCEPTED_SHA; else process.env.OMP_LOCAL_ACCEPTED_SHA = original;
  }
}));
test("merged but unpublished and interrupted pushes recover before any new translation", async () => {
  const plan = (main: string, version: string, state?: LocalState) => planLocalTick(main, version, served, state, noLookup, now, false);
  expect((await plan(head, "0.10.0")).decision).toBe("resume");
  expect((await plan(head, "0.10.0", verified)).decision).toBe("resume");
  expect((await plan(base, "0.9.0", verified))).toMatchObject({decision: "recover", candidateVersion: "19.9.0", version: "0.10.0"});
  await expect(plan(head, "0.8.0")).rejects.toThrow("downgrade");
  await expect(plan(head, "0.9.0", verified)).rejects.toThrow("conflict");
  await expect(planLocalTick(base, "0.9.0", { version: "0.8.0", sha: "d".repeat(40) }, verified, noLookup, now, true))
    .rejects.toThrow("marketplace-index-conflict");
  const published = { version: "0.10.0", sha: head };
  expect((await planLocalTick(head, published.version, published, verified, noLookup, now, false)).decision).toBe("resume");
  expect((await planLocalTick(head, published.version, published, {...verified, stage:"released"}, async () => undefined, now, false)).decision).toBe("no-work");
});

test("new candidate is one minor, not a version guessed from latest; a failed translation cannot re-spend silently", async () => {
  const fresh = async () => "19.9.0";
  expect(await planLocalTick(base, served.version, served, undefined, fresh, now, false)).toEqual({decision:"prepare", version:"0.10.0", candidateVersion:"19.9.0"});
  expect((await planLocalTick(base, served.version, served, candidate, noLookup, now, false)).decision).toBe("blocked");
  const paused = failureState(candidate, "maintenance-paused", now);
  expect(paused.failures).toBe(0);
  expect((await planLocalTick(base, served.version, served, paused, fresh, now, false)).decision).toBe("prepare");
  const rejected = failureState(candidate, "translate-failed:translate:translation-attempts-exhausted", now);
  expect((await planLocalTick(base, served.version, served, rejected, fresh, now + 86_400_000, false)).decision).toBe("blocked");
  const once = failureState(candidate, "model-http-429", now);
  const denied = failureState(once, "model-http-402", now);
  expect(denied.failures).toBe(1);
  expect((await planLocalTick(base, served.version, served, denied, noLookup, now + 21_599_999, false)).decision).toBe("cooldown");
  expect((await planLocalTick(base, served.version, served, denied, fresh, now + 21_600_000, false)).decision).toBe("prepare");
  const twice = failureState(denied, "model-timeout", now + 21_600_000);
  expect((await planLocalTick(base, served.version, served, twice, fresh, now + 86_400_000, false)).decision).toBe("blocked");
  expect(await planLocalTick(base, served.version, served, twice, async () => "19.9.4", now + 86_400_000, false))
    .toMatchObject({decision: "prepare", candidateVersion: "19.9.4"});
  const forbidden = failureState(candidate, "model-http-403", now);
  expect(forbidden.failures).toBe(0);
  expect(forbidden.retryAt).toBe(now + 21_600_000);
  expect((await planLocalTick(base, served.version, served, twice, fresh, now, true)).decision).toBe("prepare");
});

test("a technical commit after preflight pins the paid version but cannot reuse a head built on its parent", async () => {
  const failed = failureState({ ...verified, stage: "check", runId: "123", ledger: "c".repeat(64) }, "release-github-response-invalid", now);
  const replacement = "d".repeat(40);
  const live = { ...served, sha: replacement };
  expect(await planLocalTick(replacement, served.version, live, failed, noLookup, now, false))
    .toMatchObject({ decision: "cooldown", version: verified.version, reason: failed.reason });
  expect(await planLocalTick(replacement, served.version, live, failed, async pinned => pinned ?? "19.9.1", failed.retryAt!, false))
    .toEqual({ decision: "prepare", version: verified.version, candidateVersion: "19.9.0" });
  for (const stage of ["push", "publish"] as const) {
    for (const localVersion of [served.version, verified.version]) {
      await expect(planLocalTick(replacement, localVersion, live, { ...failed, stage }, noLookup, failed.retryAt!, true))
        .rejects.toThrow("local-release-ref-mismatch");
    }
  }
});

test("signed retries recheck live companions and native assets without selecting a newer version", async () => {
  const signed = { ...candidate, runId: "123", ledger: "c".repeat(64), bundleHash: "a".repeat(64) };
  for (const [main, state, decision] of [
    [base, signed, "prepare"],
    [head, signed, "prepare"],
    [base, { ...signed, stage: "check", headSha: head }, "recover"],
  ] as const) {
    const retry = (lookup: (pinned?: string) => Promise<string | undefined>) =>
      planLocalTick(main, served.version, { ...served, sha: main }, state, lookup, now, false);
    for (const reason of ["companion-package-unavailable", "native-asset-invalid"]) {
      await expect(retry(async pinned => {
        if (pinned !== "19.9.0") return "19.9.1";
        throw new Error(reason);
      })).rejects.toThrow(reason);
    }
    await expect(retry(async () => "19.9.1")).rejects.toThrow("local-release-identity-mismatch");
    expect(await retry(async pinned => pinned)).toEqual({ decision, version: "0.10.0", candidateVersion: "19.9.0" });
  }
  const unknown = failureState(signed, "model-result-unconfirmed", now);
  expect((await planLocalTick(base, served.version, served, unknown, noLookup, now, true)).decision).toBe("blocked");
});

test("only explicit transport refusals get one ordinary retry; auth, ambiguous billing and integrity stay blocked", () => {
  for (const reason of ["github-network-unavailable", "registry-network-unavailable", "github-http-503", "github-http-429", "marketplace-github-api-failed:dns"]) {
    const first = failureState({...candidate, stage: "verify"}, reason, now);
    expect(first).toMatchObject({failures: 1, retryAt: now + 3_600_000});
    const second = failureState(first, reason, first.retryAt!);
    expect(second.failures).toBe(2);
    expect(second.retryAt).toBeUndefined();
  }
  for (const reason of ["model-http-503", "model-http-408", "github-http-403", "github-network-unavailable:extra", "verify-failed", "prepare-failed:install:Error", "marketplace-github-api-failed:tls"]) {
    expect(failureState(candidate, reason, now).retryAt).toBeUndefined();
  }
});
test("a technical commit cannot reset a denial, a spent budget or an unconfirmed legacy model payment", async () => {
  const next = async () => candidate.candidateVersion;
  const retry = (previous: LocalState, manual = false) => planLocalTick(head, served.version, {...served, sha: head}, previous, next, now, manual);
  expect(await retry(failureState(candidate, "model-http-402", now))).toMatchObject({decision: "cooldown"});
  const blocked = failureState({...candidate, stage: "verify"}, "verify-test-exit-1", now);
  expect(await retry(blocked)).toMatchObject({decision: "blocked", reason: "verify-test-exit-1"});
  expect(await retry(blocked, true)).toMatchObject({decision: "prepare"});
  expect(await retry(failureState(candidate, "model-result-unconfirmed", now), true)).toMatchObject({decision: "blocked"});
  expect(await retry(candidate, true)).toMatchObject({decision: "blocked", reason: "preparation-interrupted"});
});
test("manual and scheduled invocations share an exclusive checkpoint and do not trust a foreign main or bundle path", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-state-"));
  try {
    await withLocalLock(root, async () => {
      await saveLocalState(root, verified);
      expect(await withLocalLock(root, async () => { await saveLocalState(root, candidate); return true; })).toBeUndefined();
    });
    const state = await readLocalState(root);
    expect(state).toEqual(verified);
    await expect(saveLocalState(root, { ...verified, receiptAnchor: base })).rejects.toThrow("local-state-invalid");
    await expect(saveLocalState(root, { ...verified, runId: "123", receiptAnchor: "HEAD" })).rejects.toThrow("local-state-invalid");
    expect(await readLocalState(root)).toEqual(verified);
    requireAcceptedBase(base, head, state);
    expect(() => requireAcceptedBase(base, "c".repeat(40), state)).toThrow("local-controller-update-required");
    expect(() => requireAcceptedBase(base, head, { ...verified, stage: "check" })).toThrow("local-controller-update-required");
    await writeFile(join(root, "local-state.json"), JSON.stringify({ ...verified, bundle: "../../not-ours" }));
    await expect(readLocalState(root)).rejects.toThrow("local-state-invalid");
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("process death releases a live SQLite lock without deleting any owner's file", () => withOwnedTemp("local-crash-", async root => {
  const module = Bun.pathToFileURL(join(import.meta.dir, "../scripts/maintenance/local-state.ts")).href;
  const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", `
    import { withLocalLock } from ${JSON.stringify(module)};
    await withLocalLock(process.cwd(), async () => process.exit(17));
  `], {cwd: root, timeout: 5000, stdout: "pipe", stderr: "pipe"});
  expect(child.exitCode, child.stderr.toString()).toBe(17);
  expect(await withLocalLock(root, async () => "acquired")).toBe("acquired");
}));

test("two successive support rotations are accepted, but manifest changes, code and executable modes are not", () => withOwnedTemp("local-chain-", async root => {
  const git = (...args: string[]) => fixtureGit(root, args);
  git("init", "-q", "-b", "main");
  const manifest = (minor: number) => {
    const host = `19.8.${minor}`;
    const pins = [minor - 2, minor - 1, minor].map(n => `19.8.${n}`);
    const names = ["pi-coding-agent", "pi-utils", "pi-tui", "pi-natives"].map(name => `@oh-my-pi/${name}`);
    return { version: `0.${minor}.0`, packageManager: `bun@${Bun.version}`,
      devDependencies: Object.fromEntries([...names.map(name => [name, host] as const), ...pins.map(v => [`omp-host-${v.replaceAll(".", "")}`, `npm:@oh-my-pi/pi-coding-agent@${v}`] as const)]),
      peerDependencies: Object.fromEntries(names.slice(0, 2).map(name => [name, pins.join(" || ")])) };
  };
  const commit = async (minor: number, change?: "mode" | "code" | "manifest" | "lock") => {
    const pkg = manifest(minor);
    await writeFile(join(root, "package.json"), JSON.stringify({ ...pkg, ...(change === "manifest" ? { scripts: {check: "exit 0"} } : {}) }));
    const packages = Object.fromEntries(Object.entries(pkg.devDependencies).map(([name, pin]) =>
      [name, [pin.startsWith("npm:") ? pin.slice(4) : `${name}@${pin}`, change === "lock" ? "file:../other" : "", {}, "sha512-" + Buffer.alloc(64).toString("base64")]]));
    await writeFile(join(root, "bun.lock"), JSON.stringify({packages, workspaces: {"": {devDependencies: pkg.devDependencies, peerDependencies: pkg.peerDependencies}}}));
    git("add", "package.json", "bun.lock");
    if (change === "mode") git("update-index", "--chmod=+x", "package.json");
    if (change === "code") { await writeFile(join(root, "gate.ts"), "exit()"); git("add", "gate.ts"); }
    git("commit", "-qm", `chore: support OMP 19.8.${minor}`);
    return git("rev-parse", "HEAD");
  };
  const anchor = await commit(12);
  const first = await commit(13);
  const second = await commit(14);
  requireReleaseChain(root, anchor, second, first);
  expect(git("rev-parse", "HEAD")).toBe(second);
  for (const change of ["mode", "code", "manifest", "lock"] as const) {
    git("checkout", "-q", "--detach", second);
    const drift = await commit(15, change);
    const reason = change === "manifest" ? "local-controller-update-required" : change === "lock" ? "local-release-lock-invalid" : "candidate-path-forbidden";
    expect(() => requireReleaseChain(root, anchor, drift, second)).toThrow(reason);
  }
}), 20_000);

test("gh JSON success alone never authorizes a file token, an inactive account or read-only access", () => {
  const login = REPOSITORY.split("/")[0]!;
  let account = { login, tokenSource: "keyring", active: true, state: "success" }, push = false;
  const transport = spyOn(Bun, "spawnSync").mockImplementation(((args: string[]) => {
    if (args[0] !== "gh") throw Error("unexpected tool");
    let value;
    if (args[1] === "auth" && args.includes("--no-refresh") && !args.includes("--show-token")) value = {hosts: {"github.com": [account]}};
    else if (args[2] === "user") value = {login, type: "User"};
    else if (args[2] === `repos/${REPOSITORY}`) value = {full_name: REPOSITORY, default_branch: "main", permissions: {push}};
    else throw Error("unexpected endpoint");
    return {success: true, exitCode: 0, stdout: Buffer.from(JSON.stringify(value))};
  }) as unknown as typeof Bun.spawnSync);
  try {
    expect(() => checkPublisher()).toThrow("local-publish-access-unavailable");
    push = true;
    checkPublisher();
    const original = account;
    for (const change of [{tokenSource: "hosts.yml"}, {active: false}, {state: "error"}, {login: "other"}]) {
      account = {...original, ...change};
      expect(() => checkPublisher()).toThrow(change.login ? "local-publisher-identity-mismatch" : "local-keyring-required");
    }
  } finally { transport.mockRestore(); }
});

test("a clean clone of the accepted main allows manual Pages only and refuses an automatic trigger", () => withOwnedTemp("local-clone-", async root => {
  const src = join(root, "source"), dir = join(src, ".github/workflows");
  await mkdir(dir, {recursive: true});
  await cp(join(import.meta.dir, "..", "maintenance.config.json"), join(src, "maintenance.config.json"));
  await cp(join(import.meta.dir, "..", ".github/workflows/pages.yml"), join(dir, "pages.yml"));
  const git = (...args: string[]) => fixtureGit(src, args);
  git("init", "-q", "-b", "main");
  git("add", "."); git("commit", "-qm", "manual site");
  const anchor = git("rev-parse", "HEAD");
  const spawn = Bun.spawnSync;
  const old = process.env.OMP_LOCAL_ACCEPTED_SHA;
  const redirect = spyOn(Bun, "spawnSync").mockImplementation(((args: string[], options: object) => {
    if (args[0] !== "git" || !["clone", "ls-remote", "rev-parse", "merge-base", "ls-tree", "status", "commit", "add"].includes(args[1]!) && args[1] !== "-c") throw Error("unexpected command");
    if (args[1] === "ls-remote" && args[2] !== "--get-url") throw Error("unexpected remote");
    if (args[1] === "clone") {
      expect(args.at(-2)).toBe(`https://github.com/${REPOSITORY}.git`);
      args = [...args.slice(0, -2), src, args.at(-1)!];
    }
    return spawn(args, options);
  }) as unknown as typeof Bun.spawnSync);
  try {
    process.env.OMP_LOCAL_ACCEPTED_SHA = anchor;
    const accepted = await cloneAccepted(root, anchor, anchor, anchor);
    expect(accepted.policy.repository).toBe(REPOSITORY);
    await writeFile(join(dir, "pages.yml"), "on:\n  push:\n  workflow_dispatch:\n");
    git("add", "."); git("commit", "-qm", "auto site");
    const next = git("rev-parse", "HEAD"), second = join(root, "second");
    await mkdir(second);
    await expect(cloneAccepted(second, next, next, anchor)).rejects.toThrow("local-hosted-workflow-present");
  } finally {
    redirect.mockRestore();
    if (old === undefined) delete process.env.OMP_LOCAL_ACCEPTED_SHA; else process.env.OMP_LOCAL_ACCEPTED_SHA = old;
  }
}), 15_000);

async function repository(run: (root:string, remote:string, before:string, after:string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "local-push-"));
  try {
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    fixtureGit(root, ["init", "--bare", "-q", "-b", "main", remote]);
    fixtureGit(root, ["init", "-q", "-b", "main", work]);
    fixtureGit(work, ["remote", "add", "origin", remote]);
    fixtureGit(work, ["commit", "-qm", "ancestor", "--allow-empty"]);
    fixtureGit(work, ["commit", "-qm", "base", "--allow-empty"]);
    fixtureGit(work, ["push", "-q", "origin", "main"]);
    const before = fixtureGit(work, ["rev-parse", "HEAD"]);
    fixtureGit(work, ["commit", "-qm", "candidate", "--allow-empty"]);
    await run(work, fixtureGit(work, ["remote", "get-url", "origin"]), before, fixtureGit(work, ["rev-parse", "HEAD"]));
  } finally { await rm(root, {recursive: true, force: true}); }
}

test("real local bare remote: push only the verified commit and release tag, repeat without modifying published refs", async () => {
  await repository(async (work, remote, before, after) => {
    fixtureGit(work, ["tag", "-a", "unrelated", "-m", "not part of release"]);
    await pushReleaseRefs(work, before, after, "v0.10.0", remote);
    expect(releaseRefs(work, "v0.10.0", remote)).toEqual({mainSha:after, tagSha:after});
    expect(fixtureGit(work, ["ls-remote", "origin", "refs/tags/unrelated"])).toBe("");
    await pushReleaseRefs(work, after, after, "v0.10.0", remote);
    expect(fixtureGit(work, ["ls-remote", "origin", "refs/heads/main"])).toBe(`${after}\trefs/heads/main`);
  });
}, 15_000);

test("occupied tag, unexpected push URL, dirty source or changed main stop before publishing anything", async () => {
  await repository(async (work, remote, before, after) => {
    fixtureGit(work, ["push", "origin", `${before}:refs/tags/v0.10.0`]);
    await expect(pushReleaseRefs(work, before, after, "v0.10.0", remote)).rejects.toThrow("tag-conflict");
    expect(releaseRefs(work, "v0.10.0", remote)).toEqual({mainSha:before, tagSha:before});
    await expect(pushReleaseRefs(work, before, after, "v0.11.0")).rejects.toThrow("origin-mismatch");
    await writeFile(join(work, "unexpected"), "dirty");
    await expect(pushReleaseRefs(work, before, after, "v0.11.0", remote)).rejects.toThrow("dirty");
    await rm(join(work, "unexpected"));
    fixtureGit(work, ["commit", "-qm", "other", "--allow-empty"]);
    fixtureGit(work, ["push", "origin", "main"]);
    fixtureGit(work, ["checkout", "--detach", after]);
    await expect(pushReleaseRefs(work, before, after, "v0.11.0", remote)).rejects.toThrow("base-drift");
    expect(releaseRefs(work, "v0.11.0", remote).tagSha).toBeUndefined();
  });
}, 15_000);

for (const race of ["rollback", "deletion", "tag-only rollback"] as const) test(`a ${race} after ls-remote is not overwritten by a fast-forward push`, async () => {
  await repository(async (work, remote, before, after) => {
    const ancestor = fixtureGit(work, ["rev-parse", `${before}^`]);
    if (race === "tag-only rollback") fixtureGit(work, ["checkout", "--detach", before]);
    const spawn = Bun.spawnSync;
    let writes = 0;
    const intervening = spyOn(Bun, "spawnSync").mockImplementation(((args: string[], options: object) => {
      if (args.includes("push")) {
        writes++;
        fixtureGit(remote, race === "deletion" ? ["update-ref", "-d", "refs/heads/main", before] : ["update-ref", "refs/heads/main", ancestor, before]);
      }
      return spawn(args, options);
    }) as unknown as typeof Bun.spawnSync);
    try {
      await expect(pushReleaseRefs(work, before, race === "tag-only rollback" ? before : after, "v0.10.0", remote))
        .rejects.toThrow(/local-(?:base-drift|refs-invalid|refs-incomplete)/);
    } finally { intervening.mockRestore(); }
    expect(writes).toBe(1);
    expect(fixtureGit(remote, ["for-each-ref", "--format=%(objectname) %(refname)"])).toBe(race === "deletion" ? "" : `${ancestor} refs/heads/main`);
  });
}, 20_000);

for (const reason of ["transaction failure", "no atomic support", "tag hook"] as const) test(`an atomic push leaves both references unchanged on ${reason}`, async () => {
  await repository(async (work, remote, before, after) => {
    if (reason === "transaction failure") fixtureGit(remote, ["update-ref", "refs/tags/v0.10.0/occupied", before]);
    else if (reason === "tag hook") {
      await mkdir(join(remote, "hooks"), {recursive: true});
      await writeFile(join(remote, "hooks/update"), '#!/bin/sh\n[ "$1" != refs/tags/v0.10.0 ]\n', {mode: 0o700, flag: "wx"});
    } else fixtureGit(remote, ["config", "receive.advertiseAtomic", "false"]);
    const refs = () => fixtureGit(remote, ["for-each-ref", "--format=%(objectname) %(refname)"]);
    const initial = refs();
    await expect(pushReleaseRefs(work, before, after, "v0.10.0", remote)).rejects.toThrow("local-push-not-confirmed");
    expect(refs()).toBe(initial);
  });
}, 15_000);

test("a hidden tag is a failed release even when receive-pack advances main; the next tick completes only missing refs", async () => {
  await repository(async (work, remote, before, after) => {
    fixtureGit(remote, ["config", "receive.hideRefs", "refs/tags/"]);
    const attempt = pushReleaseRefs(work, before, after, "v0.10.0", remote);
    await expect(attempt).rejects.toThrow(/local-push-(?:not-confirmed|tag-missing)/);
    const observed = fixtureGit(remote, ["for-each-ref", "--format=%(objectname) %(refname)"]);
    // Git 2.56.1 can exclude a hidden ref before starting its atomic transaction. Other servers reject both.
    expect([`${before} refs/heads/main`, `${after} refs/heads/main`]).toContain(observed);
    const advanced = observed === `${after} refs/heads/main`;
    await expect(attempt).rejects.toThrow(advanced ? "local-push-tag-missing" : "local-push-not-confirmed");
    fixtureGit(remote, ["config", "--unset", "receive.hideRefs"]);
    await pushReleaseRefs(work, advanced ? after : before, after, "v0.10.0", remote);
    expect(releaseRefs(work, "v0.10.0", remote)).toEqual({ mainSha: after, tagSha: after });
  });
}, 20_000);
test("a main-only release can create its missing tag; an annotated matching tag is never rewritten", async () => {
  await repository(async (work, remote, before) => {
    fixtureGit(work, ["checkout", "--detach", before]);
    await pushReleaseRefs(work, before, before, "v0.10.0", remote);
    expect(releaseRefs(work, "v0.10.0", remote).tagSha).toBe(before);
    fixtureGit(work, ["tag", "-a", "v0.11.0", "-m", "annotated"]);
    fixtureGit(work, ["push", "origin", "refs/tags/v0.11.0"]);
    const tagObject = fixtureGit(work, ["rev-parse", "v0.11.0"]);
    await pushReleaseRefs(work, before, before, "v0.11.0", remote);
    expect(fixtureGit(work, ["ls-remote", "origin", "refs/tags/v0.11.0"])).toBe(`${tagObject}\trefs/tags/v0.11.0`);
  });
}, 15_000);
