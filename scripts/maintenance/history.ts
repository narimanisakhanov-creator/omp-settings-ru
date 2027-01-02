import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { BaselineSnapshot } from "../../src/report";
import { evidenceHosts, SNAPSHOT_DIR, SNAPSHOT_PLATFORMS, snapshotPath, type SupportedHostsManifest } from "./paths";
import { secretFreeEnvironment } from "./policy";
import { snapshotParser } from "./snapshots";

interface BlobRef {
  readonly oid: string;
  readonly size: number;
}

// Bound each pipe, not the history window. A larger single file gets its own batch.
const BATCH_BYTES = 16 * 1024 * 1024;
// Same per-file ceiling as the candidate bundle. Never allocate a pipe from an unchecked Git size.
const MAX_BLOB_BYTES = 64 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function git(checkout: string, args: readonly string[], deadline?: number, stdin?: Buffer, maxBuffer?: number): Buffer {
  const timeout = deadline === undefined ? undefined : deadline - Date.now();
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0)) throw new Error("accepted-tree-timeout");
  const child = Bun.spawnSync(["git", "--no-replace-objects", "--literal-pathspecs", ...args], {
    cwd: checkout, env: { ...secretFreeEnvironment(), GIT_NO_LAZY_FETCH: "1" },
    stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe", timeout, maxBuffer,
  });
  if (deadline !== undefined && Date.now() >= deadline) throw new Error("accepted-tree-timeout");
  if (child.exitCode !== 0) throw new Error("accepted-tree-unavailable");
  return child.stdout;
}

function checkPath(path: string): void {
  if (/[\\:\x00-\x1f]/.test(path) || path.split("/").some(part => !part || /[. ]$/.test(part) || part.toLowerCase() === ".git")) {
    throw new Error("accepted-path-invalid");
  }
}

/** Git selects literal roots; only regular files with exact, unquoted, repository-relative names are usable. */
function listTree(checkout: string, sha: string, roots: readonly string[], deadline?: number): Map<string, BlobRef> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) || !roots.length) throw new Error("accepted-tree-unavailable");
  for (const root of roots) checkPath(root);
  const bytes = git(checkout, ["ls-tree", "--full-tree", "-r", "-l", "-z", `${sha}^{commit}`, "--", ...roots], deadline);
  const tree = new Map<string, BlobRef>();
  const seen = new Set<string>();
  for (let offset = 0; offset < bytes.length;) {
    const end = bytes.indexOf(0, offset);
    if (end < 0) throw new Error("accepted-tree-unavailable");
    const row = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +([0-9]+)\t(.+)$/u.exec(utf8.decode(bytes.subarray(offset, end)));
    if (!row) throw new Error("accepted-tree-unavailable");
    const path = row[3]!;
    checkPath(path);
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    const size = Number(row[2]);
    if (row[1]!.length !== sha.length || !Number.isSafeInteger(size) || size > MAX_BLOB_BYTES || seen.has(key)
      || !roots.some(root => path === root || path.startsWith(`${root}/`))) throw new Error("accepted-tree-unavailable");
    seen.add(key);
    tree.set(path, { oid: row[1]!, size });
    offset = end + 1;
  }
  return tree;
}

/** No rev:path input, filters or line decoding of bodies. Bind *all* framing and bytes to ls-tree. */
function readBodies(checkout: string, refs: Iterable<BlobRef>, deadline?: number): Map<string, Buffer> {
  const objects = new Map<string, number>();
  for (const { oid, size } of refs) {
    const previous = objects.get(oid);
    if (previous !== undefined && previous !== size) throw new Error("accepted-blob-size-mismatch");
    objects.set(oid, size);
  }
  const bodies = new Map<string, Buffer>();
  const batch: string[] = [];
  let length = 0;
  function flush() {
    const bytes = git(checkout, ["cat-file", "--batch"], deadline, Buffer.from(`${batch.join("\n")}\n`), length + 1);
    if (bytes.length !== length) throw new Error("accepted-batch-size-mismatch");
    let offset = 0;
    for (const oid of batch) {
      const size = objects.get(oid)!;
      const header = `${oid} blob ${size}\n`;
      if (bytes.toString("utf8", offset, offset + header.length) !== header) throw new Error("accepted-batch-header-mismatch");
      offset += header.length;
      const body = bytes.subarray(offset, offset + size);
      offset += size;
      if (bytes[offset++] !== 10) throw new Error("accepted-batch-terminator-invalid");
      const actual = createHash(oid.length === 40 ? "sha1" : "sha256").update(`blob ${size}\0`).update(body).digest("hex");
      if (actual !== oid) throw new Error("accepted-blob-hash-mismatch");
      bodies.set(oid, body);
    }
    batch.length = 0;
    length = 0;
  }
  for (const [oid, size] of objects) {
    const frame = `${oid} blob ${size}\n`.length + size + 1;
    if (batch.length && length + frame > BATCH_BYTES) flush();
    batch.push(oid);
    length += frame;
  }
  if (batch.length) flush();
  return bodies;
}

/** Directory roots may be absent, as with optional configuration in older accepted trees. */
export function readCommittedTree(checkout: string, sha: string, roots: readonly string[], deadline?: number): ReadonlyMap<string, Buffer> {
  const tree = listTree(checkout, sha, roots, deadline);
  const bodies = readBodies(checkout, tree.values(), deadline);
  const files = new Map<string, Buffer>();
  for (const [path, { oid }] of tree) files.set(path, bodies.get(oid)!);
  return files;
}

/** Exact file list, unlike tree roots: a missing file or directory substitution is a refusal. */
export function readCommittedBlobs(checkout: string, sha: string, paths: readonly string[], deadline?: number): ReadonlyMap<string, Buffer> {
  const tree = listTree(checkout, sha, paths, deadline);
  for (const path of paths) if (!tree.has(path)) throw new Error(`accepted-blob-unavailable:${path}`);
  if (tree.size !== paths.length) throw new Error("accepted-tree-unavailable");
  const bodies = readBodies(checkout, tree.values(), deadline);
  const files = new Map<string, Buffer>();
  for (const path of paths) files.set(path, bodies.get(tree.get(path)!.oid)!);
  return files;
}

interface SnapshotRequest {
  readonly version: string;
  readonly platform: string;
  readonly path: string;
  readonly digest: string;
}

function requests(support: SupportedHostsManifest): SnapshotRequest[] {
  const result: SnapshotRequest[] = [];
  for (const row of evidenceHosts(support)) for (const platform of row.platforms) {
    result.push({ version: row.version, platform, path: snapshotPath(row.version, platform), digest: row.baselines![platform]! });
  }
  return result;
}

function snapshotTree(checkout: string, sha: string, support: SupportedHostsManifest) {
  // The number of historical paths is unbounded; never put the whole manifest on a Windows command line.
  const tree = listTree(checkout, sha, [SNAPSHOT_DIR]);
  return requests(support).map(request => {
    const ref = tree.get(request.path);
    if (!ref) throw new Error(`baseline-missing:${request.version}-${request.platform}`);
    return { ...request, ...ref };
  });
}

/** One independent publication check. Reuse spans these two immutable trees only, never another invocation. */
export function readCommittedHistory(
  checkout: string, headSha: string, after: SupportedHostsManifest, baseSha: string, before: SupportedHostsManifest,
): { snapshots: BaselineSnapshot[]; baseSnapshots: BaselineSnapshot[] } {
  const head = snapshotTree(checkout, headSha, after);
  const base = snapshotTree(checkout, baseSha, before);
  const bodies = readBodies(checkout, [...head, ...base]);
  const parse = snapshotParser("strict");
  const checked = new Map<string, { digest: string; snapshot: BaselineSnapshot }>();
  function read({ oid, version, platform, digest }: SnapshotRequest & BlobRef): BaselineSnapshot {
    const prior = checked.get(oid);
    if (prior) {
      if (prior.snapshot.version !== version || prior.snapshot.platform !== platform) throw new Error("snapshot-identity-invalid");
      if (prior.digest !== digest) throw new Error(`historical-snapshot-changed:${version}-${platform}`);
      return prior.snapshot;
    }
    const bytes = bodies.get(oid)!;
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`historical-snapshot-changed:${version}-${platform}`);
    const snapshot = parse(bytes, version, platform);
    checked.set(oid, { digest, snapshot });
    return snapshot;
  }
  return { snapshots: head.map(read), baseSnapshots: base.map(read) };
}

interface CheckedSnapshot {
  readonly digest: string;
  readonly snapshot: BaselineSnapshot;
}

// A supplied previous gate is only a key. Never trust arrays, digests or objects supplied by that caller.
const previousReads = new WeakMap<object, {
  checkout: string; baseSha: string; files: ReadonlyMap<string, CheckedSnapshot>;
}>();

/** No worktree cache: every pass reads Git *and* the file independently before any parse reuse. */
export async function readWorktreeHistory(
  checkout: string, baseSha: string, base: SupportedHostsManifest, after: SupportedHostsManifest,
  transitionInput?: { candidateVersion: string; previous?: object },
) {
  const rows = snapshotTree(checkout, baseSha, base);
  const bodies = readBodies(checkout, rows);
  const parse = snapshotParser("json");
  const prior = transitionInput?.previous && previousReads.get(transitionInput.previous);
  const reusable = prior?.checkout === checkout && prior.baseSha === baseSha ? prior.files : undefined;
  const files = new Map<string, CheckedSnapshot>();
  function read({ path, version, platform, digest }: SnapshotRequest, bytes: Uint8Array): BaselineSnapshot {
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`historical-snapshot-changed:${version}-${platform}`);
    const cached = reusable?.get(path);
    const snapshot = cached?.digest === digest ? cached.snapshot : parse(bytes, version, platform);
    files.set(path, { digest, snapshot });
    return snapshot;
  }
  const baseSnapshots: BaselineSnapshot[] = [];
  for (const row of rows) {
    const bytes = bodies.get(row.oid)!;
    const file = join(checkout, row.path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== bytes.length || !bytes.equals(await Bun.file(file).bytes())) {
      throw new Error(`historical-snapshot-changed:${row.version}-${row.platform}`);
    }
    baseSnapshots.push(read(row, bytes));
  }
  // In a validated transition every retained row has already been compared to the base.
  // The general file adapter, in contrast, must use exactly its own after-manifest and order.
  const afterSnapshots = transitionInput ? baseSnapshots.slice() : [];
  const pending = requests(after);
  for (const request of pending) {
    const { path, version, platform, digest } = request;
    const old = files.get(path);
    if (old) {
      if (old.digest !== digest) throw new Error(`historical-snapshot-changed:${version}-${platform}`);
      if (!transitionInput) afterSnapshots.push(old.snapshot);
    } else {
      try {
        const file = join(checkout, path);
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > MAX_BLOB_BYTES) throw new Error("invalid-snapshot-file");
        const snapshot = read(request, await Bun.file(file).bytes());
        if (!transitionInput) afterSnapshots.push(snapshot);
      } catch { throw new Error(`candidate-snapshot-source-mismatch:${version}-${platform}`); }
    }
  }
  if (transitionInput) for (const platform of SNAPSHOT_PLATFORMS) {
    const candidate = files.get(snapshotPath(transitionInput.candidateVersion, platform));
    if (!candidate) throw new Error(`supported-version-missing:${transitionInput.candidateVersion}`);
    afterSnapshots.push(candidate.snapshot);
  }
  const transition = { base, after, baseSnapshots, afterSnapshots };
  if (transitionInput) previousReads.set(transition, { checkout, baseSha, files });
  return transition;
}
