import { expect, test } from "bun:test";
import { link, lstat, mkdir, readFile, readdir, readlink, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withOwnedTemp } from "../scripts/owned-temp";

const manifest = { name: "example", version: "1.0.0", packageManager: `bun@${Bun.version}`, devDependencies: { kit: "1.0.0" } };
const row = ["kit@1.0.0", "", {}, `sha512-${Buffer.alloc(64, 1).toString("base64")}`];
const lock = JSON.stringify({ lockfileVersion: 1, configVersion: 1, workspaces: { "": { name: manifest.name, devDependencies: manifest.devDependencies } }, packages: { kit: row } });
const moduleUrl = Bun.pathToFileURL(join(import.meta.dir, "../scripts/maintenance/dependency-cache.ts")).href;
const measurement = Bun.pathToFileURL(join(import.meta.dir, "../scripts/maintenance/measurement-environment.ts")).href;

// macOS's platform temp path can start with the /var symlink. Canonicalize only the directory
// we just created, never a test-controlled child such as the deliberately linked cache below.
function withCacheRoot(run: (root: string) => Promise<void>) {
  return withOwnedTemp("deps-", async root => run(await realpath(root)));
}

async function checkout(root: string, name: string, lockText = lock, packageText = JSON.stringify(manifest)) {
  const dir = join(root, name);
  await mkdir(dir);
  await writeFile(join(dir, "package.json"), packageText);
  await writeFile(join(dir, "bun.lock"), lockText);
  return dir;
}

// The seal is read before module evaluation. Do not edit the test runner's environment or
// reuse an imported key: a cache hit must work in the next trusted process, not just this one.
function workerEnvironment(root: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, TMPDIR: root, TEMP: root, TMP: root,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}

function run(root: string, code: string, cache?: string, secret = "a".repeat(64)) {
  const env = workerEnvironment(root);
  env.OMP_LOCAL_CACHE_SECRET = secret;
  if (cache) env.OMP_LOCAL_CACHE_DIR = cache;
  const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", code], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  if (!child.success) throw new Error(child.stderr.toString() || "cache worker failed");
  return JSON.parse(child.stdout.toString());
}

const installGuard = Bun.pathToFileURL(join(import.meta.dir, "../scripts/maintenance/install-lock.ts")).href;
const guardFile = "omp-measurement-install.sqlite";

async function cacheFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter(name => name !== guardFile);
}

test("workers with different TEMP share one install lock, including cold installs, until the owner is killed", () => withCacheRoot(async root => {
  const fixture = Bun.pathToFileURL(join(import.meta.dir, "bun-install-lock.ts")).href;
  const cache = join(root, "shared"), first = join(root, "first"), second = join(root, "second");
  for (const dir of [cache, first, second]) await mkdir(dir);
  const cold = await checkout(second, "cold");
  const legacy = join(first, "omp-measurement-install.lock");
  await writeFile(legacy, "foreign pid file");
  const contender = `
    import { serializedInstall } from ${JSON.stringify(installGuard)};
    let entered = false;
    const result = await serializedInstall(() => { entered = true; return "installed"; }, Date.now() + 200);
    console.log(JSON.stringify({ entered, value: result?.value ?? "busy" }));
  `;
  const owner = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "-e", `
    import { withInstallLock } from ${JSON.stringify(fixture)};
    await withInstallLock(async () => { console.log("held"); await Bun.stdin.text(); });
  `], { cwd: first, env: { ...workerEnvironment(first), OMP_LOCAL_CACHE_DIR: cache },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 8000, killSignal: "SIGKILL" });
  try {
    const { value, done } = await owner.stdout.getReader().read();
    if (done) throw new Error(await new Response(owner.stderr).text());
    expect(new TextDecoder().decode(value)).toContain("held");
    expect(run(second, contender, cache)).toEqual({ entered: false, value: "busy" });
    expect(() => install(second, cold, "fresh", cache)).toThrow("tools-install-busy");
    expect(() => install(second, cold, "restore-cold", cache)).toThrow("tools-install-busy");
    expect(await readdir(cold)).not.toContain("node_modules");
    expect(owner.exitCode).toBeNull();
  } finally {
    if (owner.exitCode === null && !owner.signalCode) owner.kill("SIGKILL");
    await owner.exited;
  }
  expect(run(second, contender, cache)).toEqual({ entered: true, value: "installed" });
  expect(install(second, cold, "fresh", cache)).toMatch(/^[a-f0-9]{64}$/);
  expect(await readdir(first)).not.toContain(guardFile);
  expect(await readdir(second)).not.toContain(guardFile);
  expect(await readFile(legacy, "utf8")).toBe("foreign pid file");
}), 12_000);

test("the install guard refuses a foreign database, hardlink or journal without overwriting it", () => withCacheRoot(async root => {
  const lock = join(root, guardFile);
  const probe = `
    import { serializedInstall } from ${JSON.stringify(installGuard)};
    let entered = false;
    try { await serializedInstall(() => { entered = true; }, Date.now() + 200); }
    catch (error) { if (error.message !== "measurement-install-lock-invalid") throw error; }
    console.log(JSON.stringify({ entered }));
  `;
  await writeFile(lock, "foreign", { mode: 0o600 });
  expect(run(root, probe)).toEqual({ entered: false });
  expect(await readFile(lock, "utf8")).toBe("foreign");
  await unlink(lock);
  const other = join(root, "outside");
  await writeFile(other, "", { mode: 0o600 });
  await link(other, lock);
  expect(run(root, probe)).toEqual({ entered: false });
  expect((await lstat(other)).nlink).toBe(2);
  await unlink(lock);
  await writeFile(`${lock}-journal`, "foreign");
  expect(run(root, probe)).toEqual({ entered: false });
  expect(await readFile(`${lock}-journal`, "utf8")).toBe("foreign");
}));

type Install = "fresh" | "must-hit" | "restore-cold" | "restore-hit" | "batch" | "failed" | "mutate-lock" | "hardlink" | "junction";
function install(root: string, dir: string, action: Install, cache: string | undefined = join(root, "cache"), secret?: string): string | null {
  return run(root, `
    import { installFrozen } from ${JSON.stringify(moduleUrl)};
    import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const dir = ${JSON.stringify(dir)}, action = ${JSON.stringify(action)};
    const mustHit = action === "must-hit" || action === "restore-hit";
    let called = false;
    const digest = await installFrozen(dir, async () => {
      if (mustHit) throw new Error("unexpected cold install");
      called = true;
      const target = join(dir, "node_modules/kit");
      mkdirSync(join(dir, "node_modules"));
      mkdirSync(target);
      mkdirSync(join(dir, "node_modules/.bin"));
      if (process.platform === "win32") writeFileSync(join(dir, "node_modules/.bin/kit.bunx"), new Uint8Array([3, 0, 1]));
      else symlinkSync("../kit/cli.js", join(dir, "node_modules/.bin/kit"));
      writeFileSync(join(target, "package.json"), JSON.stringify({ name: "kit", version: "1.0.0" }));
      writeFileSync(join(target, "cli.js"), "#!/usr/bin/env bun\\n", { mode: 0o755 });
      mkdirSync(join(target, "empty"));
      writeFileSync(join(target, "binary.node"), new Uint8Array([0, 3, 255, 0]));
      if (action === "failed") throw new Error("frozen install failed");
      if (action === "mutate-lock") writeFileSync(join(dir, "bun.lock"), "changed");
      if (action === "batch" || action === "hardlink") {
        for (let i = 39; i >= 0; i--) writeFileSync(join(target, "part-" + i), Buffer.alloc(i * 1031, i));
        writeFileSync(join(target, "part-20-large"), Buffer.alloc(1048591, 237));
        writeFileSync(join(target, "z-last"), "last authenticated file");
      }
      if (action === "hardlink") linkSync(join(dir, "package.json"), join(target, "zz-invalid"));
      if (action === "junction") symlinkSync(join(process.cwd(), "outside"), join(target, "alias"), "junction");
    }, action.startsWith("restore-") ? "restore-only" : undefined);
    if (!mustHit && !called) throw new Error("unexpected cache hit");
    console.log(JSON.stringify(digest ?? null));
  `, cache, secret);
}

test("restore-only installs on a miss without publishing and still consumes a verified warm pack", () => withCacheRoot(async root => {
  const cache = join(root, "cache");
  await mkdir(cache);
  const first = await checkout(root, "cold");
  expect(install(root, first, "restore-cold")).toBeNull();
  expect(await readFile(join(first, "node_modules/kit/cli.js"), "utf8")).toBe("#!/usr/bin/env bun\n");
  expect(await cacheFiles(cache)).toEqual([]);
  const digest = install(root, await checkout(root, "verify"), "fresh");
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  const warm = await checkout(root, "release");
  expect(install(root, warm, "restore-hit")).toBe(digest);
  expect(await readFile(join(warm, "node_modules/kit/binary.node"))).toEqual(Buffer.from([0, 3, 255, 0]));
}));

test("multiple batches preserve sibling order and reject a corrupt final file without publishing a partial restore", () => withCacheRoot(async root => {
  const cache = join(root, "cache");
  await mkdir(cache);
  const digest = install(root, await checkout(root, "source"), "batch");
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  const restored = await checkout(root, "restored");
  expect(install(root, restored, "restore-hit")).toBe(digest);
  const target = join(restored, "node_modules/kit");
  for (let i = 0; i < 40; i++) {
    expect((await readFile(join(target, `part-${i}`))).equals(Buffer.alloc(i * 1031, i))).toBe(true);
  }
  expect((await readFile(join(target, "part-20-large"))).equals(Buffer.alloc(1048591, 237))).toBe(true);
  const file = join(cache, (await cacheFiles(cache))[0]!);
  const altered = await readFile(file);
  const last = altered.indexOf("last authenticated file");
  expect(last).toBeGreaterThan(1048591);
  altered[last] = 0;
  await writeFile(file, altered);
  const retry = await checkout(root, "retry");
  expect(install(root, retry, "restore-cold")).toBeNull();
  expect((await readdir(retry)).sort()).toEqual(["bun.lock", "node_modules", "package.json"]);
  expect(await readdir(join(retry, "node_modules/kit"))).not.toContain("z-last");
  expect((await readFile(file)).equals(altered)).toBe(true);
  expect(install(root, await checkout(root, "rebuilt"), "batch")).toBe(digest);
}));

test("a sealed frozen install survives another worker, without sharing writable files or losing modes, bytes or empty directories", () => withCacheRoot(async root => {
  await mkdir(join(root, "cache"));
  const first = await checkout(root, "first");
  const digest = install(root, first, "fresh");
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  const file = (dir: string) => join(dir, "node_modules/kit/cli.js");
  await writeFile(file(first), "changed by candidate");
  const second = await checkout(root, "second");
  expect(install(root, second, "must-hit")).toBe(digest);
  expect(await readFile(file(second), "utf8")).toBe("#!/usr/bin/env bun\n");
  expect((await lstat(file(second))).nlink).toBe(1);
  expect((await lstat(file(second))).mode).toBe((await lstat(file(first))).mode);
  expect(await readdir(join(second, "node_modules/kit/empty"))).toEqual([]);
  if (process.platform === "win32") expect(await readFile(join(second, "node_modules/.bin/kit.bunx"))).toEqual(Buffer.from([3, 0, 1]));
  else expect(await readlink(join(second, "node_modules/.bin/kit"))).toBe("../kit/cli.js");
  expect(await readFile(join(second, "node_modules/kit/binary.node"))).toEqual(Buffer.from([0, 3, 255, 0]));
  await writeFile(file(second), "changed by tests");
  const third = await checkout(root, "third");
  expect(install(root, third, "must-hit")).toBe(digest);
  expect(await readFile(file(third), "utf8")).toBe("#!/usr/bin/env bun\n");
}));

test("the exact lock and manifest are part of the proof, not just package versions or a cache filename", () => withCacheRoot(async root => {
  const cache = join(root, "cache");
  await mkdir(cache);
  const first = install(root, await checkout(root, "first"), "fresh");
  const [original] = await cacheFiles(cache);
  const other = install(root, await checkout(root, "other", `${lock}\n`), "fresh");
  expect(other).toMatch(/^[a-f0-9]{64}$/);
  expect(other).not.toBe(first);
  // Substitute a genuine record with the wrong identity. The callback error must reach the caller.
  const changed = (await cacheFiles(cache)).find(name => name !== original)!;
  await writeFile(join(cache, changed), await readFile(join(cache, original!)));
  const replay = await checkout(root, "replay", `${lock}\n`);
  expect(() => install(root, replay, "failed")).toThrow("frozen install failed");
  const manifestOnly = install(root, await checkout(root, "new-manifest", lock, `${JSON.stringify(manifest)}\n`), "fresh");
  expect(manifestOnly).toMatch(/^[a-f0-9]{64}$/);
  expect(manifestOnly).not.toBe(first);
  const wrongKey = await checkout(root, "rotated", lock, `${JSON.stringify(manifest)}\n`);
  expect(() => install(root, wrongKey, "failed", cache, "b".repeat(64))).toThrow("frozen install failed");
}));

test("payload edits, truncation and extra bytes fail closed and leave no partial modules for the real installer", () => withCacheRoot(async root => {
  const cache = join(root, "cache");
  await mkdir(cache);
  const digest = install(root, await checkout(root, "original"), "fresh");
  const file = join(cache, (await cacheFiles(cache))[0]!);
  const good = await readFile(file);
  const altered = Buffer.from(good);
  const index = altered.indexOf("#!/usr/bin/env bun");
  expect(index).toBeGreaterThanOrEqual(0);
  altered[index] = 0;
  for (const [i, bytes] of [altered, good.subarray(0, -1), Buffer.concat([good, Buffer.from("extra")])].entries()) {
    await writeFile(file, bytes);
    const dir = await checkout(root, `retry-${i}`);
    expect(install(root, dir, "fresh")).toBe(digest);
    expect((await readdir(dir)).sort()).toEqual(["bun.lock", "node_modules", "package.json"]);
    expect(await readFile(join(dir, "node_modules/kit/cli.js"), "utf8")).toBe("#!/usr/bin/env bun\n");
    expect(install(root, await checkout(root, `repaired-${i}`), "must-hit")).toBe(digest);
  }
}));

test("no authority, failed or dirty installs and a malformed transitive lock row never seed another worker", () => withCacheRoot(async root => {
  const cache = join(root, "cache");
  await mkdir(cache);
  const failed = await checkout(root, "failed");
  expect(() => install(root, failed, "failed")).toThrow("frozen install failed");
  expect(install(root, await checkout(root, "no-key"), "fresh", cache, "")).toBeNull();
  expect(install(root, await checkout(root, "no-cache"), "fresh", "")).toBeNull();
  expect(install(root, await checkout(root, "changed"), "mutate-lock")).toBeNull();
  const broken = JSON.stringify({ ...JSON.parse(lock), packages: { kit: row, nested: ["nested@2.0.0", "", {}, null] } });
  expect(install(root, await checkout(root, "bad", broken), "fresh")).toBeNull();
  expect(await cacheFiles(cache)).toEqual([]);
}));

test("an independent tool install may seed a matching checkout but never restores dependencies into the tool root", () => withCacheRoot(async root => {
  const cache = join(root, "cache");
  await mkdir(cache);
  const tools = await checkout(root, "tools"), target = await checkout(root, "consumer");
  const second = await checkout(root, "other-tools"), changed = await checkout(root, "other-lock", `${lock}\n`);
  const result = run(root, `
    import { measurementSeed } from ${JSON.stringify(moduleUrl)};
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const [tools, target, second, changed] = ${JSON.stringify([tools, target, second, changed])};
    const deadline = Date.now() + 5000;
    const different = measurementSeed(tools, changed, deadline);
    const publish = measurementSeed(tools, target, deadline);
    mkdirSync(join(tools, "node_modules/kit"), { recursive: true });
    writeFileSync(join(tools, "node_modules/kit/package.json"), '{"name":"kit","version":"1.0.0"}');
    writeFileSync(join(tools, "node_modules/kit/cli.js"), "independent");
    await publish();
    measurementSeed(second, target, deadline);
    console.log(JSON.stringify({ different: !!different }));
  `, cache);
  expect(result.different).toBe(false);
  expect(await readdir(second)).not.toContain("node_modules");
  await writeFile(join(tools, "node_modules/kit/cli.js"), "modified after publication");
  expect(install(root, target, "must-hit")).toMatch(/^[a-f0-9]{64}$/);
  expect(await readFile(join(target, "node_modules/kit/cli.js"), "utf8")).toBe("independent");
}));

test("a large tool installation cannot consume the measurement budget publishing a second pack", () => withCacheRoot(async root => {
  const cache = join(root, "cache");
  await mkdir(cache);
  const tools = await checkout(root, "tools"), target = await checkout(root, "consumer");
  const result = run(root, `
    import { measurementSeed } from ${JSON.stringify(moduleUrl)};
    import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const tools = ${JSON.stringify(tools)};
    const publish = measurementSeed(tools, ${JSON.stringify(target)}, Date.now() + 5000);
    const dir = join(tools, "node_modules/kit");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"name":"kit","version":"1.0.0"}');
    writeFileSync(join(dir, "large.node"), "");
    truncateSync(join(dir, "large.node"), 64 * 1024 * 1024);
    await publish();
    console.log(JSON.stringify({ complete: true }));
  `, cache);
  expect(result.complete).toBe(true);
  expect(await cacheFiles(cache)).toEqual([]);
  expect(await readdir(target)).not.toContain("node_modules");
}));

test("the measured host receives no trusted-worker environment or cache location", () => withCacheRoot(async root => {
  const tools = await checkout(root, "tools");
  const alias = "omp-host-100";
  await mkdir(join(tools, "node_modules", alias), { recursive: true });
  await writeFile(join(tools, "node_modules", alias, "package.json"), '{"version":"1.0.0"}');
  await mkdir(join(tools, "scripts"));
  await writeFile(join(tools, "scripts/matrix-registry-worker.ts"), `
    const inherited = Object.keys(process.env).filter(name => /^OMP_LOCAL_/i.test(name));
    await Bun.write(process.argv.at(-1), JSON.stringify({ inherited }));
  `);
  const options = { root: tools, alias, version: "1.0.0", platform: process.platform, deadlineMs: 3000,
    lock: { lock: JSON.stringify({ packages: { [alias]: row } }), bunVersion: Bun.version } };
  const result = run(root, `
    import { exportHostSnapshot } from ${JSON.stringify(measurement)};
    console.log(JSON.stringify(await exportHostSnapshot(${JSON.stringify(options)})));
  `, join(root, "cache"));
  expect(result).toMatchObject({ ok: true, snapshot: { inherited: [] } });
}));

test("junctions and hardlinks in either direction cannot become a trusted install or redirect a cache write", () => withCacheRoot(async root => {
  const cache = join(root, "cache"), outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "keep"), "untouched");
  await symlink(outside, cache, "junction");
  try { expect(install(root, await checkout(root, "redirect"), "fresh")).toBeNull(); }
  finally { await unlink(cache); }
  await mkdir(cache);
  const linked = join(root, "linked-checkout");
  await symlink(outside, linked, "junction");
  expect(() => install(root, linked, "fresh")).toThrow("dependency-install-not-clean");
  const dirty = await checkout(root, "dirty");
  await symlink(outside, join(dirty, "node_modules"), "junction");
  expect(() => install(root, dirty, "fresh")).toThrow("dependency-install-not-clean");
  for (const action of ["hardlink", "junction"] as const) {
    expect(install(root, await checkout(root, action), action)).toBeNull();
  }
  expect(await cacheFiles(cache)).toEqual([]);
  install(root, await checkout(root, "original"), "fresh");
  const file = join(cache, (await cacheFiles(cache))[0]!);
  const other = join(root, "linked");
  await rename(file, other);
  await link(other, file);
  const bytes = await readFile(other);
  expect(install(root, await checkout(root, "replacement"), "fresh")).toBeNull();
  expect(await readFile(other)).toEqual(bytes);
  expect(await readdir(outside)).toEqual(["keep"]);
  expect(await readFile(join(outside, "keep"), "utf8")).toBe("untouched");
}));
