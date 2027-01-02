import { test, expect } from "bun:test";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { withOwnedTemp } from "../scripts/owned-temp";

// A fresh controller process between attempts is essential: a Map alone would
// appear to resume but would cost another full test run after a restart.
test("authenticated checks resume by exact inputs; tampering, changed inputs and errors are misses", async () => {
  await withOwnedTemp("receipt-", async root => {
    const dir = join(await realpath(root), "cache");
    await mkdir(dir);
    const module = join(import.meta.dir, "../scripts/maintenance/verification-receipts.ts");
    const script = join(root, "probe.ts");
    await writeFile(script, `
      import { readdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      import { verificationReceipts } from ${JSON.stringify(module)};
      if (process.env.OMP_LOCAL_CACHE_SECRET) throw Error('key-leak');
      const [op,tree,dependencies,native,version] = process.argv.slice(2);
      const RealDate = Date;
      globalThis.Date = class extends RealDate { constructor() { super(op === 'tomorrow' ? '2026-02-02T10:00:00Z' : '2026-02-01T10:00:00Z'); } };
      const record = verificationReceipts({tree,dependencies,native}, op === 'commands' ? 'changed' : 'commands', version);
      if (!record) throw Error('bad fixture');
      if (op === 'save') for (const step of ['typecheck','test','smoke:panel','release:check','drift:check']) record.passed(step);
      if (op === 'corrupt') {
        const dir=process.env.OMP_LOCAL_CACHE_DIR;
        const file = readdirSync(dir).find(x => x.endsWith('-test'));
        writeFileSync(join(dir,file),'0'.repeat(64));
      }
      console.log(JSON.stringify(['typecheck','test','smoke:panel','release:check','drift:check'].map(step=>record.hit(step))));
    `);
    const vals = ["a".repeat(40), "b".repeat(64), "c".repeat(64), "19.9.1"];
    function probe(op: string, inputs = vals, key = "e".repeat(64)) {
      const p = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", script, op, ...inputs], {
        cwd: root, env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, OMP_LOCAL_CACHE_DIR: dir,
          OMP_LOCAL_ACCEPTED_SHA: "d".repeat(40), OMP_LOCAL_CACHE_SECRET: key,
          OMP_LOCAL_INSTALLATION_ID: (op === "upgrade" ? "a" : "b").repeat(32) }, stderr: "pipe", stdout: "pipe",
      });
      expect(p.exitCode, p.stderr.toString()).toBe(0);
      return JSON.parse(p.stdout.toString());
    }
    const miss = [false, false, false, false, false];
    expect(probe("read")).toEqual(miss);
    expect(probe("save")).toEqual([true, true, false, false, false]);
    expect(probe("read")).toEqual([true, true, false, false, false]);
    expect(probe("read", vals, "f".repeat(64))).toEqual(miss);
    for (const op of ["tomorrow", "upgrade", "commands"]) expect(probe(op)).toEqual(miss);
    for (const i of [0, 1, 2, 3]) {
      const changed = [...vals];
      changed[i] = i === 3 ? "19.9.2" : "1".repeat(vals[i]!.length);
      expect(probe("read", changed)).toEqual(miss);
    }
    expect(probe("corrupt")).toEqual([true, false, false, false, false]);
  });
}, 15_000);

test("a fresh verifier reruns failed tests, retains authenticated successes and never skips the live gates", async () => {
  await withOwnedTemp("verify-chain-", async temporary => {
    const root = await realpath(temporary);
    const worktree = join(root, "checkout"), cache = join(root, "cache"), log = join(root, "log");
    for (const dir of [worktree, cache, log, join(worktree, "test"), join(worktree, "scripts")]) await mkdir(dir);
    const scripts = {
      typecheck: "tsc --noEmit", test: "bun test --parallel=1",
      "coverage:check": "bun scripts/check-coverage.ts", "drift:check": "bun scripts/diff-upstream.ts",
      "readme:check": "bun scripts/readme-coverage.ts --check", smoke: "bun scripts/smoke-extension.ts",
      "smoke:panel": "bun scripts/smoke-panel.ts", "release:check": "bun scripts/check-release.ts",
    };
    const check = Object.keys(scripts).map(step => `bun run ${step}`).join(" && ");
    const manifest = join(worktree, "package.json");
    await writeFile(manifest, JSON.stringify({ scripts: { ...scripts, check } }));
    await writeFile(join(worktree, "tsconfig.json"), JSON.stringify({ files: ["input.ts"], compilerOptions: { types: [], skipLibCheck: true } }));
    await writeFile(join(worktree, "input.ts"), "export const value: number = 1;");
    for (const name of ["maintenance-watch.e2e", "ordinary"]) {
      await writeFile(join(worktree, "test", `${name}.test.ts`), `
        import { test, expect } from "bun:test";
        import { appendFileSync, existsSync } from "node:fs";
        test("${name}", () => {
          expect(Object.keys(process.env).some(k => /^OMP_LOCAL_/.test(k))).toBe(false);
          appendFileSync("../${name}", "T");
          expect("${name}" === "ordinary" || existsSync("../ready")).toBe(true);
        });
      `);
    }
    const live = Object.values(scripts).slice(2).map(command => command.split(" ")[1]!);
    for (const file of live) await writeFile(join(worktree, file), `import { appendFileSync } from 'node:fs'; appendFileSync('../${file.slice(8)}', 'L');`);
    const probe = join(root, "probe.ts");
    await writeFile(probe, `
      import { runVerificationCheck } from ${JSON.stringify(join(import.meta.dir, "../scripts/maintenance/actions-verify.ts"))};
      try {
        await runVerificationCheck(process.cwd(), 30000, { OMP_UPDATER_HOST_VERSION: '19.9.0' }, 'local',
          {tree:'a'.repeat(40), dependencies:'c'.repeat(64), native:'f'.repeat(64)});
        console.log('passed');
      } catch (error) { console.log(error.message); process.exitCode = 1; }
    `);
    const run = () => {
      const p = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", probe], { cwd: worktree,
        env: { ...process.env, PATH: join(import.meta.dir, "../node_modules/.bin") + delimiter + process.env.PATH,
          OMP_LOCAL_INSTALLATION_ID: "a".repeat(32), OMP_LOCAL_ACCEPTED_SHA: "d".repeat(40),
          OMP_LOCAL_PROGRESS_DIR: log, OMP_LOCAL_CACHE_DIR: cache, OMP_LOCAL_CACHE_SECRET: "e".repeat(64) },
        stdout: "pipe", stderr: "pipe", timeout: 35000 });
      return { result: p.stdout.toString().trim(), code: p.exitCode };
    };
    expect(run()).toEqual({ result: expect.stringMatching(/^verify-test-exit-1/), code: 1 });
    for (const file of live) expect(await Bun.file(join(root, file.slice(8))).exists()).toBe(false);
    await writeFile(join(root, "ready"), "ok");
    for (let i = 0; i < 2; i++) expect(run()).toEqual({ result: "passed", code: 0 });
    for (const name of ["maintenance-watch.e2e", "ordinary"]) expect(await readFile(join(root, name), "utf8")).toBe("TT");
    for (const file of live) expect(await readFile(join(root, file.slice(8)), "utf8")).toBe("LL");
    const events = (await readFile(join(log, "timings.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(event => event.reason === "verified-cache-hit").map(event => event.stage)).toEqual([
      "check-typecheck", "check-typecheck", "check-test",
    ]);
    await writeFile(manifest, JSON.stringify({ scripts: { ...scripts, check, precheck: "bun refuse.ts" } }));
    await writeFile(join(worktree, "refuse.ts"), "process.exit(7);");
    expect(run()).toEqual({ result: expect.stringMatching(/^verify-check-exit-/), code: 1 });
    expect(await readFile(join(root, "check-release.ts"), "utf8")).toBe("LL");
  });
}, 90_000);
