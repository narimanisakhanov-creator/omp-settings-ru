import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { realpathSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import rawPolicy from "../maintenance.config.json";
import type { BaselineSnapshot } from "../src/report";
import { computeSourceHash } from "../src/source";
import type { LocalePack } from "../src/translations/types";
import { validateBundle, writeBundleManifest, type Candidate } from "../scripts/maintenance/actions-bundle";
import { confirmLocalVersion, nextLocalVersion, prepareLocalCandidate, recoverLocalCandidate } from "../scripts/maintenance/local-candidate";
import { openTranslations } from "../scripts/maintenance/local-translations";
import { validatePolicy } from "../scripts/maintenance/policy";

const policy = validatePolicy(rawPolicy);
const baseSha = "a".repeat(40);
const manifest = { devDependencies: { "@oh-my-pi/pi-coding-agent": "18.13.3" } };
const row = (version: string) => ({
  version, package: `omp-host-${version.replaceAll(".", "")}`, platforms: ["win32", "darwin", "linux"],
  baselines: { win32: "a".repeat(64), darwin: "b".repeat(64), linux: "c".repeat(64) },
});
const support = { schemaVersion: 1, versions: ["18.13.1", "18.13.2", "18.13.3"].map(row) };

afterEach(() => { mock.restore(); });

// Only the public endpoints for the first pending release exist. Never fall through to real fetch.
function upstream() {
  const npm = "https://registry.npmjs.org/@oh-my-pi%2F";
  const requests: string[] = [];
  const metadata = {
    "dist-tags": { latest: "18.13.3" },
    versions: Object.fromEntries(["18.13.5", "18.13.1", "18.13.4", "18.13.2", "18.13.6-rc.1", "18.13.3"].map(version => [version, { version }])),
  };
  const packages = new Map(["pi-coding-agent", "pi-natives", "pi-tui", "pi-utils"].map(name => [name, { version: "18.13.4", dist: { integrity: "sha512-fixture" } }]));
  const assets = ["omp-windows-x64.exe", "omp-darwin-x64", "omp-linux-x64"].map((name, i) => ({
    name, id: i + 1, size: 1024, digest: `sha256:${"a".repeat(64)}`,
    browser_download_url: `https://github.com/can1357/oh-my-pi/releases/download/v18.13.4/${name}`,
  }));
  spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.redirect !== "error" || !init.signal || new Headers(init.headers).has("authorization")) return new Response(null, { status: 403 });
    const url = String(input);
    requests.push(url);
    if (url === `${npm}pi-coding-agent`) return Response.json(metadata);
    for (const [name, pkg] of packages) if (url === `${npm}${name}/18.13.4`) return Response.json(pkg);
    if (url === "https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v18.13.4") {
      return Response.json({ tag_name: "v18.13.4", draft: false, prerelease: false, assets });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch);
  return { metadata, packages, assets, requests };
}

test("a pinned retry checks every companion and native asset without selecting from a moved registry window", async () => {
  const {metadata, packages, assets, requests} = upstream();
  delete metadata.versions["18.13.4"];
  await confirmLocalVersion("18.13.4");
  expect(requests).toEqual([
    "https://registry.npmjs.org/@oh-my-pi%2Fpi-coding-agent/18.13.4",
    "https://registry.npmjs.org/@oh-my-pi%2Fpi-natives/18.13.4",
    "https://registry.npmjs.org/@oh-my-pi%2Fpi-tui/18.13.4",
    "https://registry.npmjs.org/@oh-my-pi%2Fpi-utils/18.13.4",
    "https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v18.13.4",
  ]);
  assets.splice(1, 1);
  await expect(confirmLocalVersion("18.13.4")).rejects.toThrow("native-asset-unavailable");
  packages.get("pi-utils")!.version = "18.13.5";
  await expect(confirmLocalVersion("18.13.4")).rejects.toThrow("companion-package-invalid");
});

test("local discovery follows the full stable window above a stale latest and stops when caught up", async () => {
  const { metadata } = upstream();
  expect(await nextLocalVersion(manifest, support)).toBe("18.13.4");
  delete metadata.versions["18.13.5"];
  delete metadata.versions["18.13.4"];
  expect(await nextLocalVersion(manifest, support)).toBeUndefined();
});

test("a rollback, a missing active host or an inexact pin cannot authorize a paid upgrade", async () => {
  const { metadata } = upstream();
  metadata["dist-tags"].latest = "18.13.2";
  await expect(nextLocalVersion(manifest, support)).rejects.toThrow("registry-latest-regressed");
  metadata["dist-tags"].latest = "18.13.3";
  delete metadata.versions["18.13.5"];
  await expect(nextLocalVersion(manifest, { schemaVersion: 1, versions: [row("18.13.3")], historical: [row("18.13.2")] })).rejects.toThrow("support-window-backfill-required");
  await expect(nextLocalVersion({ devDependencies: { "@oh-my-pi/pi-coding-agent": "^18.13.3" } }, support)).rejects.toThrow("accepted-pin-invalid");
});

test("a mismatched companion or missing native platform blocks the first candidate instead of skipping it", async () => {
  const { packages, assets } = upstream();
  packages.get("pi-tui")!.version = "18.13.5";
  await expect(nextLocalVersion(manifest, support)).rejects.toThrow("companion-package-invalid");
  packages.get("pi-tui")!.version = "18.13.4";
  assets.pop();
  await expect(nextLocalVersion(manifest, support)).rejects.toThrow("native-asset-unavailable");
  packages.delete("pi-natives");
  await expect(nextLocalVersion(manifest, support)).rejects.toThrow("companion-package-unavailable");
});

async function isolated(run: (checkout: string, root: string) => Promise<void>): Promise<void> {
  const tick = await realpath(await mkdtemp(join(tmpdir(), "omp-local-tick-")));
  const checkout = join(tick, "checkout");
  const previous = process.env.OMP_LOCAL_ACCEPTED_SHA;
  try {
    process.env.OMP_LOCAL_ACCEPTED_SHA = baseSha;
    await mkdir(join(checkout, ".git"), { recursive: true });
    await run(checkout, join(tick, "bundle"));
  } finally {
    if (previous === undefined) delete process.env.OMP_LOCAL_ACCEPTED_SHA; else process.env.OMP_LOCAL_ACCEPTED_SHA = previous;
    await rm(tick, { recursive: true, force: true });
  }
}

const progressFor = (root: string) => ({ root: dirname(root), retryBlocked: false, paused: async () => false });
const model = { MAINTENANCE_API_KEY: "fixture-only-key", MAINTENANCE_BASE_URL: "https://invalid.test", MAINTENANCE_MODEL: "fixture-model" };

const candidate: Candidate = {
  schemaVersion: 1, runId: "1798600000000", runAttempt: "1", repository: policy.repository,
  baseSha, headSha: "b".repeat(40), upstreamVersion: "18.13.4", releaseVersion: "0.11.0", semanticReview: "disabled", files: [],
};

test("recovery rejects a foreign base, version, repository or unfinished bundle before Git and preserves the evidence", async () => {
  await isolated(async (checkout, root) => {
    const git = spyOn(Bun, "spawnSync").mockImplementation(() => { throw new Error("unexpected subprocess"); });
    const worker = spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("unexpected worker"); });
    await mkdir(root);
    await writeFile(join(root, "candidate.bundle"), "preserve me");
    const recover = () => recoverLocalCandidate(checkout, root, baseSha, "18.13.4", policy);
    await writeBundleManifest(root, { ...candidate, baseSha: "d".repeat(40) });
    await expect(recover()).rejects.toThrow("candidate-base-mismatch");
    await writeBundleManifest(root, { ...candidate, upstreamVersion: "18.13.5" });
    await expect(recover()).rejects.toThrow("candidate-version-mismatch");
    await writeBundleManifest(root, { ...candidate, repository: "other/repo" });
    await expect(recover()).rejects.toThrow("candidate-repository-mismatch");
    await writeBundleManifest(root, { ...candidate, headSha: undefined });
    await expect(recover()).rejects.toThrow("candidate-head-missing");
    expect(await readFile(join(root, "candidate.bundle"), "utf8")).toBe("preserve me");
    await writeBundleManifest(root, candidate);
    await writeFile(join(root, "candidate.bundle"), "changed");
    await expect(recover()).rejects.toThrow("candidate-bundle-invalid");
    expect(git).not.toHaveBeenCalled();
    expect(worker).not.toHaveBeenCalled();
  });
});

test("a failed stage checkpoint stops preparation without exposing credentials or controller error text", async () => {
  await isolated(async (checkout, root) => {
    let exposed: boolean | undefined;
    const run = prepareLocalCandidate(checkout, root, baseSha, "18.13.4", policy, async () => {
      exposed = process.env.MAINTENANCE_API_KEY === model.MAINTENANCE_API_KEY;
      throw new Error(`private:checkpoint:${model.MAINTENANCE_API_KEY}`);
    }, model, progressFor(root));
    await expect(run).rejects.toThrow(/^candidate-stage-failed:prepare$/);
    await expect(prepareLocalCandidate(checkout, root, baseSha, "18.13.4", policy, async () => {
      throw new Error("maintenance-paused");
    }, model, progressFor(root))).rejects.toThrow(/^maintenance-paused$/);
    expect(exposed).toBe(false);
    expect(process.env.MAINTENANCE_API_KEY).not.toBe(model.MAINTENANCE_API_KEY);
    expect(await readdir(join(checkout, ".."))).toEqual(["checkout"]);
  });
});

for (const stage of ["prepare", "recover"] as const) test(`${stage} runs with an owned profile and never hands operator settings to a worker`, async () => {
  await isolated(async (checkout, root) => {
    const settings = { OMP_LOCAL_GITLEAKS: "scanner", GH_CONFIG_DIR: "operator-gh", PI_CODING_AGENT_DIR: "operator-omp", npm_config_cache: "operator-cache", PRIVATE_FIXTURE: "operator-value",
      OMP_LOCAL_PROGRESS_DIR: join(dirname(root), "progress"), OMP_LOCAL_CACHE_DIR: join(dirname(root), "cache"), OMP_LOCAL_INSTALLATION_ID: "1".repeat(32) };
    const previous = Object.entries(settings).map(([name]) => [name, process.env[name]] as const);
    const originalHome = process.env.HOME;
    const workers: { env: Record<string, string>; profile?: string; args: string[] }[] = [];
    spyOn(Bun, "spawn").mockImplementation(((args: string[], options: {
      env: Record<string, string>; ipc(message: unknown, worker: { disconnect(): void }): void;
    }) => {
      workers.push({ env: options.env, args, profile: process.env.PI_CODING_AGENT_DIR });
      if (stage === "prepare") throw new Error("private worker start error");
      const { promise: exited, resolve } = Promise.withResolvers<number>();
      options.ipc({ reason: "candidate-validation-failed:private-error" }, { disconnect: () => resolve(1) });
      return { exited, signalCode: null };
    }) as unknown as typeof Bun.spawn);
    try {
      Object.assign(process.env, settings);
      if (stage === "recover") {
        await mkdir(root);
        await writeBundleManifest(root, candidate);
        await expect(recoverLocalCandidate(checkout, root, baseSha, "18.13.4", policy)).rejects.toThrow(/^candidate-worker-failed$/);
      } else {
        await expect(prepareLocalCandidate(checkout, root, baseSha, "18.13.4", policy, async () => {
          expect(process.env.GH_CONFIG_DIR).toBe("operator-gh");
          expect(process.env.HOME).toBe(originalHome);
        }, model, progressFor(root))).rejects.toThrow(/^candidate-worker-failed$/);
      }
      expect(workers).toHaveLength(1);
      const { env, args, profile } = workers[0]!;
      expect(profile).toBe("operator-omp");
      expect(process.env.PI_CODING_AGENT_DIR).toBe("operator-omp");
      expect(process.env.HOME).toBe(originalHome);
      expect(env.GIT_CONFIG_GLOBAL).toBe(process.platform === "win32" ? "NUL" : "/dev/null");
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(env.OMP_LOCAL_ACCEPTED_SHA).toBe(baseSha);
      expect(env.OMP_LOCAL_PROGRESS_DIR).toBe(settings.OMP_LOCAL_PROGRESS_DIR);
      expect(env.OMP_LOCAL_CACHE_DIR).toBe(settings.OMP_LOCAL_CACHE_DIR);
      expect(env.OMP_LOCAL_INSTALLATION_ID).toBe(settings.OMP_LOCAL_INSTALLATION_ID);
      expect(Object.keys(env).filter(key => /^(?:GH_|GITHUB_|MAINTENANCE_|PRIVATE_FIXTURE|OMP_LOCAL_GITLEAKS)/i.test(key))).toEqual([]);
      expect(JSON.stringify([env, args])).not.toContain(model.MAINTENANCE_API_KEY);
      const home = realpathSync.native(env.HOME!);
      const physicalCheckout = realpathSync.native(checkout);
      expect(dirname(home)).toBe(dirname(physicalCheckout));
      expect(home).not.toBe(physicalCheckout);
      expect(home).not.toBe(join(realpathSync.native(dirname(root)), basename(root)));
      for (const name of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMPDIR", "TMP", "TEMP", "PI_CODING_AGENT_DIR", "BUN_INSTALL_CACHE_DIR", "npm_config_cache"]) {
        const path = relative(home, env[name]!);
        expect(isAbsolute(path)).toBe(false);
        expect(path.split(sep)).not.toContain("..");
      }
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});

const source = { tab: "General", group: null, label: "Mode", description: "Current mode", warning: null, options: null };
const mode = { ...source, sourceHash: computeSourceHash(source) };
const catalogFile = (root: string) => join(root, "data/src/translations/ru-catalog.json");

// Stand in for the expensive clone/verify subprocesses, not the bundle, translator, model client or cache.
function preparedWorkers(settings: BaselineSnapshot["settings"], catalog: LocalePack["settings"] = {}) {
  const workers: { args: string[]; env: Record<string, string> }[] = [];
  const plan = { platform: "win32", verifyFailure: "", refreshFailure: "", workers };
  spyOn(Bun, "spawn").mockImplementation(((args: string[], options: {
    env: Record<string, string>; ipc(message: unknown, worker: { disconnect(): void }): void;
  }) => {
    workers.push({ args, env: options.env });
    const stage = args.at(-5);
    const root = args.at(-4)!;
    const version = args.at(-2)!;
    const exited = (async () => {
      if (stage === "prepare") {
        const filename = catalogFile(root);
        await mkdir(dirname(filename), { recursive: true });
        await writeFile(join(root, "input.json"), JSON.stringify({ snapshots: [{ version, platform: plan.platform, settings }] }));
        await writeFile(filename, JSON.stringify({ locale: "ru", settings: catalog }));
        await writeFile(join(dirname(filename), "variant-review.json"), JSON.stringify({ variants: [] }));
        await writeBundleManifest(root, { ...candidate, headSha: undefined, baseSha: args.at(-3)!, upstreamVersion: version, runId: args.at(-1)! });
      } else if (stage !== "verify" && stage !== "refresh") throw new Error("unexpected worker");
      const { promise, resolve } = Promise.withResolvers<number>();
      const reason = stage === "verify" ? plan.verifyFailure : stage === "refresh" ? plan.refreshFailure : "";
      if (reason) options.ipc({ reason }, { disconnect: () => resolve(1) });
      else options.ipc({ value: stage === "prepare" ? "0.11.0" : stage === "refresh" ? args.at(-3) : "b".repeat(40) }, { disconnect: () => resolve(0) });
      return promise;
    })();
    return { exited, signalCode: null };
  }) as unknown as typeof Bun.spawn);
  return plan;
}

function reply(value: unknown) {
  const content = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return Response.json({ id: "private-provider-id", choices: [{ message: { content } }] });
}

function transport(...responses: Response[]) {
  const paths: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
    const { messages } = JSON.parse(String(init?.body));
    paths.push(JSON.parse(messages[1].content).path);
    return responses.shift() ?? new Response(null, { status: 400 });
  }) as typeof fetch);
  return paths;
}

function coveredWorkers() {
  return preparedWorkers({ mode }, { mode: { variants: [{
    sourceHash: mode.sourceHash, label: "Режим", description: "Текущий режим", platforms: ["win32"], observedIn: ["18.13.3"],
  }] } });
}

test("a covered source reaches isolated verification without a model or a private transcript", async () => {
  await isolated(async (checkout, root) => {
    const originalHome = process.env.HOME;
    const stages: string[] = [];
    const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network access"));
    const { workers } = coveredWorkers();
    const head = await prepareLocalCandidate(checkout, root, baseSha, "18.13.4", policy, async stage => {
      expect(process.env.HOME).toBe(originalHome);
      stages.push(stage);
    }, {}, progressFor(root));
    expect(stages).toEqual(["prepare", "translate", "verify"]);
    expect(network).not.toHaveBeenCalled();
    expect(head).toBe("b".repeat(40));
    expect(realpathSync.native(dirname(workers[1]!.env.HOME!))).toBe(realpathSync.native(dirname(checkout)));
    expect((await Bun.file(catalogFile(root)).json()).settings.mode.variants[0].observedIn).toEqual(["18.13.3", "18.13.4"]);
    const bundle = await validateBundle(root);
    expect(bundle.files.some(file => /(?:requests|responses)\.json/.test(file.path))).toBe(false);
  });
});

for (const [failure, expected] of [
  ["registry-network-unavailable", "registry-network-unavailable"],
  ["github-network-unavailable", "github-network-unavailable"],
  ["github-http-503", "github-http-503"],
  ["github-network-unavailable:private-detail", "candidate-worker-failed"],
  ["verify-test-exit-1-file-123456abcdef-case-1234567890abcdef", "verify-test-exit-1-file-123456abcdef-case-1234567890abcdef"],
  ["verify-smoke-panel-timeout-exit-143", "verify-smoke-panel-timeout-exit-143"],
  ["verify-test-exit-1-file-123456abcdef-case-private-response", "candidate-worker-failed"],
  ["verify-private-response-exit-1", "candidate-worker-failed"],
] as const) test(`verification IPC only forwards fixed stages, status and fingerprints: ${failure}`, async () => {
  await isolated(async (checkout, root) => {
    const plan = coveredWorkers();
    plan.verifyFailure = failure;
    await expect(prepareLocalCandidate(checkout, root, baseSha, "18.13.4", policy, async () => {}, {}, progressFor(root)))
      .rejects.toMatchObject({ message: expected });
  });
});

test("a 402 on the next path and a failed verification never rebuy accepted text, even on manual retry", async () => {
  await isolated(async (checkout, root) => {
    const plan = preparedWorkers({ first: mode, second: mode });
    const first = { label: "Первый", description: "Текущий режим" };
    const second = { label: "Второй", description: "Другой режим" };
    const paths = transport(reply(first), new Response(null, { status: 402 }), reply(second));
    const progress = progressFor(root);
    const run = (bundle: string, config: Record<string, string>) =>
      prepareLocalCandidate(checkout, bundle, baseSha, "18.13.4", policy, async () => {}, config, progress);
    await expect(run(root, model)).rejects.toThrow(/^model-http-402$/);
    expect(paths).toEqual(["first", "second"]);
    await rm(root, { recursive: true });
    plan.verifyFailure = "verify-failed";
    await expect(run(root, model)).rejects.toThrow(/^verify-failed$/);
    expect(paths).toEqual(["first", "second", "second"]);
    progress.retryBlocked = true;
    plan.verifyFailure = "";
    plan.platform = "linux";
    const fresh = join(progress.root, "fresh");
    expect(await run(fresh, {})).toBe("b".repeat(40));
    const { settings } = await Bun.file(catalogFile(fresh)).json();
    const provenance = { sourceHash: mode.sourceHash, platforms: ["linux"], observedIn: ["18.13.4"] };
    expect(settings.first.variants).toEqual([{ ...first, ...provenance }]);
    expect(settings.second.variants).toEqual([{ ...second, ...provenance }]);
    expect(paths).toEqual(["first", "second", "second"]);
    expect((await validateBundle(fresh)).files.map(file => file.path)).toEqual([
      "data/src/translations/ru-catalog.json", "data/src/translations/variant-review.json", "input.json",
    ]);
    const database = await readFile(join(progress.root, "local-translations.sqlite"), "utf8");
    for (const privateText of [...Object.values(model), "private-provider-id", "requiredTechnicalLiterals", "Current mode"]) {
      expect(database).not.toContain(privateText);
      expect(JSON.stringify(plan.workers)).not.toContain(privateText);
    }
  });
});

test("pause and 403 between rejected drafts preserve the three-draft limit until an explicit retry", async () => {
  await isolated(async (checkout, root) => {
    preparedWorkers({ first: mode, second: mode });
    const valid = { label: "Режим", description: "Текущий режим" };
    const paths = transport(reply(valid), reply({ ...valid, extra: "private-draft" }), reply("not-json"),
      new Response(null, { status: 403 }), reply({ ...valid, description: "Лишнее 42" }), reply(valid));
    const progress = progressFor(root);
    progress.paused = async () => paths.length === 2;
    const run = (name: string) => prepareLocalCandidate(checkout, join(progress.root, name), baseSha, "18.13.4", policy, async () => {}, model, progress);
    await expect(run("paused")).rejects.toThrow(/^maintenance-paused$/);
    expect(paths).toEqual(["first", "second"]);
    progress.paused = async () => false;
    await expect(run("denied")).rejects.toThrow(/^model-http-403$/);
    await expect(run("last")).rejects.toThrow(/^translate-failed:translate:translation-attempts-exhausted$/);
    await expect(run("automatic")).rejects.toThrow(/^translate-failed:translate:translation-attempts-exhausted$/);
    expect(paths).toEqual(["first", "second", "second", "second", "second"]);
    expect(await readFile(join(progress.root, "local-translations.sqlite"), "utf8")).not.toContain("private-draft");
    progress.retryBlocked = true;
    expect(await run("manual")).toBe("b".repeat(40));
    expect(paths).toEqual(["first", "second", "second", "second", "second", "second"]);
  });
});

test("only the exact paid source, base and version can be reused without a proven migration", async () => {
  await isolated(async (checkout, root) => {
    const settings = { mode };
    preparedWorkers(settings);
    const paths = transport(...["Один", "Два", "Три", "Четыре", "Пять"].map(label => reply({ label, description: "Режим" })));
    const progress = progressFor(root);
    const run = (name: string, base = baseSha, version = "18.13.4") =>
      prepareLocalCandidate(checkout, join(progress.root, name), base, version, policy, async () => {}, model, progress);
    await run("first");
    const changed = { ...source, description: "New mode" };
    settings.mode = { ...changed, sourceHash: computeSourceHash(changed) };
    await run("changed");
    await run("other-base", "c".repeat(40));
    await run("other-version", "c".repeat(40), "18.13.5");
    await run("original");
    expect(paths).toEqual(["mode", "mode", "mode", "mode"]);
    expect((await Bun.file(catalogFile(join(progress.root, "original"))).json()).settings.mode.variants[0].label).toBe("Два");
  });
});

test("a 429 crossing midnight rechecks live snapshots before retry and a failed refresh leaves no pending payment", async () => {
  await isolated(async (checkout, root) => {
    const plan = preparedWorkers({mode});
    plan.refreshFailure = "candidate-source-drift";
    const progress = progressFor(root);
    let now = Date.UTC(2027, 0, 1, 23, 59, 59);
    spyOn(Date, "now").mockImplementation(() => now);
    const send = spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown) => {
      if (now < Date.UTC(2027, 0, 2)) {
        now += 2_000;
        return new Response(null, {status: 429});
      }
      return reply({label: "Режим", description: "Текущий режим"});
    }) as typeof fetch);
    const run = (name: string) => prepareLocalCandidate(checkout, join(progress.root, name), baseSha, "18.13.4", policy, async () => {}, model, progress);
    await expect(run("midnight")).rejects.toThrow("candidate-source-drift");
    expect(send).toHaveBeenCalledTimes(1);
    expect(plan.workers.map(worker => worker.args.at(-5))).toEqual(["prepare", "refresh"]);
    expect(await run("fresh")).toBe("b".repeat(40));
    expect(send).toHaveBeenCalledTimes(2);
  });
});

test("a lost provider response cannot be bought again after reopen, a technical commit or manual retry", async () => {
  await isolated(async (checkout, root) => {
    preparedWorkers({mode});
    const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unconfirmed transport"));
    const progress = progressFor(root);
    const run = (name: string, base: string) => prepareLocalCandidate(checkout, join(progress.root, name), base, "18.13.4", policy, async () => {}, model, progress);
    await expect(run("lost", baseSha)).rejects.toThrow("model-result-unconfirmed");
    await expect(run("automatic", baseSha)).rejects.toThrow("model-result-unconfirmed");
    progress.retryBlocked = true;
    await expect(run("manual", baseSha)).rejects.toThrow("model-result-unconfirmed");
    await expect(run("new-base", "c".repeat(40))).rejects.toThrow("model-result-unconfirmed");
    expect(network).toHaveBeenCalledTimes(1);
  });
});

test("corrupting legacy paid rows prevents a partial rebase or a paid fallback", async () => {
  await isolated(async (checkout, root) => {
    preparedWorkers({first: mode, second: mode});
    const approved = { label: "Первый", description: "Текущий режим" };
    const calls = transport(reply(approved), reply(approved));
    const progress = progressFor(root);
    await prepareLocalCandidate(checkout, root, baseSha, "18.13.4", policy, async () => {}, model, progress);
    const db = new Database(join(progress.root, "local-translations.sqlite"));
    try { db.run("UPDATE translations SET digest = 'forged' WHERE path='second'"); }
    finally { db.close(); }
    expect(() => openTranslations(progress.root, "c".repeat(40), "18.13.4", true, {from: baseSha})).toThrow("translation-cache-invalid");
    const inspected = new Database(join(progress.root, "local-translations.sqlite"), {readonly: true});
    try {
      expect(inspected.query("SELECT base, path FROM translations ORDER BY path").all()).toEqual([{base: baseSha, path: "first"}, {base: baseSha, path: "second"}]);
    } finally { inspected.close(); }
    expect(calls).toEqual(["first", "second"]);
  });
});
test("a cache row cannot add provenance, change technical literals or trigger a paid replacement", async () => {
  await isolated(async (checkout, root) => {
    preparedWorkers({ mode });
    const valid = { label: "Режим", description: "Текущий режим" };
    const paths = transport(reply(valid));
    const progress = progressFor(root);
    const run = (name: string) => prepareLocalCandidate(checkout, join(progress.root, name), baseSha, "18.13.4", policy, async () => {}, model, progress);
    await run("first");
    for (const [name, body, code] of [
      ["substitution", { ...valid, label: "Подмена" }, "translation-cache-invalid"],
      ["metadata", { ...valid, platforms: ["darwin"], observedIn: ["9.9.9"] }, "translation-response-fields"],
      ["literal", { ...valid, description: "Лишнее 42" }, "translation-technical-literal-mismatch"],
    ] as const) {
      const db = new Database(join(progress.root, "local-translations.sqlite"));
      try {
        const text = JSON.stringify(body);
        if (name === "substitution") db.run("UPDATE translations SET accepted = ?", [text]);
        else {
          const digest = createHash("sha256").update(JSON.stringify([baseSha, "18.13.4", "mode", mode.sourceHash, 0, text])).digest("hex");
          db.run("UPDATE translations SET accepted = ?, digest = ?", [text, digest]);
        }
      }
      finally { db.close(); }
      await expect(run(name)).rejects.toThrow(`translate-failed:translate:${code}`);
    }
    expect(paths).toEqual(["mode"]);
  });
});

test("a hard-linked cache is refused before writing to another file or paying for a translation", async () => {
  await isolated(async (checkout, root) => {
    preparedWorkers({ mode });
    const paths = transport();
    const progress = progressFor(root);
    const other = join(progress.root, "other");
    await writeFile(other, "");
    await link(other, join(progress.root, "local-translations.sqlite"));
    await expect(prepareLocalCandidate(checkout, root, baseSha, "18.13.4", policy, async () => {}, model, progress)).rejects.toThrow("translation-cache-invalid");
    expect(paths).toEqual([]);
    expect(await readFile(other, "utf8")).toBe("");
  });
});

test("the isolated worker reports only a fixed refusal for an invalid base, before touching Git", async () => {
  await isolated(async (checkout, root) => {
    await expect(prepareLocalCandidate(checkout, root, "HEAD", "18.13.4", policy, async () => {}, {}, progressFor(root))).rejects.toThrow(/^candidate-origin-invalid$/);
    expect(await readdir(join(checkout, ".git"))).toEqual([]);
  });
});
test("the worker accepts Git's expanded Windows temp paths but still rejects a foreign origin", async () => {
  await isolated(async (checkout, root) => {
    const env: Record<string, string> = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC)$/i.test(key)) env[key.toUpperCase()] = value;
    }
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: checkout, env });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "--initial-branch=main", "--template=");
    await writeFile(join(checkout, "package.json"), JSON.stringify(manifest));
    git("add", "package.json");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Accepted pin");
    const sha = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", sha);
    git("remote", "add", "origin", `https://github.com/${policy.repository}.git`);
    const prepare = () => prepareLocalCandidate(checkout, root, sha, "18.13.3", policy, async () => {}, {}, progressFor(root));
    await expect(prepare()).rejects.toThrow(/^candidate-version-mismatch$/);
    git("remote", "set-url", "origin", "https://example.invalid/other.git");
    await expect(prepare()).rejects.toThrow(/^candidate-checkout-invalid$/);
  });
});
test("preparation never writes inside a checkout, reuses existing output or accepts a linked worktree", async () => {
  await isolated(async (checkout, root) => {
    const prepare = (directory: string) => prepareLocalCandidate(checkout, directory, baseSha, "18.13.4", policy, async () => {}, {}, progressFor(root));
    await expect(prepare(join(checkout, "new"))).rejects.toThrow("candidate-root-invalid");
    const physicalCheckout = realpathSync.native(checkout);
    if (physicalCheckout !== checkout) await expect(prepare(join(physicalCheckout, "new"))).rejects.toThrow("candidate-root-invalid");
    await mkdir(root);
    await writeFile(join(root, "keep"), "user data");
    await expect(prepare(root)).rejects.toThrow("candidate-root-invalid");
    expect(await readFile(join(root, "keep"), "utf8")).toBe("user data");
    await rm(join(checkout, ".git"), { recursive: true });
    await writeFile(join(checkout, ".git"), "gitdir: ../outside");
    await expect(prepare(join(root, "new"))).rejects.toThrow("candidate-checkout-invalid");
    expect(await readdir(checkout)).toEqual([".git"]);
    expect(await readdir(root)).toEqual(["keep"]);
  });
});
