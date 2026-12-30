import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readLocalState } from "../scripts/maintenance/local-state";
import { withOwnedTemp } from "../scripts/owned-temp";

const base = "b".repeat(40), head = "a".repeat(40), repository = "narimanisakhanov-creator/omp-settings-ru";
const version = "0.10.0", candidateVersion = "19.9.0";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

// Only the child loads this transport. No live GitHub, model, install or release adapters are in the snapshot.
const offline = String.raw`
import assert from "node:assert/strict";
import subprocess from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateBundle, writeBundleManifest } from "./maintenance/actions-bundle";
const deny = () => { throw Error("local-unexpected-io"); };
globalThis.fetch = Bun.spawn = deny;
for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) subprocess[key] = deny;
const base = "${base}", head = "${head}";
Bun.spawnSync = (cmd, options) => {
  assert.deepEqual(cmd, ["git", "checkout", "--detach", "--quiet", head]);
  writeFileSync(join(options.cwd, "HEAD"), head);
  return {exitCode: 0, stdout: Buffer.alloc(0)};
};
if (process.env.TICK_TIME) Date.now = () => Number(process.env.TICK_TIME);
const event = name => process.stderr.write(name + " ");
const origin = existsSync("origin.json") ? JSON.parse(readFileSync("origin.json", "utf8")) : { main: base, served: {sha: base, version: "0.9.0"} };
export const REPOSITORY = "${repository}";
export const mainSha = () => origin.main;
export const readPublicChannel = () => origin.served;
export const acceptedJSON = (sha, path) => path === "package.json" ? {
  name: "omp-settings-ru", private: true, packageManager: "bun@" + Bun.version, version: sha === base ? "0.9.0" : "0.10.0",
  devDependencies: {"@oh-my-pi/pi-coding-agent": sha === base ? "19.8.0" : "19.9.0"},
} : {};
export const nextLocalVersion = pkg => pkg.devDependencies["@oh-my-pi/pi-coding-agent"] === "19.8.0" ? "19.9.0" : undefined;
export const checkPublisher = () => assert(process.argv.includes("--apply"));
export const requireLocalGitleaks = checkPublisher;
export function cloneAccepted(checkout) {
  writeFileSync(join(checkout, "HEAD"), origin.main);
  return {checkout, policy: {repository: REPOSITORY}};
}
export async function prepareLocalCandidate(_, path, baseSha, upstreamVersion, policy, enter) {
  event("prepare"); await enter("prepare");
  mkdirSync(path);
  writeFileSync(join(path, "input.json"), JSON.stringify({ snapshots: [] }));
  if (process.env.TICK_FAULT === "pause") writeFileSync(join(process.env.LOCALAPPDATA, "omp-settings-ru/maintenance/PAUSED"), "");
  event("translate"); await enter("translate");
  if (process.env.TICK_FAULT === "translate") throw Error("model-http-400");
  event("verify"); await enter("verify");
  await writeBundleManifest(path, {schemaVersion: 1, repository: policy.repository, runId: "1", runAttempt: "1",
    baseSha, upstreamVersion, releaseVersion: "0.10.0", semanticReview: "disabled", headSha: head, files: []});
  if (process.env.TICK_FAULT === "ipc") throw Error("candidate-worker-failed");
  if (process.env.TICK_FAULT === "killed") process.exit(17);
  return head;
}
export async function recoverLocalCandidate(_, path, baseSha, version) {
  event("recover");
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

async function install(root: string) {
  const sources: Record<string, string> = { "offline.ts": offline };
  for (const file of ["maintenance-local", "owned-temp", "marketplace-catalog", "release-actions", "maintenance/local-state",
    "maintenance/actions-bundle", "maintenance/diagnostics", "maintenance/json", "maintenance/outcome", "maintenance/paths", "maintenance/policy"]) {
    sources[file + ".ts"] = await readFile(join(import.meta.dir, "../scripts", file + ".ts"), "utf8");
  }
  for (const file of ["local-release-check", "local-publish", "maintenance/local-git", "maintenance/local-candidate"]) {
    sources[file + ".ts"] = `export * from "${file.includes("/") ? ".." : "."}/offline";`;
  }
  const files = Object.fromEntries(Object.entries(sources).map(([name, text]) => ["scripts/" + name, hash(text)]));
  const config = JSON.stringify({ schemaVersion: 2, repository, branch: "main", acceptedSha: base, files });
  const anchor = join(root, "trusted", hash(config)), scripts = join(anchor, "snapshot", "scripts");
  await mkdir(join(scripts, "maintenance"), {recursive: true});
  await writeFile(join(anchor, "config.json"), config);
  await Promise.all(Object.entries(sources).map(([name, text]) => writeFile(join(scripts, name), text)));
  return scripts;
}

async function controller(dir: string) {
  const local = await realpath(dir), root = join(local, "omp-settings-ru", "maintenance");
  const scripts = await install(root);
  const tick = ({dryRun, now, fault, exit = 0}: {dryRun?: boolean; now?: number; fault?: "translate" | "preflight" | "push" | "ipc" | "killed" | "pause" | "partial"; exit?: number} = {}) => {
    const mode = dryRun ? "--dry-run" : "--apply";
    const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "--preload", join(scripts, "offline.ts"), join(scripts, "maintenance-local.ts"), mode], {
      cwd: local, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5_000,
      env: { PATH: "", SystemRoot: process.env.SystemRoot, HOME: local, USERPROFILE: local, LOCALAPPDATA: local,
        TMP: local, TEMP: local, TMPDIR: local, OMP_LOCAL_ACCEPTED_SHA: base, TICK_FAULT: fault ?? "", TICK_TIME: now?.toString() ?? "" },
    });
    const output = child.stdout.toString(), effects = child.stderr.toString().trim();
    expect(child.exitCode, output + effects).toBe(exit);
    if (fault === "killed") { expect(output).toBe(""); return {effects}; }
    return { ...JSON.parse(output), effects };
  };
  const noRepeat = async (baseSha: string) => {
    const released = await readLocalState(root);
    expect(released).toEqual({schemaVersion: 1, anchor: base, baseSha, version, ...(baseSha === base ? {candidateVersion} : {}), stage: "released", headSha: head, failures: 0});
    expect(tick()).toEqual({decision: "no-work", baseSha: head, version, effects: ""});
    expect(await readLocalState(root)).toEqual(released);
  };
  return {root, tick, noRepeat};
}

test("dry-run finds a new candidate without writing state, taking a lock or preparing it", () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  expect(tick({dryRun: true})).toEqual({decision: "prepare", baseSha: base, version, candidateVersion, effects: ""});
  expect(await readdir(root)).toEqual(["trusted"]);
}));

test("permanent translation failure discards partial files and blocks another model call", () => withOwnedTemp("tick-", async dir => {
  const {root, tick} = await controller(dir);
  const reason = "model-http-400";
  expect(tick({fault: "translate", exit: 1})).toEqual({decision: "error", baseSha: base, version, reason, effects: "prepare translate"});
  const failed = await readLocalState(root);
  expect(failed).toMatchObject({stage: "translate", failures: 1, candidateVersion, reason});
  expect(failed?.retryAt).toBeUndefined();
  expect((await readdir(root)).filter(name => name.startsWith("bundle-"))).toEqual([]);
  expect(tick({exit: 1})).toEqual({decision: "blocked", baseSha: base, version, candidateVersion, reason, effects: ""});
  expect(await readLocalState(root)).toEqual(failed);
}), 15_000);

for (const fault of ["ipc", "killed"] as const) test(`a sealed candidate survives ${fault} without replaying translation`,
() => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  expect(tick({fault, exit: fault === "ipc" ? 1 : 17}).effects).toBe("prepare translate verify");
  const saved = (await readLocalState(root))!;
  expect(saved.stage).toBe(fault === "ipc" ? "check" : "verify");
  expect(tick({now: saved.retryAt})).toMatchObject({decision: "released", headSha: head,
    effects: "recover recheck preflight push confirmed publish"});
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
  expect(failed.bundleHash).toBe(hash(await readFile(join(bundle, "candidate", "candidate.json"), "utf8")));
  const userFile = join(bundle, "user.txt");
  if (foreign) await writeFile(userFile, "keep me");
  expect(tick({now: failed.retryAt! - 1})).toEqual({decision: "cooldown", baseSha: base, version, reason, effects: ""});
  expect(tick({now: failed.retryAt})).toEqual({decision: "released", baseSha: base, headSha: head, version, candidateVersion,
    ...(foreign ? {reason: "local-bundle-cleanup-failed"} : {}), effects: "recover recheck preflight push confirmed publish"});
  if (foreign) expect(await readFile(userFile, "utf8")).toBe("keep me");
  else expect(await readdir(root)).not.toContain(failed.bundle);
  await noRepeat(base);
}), 15_000);

test("pause during preparation does not consume an attempt or leave a permanent translation block", () => withOwnedTemp("tick-", async dir => {
  const {root, tick, noRepeat} = await controller(dir);
  expect(tick({fault: "pause"})).toMatchObject({decision: "paused", reason: "maintenance-paused", effects: "prepare translate"});
  expect(await readLocalState(root)).toMatchObject({stage: "prepare", failures: 0});
  expect(tick()).toMatchObject({decision: "paused", effects: ""});
  await rm(join(root, "PAUSED"));
  expect(tick()).toMatchObject({decision: "released", headSha: head, effects: "prepare translate verify check preflight push confirmed publish"});
  await noRepeat(base);
}), 15_000);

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
  await rm(join(root, pushed.bundle!, "candidate"), {recursive: true});
  expect(tick({now: pushed.retryAt})).toEqual({decision: "released", baseSha: head, headSha: head, version, candidateVersion,
    effects: "recheck preflight confirmed publish"});
  await noRepeat(head);
}), 15_000);
