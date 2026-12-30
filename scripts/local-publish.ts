import { lstat, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { LocalReleaseAssets } from "./local-release-assets";
import { asRecord, parseStrictJSON, readString } from "./maintenance/json";
import { buildMarketplaceCatalog, CATALOG_ASSET, decideMarketplaceIndexPublish, sha256Bytes } from "./marketplace-catalog";
import {
  archiveChecksumFromSums, expectedAssetNames, observeDraftRelease, parseReleaseRow, parseReleaseTag,
  planReleaseAssets, releaseNamingErrors, servedProofErrors, type ReleaseAssetPlan, type ReleaseRow,
} from "./release-actions";

const owner = "narimanisakhanov-creator";
const repositoryName = `${owner}/omp-settings-ru`;
const apiRoot = `repos/${repositoryName}`;
const MiB = 1024 * 1024;
const archiveLimit = 32 * MiB;

// Only the installed gh and its normal credential store. Neither a checkout nor the
// translation process gets to select the API host, provide credentials or run a pager.
function gh(args: string[], input?: Buffer, maxBuffer = 16 * MiB): Buffer {
  const { PATH, PATHEXT, SystemRoot, HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP } = process.env;
  const result = Bun.spawnSync(["gh", ...args], {
    env: { PATH, PATHEXT, SystemRoot, HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP,
      GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_TELEMETRY: "false" },
    stdin: input ?? "ignore", stdout: "pipe", stderr: "ignore", timeout: 60_000, maxBuffer,
  });
  if (!result.success || result.exitCode !== 0 || result.exitedDueToTimeout || result.exitedDueToMaxBuffer) throw new Error("release-github-command-failed");
  return result.stdout;
}

function get(path: string, ...flags: string[]): unknown {
  const bytes = gh(["api", `${apiRoot}/${path}`, ...flags]);
  try { return parseStrictJSON(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("release-github-response-invalid"); }
}

function pages(path: string): unknown[][] {
  const result = get(path, "--paginate", "--slurp");
  if (!Array.isArray(result) || !result.length || !result.every(Array.isArray)) throw new Error("release-list-unreadable");
  return result;
}

function tagCommit(tag: string, allowAbsent = false): string | undefined {
  const ref = `refs/tags/${tag}`;
  let value: unknown;
  if (allowAbsent) {
    // Prefix lookup distinguishes a positively observed empty set from any failing GET.
    const matches = pages(`git/matching-refs/tags/${tag}`).flat();
    if (matches.some(item => !readString(asRecord(item), "ref")?.startsWith(ref))) throw new Error("release-tag-list-invalid");
    const exact = matches.filter(item => asRecord(item)?.ref === ref);
    if (!exact.length) return undefined;
    if (exact.length !== 1) throw new Error("release-tag-ambiguous");
    value = exact[0];
  } else value = get(`git/ref/tags/${tag}`);
  const row = asRecord(value);
  if (row?.ref !== ref) throw new Error("release-ref-mismatch");
  let target = asRecord(row.object);
  if (target?.type === "tag") {
    const sha = readString(target, "sha");
    if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("release-tag-invalid");
    const annotated = asRecord(get(`git/tags/${sha}`));
    if (annotated?.sha !== sha || annotated.tag !== tag) throw new Error("release-tag-mismatch");
    target = asRecord(annotated.object);
  }
  const sha = readString(target, "sha");
  if (target?.type !== "commit" || !sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("release-tag-target-invalid");
  return sha;
}

// Anonymous downloads use only canonical URLs. Compare exact-tag files as they stream;
// only the small public catalog must also be retained for servedProofErrors.
async function download(path: string, expected?: Buffer): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  try {
    const response = await fetch(`https://github.com/${repositoryName}/releases/${path}`, { signal: AbortSignal.timeout(60_000) });
    if (response.status !== 200 || !response.body) throw new Error();
    for await (const chunk of response.body) {
      const end = offset + chunk.length;
      if (end > (expected?.length ?? MiB)) throw new Error();
      if (!expected) parts.push(chunk);
      else if (!expected.subarray(offset, end).equals(chunk)) throw new Error();
      offset = end;
    }
  } catch { throw new Error("release-public-download-failed"); }
  if (expected && offset !== expected.length) throw new Error("release-public-download-truncated");
  return expected ?? Buffer.concat(parts, offset);
}

function latestRelease() {
  const latest = asRecord(get("releases/latest"));
  if (!latest || typeof latest.id !== "number" || !Number.isSafeInteger(latest.id) || latest.id <= 0) throw new Error("marketplace-served-release-invalid");
  const { tag, version } = parseReleaseTag(readString(latest, "tag_name") ?? "");
  const row = parseReleaseRow(latest, tag);
  if (!row.published || row.draft || latest.prerelease !== false || !Array.isArray(latest.assets) || latest.assets.length !== row.assets.length ||
      releaseNamingErrors(row, expectedAssetNames(version)).length) throw new Error("marketplace-served-assets-invalid");
  return { latest, tag, version, catalogDigest: row.assets.find(asset => asset.name === CATALOG_ASSET)!.digest };
}

async function served(repository: string) {
  if (repository !== repositoryName) throw new Error("release-repository-invalid");
  const channel = latestRelease();
  const bytes = await download(`latest/download/${CATALOG_ASSET}`);
  const sha = tagCommit(channel.tag)!;
  const errors = servedProofErrors(channel.latest, bytes, { repository, tag: channel.tag, tagSha: sha });
  if (errors.length) throw new Error(`marketplace-served-proof-failed:${errors.join(",")}`);
  return { ...channel, identity: { version: channel.version, sha } };
}

export async function readPublicChannel(repository: string): Promise<{ version: string; sha: string }> {
  return (await served(repository)).identity;
}

async function staged(release: LocalReleaseAssets): Promise<Map<string, Buffer>> {
  const { version, repository, directory, commitSha, assets, notes } = release;
  if (repository !== repositoryName || parseReleaseTag(release.tag).version !== version || !notes.trim() || !isAbsolute(directory)) throw new Error("release-identity-invalid");
  const names = expectedAssetNames(version);
  const entries = await readdir(directory, { withFileTypes: true });
  if (assets.length !== names.length || entries.length !== names.length || entries.some(entry => !entry.isFile() || !names.includes(entry.name))) throw new Error("release-staging-invalid");
  const files = new Map<string, Buffer>();
  for (const name of names) {
    const path = join(directory, name);
    const file = await lstat(path);
    if (!file.isFile() || !file.size || file.size > (name.endsWith(".tgz") ? archiveLimit : MiB)) throw new Error("release-file-invalid");
    const bytes = await readFile(path);
    if (bytes.length !== file.size || sha256Bytes(bytes) !== assets.find(asset => asset.name === name)?.sha256) throw new Error("release-asset-hash-mismatch");
    files.set(name, bytes);
  }
  const archive = names[0]!;
  const sums = files.get("SHA256SUMS")!;
  const digest = archiveChecksumFromSums(sums, archive);
  if (digest !== assets.find(asset => asset.name === archive)!.sha256 || sums.toString() !== `${digest}  ${archive}\n`) throw new Error("release-checksums-mismatch");
  const catalog = buildMarketplaceCatalog({ version, repository, commitSha, description: "Русский перевод панели /settings OMP" });
  const text = JSON.stringify(catalog, null, 2);
  if (JSON.stringify(release.catalog, null, 2) !== text || files.get(CATALOG_ASSET)!.toString() !== `${text}\n`) throw new Error("release-catalog-mismatch");
  return files;
}

function title(tag: string): string {
  return `omp-settings-ru ${tag} — Поиск настроек на русском / Search OMP settings in Russian`;
}

interface RemoteRelease extends ReleaseRow {
  readonly id: number;
  readonly plan: ReleaseAssetPlan;
  readonly assets: readonly { id: number; name: string; digest: string }[];
}

function existing(release: LocalReleaseAssets): RemoteRelease | undefined {
  // Drafts aren't visible on /releases/tags. Consume the entire Link chain, even after
  // a hit: an inaccessible page or a second hit must not authorize a write.
  let found: Record<string, unknown> | undefined;
  for (const page of pages("releases?per_page=100")) {
    if (!page.length) throw new Error("release-list-unreadable");
    for (const item of page) {
      const row = asRecord(item);
      if (!row || typeof row.tag_name !== "string") throw new Error("release-list-unreadable");
      if (row.tag_name !== release.tag) continue;
      if (found) throw new Error("release-ambiguous");
      found = row;
    }
  }
  if (!found) return undefined;
  return releaseEvidence(found, release);
}

function releaseEvidence(found: Record<string, unknown>, release: LocalReleaseAssets): RemoteRelease {
  const { id, author, assets, body } = found;
  const row = parseReleaseRow(found, release.tag);
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || found.prerelease !== false ||
      found.name !== title(release.tag) || typeof body !== "string" || body.replaceAll("\r\n", "\n") !== release.notes.replaceAll("\r\n", "\n")) throw new Error("release-metadata-conflict");
  if (row.draft && (found.published_at !== null || found.target_commitish !== release.commitSha ||
      asRecord(author)?.login !== owner || asRecord(author)?.type !== "User")) throw new Error("release-draft-not-owned");
  if (!Array.isArray(assets) || assets.length !== row.assets.length || new Set(assets.map(asset => asset.id)).size !== assets.length ||
      assets.some(asset => asset.state !== "uploaded" || !release.assets.some(file => file.name === asset.name))) throw new Error("release-assets-invalid");
  const plan = planReleaseAssets(row.assets, release.assets, row.published, true);
  return { ...row, id, plan, assets };
}

// Reauthorize each write independently. The public download can outlive a pause or
// a ref change, and the guard itself may outlive the observed release or draft.
async function authorizeWrite(release: LocalReleaseAssets, guard: () => Promise<void>, draft?: RemoteRelease) {
  const channel = await served(release.repository);
  if (decideMarketplaceIndexPublish(channel.identity, release.catalog) !== "publish") throw new Error("release-channel-conflict");
  await guard();
  const refreshed = latestRelease();
  if (refreshed.latest.id !== channel.latest.id || refreshed.tag !== channel.tag || refreshed.catalogDigest !== channel.catalogDigest ||
      tagCommit(refreshed.tag) !== channel.identity.sha) throw new Error("release-channel-changed");
  const current = existing(release);
  if (!draft && !current) return;
  if (!draft || !current?.draft || current.id !== draft.id || current.assets.length !== draft.assets.length ||
      draft.assets.some(file => !current.assets.some(asset => asset.id === file.id && asset.name === file.name))) throw new Error("release-draft-replaced");
}

function proveDraftBytes(draft: RemoteRelease, verified?: RemoteRelease) {
  for (const asset of draft.assets) {
    if (verified?.assets.some(file => file.id === asset.id && file.name === asset.name)) continue;
    const bytes = gh(["api", `${apiRoot}/releases/assets/${asset.id}`, "-H", "Accept: application/octet-stream"], undefined, asset.name.endsWith(".tgz") ? archiveLimit : MiB);
    if (`sha256:${sha256Bytes(bytes)}` !== asset.digest) throw new Error("release-draft-bytes-mismatch");
  }
}

async function inspect(release: LocalReleaseAssets, files: ReadonlyMap<string, Buffer>, beforePush = false) {
  const remote = existing(release);
  const sha = tagCommit(release.tag, beforePush && !remote);
  if (sha && sha !== release.commitSha) throw new Error("release-tag-conflict");
  if (remote?.published) {
    for (const [name, bytes] of files) await download(`download/${release.tag}/${name}`, bytes);
  }
  const channel = await served(release.repository);
  const decision = decideMarketplaceIndexPublish(channel.identity, release.catalog);
  if (remote?.published) {
    if (decision !== "identical" || channel.latest.id !== remote.id) throw new Error("release-published-not-latest");
    releaseEvidence(channel.latest, release);
  } else if (decision === "identical") throw new Error("release-channel-conflict");
  if (remote?.draft && (beforePush || remote.plan.upload.length)) proveDraftBytes(remote);
  return remote;
}

export async function preflightLocalRelease(release: LocalReleaseAssets): Promise<void> {
  await inspect(release, await staged(release), true);
}

// Poll GETs only. A timeout or failed mutation ends this attempt; the next invocation
// must establish ownership and exact bytes from scratch before it can resume.
async function observe(release: LocalReleaseAssets, previous?: RemoteRelease): Promise<RemoteRelease> {
  const uploaded = previous?.plan.upload[0]?.name;
  const wanted = release.assets.filter(asset => asset.name === uploaded || previous?.plan.skip.includes(asset.name));
  let snapshot: RemoteRelease | undefined;
  await observeDraftRelease(() => {
    snapshot = existing(release);
    if (snapshot && previous && snapshot.id !== previous.id) throw new Error("release-draft-replaced");
    return snapshot;
  }, wanted, 10_000);
  const draft = snapshot!;
  if (draft.plan.upload.length) proveDraftBytes(draft, previous);
  return draft;
}

export async function publishLocalRelease(release: LocalReleaseAssets, guard: () => Promise<void>): Promise<"released" | "identical"> {
  const files = await staged(release);
  let draft = await inspect(release, files);
  if (draft?.published) {
    await guard();
    return "identical";
  }
  if (!draft) {
    await authorizeWrite(release, guard);
    gh(["release", "create", release.tag, "--repo", release.repository, "--draft", "--verify-tag", "--target", release.commitSha,
      "--title", title(release.tag), "--notes-file", "-"], Buffer.from(release.notes));
    draft = await observe(release);
  }
  while (draft.plan.upload.length) {
    const file = draft.plan.upload[0]!;
    const bytes = files.get(file.name)!;
    // Address the verified release ID, not a mutable lookup by tag. Upload exactly the
    // bytes hashed before the guard, never a path that could have since been replaced.
    await authorizeWrite(release, guard, draft);
    gh(["api", `https://uploads.github.com/${apiRoot}/releases/${draft.id}/assets?name=${file.name}`,
      "--method", "POST", "-H", "Content-Type: application/octet-stream", "-H", `Content-Length: ${bytes.length}`, "--input", "-"], bytes);
    draft = await observe(release, draft);
  }
  proveDraftBytes(draft);
  await authorizeWrite(release, guard, draft);
  gh(["api", `${apiRoot}/releases/${draft.id}`, "--method", "PATCH", "-F", "draft=false", "-f", "make_latest=true"]);
  const result = await inspect(release, files);
  if (!result?.published || result.id !== draft.id) throw new Error("release-promotion-unconfirmed");
  await guard();
  return "released";
}
