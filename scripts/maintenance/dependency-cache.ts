import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readlinkSync,
  readSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync, type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { release } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { serializedInstall } from "./install-lock";
import { asRecord, parseStrictJSON } from "./json";
import { cacheSeal } from "./local-cache-seal";
import { progress } from "./local-progress";

// One ordinary file per installation: concatenated file bodies, JSON index, index length (u32), HMAC.
// Authenticate the index *before* interpreting any name. Each body is verified in the same buffer
// we write, never by verifying a path and then copying/reopening a mutable cache tree.
const DOMAIN = "frozen-install-v1";
const FOOTER = 4 + 32;
const MAX_INDEX = 32 * 1024 ** 2;
const MAX_FILE = 256 * 1024 ** 2;
const MAX_PACK = 4 * 1024 ** 3;
const BLOCK = 1024 ** 2;
const BATCH_FILES = 16;
const REPORT_FILES = 10_000;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
// Measurement is not the pack builder for a release-sized graph. The package ceiling avoids
// starting a walk at all; the other caps also cover a single unusually large registry package.
const SEED = { packages: 64, entries: 1024, bytes: 32 * BLOCK, ms: 2000 };
type Entry = [path: string, mode: number] | [path: string, mode: number, size: number, sha256: string] | [path: string, target: string];
interface Snapshot { directory: string; file: string; key: string; required: string[]; packageCount: number }
interface Source { file: string; label: string; stat: Stats; start: number }

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("dependency-cache-invalid");
}

export function assertPlainDirectory(path: string, stat = lstatSync(path)): void {
  check(stat.isDirectory() && !stat.isSymbolicLink());
  if (process.platform === "win32") {
    // Some Bun versions report a junction as a directory. Do not enumerate it.
    try { readlinkSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EINVAL") return; throw error; }
    throw new Error("dependency-cache-link");
  }
}

function plainPath(path: string): void {
  check(isAbsolute(path) && path === resolve(path));
  const parts: string[] = [];
  for (;;) {
    parts.push(path);
    const parent = dirname(path);
    if (parent === path) break;
    path = parent;
  }
  for (let i = parts.length - 1; i >= 0; i--) assertPlainDirectory(parts[i]!);
}

function regular(path: string): Stats {
  const stat = lstatSync(path);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  return stat;
}

function checkOpened(stat: Stats, opened: Stats): void {
  check(opened.isFile() && opened.nlink === 1 && opened.dev === stat.dev && opened.ino === stat.ino && opened.size === stat.size);
}

function openRegular(path: string, stat: Stats): number {
  const fd = openSync(path, READ_FLAGS);
  try {
    checkOpened(stat, fstatSync(fd));
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

function read(fd: number, size: number, position: number): Buffer {
  check(Number.isSafeInteger(size) && size >= 0 && size <= MAX_FILE);
  const bytes = Buffer.allocUnsafe(size);
  for (let done = 0; done < size;) {
    const count = readSync(fd, bytes, done, size - done, position + done);
    check(count > 0);
    done += count;
  }
  return bytes;
}

function input(path: string): Buffer {
  const stat = regular(path);
  check(stat.size > 0 && stat.size <= MAX_INDEX);
  const fd = openRegular(path, stat);
  try { return read(fd, stat.size, 0); }
  finally { closeSync(fd); }
}

// Only the single-workspace, registry-only graph used by the controller is cacheable. Local
// resolutions, patches or an unpinned transitive package would make the two input files insufficient.
function snapshot(cwd: string, expected?: Snapshot): Snapshot | undefined {
  const dir = process.env.OMP_LOCAL_CACHE_DIR;
  if (!dir || !cacheSeal(DOMAIN, "available")) return;
  try {
    plainPath(dir);
    plainPath(cwd);
    check(!readdirSync(cwd).some(name => /^\.env(?:$|\.(?!example$))/i.test(name)));
    for (const path of [relative(dir, cwd), relative(cwd, dir)]) check(isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`));
    for (const file of ["bun.lockb", "bunfig.toml", ".npmrc"]) check(!lstatSync(join(cwd, file), { throwIfNoEntry: false }));
    const manifest = input(join(cwd, "package.json"));
    const lock = input(join(cwd, "bun.lock"));
    const key = createHash("sha256").update(JSON.stringify([DOMAIN, Bun.version, Bun.revision, process.platform, process.arch,
      release(), process.versions.modules, process.versions.napi, process.env.NODE_ENV, process.env.BUN_ENV,
      createHash("sha256").update(manifest).digest("hex"), createHash("sha256").update(lock).digest("hex")])).digest("hex");
    const file = join(dir, `${DOMAIN}-${key}.pack`);
    if (lstatSync(file, { throwIfNoEntry: false })) regular(file);
    // Recheck bytes and paths after the external command, but parse an identical graph only once.
    if (expected) return file === expected.file ? expected : undefined;
    const pkg = asRecord(parseStrictJSON(manifest.toString()));
    check(pkg?.packageManager === `bun@${Bun.version}` && !pkg.workspaces && !pkg.patchedDependencies);
    // Strip Bun's trailing commas outside strings only. Never normalize the bytes used for the key.
    const graph = asRecord(parseStrictJSON(lock.toString().replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, token => token === "," ? "" : token)));
    const workspaces = asRecord(graph?.workspaces), packages = asRecord(graph?.packages), workspace = asRecord(workspaces?.[""]);
    check(graph?.lockfileVersion === 1 && graph.configVersion === 1 && !graph.patchedDependencies && workspaces && workspace &&
      Object.keys(workspaces).length === 1 && workspace.name === pkg.name && packages);
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      check(Bun.deepEquals(pkg[field], workspace[field]));
    }
    const required = Object.keys({ ...asRecord(pkg.dependencies), ...asRecord(pkg.devDependencies) });
    check(required.length && required.every(name => Object.hasOwn(packages, name)));
    const rows = Object.values(packages);
    for (const row of rows) {
      check(Array.isArray(row) && row.length === 4 && typeof row[0] === "string" &&
        /^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(row[0]) && row[1] === "" && asRecord(row[2]) &&
        typeof row[3] === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(row[3]));
    }
    return { directory: dir, file, key, required, packageCount: rows.length };
  } catch { return; } // Invalid input or cache: the real frozen install remains authoritative.
}

function validateName(name: string): void {
  check(name.split("/").every(part => part && !/[\\:\x00-\x1f\ufffd]|[. ]$/.test(part) &&
    !/^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(part)));
}

// Bun's only relocatable links are its relative POSIX .bin shims. Never walk links, and only
// reproduce one after its exact destination was included as a regular file in this same pack.
function validateIndex(entries: Entry[], required: string[]): void {
  const files = new Set<string>();
  for (const entry of entries) if (entry.length === 4) files.add(entry[0]);
  for (const name of required) check(files.has(`${name}/package.json`));
  for (const [name, mode] of entries) {
    validateName(name);
    if (typeof mode !== "string") continue;
    check(process.platform !== "win32" && /(?:^|\/)\.bin\/[^/]+$/.test(name) && /^\.\.\/(?:\.\.\/)*[^/]/.test(mode));
    validateName(mode.replace(/^(?:\.\.\/)+/, "").split("/").filter(part => part !== ".").join("/"));
    check(files.has(posix.join(posix.dirname(name), mode)));
  }
}

// Keep the current release and two previous graphs. Never traverse or remove other cache
// namespaces, temporary files, directories or linked files, even when disk space is low.
function prune(entry: Snapshot): void {
  try {
    plainPath(entry.directory);
    const pattern = new RegExp(`^${DOMAIN}-[a-f0-9]{64}\\.pack$`);
    const prior = [];
    for (const name of readdirSync(entry.directory)) {
      if (!pattern.test(name)) continue;
      const path = join(entry.directory, name);
      if (path === entry.file) continue;
      const stat = lstatSync(path);
      if (stat.isFile() && stat.nlink === 1) prior.push({ path, time: stat.mtimeMs });
    }
    prior.sort((a, b) => b.time - a.time);
    for (const old of prior.slice(2)) { regular(old.path); unlinkSync(old.path); }
  } catch { progress("dependencies", "cleanup-skipped"); }
}

async function save(cwd: string, entry: Snapshot, seedDeadline?: number): Promise<string | undefined> {
  const deadline = seedDeadline ?? Infinity;
  let temp: string | undefined;
  try {
    progress("dependencies-save", seedDeadline === undefined ? "start" : "measurement");
    check(Date.now() < deadline && snapshot(cwd, entry));
    const path = join(entry.directory, `${DOMAIN}-${randomUUID()}.tmp`);
    const fd = openSync(path, "wx", 0o600);
    temp = path;
    let offset = 0;
    function append(bytes: Buffer) {
      check(offset + bytes.length <= MAX_PACK);
      for (let done = 0; done < bytes.length;) {
        const written = writeSync(fd, bytes, done, bytes.length - done, offset);
        check(written > 0);
        done += written;
        offset += written;
      }
    }
    // Windows spends most of a cold walk opening files. Overlap those opens, not writes:
    // sibling files own disjoint slices of one block, and a larger file owns the block alone.
    const pending = Buffer.allocUnsafe(BLOCK);
    const batch: Source[] = [];
    const entries: Entry[] = [];
    let used = 0, files = 0, visited = 0;
    async function capture({ file, label, stat, start }: Source): Promise<Entry> {
      const handle = await open(file, READ_FLAGS);
      try {
        checkOpened(stat, await handle.stat());
        const hash = createHash("sha256");
        for (let position = 0; position < stat.size;) {
          check(Date.now() < deadline);
          const bytes = pending.subarray(start, start + Math.min(BLOCK, stat.size - position));
          for (let done = 0; done < bytes.length;) {
            const { bytesRead } = await handle.read(bytes, done, bytes.length - done, position + done);
            check(bytesRead > 0);
            done += bytesRead;
          }
          hash.update(bytes);
          if (stat.size > BLOCK) append(bytes);
          position += bytes.length;
        }
        return [label, stat.mode & 0o777, stat.size, hash.digest("hex")];
      } finally { await handle.close(); }
    }
    async function flush() {
      // Preserve sorted traversal order even when reads finish out of order. Drain *all*
      // handles before propagating a failure, closing the pack or reusing its buffer.
      const results = await Promise.allSettled(batch.map(capture));
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        entries.push(result.value);
        if (++files % REPORT_FILES === 0) progress("dependencies-save", `files-${files}`);
      }
      if (used <= BLOCK) append(pending.subarray(0, used));
      batch.length = 0;
      used = 0;
    }
    async function walk(folder: string, prefix: string, directoryStat?: Stats): Promise<void> {
      check(Date.now() < deadline);
      assertPlainDirectory(folder, directoryStat);
      const names = readdirSync(folder);
      if (seedDeadline !== undefined) {
        visited += names.length;
        check(visited <= SEED.entries);
      }
      for (const name of names.sort()) {
        check(Date.now() < deadline);
        validateName(name);
        const file = join(folder, name), label = prefix + name;
        const stat = lstatSync(file);
        if (stat.isFile()) {
          if (stat.nlink !== 1) progress("dependencies", "hardlink-refused");
          check(stat.nlink === 1 && Number.isSafeInteger(stat.size) && stat.size >= 0 && stat.size <= MAX_FILE);
          if (seedDeadline !== undefined) check(offset + used + stat.size <= SEED.bytes);
          if (batch.length && used + stat.size > BLOCK) await flush();
          batch.push({ file, label, stat, start: used });
          used += stat.size;
          if (batch.length === BATCH_FILES || used >= BLOCK) await flush();
          continue;
        }
        if (batch.length) await flush();
        if (stat.isSymbolicLink()) {
          if (process.platform === "win32") {
            progress("dependencies", "unsupported-link");
            throw new Error("dependency-cache-link");
          }
          entries.push([label, readlinkSync(file)]);
        } else {
          check(stat.isDirectory());
          entries.push([label, stat.mode & 0o777]);
          await walk(file, `${label}/`, stat);
        }
      }
      if (batch.length) await flush();
    }
    let digest: string;
    try {
      await walk(join(cwd, "node_modules"), "");
      check(Date.now() < deadline);
      validateIndex(entries, entry.required);
      const index = Buffer.from(JSON.stringify(entries));
      check(index.length <= MAX_INDEX);
      digest = createHash("sha256").update(entry.key).update(index).digest("hex");
      const seal = cacheSeal(DOMAIN, digest);
      check(seal);
      const footer = Buffer.alloc(FOOTER);
      footer.writeUInt32LE(index.length);
      footer.write(seal, 4, "hex");
      append(index);
      append(footer);
      check(fstatSync(fd).size === offset);
    } finally { closeSync(fd); }
    check(Date.now() < deadline && snapshot(cwd, entry));
    regular(path);
    renameSync(path, entry.file);
    temp = undefined;
    prune(entry);
    return digest;
  } catch { return; }
  finally {
    if (temp) try { unlinkSync(temp); } catch { /* An unpublished temporary file is never read. */ }
  }
}

function restore(cwd: string, entry: Snapshot): string | undefined {
  let stage: string | undefined;
  try {
    const stat = regular(entry.file);
    progress("dependencies-restore", "start");
    check(stat.size >= FOOTER && stat.size <= MAX_PACK);
    const fd = openRegular(entry.file, stat);
    try {
      const footer = read(fd, FOOTER, stat.size - FOOTER);
      const length = footer.readUInt32LE();
      const end = stat.size - FOOTER - length;
      check(length <= MAX_INDEX && end >= 0);
      const index = read(fd, length, end);
      const digest = createHash("sha256").update(entry.key).update(index).digest("hex");
      const seal = cacheSeal(DOMAIN, digest);
      check(seal && timingSafeEqual(Buffer.from(seal, "hex"), footer.subarray(4)));
      // The authenticated index was serialized exclusively by save(), not by a tar/zip client.
      const entries = JSON.parse(index.toString()) as Entry[];
      validateIndex(entries, entry.required);
      stage = mkdtempSync(join(cwd, ".frozen-"));
      let offset = 0, files = 0;
      let block: Buffer = Buffer.alloc(0);
      for (const row of entries) {
        const [name, mode] = row;
        const path = join(stage, name);
        if (typeof mode === "string") continue;
        if (row.length === 2) mkdirSync(path, { mode });
        else {
          check(offset + row[2] <= end);
          if (block.length < row[2]) block = read(fd, Math.min(end - offset, Math.max(BLOCK, row[2])), offset);
          const bytes = block.subarray(0, row[2]);
          check(createHash("sha256").update(bytes).digest("hex") === row[3]);
          writeFileSync(path, bytes, { flag: "wx", mode });
          block = block.subarray(bytes.length);
          offset += bytes.length;
          if (++files % REPORT_FILES === 0) progress("dependencies-restore", `files-${files}`);
        }
        if (process.platform !== "win32") chmodSync(path, mode);
      }
      check(offset === end && fstatSync(fd).size === stat.size && snapshot(cwd, entry));
      for (const [name, mode] of entries) if (typeof mode === "string") symlinkSync(mode, join(stage, name));
      renameSync(stage, join(cwd, "node_modules"));
      stage = undefined;
      return digest;
    } finally { closeSync(fd); }
  } catch { return; }
  finally {
    // Do not call the installer with a partially restored tree in its workspace.
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

/** The caller supplies a trusted, isolated Bun --frozen-lockfile --ignore-scripts --backend=copyfile.
 * A digest authorizes receipts only at this point, never after running code in the worktree. */
export async function installFrozen(
  cwd: string, install: () => Promise<void>, mode: "restore-only" | "read-write" = "read-write",
): Promise<string | undefined> {
  if (!process.env.OMP_LOCAL_CACHE_DIR) { await install(); return; }
  // Cache failures are misses; an unsafe destination is not a safe place to run Bun either.
  try { plainPath(cwd); } catch { throw new Error("dependency-install-not-clean"); }
  const modules = join(cwd, "node_modules");
  if (lstatSync(modules, { throwIfNoEntry: false })) throw new Error("dependency-install-not-clean");
  const entry = snapshot(cwd);
  if (entry) {
    const digest = restore(cwd, entry);
    if (digest) { progress("dependencies", "restored"); return digest; }
    if (lstatSync(modules, { throwIfNoEntry: false })) throw new Error("dependency-install-not-clean");
  }
  // The installer already owns its full timeout. Do not silently add a lock wait to it.
  // Only the external command needs serialization; restore and sealing never invoke Bun.
  progress("dependencies", "frozen-install");
  if (!await serializedInstall(install, "immediate")) {
    progress("dependencies", "busy");
    throw new Error("tools-install-busy");
  }
  if (entry && mode === "read-write") {
    const digest = await save(cwd, entry);
    progress("dependencies", digest ? "saved" : "not-cached");
    return digest;
  }
}

/** One-way only: never read dependency bodies into the independent tool root. Capture the
 * exact inputs before installing; publish only after the caller has verified all host pins. */
export function measurementSeed(root: string, checkout: string, deadline: number): (() => Promise<void>) | undefined {
  const entry = snapshot(root);
  if (!entry || !Number.isSafeInteger(deadline) || deadline <= Date.now()) return;
  if (entry.packageCount > SEED.packages) { progress("measurement-seed", "large-graph"); return; }
  try {
    if (lstatSync(entry.file, { throwIfNoEntry: false }) || lstatSync(join(root, "node_modules"), { throwIfNoEntry: false }) ||
        !snapshot(checkout, entry)) return;
  } catch { return; }
  return async () => {
    // Budget only after independent verification. Never spend the last half of the remaining
    // measurement time on an optional seed. Existing worker and command deadlines still apply.
    const now = Date.now();
    const until = now + Math.min(SEED.ms, Math.floor((deadline - now) / 2));
    const saved = until > now && await save(root, entry, until);
    progress("measurement-seed", saved ? "saved" : "not-cached");
  };
}
