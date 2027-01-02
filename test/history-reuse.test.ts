import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { readCommittedBlobs, readCommittedHistory, readCommittedTree } from "../scripts/maintenance/history";
import { SNAPSHOT_DIR, SUPPORTED_HOSTS, snapshotPath, type SupportedHostRecord } from "../scripts/maintenance/paths";
import { catalogDelta, changedCatalogRequirements, collectCoverageAndDrift, measurementChanges, semanticPreflight } from "../scripts/maintenance/semantic";
import { fixtureGit } from "./maintenance-runtime-fixture";

function repository() {
  const root = mkdtempSync(join(tmpdir(), "history-bytes-"));
  const git = (...args: string[]) => fixtureGit(root, args);
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  return { root, git, commit };
}

test("batch binds binary and empty blobs to literal paths; matching index metadata cannot hide edits", async () => {
  const { root, git, commit } = repository();
  try {
    mkdirSync(join(root, "scripts"));
    const path = "scripts/данные 1.bin";
    const bytes = Buffer.from([0, 0xff, 10, 13, 0, 10]);
    writeFileSync(join(root, path), bytes);
    writeFileSync(join(root, "scripts/empty"), "");
    writeFileSync(join(root, "outside"), "not measured");
    const sha = commit();
    const blobs = readCommittedTree(root, sha, ["scripts", "absent.toml"]);
    expect([...blobs.keys()].sort()).toEqual(["scripts/empty", path]);
    expect(blobs.get(path)).toEqual(bytes);
    expect(blobs.get("scripts/empty")?.byteLength).toBe(0);
    expect(() => readCommittedBlobs(root, "HEAD", [path])).toThrow();
    expect(() => readCommittedBlobs(root, sha.slice(0, 8), [path])).toThrow();
    expect(() => readCommittedBlobs(root, sha, ["scripts"])).toThrow();
    expect(() => readCommittedBlobs(root, sha, [path, "missing"])).toThrow();
    expect(() => readCommittedBlobs(root, sha, ["scripts/../outside"])).toThrow();
    expect(() => readCommittedTree(root, sha, ["scripts"], Date.now() - 1)).toThrow();
    expect(await measurementChanges(root, sha)).toEqual([]);
    git("update-index", "--assume-unchanged", path);
    writeFileSync(join(root, path), Buffer.from([0, 0xfe, 10, 13, 0, 10]));
    rmSync(join(root, "scripts/empty"));
    writeFileSync(join(root, "scripts/new.ts"), "");
    expect(await measurementChanges(root, sha)).toEqual(["scripts/empty", "scripts/new.ts", path]);
    expect(readCommittedBlobs(root, sha, [path]).get(path)).toEqual(bytes);
    git("update-index", "--no-assume-unchanged", path);
    const edited = commit();
    git("replace", sha, edited);
    expect(readCommittedBlobs(root, sha, [path]).get(path)).toEqual(bytes);
    expect(readCommittedBlobs(root, edited, [path]).get(path)?.[1]).toBe(0xfe);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test("a second read refuses a validly compressed, same-size substitution under the original Git object name", () => {
  const { root, git, commit } = repository();
  try {
    writeFileSync(join(root, "a"), "good");
    const sha = commit();
    const oid = git("rev-parse", `${sha}:a`);
    expect(readCommittedBlobs(root, sha, ["a"]).get("a")?.toString()).toBe("good");
    const object = join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2));
    chmodSync(object, 0o600);
    rmSync(object);
    writeFileSync(object, deflateSync(Buffer.from("blob 4\0evil")), { flag: "wx" });
    expect(() => readCommittedBlobs(root, sha, ["a"])).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const source = { tab: "Tools", group: null, label: "Run", description: "Run {name}", warning: null, options: null };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const sourceHash = digest(JSON.stringify(source));
function writeVersion(root: string, version: string, change?: (text: string) => string): SupportedHostRecord {
  const platforms = ["win32", "darwin", "linux"];
  const baselines: Record<string, string> = {};
  for (const platform of platforms) {
    const text = JSON.stringify({ version, platform, settings: { task: { sourceHash, ...source } } });
    const bytes = platform === "linux" && change ? change(text) : text;
    writeFileSync(join(root, snapshotPath(version, platform)), bytes);
    baselines[platform] = digest(bytes);
  }
  return { version, package: `omp-host-${version.replaceAll(".", "")}`, platforms, baselines };
}

test("rotated history preserves manifest order on both sides and rechecks every path, hash and JSON key", () => {
  const { root, commit } = repository();
  try {
    mkdirSync(join(root, SNAPSHOT_DIR), { recursive: true });
    const old = writeVersion(root, "1.0.0");
    const before = { schemaVersion: 1, versions: [old] };
    const base = commit();
    const added = writeVersion(root, "1.1.0");
    const after = { schemaVersion: 1, versions: [added], historical: [old] };
    const head = commit();
    const history = readCommittedHistory(root, head, after, base, before);
    const ids = history.snapshots.map(s => `${s.version}:${s.platform}`);
    expect(ids).toEqual(["1.1.0:win32", "1.1.0:darwin", "1.1.0:linux", "1.0.0:win32", "1.0.0:darwin", "1.0.0:linux"]);
    expect(history.baseSnapshots.map(s => `${s.version}:${s.platform}`)).toEqual(["1.0.0:win32", "1.0.0:darwin", "1.0.0:linux"]);
    // Disjoint platform records may share the same translation, and must not overwrite each other in the index.
    const translationHash = "b".repeat(64);
    const entry = { path: "task", sourceHash, translationHash, observedIn: ["1.0.0"] };
    const split = [{ ...entry, platforms: ["win32"] }, { ...entry, platforms: ["darwin"] }] as const;
    expect(catalogDelta([{ ...entry, platforms: ["win32", "darwin"] }], split, history.snapshots, history.baseSnapshots)).toEqual({ variants: [] });
    expect(catalogDelta([{ ...entry, platforms: ["win32", "darwin", "linux"] }], split, history.snapshots, history.baseSnapshots))
      .toEqual({ variants: [{ path: "task", sourceHash, translationHash, platforms: ["darwin", "linux", "win32"] }] });
    const wrong = { ...old, baselines: { ...old.baselines, linux: "0".repeat(64) } };
    expect(() => readCommittedHistory(root, head, after, base, { ...before, versions: [wrong] })).toThrow();
    for (const [change, error] of [
      [(text: string) => text.replace('"Run"', '"Bad"'), "snapshot-source-hash-mismatch"],
      [(text: string) => text.replace('"linux"', '"win32"'), "snapshot-identity-invalid"],
      [(text: string) => text.replace('{"version"', '{"versi\\u006fn":"1.1.0","version"'), "json-duplicate-key"],
    ] as const) {
      const modified = writeVersion(root, "1.1.0", change);
      const revision = commit();
      expect(() => readCommittedHistory(root, revision, { ...after, versions: [modified] }, base, before)).toThrow(error);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test("a worktree edit to a historical-only source is visible even with the same base and an active-only window", async () => {
  const { root, commit } = repository();
  try {
    mkdirSync(join(root, SNAPSHOT_DIR), { recursive: true });
    mkdirSync(join(root, "src/translations"), { recursive: true });
    const old = writeVersion(root, "1.0.0");
    const active = writeVersion(root, "1.1.0", text => text.replace('"task"', '"newTask"'));
    const support = { schemaVersion: 1, versions: [active], historical: [old] };
    writeFileSync(join(root, SUPPORTED_HOSTS), JSON.stringify(support));
    const variant = { sourceHash, label: "Запуск", description: "Запуск {name}", platforms: ["linux"], observedIn: ["1.0.0"] };
    writeFileSync(join(root, "src/translations/ru-catalog.json"), JSON.stringify({ locale: "ru", settings: { task: { variants: [variant] } } }));
    const base = commit();
    expect(await changedCatalogRequirements(root, base, ["1.1.0"])).toEqual({ variants: [] });
    writeVersion(root, "1.0.0", text => text.replace('"Run"', '"Bad"'));
    expect(await changedCatalogRequirements(root, base, ["1.1.0"])).toEqual({ failure: "historical-snapshot-changed:1.0.0-linux" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a warm preflight rechecks actual bytes, candidate hashes, and source metadata rather than trusting the prior result", async () => {
  const { root, commit } = repository();
  try {
    mkdirSync(join(root, SNAPSHOT_DIR), { recursive: true });
    mkdirSync(join(root, "src/translations"), { recursive: true });
    const old = writeVersion(root, "1.0.0");
    const variant = { sourceHash, label: "Запуск", description: "Запуск {name}", platforms: ["linux"], observedIn: ["1.0.0"] };
    writeFileSync(join(root, "src/translations/ru-catalog.json"), JSON.stringify({ locale: "ru", settings: { task: { variants: [variant] } } }));
    writeFileSync(join(root, "bun.lock"), "{}");
    const writeSupport = (added?: SupportedHostRecord) => {
      const versions = added ? [old, added] : [old];
      const range = versions.map(row => row.version).join(" || ");
      const pin = versions.at(-1)!.version;
      const devDependencies: Record<string, string> = {};
      for (const name of ["coding-agent", "natives", "utils", "tui"]) devDependencies[`@oh-my-pi/pi-${name}`] = pin;
      for (const row of versions) devDependencies[row.package] = `npm:@oh-my-pi/pi-coding-agent@${row.version}`;
      writeFileSync(join(root, "package.json"), JSON.stringify({
        version: added ? "0.2.0" : "0.1.0", packageManager: `bun@${Bun.version}`, devDependencies,
        peerDependencies: { "@oh-my-pi/pi-coding-agent": range, "@oh-my-pi/pi-utils": range },
      }));
      writeFileSync(join(root, SUPPORTED_HOSTS), JSON.stringify({ schemaVersion: 1, versions, historical: [] }));
    };
    writeSupport();
    const base = commit();
    writeSupport(writeVersion(root, "1.1.0"));
    const first = await semanticPreflight(root, base, "1.1.0");
    if ("failure" in first) throw new Error(first.failure);
    const task = first.transition.baseSnapshots[0]!.settings.task!;
    expect(Reflect.set(task, "label", "stale")).toBe(false);
    const warm = await semanticPreflight(root, base, "1.1.0", first);
    if ("failure" in warm) throw new Error(warm.failure);
    expect(warm.transition.baseSnapshots[0]!.settings.task).toBe(task);
    expect(warm.transition.afterSnapshots.map(s => s.version)).toEqual(["1.0.0", "1.0.0", "1.0.0", "1.1.0", "1.1.0", "1.1.0"]);
    writeVersion(root, "1.0.0", text => text + "\n");
    expect(await semanticPreflight(root, base, "1.1.0", first)).toEqual({ failure: "historical-snapshot-changed:1.0.0-linux" });
    writeVersion(root, "1.0.0");
    const changed = writeVersion(root, "1.1.0", text => text.replace('"Run"', '"Bad"'));
    expect(await semanticPreflight(root, base, "1.1.0", first)).toEqual({ failure: "candidate-snapshot-source-mismatch:1.1.0-linux" });
    writeSupport(changed);
    expect(await semanticPreflight(root, base, "1.1.0", first)).toEqual({ failure: "candidate-snapshot-source-mismatch:1.1.0-linux" });
    const revised = digest(JSON.stringify({ ...source, label: "New" }));
    writeSupport(writeVersion(root, "1.1.0", text => text.replace('"Run"', '"New"').replace(sourceHash, revised)));
    const fresh = await semanticPreflight(root, base, "1.1.0", first);
    if ("failure" in fresh) throw new Error(fresh.failure);
    expect(fresh.transition.afterSnapshots.at(-1)?.settings.task?.label).toBe("New");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test("a successful CLI cannot substitute the last foreign pair or hide a malformed drift list", async () => {
  const root = mkdtempSync(join(tmpdir(), "history-matrix-"));
  try {
    mkdirSync(join(root, "scripts"));
    // Fixture CLIs emit the actual wire schema, including a deliberately wrong last row at exit 0.
    const foreign = process.platform === "win32" ? "linux" : "win32";
    const versions = ["1.0.0", "1.1.0", "1.2.0"];
    const selection = `
      const args = process.argv.slice(2);
      const platform = args.at(-1);
      const versions = args.length === 1 ? ["1.0.0", "1.1.0", "1.2.0"] : [args[0]];
      const pairs = versions.map(hostVersion => ({hostVersion, platform, installedPanel:false, ok:true,
        evidence: platform === process.platform ? "native-package-registry" : "source-derived"}));
      const corrupt = platform === ${JSON.stringify(foreign)};
    `;
    writeFileSync(join(root, "scripts/check-coverage.ts"), selection + `
      for (const pair of pairs) pair.report = { totalUiSettings:1, translatedSettings:1, completeSettings:1, partialSettings:0,
        stalePaths:[], partialPaths:[], untranslatedPaths:[], sourceHashMismatches:[], optionMismatches:[] };
      console.log(JSON.stringify({ locale:"ru", ok:true, pairs }));`);
    const drift = selection + `
      for (const pair of pairs) Object.assign(pair, { baseline:"test/fixtures/host-snapshots/" + pair.hostVersion + "-" + platform + ".json",
        addedPaths:[], removedPaths:[], changedPaths:[] });`;
    for (const fault of ['pairs.at(-1).hostVersion = "1.0.0"', 'pairs.at(-1).changedPaths = ""']) {
      writeFileSync(join(root, "scripts/diff-upstream.ts"), drift + `
        if (corrupt) ${fault};
        console.log(JSON.stringify({ok:true, pairs}));`);
      expect(await collectCoverageAndDrift(root, versions)).toEqual({ failure: `drift-run-failed:1.2.0-${foreign}` });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
