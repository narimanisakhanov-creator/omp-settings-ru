import { randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { verifyFixedHostBytes } from "../ci/prepare-host";
import { progress } from "./local-progress";

type Asset = Parameters<typeof verifyFixedHostBytes>[1];
const pending = new Map<string, Promise<Uint8Array>>();

// The controller creates this directory. Keep entries flat, never open a cache file for
// writing, and re-check the parent and destination after a potentially long download.
function inspect(root: string, path: string) {
  if (!isAbsolute(root) || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || relative(root, realpathSync.native(root))) {
    throw new Error("native-cache-invalid");
  }
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("native-cache-invalid");
  return file;
}

async function readEntry(root: string, path: string, asset: Asset): Promise<Uint8Array | undefined> {
  const entry = inspect(root, path);
  if (!entry || entry.size !== asset.size) return;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== entry.ino || opened.dev !== entry.dev) throw new Error("native-cache-invalid");
    if (opened.size !== asset.size) return;
    const bytes = await file.readFile();
    try { verifyFixedHostBytes(bytes, asset); }
    catch (error) {
      if (error instanceof Error && (error.message === "fixed-host-integrity-failed" || error.message === "fixed-host-size-mismatch")) return;
      throw error;
    }
    return bytes;
  } finally { await file.close(); }
}

async function fill(root: string, path: string, asset: Asset, fetchBytes: () => Promise<Uint8Array>) {
  progress("native-cache", "lookup");
  const cached = await readEntry(root, path, asset);
  if (cached) {
    progress("native-cache", "hit");
    return cached;
  }
  progress("native-cache", "miss");
  const bytes = await fetchBytes();
  verifyFixedHostBytes(bytes, asset);
  inspect(root, path);
  const temporary = join(root, `native-${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o600);
  let created: Stats | undefined;
  try {
    try {
      created = await file.stat();
      await file.writeFile(bytes);
    } finally { await file.close(); }
    // The directory can change during the write. Never publish or clean up a substituted entry.
    const staged = inspect(root, temporary);
    if (!staged || staged.dev !== created.dev || staged.ino !== created.ino || staged.size !== asset.size) throw new Error("native-cache-invalid");
    inspect(root, path);
    renameSync(temporary, path);
  } catch (error) {
    try {
      const remaining = inspect(root, temporary);
      if (remaining && created && remaining.dev === created.dev && remaining.ino === created.ino) unlinkSync(temporary);
    } catch (cleanup) { throw new AggregateError([error, cleanup], "native-cache-cleanup-failed"); }
    throw error;
  }
  return bytes;
}

/** Only the bytes are reusable. Callers must select an asset from fresh release metadata. */
export async function nativeBytes(asset: Parameters<typeof verifyFixedHostBytes>[1], fetchBytes: () => Promise<Uint8Array>): Promise<Uint8Array> {
  if (typeof asset.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(asset.digest) || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
    throw new Error("fixed-host-asset-digest-unavailable");
  }
  const root = process.env.OMP_LOCAL_CACHE_DIR;
  if (!root) {
    progress("native-cache", "disabled");
    const bytes = await fetchBytes();
    verifyFixedHostBytes(bytes, asset);
    return bytes;
  }
  const path = join(root, `native-${asset.digest.slice(7)}`);
  const key = `${path}:${asset.size}`;
  const existing = pending.get(key);
  if (existing) {
    const bytes = await existing;
    verifyFixedHostBytes(bytes, asset);
    // Only concurrent callers need a separate copy of the in-flight buffer.
    return Buffer.from(bytes);
  }
  const result = fill(root, path, asset, fetchBytes);
  pending.set(key, result);
  try { return await result; } finally { pending.delete(key); }
}
