import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LocalState } from "../scripts/maintenance/local-state";
import { withOwnedTemp } from "../scripts/owned-temp";

const base = "b".repeat(40), head = "a".repeat(40), repository = "narimanisakhanov-creator/omp-settings-ru";
const version = "0.10.0", candidateVersion = "19.9.0";
const oldAnchor = "c".repeat(40);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

// The synthetic key lives only in the controller child. Inspect public state here, never authorize it.
async function readLocalState(root: string): Promise<LocalState> {
  const { seal, ...state } = JSON.parse(await readFile(join(root, "local-state.json"), "utf8"));
  expect(seal).toMatch(/^[a-f0-9]{64}$/);
  return state;
}

// Only the child loads this transport. No live GitHub, model, install or release adapters are in the snapshot.
const offline = String.raw`
import assert from "node:assert/strict";
import subprocess from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdtemp } from "node:fs/promises";
import { validateBundle, writeBundleManifest } from "./maintenance/actions-bundle";
import { publishStage } from "./maintenance/local-state";
import { openTranslations } from "./maintenance/local-translations";
const deny = () => { throw Error("local-unexpected-io"); };
globalThis.fetch = Bun.spawn = deny;
for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) subprocess[key] = deny;
const base = "${base}";
Bun.spawnSync = (cmd, options) => {
  if (cmd[1] === "merge-base") {
    assert.deepEqual(cmd, ["git", "merge-base", "--is-ancestor", "${oldAnchor}", origin.main]);
    return {exitCode: process.env.TICK_FAULT === "ancestry" ? 1 : 0, stdout: Buffer.alloc(0)};
  }
  if (cmd[1] === "diff") {
    assert.deepEqual(cmd, ["git", "diff", "--name-only", "--no-renames", "${oldAnchor}", origin.main, "--",
      "docs/glossary.md", "src/source.ts", "src/source-templates.ts", "src/translations/ru-catalog.json"]);
    return {exitCode: 0, stdout: Buffer.from(process.env.TICK_FAULT === "inputs" ? "src/source.ts" : "")};
  }
  assert.deepEqual(cmd, ["git", "checkout", "--detach", "--quiet", head]);
  writeFileSync(join(options.cwd, "HEAD"), head);
  return {exitCode: 0, stdout: Buffer.alloc(0)};
};
if (process.env.TICK_TIME) Date.now = () => Number(process.env.TICK_TIME);
const event = name => process.stderr.write(name + " ");
const origin = existsSync("origin.json") ? JSON.parse(readFileSync("origin.json", "utf8")) : { main: base, served: {sha: base, version: "0.9.0"} };
const head = origin.main === "${oldAnchor}" ? "d".repeat(40) : "${head}";
export const REPOSITORY = "${repository}";
export const mainSha = () => origin.main;
export const readPublicChannel = () => origin.served;
export const acceptedJSON = (sha, path) => path === "package.json" ? {
  name: "omp-settings-ru", private: true, packageManager: "bun@" + Bun.version, version: sha === head ? "0.10.0" : "0.9.0",
  devDependencies: {"@oh-my-pi/pi-coding-agent": sha === head ? "19.9.0" : "19.8.0"},
} : {};
export const nextLocalVersion = pkg => pkg.devDependencies["@oh-my-pi/pi-coding-agent"] === "19.8.0" ? "19.9.0" : undefined;
export async function confirmLocalVersion(pinned) {
  assert.equal(pinned, "19.9.0"); event("confirm");
  if (process.env.TICK_FAULT === "companion") throw Error("companion-package-unavailable");
}
export const checkPublisher = () => assert(process.argv.includes("--apply"));
export const requireLocalGitleaks = checkPublisher;
export function cloneAccepted(checkout) {
  writeFileSync(join(checkout, "HEAD"), origin.main);
  return {checkout, policy: {repository: REPOSITORY}};
}
async function translatePaid(baseSha, version, options) {
  const {translateCandidate} = await import(${JSON.stringify(new URL("../scripts/maintenance/translate.ts", import.meta.url).href)});
  const {computeSourceHash} = await import(${JSON.stringify(new URL("../src/source.ts", import.meta.url).href)});
  const source = {tab: "General", group: null, label: "Mode", description: "Delay 5", warning: null, options: null};
  const mode = {...source, sourceHash: computeSourceHash(source)};
  const cache = openTranslations(options.root, baseSha, version, options.retryBlocked, options.checkpoint);
  try {
    const result = await translateCandidate({candidateVersion: version, snapshots: [{version, platform: "win32", settings: {mode}}],
      catalog: {locale: "ru", settings: {}}, progress: cache.progress,
      async request(_, reservation) {
        reservation.begin(); event("buy");
        return {value: {label: "Режим", description: "Задержка 5"}};
      },
    });
    assert.equal(result.catalog.settings.mode.variants[0].description, "Задержка 5");
  } finally { cache.close(); }
}
export async function prepareLocalCandidate(_, path, baseSha, upstreamVersion, policy, enter, model, options) {
  const { stage: start, runId } = options.checkpoint;
  const stages = ["prepare", "translate", "verify"];
  for (const stage of stages.slice(stages.indexOf(start))) {
    await enter(stage); event(stage);
    if (stage === "translate" && process.env.TICK_FAULT === "translate") throw Error("model-http-400");
    if (stage === "translate" && process.env.TICK_FAULT === "denied") throw Error("model-http-402");
    if (stage === "translate" && origin.paid) await translatePaid(baseSha, upstreamVersion, options);
    if (stage === "verify" && process.env.TICK_FAULT === "network") throw Error("github-http-503");
    const work = join(await mkdtemp(join(dirname(path), "work-")), "candidate");
    mkdirSync(work);
    writeFileSync(join(work, "input.json"), JSON.stringify({ snapshots: [] }));
    await writeBundleManifest(work, {schemaVersion: 1, repository: policy.repository, runId, runAttempt: "1",
      baseSha, upstreamVersion, releaseVersion: "0.10.0", semanticReview: "disabled", headSha: stage === "verify" ? head : undefined, files: []});
    assert.match(options.checkpoint.anchor, /^[a-f0-9]{40}$/);
    await publishStage(work, stage, options.checkpoint.anchor);
    if (stage === "prepare" && process.env.TICK_FAULT === "pause") writeFileSync(join(process.env.LOCALAPPDATA, "omp-settings-ru/maintenance/PAUSED"), "");
    if (process.env.TICK_FAULT === "after-" + stage) process.exit(17);
  }
  if (process.env.TICK_FAULT === "ipc") throw Error("candidate-worker-failed");
  if (process.env.TICK_FAULT === "killed") process.exit(17);
  return head;
}
export async function recoverLocalCandidate(_, path, baseSha, version) {
  event("recover");
  if (process.env.TICK_FAULT === "recover") throw Error("candidate-validation-failed");
  const saved = await validateBundle(path);
  assert.equal(saved.baseSha, baseSha); assert.equal(saved.upstreamVersion, version);
  return saved.headSha;
}
export function checkLocalRelease(checkout, staging, checks, commitSha, verified) {
  assert.equal(readFileSync(join(checkout, "HEAD"), "utf8"), commitSha);
  event(verified ? "check" : "recheck");
  return {release: {commitSha, version: "0.10.0", hostVersion: "19.9.0", tag: "v0.10.0"}};
}
export function preflightLocalRelease() {
  event("preflight");
  if (process.env.TICK_FAULT === "preflight") throw Error("release-github-response-invalid");
}
export function pushReleaseRefs(_, before, after, tag) {
  assert.deepEqual([before, after, tag], [origin.main, head, "v0.10.0"]);
  if (origin.main === after && origin.tag === tag) return;
  event("push");
  origin.main = after;
  if (process.env.TICK_FAULT !== "partial") origin.tag = tag;
  writeFileSync("origin.json", JSON.stringify(origin));
  if (process.env.TICK_FAULT === "partial") throw Error("local-push-tag-missing");
  if (process.env.TICK_FAULT === "push") throw Error("local-push-not-confirmed");
}
let confirmed;
export function releaseRefs(_, tag) {
  if (origin.tag === tag) confirmed = origin.main;
  return {mainSha: origin.main, tagSha: confirmed};
}
export function checkPublishedSource(_, checked) {
  assert.equal(confirmed, checked.release.commitSha); event("confirmed");
}
export async function publishLocalRelease(release, guard) {
  await guard(); event("publish");
  origin.served = {sha: release.commitSha, version: release.version};
  writeFileSync("origin.json", JSON.stringify(origin));
  return "released";
}`;

async function install(root: string, acceptedSha: string) {
  const sources: Record<string, string> = { "offline.ts": offline };
  for (const file of ["maintenance-local", "owned-temp", "marketplace-catalog", "release-actions", "maintenance/local-state",
    "maintenance/actions-bundle", "maintenance/diagnostics", "maintenance/json", "maintenance/outcome", "maintenance/paths", "maintenance/policy",
    "maintenance/local-cache-seal", "maintenance/local-progress", "maintenance/local-translations"]) {
    sources[file + ".ts"] = await readFile(join(import.meta.dir, "../scripts", file + ".ts"), "utf8");
  }
  for (const file of ["local-release-check", "local-publish", "maintenance/local-git", "maintenance/local-candidate"]) {
    sources[file + ".ts"] = `export * from "${file.includes("/") ? ".." : "."}/offline";`;
  }
  const files = Object.fromEntries(Object.entries(sources).map(([name, text]) => ["scripts/" + name, hash(text)]));
  const config = JSON.stringify({ schemaVersion: 2, repository, branch: "main", acceptedSha, files });
  const anchor = join(root, "trusted", hash(config)), scripts = join(anchor, "snapshot", "scripts");
  await mkdir(join(scripts, "maintenance"), {recursive: true});
  await writeFile(join(anchor, "config.json"), config);
  await Promise.all(Object.entries(sources).map(([name, text]) => writeFile(join(scripts, name), text)));
  return scripts;
}

async function controller(dir: string, acceptedSha = base) {
  const local = await realpath(dir), root = join(local, "omp-settings-ru", "maintenance");
  let scripts = await install(root, acceptedSha);
  const reinstall = async () => {
    acceptedSha = base;
    scripts = await install(root, acceptedSha);
  };
  const tick = ({dryRun, now, fault, exit = 0, retry = false, key = "a".repeat(64)}: {
    dryRun?: boolean; now?: number; retry?: boolean; key?: string; exit?: number;
    fault?: "translate" | "preflight" | "push" | "ipc" | "killed" | "pause" | "partial" | "after-prepare" | "after-translate" | "network" | "denied" | "ancestry" | "recover" | "companion" | "inputs";
  } = {}) => {
    const mode = dryRun ? "--dry-run" : "--apply";
    const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "--preload", join(scripts, "offline.ts"), join(scripts, "maintenance-local.ts"), mode, ...(retry ? ["--retry-blocked"] : [])], {
      cwd: local, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5_000,
      env: { PATH: "", SystemRoot: process.env.SystemRoot, HOME: local, USERPROFILE: local, LOCALAPPDATA: local,
        TMP: local, TEMP: local, TMPDIR: local, OMP_LOCAL_ACCEPTED_SHA: acceptedSha, OMP_LOCAL_CACHE_SECRET: key, TICK_FAULT: fault ?? "", TICK_TIME: now?.toString() ?? "" },
    });
    const output = child.stdout.toString(), effects = child.stderr.toString().trim();
    expect(child.exitCode, output + effects).toBe(exit);
    if (exit === 17) { expect(output).toBe(""); return {effects}; }
    return { ...JSON.parse(output), effects };
  };
  const noRepeat = async (baseSha: string) => {
    const released = await readLocalState(root);
    expect(released).toEqual({schemaVersion: 1, anchor: base, baseSha, version, ...(baseSha === base ? {candidateVersion} : {}), stage: "released", headSha: head, failures: 0});
    expect(tick()).toEqual({decision: "no-work", baseSha: head, version, effects: ""});
    expect(await readLocalState(root)).toEqual(released);
  };
  return {root, tick, noRepeat, reinstall};
}

test("dry-run finds a new candidate without writing state, taking a lock or preparing it", () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  expect(tick({dryRun: true, key: ""})).toEqual({decision: "prepare", baseSha: base, version, candidateVersion, effects: ""});
  expect(await readdir(root)).toEqual(["trusted"]);
}));

test("one admitted apply records its stages and terminal result; polling does not start another timeline", () => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  expect(tick().decision).toBe("released");
  await noRepeat(base);
  const runs = await readdir(join(root, "progress"));
  expect(runs).toHaveLength(1);
  const log = await readFile(join(root, "progress", runs[0]!, "timings.jsonl"), "utf8");
  const stages = log.trim().split("\n").map(line => JSON.parse(line).stage);
  expect(stages.filter((stage, index) => stage !== stages[index - 1])).toEqual([
    "starting", "preflight", "clone", "prepare", "translate", "verify", "check", "push", "publish", "released",
  ]);
  expect(log).not.toContain("a".repeat(64));
}), 15_000);
test("permanent translation failure keeps the prepared input but blocks another model call", () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  const reason = "model-http-400";
  expect(tick({fault: "translate", exit: 1})).toEqual({decision: "error", baseSha: base, version, reason, effects: "prepare translate"});
  const failed = await readLocalState(root);
  expect(failed).toMatchObject({stage: "translate", failures: 1, candidateVersion, reason});
  expect(failed?.retryAt).toBeUndefined();
  expect(await readdir(join(root, failed.bundle!))).toEqual(["prepare"]);
  expect(tick({exit: 1})).toEqual({decision: "blocked", baseSha: base, version, candidateVersion, reason, effects: ""});
  expect(await readLocalState(root)).toEqual(failed);
}), 15_000);

for (const [fault, remaining] of [["after-prepare", "translate verify"], ["after-translate", "verify"]] as const) {
  test(`a worker lost ${fault} resumes only unfinished stages in a new tick`, () => withOwnedTemp("tick-", async dir => {
    const {root, tick, noRepeat} = await controller(dir);
    expect(tick({fault, exit: 17}).effects).toBe(fault === "after-prepare" ? "prepare" : "prepare translate");
    const saved = await readLocalState(root);
    expect(tick({dryRun: true})).toMatchObject({decision: "prepare", effects: "confirm"});
    expect(await readLocalState(root)).toEqual(saved);
    expect(tick()).toMatchObject({decision: "released", effects: `confirm ${remaining} check preflight push confirmed publish`});
    await noRepeat(base);
  }), 15_000);
}

test("loss of network in verification preserves the translated input, cooldown and ordinary failure budget", () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  expect(tick({fault: "network", exit: 1}).effects).toBe("prepare translate verify");
  const once = await readLocalState(root);
  expect(once).toMatchObject({stage: "verify", failures: 1, reason: "github-http-503"});
  expect(tick({now: once.retryAt! - 1})).toMatchObject({decision: "cooldown", effects: ""});
  expect(tick({now: once.retryAt, fault: "network", exit: 1}).effects).toBe("confirm verify");
  expect(await readLocalState(root)).toMatchObject({failures: 2, bundleHash: once.bundleHash});
  expect(tick({exit: 1})).toMatchObject({decision: "blocked", effects: ""});
  expect(tick({retry: true})).toMatchObject({decision: "released", effects: "confirm verify check preflight push confirmed publish"});
}), 15_000);

test("access denial keeps the prepared input and resumes translation without spending a failure", () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  expect(tick({fault: "denied", exit: 1}).effects).toBe("prepare translate");
  const denied = await readLocalState(root);
  expect(denied).toMatchObject({stage: "translate", failures: 0});
  expect(tick({now: denied.retryAt})).toMatchObject({decision: "released", effects: "confirm translate verify check preflight push confirmed publish"});
}), 15_000);

for (const tamper of ["key", "state", "bundle", "seal"] as const) test(`untrusted ${tamper} cannot authorize work or publication`, () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  tick({fault: "after-translate", exit: 17});
  const saved = await readLocalState(root);
  const stage = join(root, saved.bundle!, "translate");
  const file = join(root, "local-state.json");
  if (tamper === "bundle") await writeFile(join(stage, "candidate", "input.json"), "{}");
  if (tamper === "seal") await writeFile(join(stage, "seal"), "0".repeat(64));
  if (tamper === "state") await writeFile(file, JSON.stringify({...JSON.parse(await readFile(file, "utf8")), failures: 4}));
  const before = await readFile(file, "utf8");
  expect(tick({exit: 1, retry: true, key: tamper === "key" ? "d".repeat(64) : undefined})).toMatchObject({decision: "error", effects: ""});
  expect(await readFile(file, "utf8")).toBe(before);
}), 15_000);
for (const fault of ["ipc", "killed"] as const) test(`a sealed candidate survives ${fault} without replaying translation`,
() => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  expect(tick({fault, exit: fault === "ipc" ? 1 : 17}).effects).toBe("prepare translate verify");
  const saved = (await readLocalState(root))!;
  expect(saved.stage).toBe(fault === "ipc" ? "check" : "verify");
  expect(tick({now: saved.retryAt})).toMatchObject({decision: "released", headSha: head,
    effects: "confirm recover recheck preflight push confirmed publish"});
  await noRepeat(base);
}), 15_000);

for (const foreign of [false, true]) test(foreign
  ? "recovery preserves unrelated files and reports cleanup failure without losing release success"
  : "failed preflight reuses the verified candidate, publishes once and removes the bundle",
() => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  const reason = "release-github-response-invalid";
  expect(tick({fault: "preflight", exit: 1})).toEqual({decision: "error", baseSha: base, version, reason, effects: "prepare translate verify check preflight"});
  const failed = (await readLocalState(root))!;
  expect(failed).toMatchObject({stage: "check", headSha: head, failures: 1, candidateVersion, reason});
  const bundle = join(root, failed.bundle!);
  expect(failed.bundleHash).toBe(hash(await readFile(join(bundle, "verify", "candidate", "candidate.json"), "utf8")));
  const userFile = join(bundle, "user.txt");
  if (foreign) await writeFile(userFile, "keep me");
  expect(tick({now: failed.retryAt! - 1})).toEqual({decision: "cooldown", baseSha: base, version, reason, effects: ""});
  expect(tick({now: failed.retryAt})).toEqual({decision: "released", baseSha: base, headSha: head, version, candidateVersion,
    ...(foreign ? {reason: "local-bundle-cleanup-failed"} : {}), effects: "confirm recover recheck preflight push confirmed publish"});
  if (foreign) expect(await readFile(userFile, "utf8")).toBe("keep me");
  else expect(await readdir(root)).not.toContain(failed.bundle);
  await noRepeat(base);
}), 15_000);

test("pause during preparation does not consume an attempt or leave a permanent translation block", () => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  expect(tick({fault: "pause"})).toMatchObject({decision: "paused", reason: "maintenance-paused", effects: "prepare"});
  expect(await readLocalState(root)).toMatchObject({stage: "translate", failures: 0});
  expect(tick()).toMatchObject({decision: "paused", effects: ""});
  await rm(join(root, "PAUSED"));
  expect(tick()).toMatchObject({decision: "released", headSha: head, effects: "confirm translate verify check preflight push confirmed publish"});
  await noRepeat(base);
}), 15_000);

test("technical migration retains a signed empty ledger and the verification budget, refusing any input drift first", () => withOwnedTemp("tick-", async dir => {
  const {root, tick, reinstall} = await controller(dir, oldAnchor);
  const origin = (main: string) => writeFile(join(dir, "origin.json"), JSON.stringify({main, served: {sha: main, version: "0.9.0"}}));
  await origin(oldAnchor);
  expect(tick({fault: "network", exit: 1})).toMatchObject({reason: "github-http-503", effects: "prepare translate verify"});
  const previous = await readLocalState(root);
  expect(previous).toMatchObject({baseSha: oldAnchor, failures: 1, stage: "verify"});
  await origin(base);
  await reinstall();
  expect(tick({now: previous.retryAt! - 1})).toMatchObject({decision: "cooldown", effects: ""});
  expect(tick({now: previous.retryAt, fault: "inputs", exit: 1})).toMatchObject({reason: "local-translation-inputs-changed", effects: "confirm"});
  expect(await readLocalState(root)).toEqual(previous);
  expect(tick({now: previous.retryAt, fault: "network", exit: 1})).toMatchObject({reason: "github-http-503", effects: "confirm prepare translate verify"});
  expect(await readLocalState(root)).toMatchObject({baseSha: base, fromBase: oldAnchor, ledger: previous.ledger, failures: 2, stage: "verify"});
  expect(tick({exit: 1})).toMatchObject({decision: "blocked", effects: ""});
}), 20_000);

test("a technical commit after failed preflight rebuilds the head, not the paid translation or retry budget", () => withOwnedTemp("tick-", async dir => {
  const {root, tick, reinstall, noRepeat} = await controller(dir, oldAnchor);
  const origin = (main: string) => writeFile(join(dir, "origin.json"), JSON.stringify({main, paid: true, served: {sha: main, version: "0.9.0"}}));
  await origin(oldAnchor);
  expect(tick({fault: "preflight", exit: 1})).toMatchObject({reason: "release-github-response-invalid", effects: "prepare translate buy verify check preflight"});
  const prior = await readLocalState(root);
  expect(prior).toMatchObject({stage: "check", headSha: "d".repeat(40), failures: 1, candidateVersion});
  await origin(base);
  await reinstall();
  expect(tick({now: prior.retryAt! - 1})).toMatchObject({decision: "cooldown", effects: ""});
  expect(await readLocalState(root)).toEqual(prior);
  expect(tick({now: prior.retryAt, fault: "preflight", exit: 1})).toMatchObject({reason: "release-github-response-invalid",
    effects: "confirm prepare translate verify check preflight"});
  const rebuilt = await readLocalState(root);
  expect(rebuilt).toMatchObject({baseSha: base, headSha: head, stage: "check", candidateVersion, failures: 2, fromBase: oldAnchor, ledger: prior.ledger});
  expect(rebuilt.bundle).not.toBe(prior.bundle);
  expect(tick({now: rebuilt.retryAt})).toMatchObject({decision: "released", headSha: head, effects: "confirm recover recheck preflight push confirmed publish"});
  await noRepeat(base);
}), 20_000);

test("a forged verify receipt cannot replace the original state or reach the recovery worker", () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  tick({fault: "preflight", exit: 1});
  const saved = await readLocalState(root);
  await writeFile(join(root, saved.bundle!, "verify", "seal"), "0".repeat(64));
  expect(tick({now: saved.retryAt, exit: 1})).toMatchObject({reason: "local-candidate-seal-invalid", effects: "confirm"});
  expect(await readLocalState(root)).toEqual(saved);
}), 15_000);

for (const [fault, remaining] of [["after-prepare", "translate verify check"], ["after-translate", "verify check"], ["killed", "recover recheck"]] as const) {
  test(`reinstall after ${fault} authenticates the original receipts and survives a lost push acknowledgement`, () => withOwnedTemp("tick-", async dir => {
    const {root, tick, reinstall, noRepeat} = await controller(dir, oldAnchor);
    await writeFile(join(root, "local-state.json"), JSON.stringify({schemaVersion: 1, anchor: oldAnchor, baseSha: oldAnchor,
      headSha: base, version: "0.9.0", stage: "released", failures: 0}));
    tick({fault, exit: 17});
    const prior = await readLocalState(root);
    await reinstall();
    expect(tick({fault: "companion", exit: 1})).toMatchObject({reason: "companion-package-unavailable", effects: "confirm"});
    expect(tick({fault: "ancestry", exit: 1})).toMatchObject({reason: "git-operation-refused:merge-base", effects: "confirm"});
    expect(await readLocalState(root)).toEqual(prior);
    if (fault === "killed") {
      expect(tick({fault: "recover", exit: 1})).toMatchObject({reason: "candidate-validation-failed", effects: "confirm recover"});
      expect(await readLocalState(root)).toMatchObject({anchor: oldAnchor, bundle: prior.bundle, failures: 1});
    }
    expect(tick({fault: "push", exit: 1, now: (await readLocalState(root)).retryAt})).toMatchObject({
      reason: "local-push-not-confirmed", effects: `confirm ${remaining} preflight push`,
    });
    const pushed = await readLocalState(root);
    expect(pushed).toMatchObject({anchor: base, receiptAnchor: oldAnchor, bundle: prior.bundle, stage: "push"});
    expect(tick({now: pushed.retryAt})).toMatchObject({decision: "released", effects: "recheck preflight confirmed publish"});
    expect(await readdir(root)).not.toContain(prior.bundle);
    await noRepeat(head);
  }), 20_000);
}

test("a partial push resumes at the accepted main, creates its missing tag and publishes once", () => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  expect(tick({fault: "partial", exit: 1})).toMatchObject({decision: "error", reason: "local-push-tag-missing", effects: "prepare translate verify check preflight push"});
  const pushed = (await readLocalState(root))!;
  expect(tick({now: pushed.retryAt})).toMatchObject({decision: "released", baseSha: head, headSha: head, effects: "recheck preflight push confirmed publish"});
  await noRepeat(head);
}), 15_000);

test("lost push acknowledgement and missing candidate resume from the advanced main without pushing again", () => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  expect(tick({fault: "push", exit: 1})).toEqual({decision: "error", baseSha: base, version, reason: "local-push-not-confirmed",
    effects: "prepare translate verify check preflight push"});
  const pushed = (await readLocalState(root))!;
  expect(pushed).toMatchObject({stage: "push", headSha: head, failures: 1, candidateVersion});
  expect(pushed.retryAt).toBeGreaterThan(0);
  await rm(join(root, pushed.bundle!, "verify", "candidate"), {recursive: true});
  expect(tick({now: pushed.retryAt})).toEqual({decision: "released", baseSha: head, headSha: head, version, candidateVersion,
    effects: "recheck preflight confirmed publish"});
  await noRepeat(head);
}), 15_000);
