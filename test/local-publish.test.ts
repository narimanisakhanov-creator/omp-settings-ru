import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preflightLocalRelease, publishLocalRelease, readPublicChannel } from "../scripts/local-publish";
import type { LocalReleaseAssets } from "../scripts/local-release-assets";
import { buildMarketplaceCatalog } from "../scripts/marketplace-catalog";

const owner = "narimanisakhanov-creator";
const repository = `${owner}/omp-settings-ru`;
const sha = "b".repeat(40);
const tag = "v1.1.0";
const notes = "## 1.1.0\n\nПоддержка OMP 19.8.14";
const title = `omp-settings-ru ${tag} — Поиск настроек на русском / Search OMP settings in Russian`;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const published = "2026-10-11T00:00:00Z";

function bundle(version: string, commitSha: string, id: number) {
  const catalog = buildMarketplaceCatalog({ version, commitSha, repository, description: "Русский перевод панели /settings OMP" });
  const archive = `omp-settings-ru-${version}.tgz`;
  const files = new Map([[archive, `archive ${version}`], ["SHA256SUMS", `${digest(`archive ${version}`)}  ${archive}\n`],
    ["marketplace.json", JSON.stringify(catalog, null, 2) + "\n"]]);
  const assets = [...files].map(([name, text], i) => ({ id: 10 * id + i, name, state: "uploaded", digest: `sha256:${digest(text)}` }));
  const row = { id, tag_name: `v${version}`, draft: false, prerelease: false, published_at: published as string | null,
    author: { login: owner, type: "User" }, target_commitish: commitSha, name: title, body: notes, assets: [...assets] };
  return { files, row, catalog, assets, commitSha };
}

let directory: string;
afterEach(async () => {
  mock.restore();
  if (directory) await rm(directory, { recursive: true, force: true });
});

// Replace only gh and the anonymous download boundary. The release list, asset bytes and
// public alias move independently, as they do during an interrupted or competing publish.
async function fixture() {
  const old = bundle("1.0.0", "a".repeat(40), 1);
  const next = bundle("1.1.0", sha, 2);
  const newer = bundle("1.2.0", "c".repeat(40), 3);
  directory = await mkdtemp(join(tmpdir(), "local-publish-"));
  for (const [name, text] of next.files) await writeFile(join(directory, name), text);
  const release: LocalReleaseAssets = { repository, directory, version: "1.1.0", tag, notes, hostVersion: "19.8.14", commitSha: sha,
    catalog: next.catalog, assets: [...next.files].map(([name, text]) => ({ name, sha256: digest(text) })) };
  const state = {
    current: old, next, newer, release, exists: false, ref: sha as string | undefined, pages: [] as unknown[],
    badDraft: "", badPublic: "", fail: "", advance: false, alias: "", hidden: false, events: [] as string[], publicReads: [] as string[],
    afterCatalog: undefined as (() => void) | undefined, draftRead: false, advanceOnCreate: false,
    draft(count: number) {
      state.exists = true;
      Object.assign(next.row, { draft: true, published_at: null, assets: next.assets.slice(0, count) });
    },
    async guard() { state.events.push("guard"); },
  };
  function request(args: string[], input: string): unknown {
    const [cmd, op, path] = args;
    if (cmd === "release" && op === "create" && path === tag && args.includes("--draft") && args.includes("--verify-tag") &&
        args[args.indexOf("--repo") + 1] === repository && args[args.indexOf("--target") + 1] === sha &&
        args[args.indexOf("--title") + 1] === title && args[args.indexOf("--notes-file") + 1] === "-" && input === notes) {
      state.events.push("create");
      state.draft(0);
      if (state.advanceOnCreate) state.current = newer;
      return "draft";
    }
    if (cmd !== "api" || !op) throw new Error("fixture-invalid-operation");
    if (op.startsWith(`https://uploads.github.com/repos/${repository}/releases/2/assets?name=`) && args.includes("POST") && args[args.indexOf("--input") + 1] === "-") {
      const name = new URL(op).searchParams.get("name");
      const asset = next.assets.find(row => row.name === name);
      if (!asset || input !== next.files.get(asset.name) || !next.row.draft) throw new Error("fixture-invalid-upload");
      state.events.push(asset.name);
      next.row.assets.push(asset);
      if (state.advance) state.current = newer;
      return asset;
    }
    const base = `repos/${repository}/`;
    if (!op.startsWith(base)) throw new Error("fixture-unexpected-origin");
    const route = op.slice(base.length);
    if (route === "releases/2" && args.includes("PATCH") && args.includes("draft=false")) {
      state.events.push("promote");
      Object.assign(next.row, { draft: false, published_at: published, target_commitish: "main" });
      state.current = next;
      return next.row;
    }
    if (route === "releases/latest") return state.current.row;
    if (route === "releases?per_page=100" && args.includes("--paginate") && args.includes("--slurp")) {
      if (state.exists && state.hidden) { state.hidden = false; return [[old.row]]; }
      return [[old.row, ...(state.exists ? [next.row] : [])], ...state.pages];
    }
    const ref = { ref: `refs/tags/${tag}`, object: { type: "commit", sha: state.ref } };
    if (route === `git/matching-refs/tags/${tag}` && args.includes("--paginate") && args.includes("--slurp")) return state.ref ? [[ref]] : [[]];
    if (route === `git/ref/tags/${tag}`) return ref;
    for (const channel of [old, newer]) {
      const annotated = (channel === old ? "d" : "e").repeat(40);
      if (route === `git/ref/tags/${channel.row.tag_name}`) return { ref: `refs/tags/${channel.row.tag_name}`, object: { type: "tag", sha: annotated } };
      if (route === `git/tags/${annotated}`) return { sha: annotated, tag: channel.row.tag_name, object: { type: "commit", sha: channel.commitSha } };
    }
    const asset = next.row.assets.find(row => route === `releases/assets/${row.id}`);
    if (asset && args.includes("Accept: application/octet-stream")) {
      state.draftRead = true;
      return Buffer.from(state.badDraft === asset.name ? "wrong" : next.files.get(asset.name)!);
    }
    throw new Error("fixture-unexpected-route");
  }
  spyOn(Bun, "spawn").mockImplementation(() => { throw new Error("fixture-refuses-process"); });
  spyOn(Bun, "spawnSync").mockImplementation(((cmd: string[], options: { stdin: Buffer | string; env: NodeJS.ProcessEnv }) => {
    if (cmd[0] !== "gh" || options.env.GH_HOST !== "github.com" || Object.keys(options.env).some(key => /TOKEN|MAINTENANCE_|GH_CONFIG_DIR/i.test(key))) throw new Error("fixture-refuses-process");
    const data = request(cmd.slice(1), Buffer.isBuffer(options.stdin) ? options.stdin.toString() : "");
    const failed = !!state.fail && (state.fail === state.events.at(-1) || cmd.some(part => part.endsWith(state.fail)));
    return { exitCode: failed ? 1 : 0, success: !failed, stdout: Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)), stderr: Buffer.from("PRIVATE BODY (HTTP 503)") };
  }) as unknown as typeof Bun.spawnSync);
  spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method && init.method !== "GET") throw new Error("fixture-refuses-write");
    const base = `https://github.com/${repository}/releases/`;
    if (!url.startsWith(base)) throw new Error("fixture-refuses-origin");
    const path = url.slice(base.length);
    state.publicReads.push(path);
    if (path === "latest/download/marketplace.json") {
      const response = new Response(state.alias || state.current.files.get("marketplace.json"));
      state.afterCatalog?.();
      return response;
    }
    const name = path.slice(`download/${tag}/`.length);
    if (!path.startsWith(`download/${tag}/`) || !next.files.has(name)) throw new Error("fixture-refuses-path");
    return new Response(name === state.badPublic ? "corrupt" : next.files.get(name));
  }) as typeof fetch);
  spyOn(Bun, "sleep").mockImplementation((async () => {}) as typeof Bun.sleep);
  return state;
}

test("the tick verifies the anonymous catalog against a dereferenced tag, never pulls archives or treats errors as absence", async () => {
  const s = await fixture();
  expect(await readPublicChannel(repository)).toEqual({ version: "1.0.0", sha: "a".repeat(40) });
  expect(s.publicReads).toEqual(["latest/download/marketplace.json"]);
  s.alias = s.next.files.get("marketplace.json")!;
  await expect(readPublicChannel(repository)).rejects.toThrow();
  s.alias = "";
  s.current.commitSha = "f".repeat(40);
  await expect(readPublicChannel(repository)).rejects.toThrow(/sha-mismatch/);
  s.fail = "releases/latest";
  await expect(readPublicChannel(repository)).rejects.toThrow(/^release-github-command-failed$/);
  expect(s.events).toEqual([]);
});

test("a matching digest cannot excuse the wrong catalog tag or commit", async () => {
  const s = await fixture();
  const catalog = s.current.files.get("marketplace.json")!;
  const metadata = s.current.assets.find(asset => asset.name === "marketplace.json")!;
  for (const forged of [catalog.replace("v1.0.0", "v1.0.1"), catalog.replace(s.current.commitSha, sha)]) {
    s.alias = forged;
    metadata.digest = `sha256:${digest(forged)}`;
    await expect(readPublicChannel(repository)).rejects.toThrow(/served-source-mismatch/);
  }
  expect(s.events).toEqual([]);
});

test("preflight allows a new tag, but refuses a conflicting ref, newer channel or inconsistent staged file before any push", async () => {
  const s = await fixture();
  s.ref = undefined;
  await preflightLocalRelease(s.release);
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow();
  s.ref = "f".repeat(40);
  await expect(preflightLocalRelease(s.release)).rejects.toThrow();
  s.ref = sha;
  s.current = s.newer;
  await expect(preflightLocalRelease(s.release)).rejects.toThrow("downgrade");
  await writeFile(join(directory, "SHA256SUMS"), "wrong");
  const assets = s.release.assets.map(file => file.name === "SHA256SUMS" ? { ...file, sha256: digest("wrong") } : file);
  await expect(preflightLocalRelease({ ...s.release, assets })).rejects.toThrow("checksums");
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow("hash");
  expect(s.events).toEqual([]);
});

test("a verified draft is created once, each write guarded, and identical replay still checks all public bytes", async () => {
  const s = await fixture();
  s.hidden = true;
  expect(await publishLocalRelease(s.release, s.guard)).toBe("released");
  expect(s.events).toEqual(["guard", "create", "guard", "omp-settings-ru-1.1.0.tgz", "guard", "SHA256SUMS", "guard", "marketplace.json", "guard", "promote", "guard"]);
  s.events.length = 0;
  expect(await publishLocalRelease(s.release, s.guard)).toBe("identical");
  expect(s.events).toEqual(["guard"]);
  for (const name of s.next.files.keys()) {
    s.badPublic = name;
    await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow();
  }
  expect(s.events).toEqual(["guard"]);
});

test("resume uploads only the missing file; an interrupted mutation is not resent", async () => {
  const s = await fixture();
  s.draft(2);
  s.fail = "marketplace.json";
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow(/github/);
  expect(s.events).toEqual(["guard", "marketplace.json"]);
  s.fail = "";
  expect(await publishLocalRelease(s.release, s.guard)).toBe("released");
  expect(s.events).toEqual(["guard", "marketplace.json", "guard", "promote", "guard"]);
});

test("a promotion with a lost reply is proved by reads on the next attempt, not retried", async () => {
  const s = await fixture();
  s.draft(3);
  s.fail = "promote";
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow(/github/);
  expect(s.events).toEqual(["guard", "promote"]);
  s.fail = "";
  s.alias = "wrong";
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow(/served/);
  s.alias = "";
  expect(await publishLocalRelease(s.release, s.guard)).toBe("identical");
  expect(s.events).toEqual(["guard", "promote", "guard"]);
});

test("preflight and publish both refuse ambiguous pages, foreign drafts and conflicting bytes", async () => {
  const s = await fixture();
  s.draft(1);
  await preflightLocalRelease(s.release);
  const row = s.next.row;
  s.fail = "releases?per_page=100";
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow(/github/);
  s.fail = "";
  for (const change of [() => { s.pages = [[{ ...row, id: 8 }]]; }, () => { s.pages = [null]; },
    () => { s.pages = []; row.author.login = "other"; }, () => { row.author.login = owner; row.body = "other"; },
    () => { row.body = notes; row.target_commitish = "main"; }, () => { row.target_commitish = sha; s.badDraft = row.assets[0]!.name; },
    () => { s.badDraft = ""; row.assets.push({ ...row.assets[0]!, id: 99, name: "unexpected" }); },
    () => { row.assets.pop(); row.assets[0]!.digest = `sha256:${"a".repeat(64)}`; }]) {
    change();
    await expect(preflightLocalRelease(s.release)).rejects.toThrow();
    await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow();
  }
  expect(s.events).toEqual([]);
});

test("a channel advance during inspection stops creation and a resumed first upload", async () => {
  const s = await fixture();
  const previous = s.current;
  for (const resume of [false, true]) {
    s.current = previous;
    if (resume) s.draft(0);
    s.afterCatalog = () => { s.current = s.newer; };
    await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow("downgrade");
    expect(s.events.filter(event => event !== "guard")).toEqual([]);
  }
});

test("a newer latest after draft creation prevents the first upload", async () => {
  const s = await fixture();
  s.advanceOnCreate = true;
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow("downgrade");
  expect(s.events.filter(event => event !== "guard")).toEqual(["create"]);
  expect(s.next.row.assets).toEqual([]);
});

for (const count of [0, 2]) {
  test(`a newer latest after upload ${count + 1} stops every remaining write`, async () => {
    const s = await fixture();
    s.draft(count);
    await preflightLocalRelease(s.release);
    s.advance = true;
    await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow("downgrade");
    expect(s.events.filter(event => event !== "guard")).toEqual([count ? "marketplace.json" : "omp-settings-ru-1.1.0.tgz"]);
    expect(s.next.row.draft).toBe(true);
  });
}

test("a swap during the final channel download blocks promotion even with an identical digest", async () => {
  const s = await fixture();
  s.draft(3);
  s.afterCatalog = () => { if (s.draftRead) s.next.row.assets[0]!.id = 99; };
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow("draft-replaced");
  expect(s.next.row.draft).toBe(true);
  expect(s.events.filter(event => event !== "guard")).toEqual([]);
});

test("the final guard sees a pause that started during the channel download", async () => {
  const s = await fixture();
  s.draft(3);
  let paused = false;
  s.afterCatalog = () => { if (s.draftRead) paused = true; };
  await expect(publishLocalRelease(s.release, async () => { if (paused) throw new Error("paused"); })).rejects.toThrow("paused");
  expect(s.events.filter(event => event !== "guard")).toEqual([]);
});

test("a changed channel or tag during the guard blocks even the first write", async () => {
  const s = await fixture();
  const original = s.current;
  await expect(publishLocalRelease(s.release, async () => { s.current = s.newer; })).rejects.toThrow("channel-changed");
  s.current = original;
  await expect(publishLocalRelease(s.release, async () => { s.current.commitSha = "f".repeat(40); })).rejects.toThrow("channel-changed");
  expect(s.events).toEqual([]);
});

test("a draft appearing or changing inside the guard cannot redirect creation, upload or promotion", async () => {
  const s = await fixture();
  await expect(publishLocalRelease(s.release, async () => s.draft(0))).rejects.toThrow("draft-replaced");
  for (const count of [1, 3]) {
    s.draft(count);
    await expect(publishLocalRelease(s.release, async () => { s.next.row.id++; })).rejects.toThrow("draft-replaced");
  }
  expect(s.events).toEqual([]);
});

test("promotion requires actual uploaded bytes and an unpaused, unchanged ref guard", async () => {
  const s = await fixture();
  s.draft(2);
  s.badDraft = "marketplace.json";
  await expect(publishLocalRelease(s.release, s.guard)).rejects.toThrow();
  expect(s.events).toEqual(["guard", "marketplace.json"]);
  s.badDraft = "";
  await expect(publishLocalRelease(s.release, async () => { throw new Error("paused"); })).rejects.toThrow("paused");
  expect(s.next.row.draft).toBe(true);
});
