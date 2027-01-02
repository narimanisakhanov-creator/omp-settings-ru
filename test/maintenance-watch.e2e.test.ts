import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// The only real child of the launcher is Bun running the fixture below. The installer sees a
// recorded Git tree and a private in-memory scheduler, never the machine's tasks or a remote.
const it = process.platform === "win32" ? test : test.skip;
const system = process.env.SystemRoot ?? "C:\\Windows";
const powershell = join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
// A scenario starts up to 15 separate Windows PowerShell 5.1 processes. Bound each child
// separately; an aggregate 20 s deadline used to kill healthy children mid-JSON.
const shortScenario = 60_000;
const longScenario = 120_000;
const accepted = "a".repeat(40);
const taskName = "omp-settings-ru-upstream-watch";
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const controller = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const { env } = process;
const root = dirname(env.LOCALAPPDATA);
const mode = readFileSync(join(root, 'mode'), 'utf8');
const args = process.argv.slice(2);
appendFileSync(join(root, 'calls'), JSON.stringify({
  args, cwd: process.cwd(), sha: env.OMP_LOCAL_ACCEPTED_SHA, scanner: env.OMP_LOCAL_GITLEAKS,
  key: env.MAINTENANCE_API_KEY === 'fixture-private-value', model: !!env.MAINTENANCE_MODEL,
  hasKey: 'MAINTENANCE_API_KEY' in env,
  url: !!env.MAINTENANCE_BASE_URL, path: env.PATH ?? env.Path, dotenv: env.UNTRUSTED_DOTENV,
  token: !!env.GH_TOKEN || !!env.GITHUB_TOKEN || !!env.OPENAI_API_KEY || !!env.EXTRA_CREDENTIAL,
}) + '\n');
// Exercise Windows process-tree termination, not a JS timer. The upper bound protects a failed harness.
if (mode === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
if (mode === 'replace') {
  const snapshot = process.cwd();
  const generation = dirname(snapshot);
  const trusted = join(env.LOCALAPPDATA, 'omp-settings-ru', 'maintenance', 'trusted');
  if (dirname(generation) !== trusted || snapshot !== join(generation, 'snapshot')) throw Error('not a fixture snapshot');
  const attempts = {};
  for (const file of ['scripts/maintenance-local.ts', 'src/source.ts', '../config.json']) {
    try {
      writeFileSync(join(snapshot, file), 'replacement');
      attempts[file] = 'replaced';
    } catch (error) {
      attempts[file] = error.code;
    }
  }
  writeFileSync(join(root, 'replace-attempts.json'), JSON.stringify(attempts));
}
if (args.includes('--apply')) {
  writeFileSync(join(args[args.indexOf('--state-dir') + 1], 'local-state.json'), JSON.stringify({
    schemaVersion: 1, baseSha: 'b'.repeat(40), version: '1.2.3', stage: 'verify', failures: 1,
    private: 'fixture-private-value', reason: 'ghp_not_for_the_log',
  }));
}
console.error('fixture-private-value'.repeat(8192));
console.log('intermediate fixture-private-value');
const decision = ['paused', 'busy', 'cooldown', 'resume', 'prepare', 'recover', 'blocked'].includes(mode)
  ? mode : mode === 'refuse' ? 'blocked' : 'no-work';
console.log(JSON.stringify({ decision,
  baseSha: 'b'.repeat(40), version: '1.2.3', candidateVersion: '19.9.1', headSha: 'c'.repeat(40),
  reason: mode === 'refuse' ? 'model-http-402' : 'ghp_not_for_the_log',
  arbitrary: 'fixture-private-value' }));
if (mode === 'bad') console.log('not json fixture-private-value');
if (mode === 'refuse') process.exit(1);
if (mode === 'failed-no-work') process.exit(7);
`;

// All scheduler commands are intercepted, including the read side of -Status and post-registration
// checks. Only the exact root task is writable. An unrelated task with the same leaf always exists.
const driver = String.raw`
$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility
$PSModuleAutoLoadingPreference = 'None'
$taskFile = Join-Path $env:FIXTURE 'task.json'
[IO.File]::WriteAllText((Join-Path $env:FIXTURE 'mode'), [string]$env:MODE)
$global:task = $null
if ([IO.File]::Exists($taskFile)) { $global:task = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($taskFile)) }
function Get-ScheduledTask {
    param($TaskPath, $TaskName)
    [pscustomobject]@{ TaskPath = '\other\'; TaskName = 'omp-settings-ru-upstream-watch' }
    if ($null -ne $global:task) { $global:task }
}
function Get-ScheduledTaskInfo {
    param($TaskPath, $TaskName)
    if ($TaskPath -ne '\' -or $TaskName -ne 'omp-settings-ru-upstream-watch') { throw 'foreign-read' }
    [pscustomobject]@{ LastRunTime = 'previous'; LastTaskResult = 1; NextRunTime = 'next' }
}
function New-ScheduledTaskAction {
    param($Execute, $Argument)
    [pscustomobject]@{ Execute = $Execute; Arguments = $Argument; WorkingDirectory = $null }
}
function New-ScheduledTaskPrincipal {
    param($UserId, $LogonType, $RunLevel)
    [pscustomobject]@{ UserId = $UserId; LogonType = $LogonType; RunLevel = $RunLevel }
}
function New-ScheduledTaskTrigger {
    param([switch]$Once, $At, $RepetitionInterval)
    if (-not $Once -or -not $At) { throw 'invalid-trigger' }
    [pscustomobject]@{ minutes = $RepetitionInterval.TotalMinutes }
}
function New-ScheduledTaskSettingsSet {
    param($MultipleInstances, $ExecutionTimeLimit, [switch]$StartWhenAvailable, [switch]$AllowStartIfOnBatteries,
          [switch]$DontStopIfGoingOnBatteries, [switch]$WakeToRun)
    [pscustomobject]@{ instances = $MultipleInstances; hours = $ExecutionTimeLimit.TotalHours;
        start = [bool]$StartWhenAvailable; wake = [bool]$WakeToRun }
}
function Register-ScheduledTask {
    param($TaskName, $TaskPath, $Action, $Principal, $Description, $Trigger, $Settings, [switch]$Force)
    if ($TaskPath -ne '\' -or $TaskName -ne 'omp-settings-ru-upstream-watch') { throw 'foreign-register' }
    if ($Force -ne ($null -ne $global:task)) { throw 'unsafe-replace' }
    $global:task = [pscustomobject]@{ TaskPath = $TaskPath; TaskName = $TaskName; Actions = @($Action);
        Principal = $Principal; Description = $Description; Trigger = $Trigger; Settings = $Settings; State = 'Ready' }
    [IO.File]::WriteAllText($taskFile, (ConvertTo-Json -InputObject $global:task -Depth 5))
}
function Unregister-ScheduledTask {
    param($TaskName, $TaskPath, [switch]$Confirm)
    if ($TaskPath -ne '\' -or $TaskName -ne 'omp-settings-ru-upstream-watch') { throw 'foreign-unregister' }
    [IO.File]::Delete($taskFile)
    $global:task = $null
}
$options = @{}
foreach ($flag in ($env:FLAGS -split ',')) { if ($flag) { $options[$flag] = $true } }
if ($env:INSTALLER -eq 'yes') {
    . (Join-Path $env:SOURCE 'scripts\install-maintenance-watch.ps1')
    function Invoke-SetupCommand {
        param([string]$File, [string]$Arguments, [string]$Directory)
        $text = ''
        $code = 0
        switch ([IO.Path]::GetFileName($File)) {
            'gh.exe' {
                if ($Arguments.StartsWith('auth status --hostname github.com --active --no-refresh --json hosts --jq ') -and $Arguments -notmatch 'show-token') {
                    $account = @{ login = 'narimanisakhanov-creator'; active = $true; state = 'success'; tokenSource = 'keyring' }
                    $accounts = @($account)
                    switch ($env:MODE) {
                        'no-auth' { $code = 1 }
                        'empty' { $accounts = @() }
                        'file' { $account.tokenSource = 'hosts.yml' }
                        'inactive' { $account.active = $false }
                        'unknown' { $account.Remove('tokenSource') }
                        'other-login' { $account.login = 'other' }
                        'invalid' { $account.state = 'error' }
                        'ambiguous' { $accounts += $account }
                    }
                    $text = ConvertTo-Json -InputObject @{ accounts = $accounts } -Depth 3
                }
                elseif ($Arguments -eq 'api --hostname github.com repos/narimanisakhanov-creator/omp-settings-ru/git/ref/heads/main --jq .object.sha') {
                    $text = 'a' * 40
                    if ($env:MODE -eq 'remote-moved') { $text = 'd' * 40 }
                } else { throw 'unexpected-remote-command' }
            }
            'git.exe' {
                if ($Arguments -match 'symbolic-ref') { $text = 'main'; if ($env:MODE -eq 'branch') { $text = 'fix/local' } }
                elseif ($Arguments -match 'rev-parse --show-toplevel') { $text = $env:SOURCE }
                elseif ($Arguments -match 'rev-parse --verify HEAD') { $text = 'a' * 40 }
                elseif ($Arguments -match 'status --porcelain') { if ($env:MODE -eq 'dirty') { $text = ' M scripts/controller.ts' } }
                elseif ($Arguments -match 'ls-tree -r') { $text = [IO.File]::ReadAllText((Join-Path $env:FIXTURE 'tree')) }
                else { throw 'unexpected-git-command' }
            }
            'powershell.exe' {
                if ($Arguments -notmatch ' -Status$') { throw 'unexpected-self-test' }
                $text = ConvertTo-Json -InputObject @{ root = [IO.Path]::Combine($env:LOCALAPPDATA, 'omp-settings-ru', 'maintenance') }
            }
            default { throw 'unexpected-setup-command' }
        }
        [pscustomobject]@{ Code = $code; Stdout = $text }
    }
    if ($env:ORCA_INSTALL_ID) { $options['InstallationId'] = $env:ORCA_INSTALL_ID }
    Invoke-Installer @options -GitleaksPath $env:SCANNER
} elseif ($env:ORCA_BODY) {
    & ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($env:ORCA_BODY))))
} elseif ($env:MODE -eq 'scheduled') {
    # Run the real action inside this script's scheduler boundary, not the machine's scheduler.
    if ($global:task.Actions[0].Arguments -cnotmatch '\A-NoProfile -NonInteractive -WindowStyle Hidden -Command "([^"]+)"\z') { throw 'bad-action' }
    & ([scriptblock]::Create($Matches[1]))
} elseif ($env:MODE -eq 'hang') {
    . $env:WATCHER @options
    $script:ControllerTimeoutMs = 1800
    Invoke-Watch
} else {
    & $env:WATCHER @options
    exit $LASTEXITCODE
}
`;

async function workspace() {
  // Keep the installed generation within Windows PowerShell 5.1's MAX_PATH in nested gate homes.
  const root = await mkdtemp(join(await realpath(tmpdir()), "Т "));
  temporary.push(root);
  const source = join(root, "checkout");
  const tools = join(root, "verified tools");
  const local = join(root, "L");
  const runtime = join(local, "omp-settings-ru", "maintenance");
  const scanner = join(root, "scanner", "gitleaks.exe");
  const scripts = join(import.meta.dir, "..", "scripts");
  const files: Record<string, string> = {
    "scripts/maintenance-watch.ps1": await readFile(join(scripts, "maintenance-watch.ps1"), "utf8"),
    "scripts/install-maintenance-watch.ps1": await readFile(join(scripts, "install-maintenance-watch.ps1"), "utf8"),
    "scripts/maintenance-local.ts": controller,
    "src/source.ts": "export const fixture = 1;\n",
    "docs/glossary.md": "fixture\n",
    "package.json": JSON.stringify({ name: "omp-settings-ru", repository: { url: "git+https://github.com/narimanisakhanov-creator/omp-settings-ru.git" } }),
    "maintenance.config.json": "{}\n", "bun.lock": "{}\n", "tsconfig.json": "{}\n",
    "test/fixtures/host-snapshots/supported-hosts.json": "{}\n",
  };
  const tree = [];
  for (const [file, contents] of Object.entries(files)) {
    const path = join(source, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
    const oid = createHash("sha1").update(`blob ${Buffer.byteLength(contents)}\0`).update(contents).digest("hex");
    tree.push(`100644 blob ${oid}\t${file}`);
  }
  await mkdir(tools);
  await mkdir(dirname(scanner));
  for (const file of ["gh.exe", "git.exe", "npm.cmd", "node.exe"]) await writeFile(join(tools, file), "fixture");
  const cli = join(tools, "node_modules/npm/bin/npm-cli.js");
  await mkdir(dirname(cli), {recursive: true});
  await writeFile(cli, "fixture");
  await writeFile(scanner, "fixture");
  await writeFile(join(source, ".env"), "UNTRUSTED_DOTENV=from-worktree\n");
  await writeFile(join(root, "tree"), tree.join("\n"));
  await writeFile(join(root, "drive.ps1"), driver);
  const watcher = join(source, "scripts", "maintenance-watch.ps1");
  const bunDir = dirname(await realpath(process.execPath));
  const unverified = join(root, "unverified");
  await mkdir(unverified);
  for (const file of ["git.exe", "npm.cmd"]) await writeFile(join(unverified, file), "not the first on PATH");
  const path = `${tools};${bunDir};${unverified};${join(system, "System32")}`;
  const env = {
    SystemRoot: system, WINDIR: system, LOCALAPPDATA: local, TEMP: root, TMP: root, PATH: path, PATHEXT: ".COM;.EXE;.BAT;.CMD",
    FIXTURE: root, SOURCE: source, SCANNER: scanner, WATCHER: watcher, OMP_LOCAL_ACCEPTED_SHA: "f".repeat(40),
    MAINTENANCE_API_KEY: "fixture-private-value", MAINTENANCE_MODEL: "fixture-model", MAINTENANCE_BASE_URL: "https://model.invalid",
    GH_TOKEN: "injected", GITHUB_TOKEN: "injected", OPENAI_API_KEY: "injected", EXTRA_CREDENTIAL: "injected",
  };
  const run = (installer: boolean, flags: string[], mode: string, extra: Record<string, string>, expectedError = "") => {
    const child = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-File", join(root, "drive.ps1")], {
      cwd: root, env: { ...env, FLAGS: flags.join(","), MODE: mode, INSTALLER: installer ? "yes" : "no", ...extra },
      timeout: 20_000, stdout: "pipe", stderr: "pipe",
    });
    if (child.exitedDueToTimeout || child.exitCode == null || child.signalCode) {
      throw Error(`PowerShell did not complete: ${installer ? "installer" : "watcher"} ${flags.join(",")} ${mode}`);
    }
    const stdout = child.stdout.toString().trim();
    const stderr = child.stderr.toString();
    expect(expectedError ? stderr.replace(/\r?\n$/, "") : stderr).toBe(expectedError);
    expect(stdout).not.toContain("fixture-private-value");
    expect(stdout).not.toContain("ghp_not_for_the_log");
    const data = JSON.parse(stdout);
    return { ...data, code: child.exitCode };
  };
  return {
    root, source, scanner, tools, cli, bunDir, watcher, runtime, task: join(root, "task.json"), log: join(runtime, "watch.log"), path,
    pin: join(runtime, "orca.pin"),
    tick: (flags: string[] = [], mode = "", extra: Record<string, string> = {}, expectedError = "") => run(false, flags, mode, extra, expectedError),
    install: (flags: string[] = [], mode = "", extra: Record<string, string> = {}) => run(true, flags, mode, extra),
    async calls() {
      const file = join(root, "calls");
      return existsSync(file) ? (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line)) : [];
    },
  };
}

async function installed() {
  const space = await workspace();
  const result = space.install();
  expect(result).toMatchObject({ decision: "installed", code: 0, acceptedSha: accepted });
  return { ...space, snapshot: dirname(dirname(result.watcherPath)), script: String(result.watcherPath), config: String(result.configPath) };
}

describe("local maintenance watcher", () => {
  it("only permits an uninstalled worktree for an explicit, credential-free dry run", async () => {
    const s = await workspace();
    expect(s.tick()).toMatchObject({ code: 1, decision: "watch-not-installed" });
    expect(s.tick(["DryRun", "RetryBlocked"])).toMatchObject({ code: 1, decision: "mode-conflict" });
    expect(s.tick(["DryRun", "Status"])).toMatchObject({ code: 1, decision: "mode-conflict" });
    expect(s.tick(["DryRun"])).toMatchObject({ code: 0, decision: "no-work", dryRun: true });
    const calls = await s.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ args: ["--dry-run", "--state-dir", s.runtime], cwd: s.source, key: false, model: false, url: false, token: false });
    expect(calls[0].sha).toBeUndefined();
    expect(calls[0].path.toLowerCase().endsWith(`;${s.path.toLowerCase()}`)).toBe(true);
    expect(calls[0].dotenv).toBeUndefined();
    expect(existsSync(s.runtime)).toBe(false);
  }, shortScenario);

  it("runs only the installed revision, preserves the CLI's state and never logs its streams", async () => {
    const s = await installed();
    await writeFile(join(s.source, "scripts", "maintenance-local.ts"), "throw new Error('worktree executed');");
    await writeFile(s.log, "x".repeat(1024 * 1024));
    await writeFile(s.log + ".1", "previous");
    expect(s.tick([], "scheduled")).toMatchObject({ code: 0, decision: "no-work", dryRun: false, version: "1.2.3" });
    const [call] = await s.calls();
    expect(call).toMatchObject({ cwd: s.snapshot, args: ["--apply", "--state-dir", s.runtime], sha: accepted, scanner: s.scanner,
      key: true, model: true, url: true, token: false });
    expect(call.path).not.toContain("unverified");
    const verified = call.path.toLowerCase().split(";");
    for (const dir of [s.tools, s.bunDir, dirname(s.scanner), dirname(powershell)]) expect(verified).toContain(dir.toLowerCase());
    expect((await stat(s.log + ".1")).size).toBe(1024 * 1024);
    const log = await readFile(s.log, "utf8");
    expect(log).not.toMatch(/fixture-private-value|ghp_not_for_the_log|arbitrary/);
    expect(JSON.parse(log)).toMatchObject({ decision: "no-work", baseSha: "b".repeat(40), candidateVersion: "19.9.1", headSha: "c".repeat(40), exitCode: 0 });
    const state = join(s.runtime, "local-state.json");
    expect(JSON.parse(await readFile(state, "utf8")).private).toBe("fixture-private-value");
    expect(s.tick(["Status"])).toMatchObject({ code: 0, installed: true, watcherPath: s.script, configPath: s.config, acceptedSha: accepted,
      taskInfo: { lastTaskResult: 1 }, state: { stage: "verify", failures: 1 } });
    const at = Date.now() - 15000;
    const dir = join(s.runtime, "progress", `${at}-2147483647-1.2.3`);
    await mkdir(dir, { recursive: true });
    const logPath = join(dir, "timings.jsonl");
    const events = [{ at, stage: "prepare" }, { at: at + 1234, stage: "verify", reason: "running" }];
    await writeFile(logPath, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    expect(s.tick(["Status"]).progress).toMatchObject({ stage: "verify", interrupted: true, delay: "controller-interrupted", completedMs: { prepare: 1234 } });
    events.push({ at: at + 6234, stage: "released" });
    await writeFile(logPath, events.map(event => JSON.stringify(event)).join("\n") + "\n");
    expect(s.tick(["Status"]).progress).toMatchObject({ stage: "released", elapsedMs: 6234, interrupted: false, completedMs: { verify: 5000 } });
    await writeFile(logPath, JSON.stringify({ at, stage: "ghp_not_for_the_log" }));
    expect(s.tick(["Status"]).progressInvalid).toBe(true);
    await writeFile(state, "{bad json");
    expect(s.tick(["Status"])).toMatchObject({ state: null, stateInvalid: true });
    expect(await readFile(state, "utf8")).toBe("{bad json");
    expect(await s.calls()).toHaveLength(1);
  }, shortScenario);

  it("uses the pinned dry run without writes, and retries a block only on explicit request", async () => {
    const s = await installed();
    expect(s.tick(["DryRun"])).toMatchObject({ code: 0, dryRun: true });
    expect(existsSync(s.log)).toBe(false);
    expect(existsSync(join(s.runtime, "local-state.json"))).toBe(false);
    const seal = join(s.runtime, "cache.dpapi");
    expect(existsSync(seal)).toBe(false);
    expect(s.tick(["Once", "RetryBlocked"], "refuse")).toMatchObject({ code: 1, exitCode: 1, decision: "blocked", reason: "model-http-402" });
    expect((await stat(seal)).size).toBeGreaterThan(32);
    await writeFile(seal, "untrusted");
    expect(s.tick(["Once"])).toMatchObject({ code: 1, decision: "local-cache-key-invalid" });
    const calls = await s.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ cwd: s.snapshot, args: ["--dry-run", "--state-dir", s.runtime], sha: accepted, key: false, model: false, url: false });
    expect(calls[1].args).toEqual(["--apply", "--state-dir", s.runtime, "--retry-blocked"]);
    const attempts = (await readFile(s.log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(attempts).toEqual([expect.objectContaining({ decision: "blocked", reason: "model-http-402", exitCode: 1 }),
      expect.objectContaining({ decision: "local-cache-key-invalid", exitCode: 1 })]);
  }, shortScenario);

  it("fails closed on a malformed last line or a hung CLI instead of reporting the earlier success", async () => {
    const s = await installed();
    expect(s.tick(["Once"], "bad")).toMatchObject({ code: 1, decision: "controller-output-invalid" });
    expect(s.tick([], "hang")).toMatchObject({ code: 1, decision: "controller-timeout" });
    expect(await s.calls()).toHaveLength(2);
    expect(await readFile(s.log, "utf8")).not.toContain("fixture-private-value");
  }, shortScenario);

  it("never reaches the CLI on pause, hosted credentials, altered tools, files or config", async () => {
    const s = await installed();
    await writeFile(join(s.runtime, "PAUSED"), "");
    expect(s.tick(["Once", "RetryBlocked"])).toMatchObject({ code: 0, decision: "paused" });
    expect(s.tick(["Status"]).paused).toBe(true);
    await rm(join(s.runtime, "PAUSED"));
    expect(s.tick([], "", { MAINTENANCE_PAUSED: "true" })).toMatchObject({ code: 0, decision: "paused" });
    expect(s.tick(["Status"], "", { MAINTENANCE_PAUSED: "true" }).paused).toBe(true);
    expect(s.tick([], "", { MAINTENANCE_PAUSED: "1" })).toMatchObject({ code: 1, decision: "maintenance-pause-invalid" });
    expect(s.tick([], "", { MAINTENANCE_GH_TOKEN: "injected" })).toMatchObject({ code: 1, decision: "maintenance-token-forbidden" });
    const source = join(s.snapshot, "src", "source.ts");
    const original = await readFile(source);
    await writeFile(source, "changed");
    expect(s.tick(["DryRun"])).toMatchObject({ code: 1, decision: "snapshot-invalid" });
    await writeFile(source, original);
    await writeFile(join(s.snapshot, ".env"), "BUN_OPTIONS=unexpected");
    expect(s.tick()).toMatchObject({ code: 1, decision: "snapshot-invalid" });
    await rm(join(s.snapshot, ".env"));
    await writeFile(s.scanner, "changed");
    expect(s.tick().code).toBe(1);
    await writeFile(s.scanner, "fixture");
    await writeFile(s.cli, "changed");
    expect(s.tick()).toMatchObject({code: 1, decision: "tool-invalid"});
    await writeFile(s.cli, "fixture");
    const config = JSON.parse(await readFile(s.config, "utf8"));
    config.tools.bun.path = join(s.source, "bun.exe");
    await writeFile(s.config, JSON.stringify(config));
    expect(s.tick()).toMatchObject({ code: 1, decision: "watch-config-invalid" });
    expect(await s.calls()).toEqual([]);
  }, longScenario);

  for (const scope of ["Global", "Local"]) it(`excludes ticks and switches on the ${scope} mutex without blocking a second root`, async () => {
    const held = await installed();
    const other = await workspace();
    const seed = scope === "Global" ? held.runtime.toUpperCase() : held.runtime;
    const mutex = `${scope}\\omp-settings-ru-maintenance-` + createHash("sha256").update(seed).digest("hex").slice(0, 16);
    const child = Bun.spawn([powershell, "-NoProfile", "-NonInteractive", "-Command",
      `$m=[Threading.Mutex]::new($false,'${mutex}'); if (-not $m.WaitOne(0)) {exit 2}; [Console]::WriteLine('ready'); [void][Console]::ReadLine(); $m.ReleaseMutex()`],
      { env: { SystemRoot: system, WINDIR: system, TEMP: held.root, TMP: held.root }, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: shortScenario });
    try {
      const first = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(first.value).trim()).toBe("ready");
      expect(held.tick()).toMatchObject({ code: 0, decision: "busy" });
      expect(held.install(["Uninstall"])).toMatchObject({ code: 1, decision: "watch-busy" });
      expect(existsSync(held.task)).toBe(true);
      expect(other.tick(["DryRun"])).toMatchObject({ code: 0, decision: "no-work" });
      expect(await held.calls()).toEqual([]);
    } finally {
      child.stdin.end();
      expect(await child.exited).toBe(0);
    }
  }, shortScenario);
});

describe("Orca maintenance watcher", () => {
  it("plans without writes, applies only the pinned generation and preserves data on removal", async () => {
    const s = await workspace();
    expect(s.install(["Orca", "WhatIf"])).toMatchObject({ code: 0, decision: "orca-install-plan" });
    for (const file of [s.runtime, s.task, s.pin]) expect(existsSync(file)).toBe(false);
    const first = s.install(["Orca"]);
    expect(first).toMatchObject({ code: 0, decision: "orca-installed", acceptedSha: accepted });
    expect(first.installationId).toMatch(/^[a-f0-9]{32}$/);
    expect(existsSync(s.task)).toBe(false);
    expect(s.tick(["Orca", "Once"]).code).toBe(1);
    const current = s.install(["Orca"]);
    expect(current).toMatchObject({ code: 0, decision: "orca-installed", acceptedSha: accepted });
    expect(current.installationId).toMatch(/^[a-f0-9]{32}$/);
    expect(current.installationId).not.toBe(first.installationId);
    expect(current.watcherPath).not.toBe(first.watcherPath);
    expect(s.tick(["Orca", "Once"], "", { WATCHER: first.watcherPath }).code).toBe(1);
    expect(await s.calls()).toEqual([]);
    const config = await readFile(current.configPath);
    const id = createHash("sha256").update(config).digest("hex");
    const snapshot = join(s.runtime, "trusted", id, "snapshot");
    expect(current.watcherPath).toBe(join(snapshot, "scripts", "maintenance-watch.ps1"));
    expect(existsSync(s.pin)).toBe(true);
    expect(config.toString()).not.toMatch(/fixture-private-value|fixture-model|model\.invalid|injected/);
    await writeFile(join(s.source, "scripts", "maintenance-local.ts"), "throw new Error('worktree executed');");
    const pinned = { WATCHER: current.watcherPath };
    expect(s.tick(["Orca", "Once"], "", pinned)).toMatchObject({ code: 0, decision: "no-work", dryRun: false });
    expect(await s.calls()).toEqual([expect.objectContaining({ cwd: snapshot, args: ["--apply", "--state-dir", s.runtime],
      sha: accepted, scanner: s.scanner, key: true, model: true, url: true, token: false })]);
    expect(await readFile(s.log, "utf8")).not.toMatch(/fixture-private-value|ghp_not_for_the_log|arbitrary/);
    const state = join(s.runtime, "local-state.json");
    const saved = await readFile(state, "utf8");
    expect(s.install(["Orca", "Uninstall"])).toMatchObject({ code: 0, decision: "orca-uninstalled" });
    expect(s.install(["Orca", "Uninstall"])).toMatchObject({ code: 0, decision: "not-installed" });
    expect(existsSync(s.pin)).toBe(false);
    expect(existsSync(s.task)).toBe(false);
    expect(s.tick(["Orca", "Once"], "", pinned).code).toBe(1);
    expect(await s.calls()).toHaveLength(1);
    expect(await readFile(state, "utf8")).toBe(saved);
    for (const file of [current.configPath, current.watcherPath, s.log]) expect(existsSync(file)).toBe(true);
  }, longScenario);

  it("rejects competing Windows registrations in either direction, including Ready and foreign tasks", async () => {
    const s = await installed();
    const ready = await readFile(s.task, "utf8");
    const task = JSON.parse(ready);
    expect(task.State).toBe("Ready");
    const conflict = { code: 1, decision: "scheduler-conflict" };
    expect(s.install(["Orca"])).toMatchObject(conflict);
    expect(await readFile(s.task, "utf8")).toBe(ready);
    expect(existsSync(s.pin)).toBe(false);
    expect(s.install(["Uninstall"]).decision).toBe("uninstalled");
    const current = s.install(["Orca"]);
    expect(current.decision).toBe("orca-installed");
    const pin = await readFile(s.pin);
    expect(s.install()).toMatchObject(conflict);
    expect(existsSync(s.task)).toBe(false);
    task.Actions[0].Execute = join(system, "System32", "cmd.exe");
    for (const contents of [ready, JSON.stringify(task)]) {
      await writeFile(s.task, contents);
      expect(s.tick(["Orca", "Once"], "", { WATCHER: current.watcherPath })).toMatchObject(conflict);
      expect(s.install(["Orca"])).toMatchObject(conflict);
      expect(await readFile(s.task, "utf8")).toBe(contents);
      expect(await readFile(s.pin)).toEqual(pin);
    }
    expect(await s.calls()).toEqual([]);
  }, longScenario);

  it("bootstraps both Orca commands only after verifying the pinned watcher", async () => {
    const s = await workspace();
    const planned = s.tick(["Orca", "Commands"]);
    expect(planned.code).toBe(0);
    expect(planned.installationId).toMatch(/^[a-f0-9]{32}$/);
    for (const file of [s.runtime, s.task, s.pin]) expect(existsSync(file)).toBe(false);
    const run = { ORCA_BODY: Buffer.from(planned.run, "utf16le").toString("base64") };
    const requested = { ORCA_INSTALL_ID: planned.installationId };
    const current = s.install(["Orca"], "", requested);
    expect(current).toMatchObject({ code: 0, decision: "orca-installed", installationId: planned.installationId });
    const pin = await readFile(s.pin);
    const before = await readdir(s.runtime);
    const commands = s.tick(["Orca", "Commands"]);
    expect(commands.code).toBe(0);
    expect(commands.installationId).toBe(current.installationId);
    expect(commands.precheck).toMatch(/powershell\.exe"?\s+.*-EncodedCommand\s+[A-Za-z0-9+/]+=*$/i);
    expect(await s.calls()).toEqual([]);
    expect(await readdir(s.runtime)).toEqual(before);
    expect(await readFile(s.pin)).toEqual(pin);
    expect(existsSync(s.task)).toBe(false);
    const precheck = { ORCA_BODY: commands.precheck.split(/\s+/).at(-1) };
    expect(s.tick([], "resume", precheck)).toMatchObject({ code: 0, decision: "resume", dryRun: true });
    expect(s.tick([], "", run)).toMatchObject({ code: 0, decision: "no-work", dryRun: false });
    const snapshot = dirname(dirname(current.watcherPath));
    const calls = await s.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ cwd: snapshot, args: ["--dry-run", "--state-dir", s.runtime],
      hasKey: false, model: false, url: false, token: false });
    expect(calls[1]).toMatchObject({ cwd: snapshot, args: ["--apply", "--state-dir", s.runtime], key: true, token: false });
    expect(s.install(["Orca"], "", requested)).toMatchObject({ code: 1, decision: "orca-id-reused" });
    expect(await readFile(s.pin)).toEqual(pin);
    const replacement = s.install(["Orca"]);
    expect(replacement).toMatchObject({ code: 0, decision: "orca-installed" });
    const next = s.tick(["Orca", "Commands"]);
    expect(next.code).toBe(0);
    expect(replacement.installationId).toBeString();
    expect(next.installationId).toBe(replacement.installationId);
    expect(next.installationId).not.toBe(commands.installationId);
    await writeFile(s.pin, pin);
    const nextRun = { ORCA_BODY: Buffer.from(next.run, "utf16le").toString("base64") };
    expect(s.tick([], "", nextRun)).toMatchObject({ decision: "orca-generation-mismatch", code: 1 });
    expect(await s.calls()).toHaveLength(2);
    await writeFile(current.watcherPath, "[IO.File]::WriteAllText((Join-Path $env:FIXTURE 'unexpected-load'), 'loaded')\r\n");
    const failed = { decision: "orca-bootstrap-failed", exitCode: 1 };
    expect(s.tick([], "resume", precheck, "WARN: orca-precheck-failed")).toMatchObject({ ...failed, code: 0 });
    expect(s.tick([], "", run)).toMatchObject({ ...failed, code: 1 });
    expect(existsSync(join(s.root, "unexpected-load"))).toBe(false);
    expect(await s.calls()).toHaveLength(2);
  }, longScenario);

  it("locks the controller, imported source and configuration until the Orca child exits", async () => {
    const s = await workspace();
    const current = s.install(["Orca"]);
    expect(current).toMatchObject({ code: 0, decision: "orca-installed" });
    const snapshot = dirname(dirname(current.watcherPath));
    const files = [join(snapshot, "scripts", "maintenance-local.ts"), join(snapshot, "src", "source.ts"), current.configPath];
    const original = await Promise.all(files.map(file => readFile(file)));
    expect(s.tick(["Orca", "Once"], "replace", { WATCHER: current.watcherPath })).toMatchObject({
      code: 0, decision: "no-work", dryRun: false,
    });
    expect(await s.calls()).toEqual([expect.objectContaining({ cwd: snapshot, args: ["--apply", "--state-dir", s.runtime] })]);
    const denied = expect.stringMatching(/^(EPERM|EBUSY|EACCES)$/);
    expect(JSON.parse(await readFile(join(s.root, "replace-attempts.json"), "utf8"))).toEqual({
      "scripts/maintenance-local.ts": denied, "src/source.ts": denied, "../config.json": denied,
    });
    for (const [index, file] of files.entries()) {
      expect(await readFile(file)).toEqual(original[index]!);
      await writeFile(file, "unlocked");
      expect(await readFile(file, "utf8")).toBe("unlocked");
    }
  }, shortScenario);

  it("refuses a tampered pin, snapshot or configuration before applying", async () => {
    const s = await workspace();
    const current = s.install(["Orca"]);
    expect(current.decision).toBe("orca-installed");
    const pinned = { WATCHER: current.watcherPath };
    const pin = await readFile(s.pin);
    const offset = Math.floor(pin.length / 2);
    const changed = Buffer.from(pin);
    changed.writeUInt8(pin.readUInt8(offset) ^ 1, offset);
    await writeFile(s.pin, changed);
    expect(s.tick(["Orca", "Once"], "", pinned).code).toBe(1);
    await writeFile(s.pin, pin);
    const source = join(dirname(dirname(current.watcherPath)), "src", "source.ts");
    const original = await readFile(source);
    await writeFile(source, "changed");
    expect(s.tick(["Orca", "Once"], "", pinned).code).toBe(1);
    await writeFile(source, original);
    const config = JSON.parse(await readFile(current.configPath, "utf8"));
    config.tools.bun.path = join(s.source, "bun.exe");
    await writeFile(current.configPath, JSON.stringify(config));
    expect(s.tick(["Orca", "Once"], "", pinned).code).toBe(1);
    expect(await s.calls()).toEqual([]);
  }, shortScenario);

  it("prechecks without credentials or writes, skipping only idle outcomes and surfacing errors safely", async () => {
    const s = await workspace();
    const current = s.install(["Orca"]);
    expect(current.decision).toBe("orca-installed");
    const pinned = { WATCHER: current.watcherPath };
    const before = await readdir(s.runtime);
    const pin = await readFile(s.pin);
    for (const flag of ["Once", "RetryBlocked"]) {
      expect(s.tick(["Orca", "Precheck", flag], "", pinned).code).toBe(1);
    }
    expect(await s.calls()).toEqual([]);
    const warning = "WARN: orca-precheck-failed";
    const cases = [
      ["no-work", "no-work", 1, 0, ""], ["paused", "paused", 1, 0, ""],
      ["busy", "busy", 1, 0, ""], ["cooldown", "cooldown", 1, 0, ""],
      ["resume", "resume", 0, 0, ""], ["prepare", "prepare", 0, 0, ""],
      ["recover", "recover", 0, 0, ""], ["blocked", "blocked", 0, 1, warning],
      ["refuse", "blocked", 0, 1, warning], ["failed-no-work", "no-work", 0, 7, warning],
      ["bad", "controller-output-invalid", 0, 1, warning],
    ] as const;
    for (const [mode, decision, code, exitCode, stderr] of cases) {
      expect(s.tick(["Orca", "Precheck"], mode, pinned, stderr)).toMatchObject({ code, decision, exitCode, dryRun: true });
    }
    const calls = await s.calls();
    expect(calls).toHaveLength(cases.length);
    for (const call of calls) {
      expect(call).toMatchObject({ cwd: dirname(dirname(current.watcherPath)), args: ["--dry-run", "--state-dir", s.runtime],
        sha: accepted, hasKey: false, model: false, url: false, token: false });
      expect(call.dotenv).toBeUndefined();
    }
    expect(await readdir(s.runtime)).toEqual(before);
    expect(await readFile(s.pin)).toEqual(pin);
    for (const file of [s.task, s.log, join(s.runtime, "local-state.json")]) expect(existsSync(file)).toBe(false);
  }, longScenario);
});

describe("local task installation", () => {
  it("plans without writing and refuses unauthenticated, dirty, drifting or substituted sources", async () => {
    const s = await workspace();
    expect(s.install(["WhatIf"])).toMatchObject({ code: 0, decision: "install-plan", ownership: "absent", acceptedSha: accepted });
    for (const mode of ["no-auth", "empty", "file", "inactive", "unknown", "other-login", "invalid", "ambiguous"]) {
      expect(s.install(["WhatIf"], mode)).toMatchObject({ code: 1, decision: "gh-auth-failed" });
    }
    for (const mode of ["branch", "dirty", "remote-moved"]) expect(s.install(["WhatIf"], mode).code).toBe(1);
    const fake = join(s.source, "gitleaks.exe");
    await writeFile(fake, "worktree tool");
    expect(s.install(["WhatIf"], "", { SCANNER: fake }).code).toBe(1);
    await rm(join(s.tools, "node.exe"));
    expect(s.install(["WhatIf"])).toMatchObject({ code: 1, decision: "tool-invalid" });
    await writeFile(s.watcher, "throw 'not accepted'");
    expect(s.install(["WhatIf"])).toMatchObject({ code: 1, decision: "main-not-accepted" });
    expect(existsSync(s.task)).toBe(false);
    expect(existsSync(s.runtime)).toBe(false);
  }, longScenario);

  it("pins the limited task's first executable byte and switches generations only on reinstall", async () => {
    const s = await installed();
    const task = JSON.parse(await readFile(s.task, "utf8"));
    expect(task).toMatchObject({ TaskPath: "\\", TaskName: taskName, Principal: { LogonType: "Interactive", RunLevel: "Limited" },
      Trigger: { minutes: 10 }, Settings: { instances: "IgnoreNew", hours: 3, start: true, wake: false } });
    expect(task.Actions).toHaveLength(1);
    expect(task.Actions[0].Execute.toLowerCase()).toBe(powershell.toLowerCase());
    expect(task.Actions[0].Arguments).not.toMatch(/RetryBlocked|ExecutionPolicy|fixture-private-value/i);
    const bytes = await readFile(s.config);
    const hash = createHash("sha256").update(bytes).digest("hex");
    expect(s.snapshot).toBe(join(s.runtime, "trusted", hash, "snapshot"));
    expect(bytes.toString()).not.toMatch(/fixture-private-value|fixture-model|model\.invalid/);
    expect(JSON.parse(bytes.toString()).acceptedSha).toBe(accepted);
    expect(existsSync(join(s.snapshot, ".env"))).toBe(false);
    await writeFile(s.script, "throw 'tampered'");
    expect(s.tick([], "scheduled")).toMatchObject({ code: 1, decision: "watcher-integrity-failed" });
    expect(s.tick(["DryRun"]).code).toBe(1);
    expect(await s.calls()).toEqual([]);
    expect(await readdir(join(s.runtime, "trusted"))).toEqual([hash]);
    const replacement = s.install();
    expect(replacement).toMatchObject({ code: 0, decision: "installed" });
    expect(replacement.configPath).not.toBe(s.config);
    expect(await readFile(s.script, "utf8")).toBe("throw 'tampered'");
  }, shortScenario);

  it("will not replace or remove foreign actions, arguments, principals or privilege levels", async () => {
    const s = await installed();
    const task = JSON.parse(await readFile(s.task, "utf8"));
    const action = task.Actions[0];
    const user = task.Principal.UserId.split("\\").at(-1);
    for (const change of [
      { Actions: [{ ...action, Execute: join(system, "System32", "cmd.exe") }] },
      { Actions: [{ ...action, Arguments: `${action.Arguments} -RetryBlocked` }] },
      { Actions: [action, action] },
      { Principal: { ...task.Principal, UserId: `OTHER\\${user}` } },
      { Principal: { ...task.Principal, RunLevel: "Highest" } },
      { Principal: { ...task.Principal, LogonType: "ServiceAccount" } },
    ]) {
      const foreign = JSON.stringify({ ...task, ...change });
      await writeFile(s.task, foreign);
      expect(s.install(["Uninstall"])).toMatchObject({ code: 1, decision: "scheduled-task-ownership-conflict" });
      expect(await readFile(s.task, "utf8")).toBe(foreign);
    }
    expect(s.install()).toMatchObject({ code: 1, decision: "scheduled-task-ownership-conflict" });
    expect(await readdir(join(s.runtime, "trusted"))).toHaveLength(1);
  }, longScenario);

  it("recognizes the exact windowless legacy action, not an arbitrary wrapper with the same leaf name", async () => {
    const s = await installed();
    const task = JSON.parse(await readFile(s.task, "utf8"));
    const local = dirname(dirname(s.runtime));
    const runner = join(local, "OrcaTaskRunner", "run.pyw");
    task.Description = "";
    const action = task.Actions[0];
    action.Execute = join(local, "Programs", "Python", "Python312", "pythonw.exe");
    const args = `-I -S "${runner}" "${powershell.toLowerCase()}" -NoProfile -NonInteractive -File "${join(s.runtime, "watch.ps1")}" -Once`;
    for (const invalid of [args.replace(runner, join(local, "other", "run.pyw")), args.replace("-I", "-i"), args + " -Extra"]) {
      action.Arguments = invalid;
      await writeFile(s.task, JSON.stringify(task));
      expect(s.install(["Uninstall"])).toMatchObject({code: 1, decision: "scheduled-task-ownership-conflict"});
    }
    action.Arguments = args;
    await writeFile(s.task, JSON.stringify(task));
    expect(s.install()).toMatchObject({ code: 0, decision: "installed", ownership: "legacy" });
    expect(s.tick([], "scheduled")).toMatchObject({ code: 0, decision: "no-work" });
  }, shortScenario);

  it("switches an owned legacy task only through installation and uninstalls only that root task", async () => {
    const s = await installed();
    const task = JSON.parse(await readFile(s.task, "utf8"));
    task.Description = "";
    task.Actions[0].Arguments = `-NoProfile -NonInteractive -File "${join(s.runtime, "watch.ps1")}" -Once`;
    await writeFile(s.task, JSON.stringify(task));
    expect(s.tick().code).toBe(1);
    expect(s.install()).toMatchObject({ code: 0, decision: "installed", ownership: "legacy" });
    expect(s.tick(["Once"]).code).toBe(0);
    expect(s.tick(["Once"], "", { WATCHER: s.script })).toMatchObject({ code: 1, decision: "watch-not-installed" });
    await writeFile(s.watcher, "throw 'must not load a worktree script on removal'");
    expect(s.install(["Uninstall", "WhatIf"]).decision).toBe("uninstall-plan");
    expect(existsSync(s.task)).toBe(true);
    expect(s.install(["Uninstall"]).decision).toBe("uninstalled");
    expect(s.install(["Uninstall"]).decision).toBe("not-installed");
    expect(existsSync(s.task)).toBe(false);
    for (const file of [s.config, s.script, s.log, join(s.runtime, "local-state.json")]) expect(existsSync(file)).toBe(true);
  }, longScenario);
});
