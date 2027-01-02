import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { link, mkdir, readdir, readFile, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nativeBytes } from "../scripts/maintenance/native-cache";
import { withOwnedTemp } from "../scripts/owned-temp";

const original = Buffer.from("native release one");
const replacement = Buffer.from("native release two");
function metadata(bytes: Uint8Array) {
  return {
    id: 8, name: "omp-windows-x64.exe", size: bytes.byteLength,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    browser_download_url: "https://github.com/can1357/oh-my-pi/releases/download/v19.8.16/omp-windows-x64.exe",
  };
}
const asset = metadata(original);
const download = async () => Buffer.from(original);
const offline = async (): Promise<never> => { throw new Error("unexpected download"); };

function withCache(run: (dir: string) => Promise<void>) {
  return withOwnedTemp("omp-native-", async root => {
    const dir = join(await realpath(root), "cache");
    await mkdir(dir);
    const previous = process.env.OMP_LOCAL_CACHE_DIR;
    try {
      process.env.OMP_LOCAL_CACHE_DIR = dir;
      await run(dir);
    } finally {
      if (previous === undefined) delete process.env.OMP_LOCAL_CACHE_DIR;
      else process.env.OMP_LOCAL_CACHE_DIR = previous;
    }
  });
}

async function entry(dir: string): Promise<string> {
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  return join(dir, files[0]!);
}

test("a malformed release digest or size cannot select a cache path or start a download", () => withCache(async dir => {
  for (const invalid of [{ ...asset, digest: "sha256:../../outside" }, { ...asset, size: 0 }]) {
    await expect(nativeBytes(invalid, offline)).rejects.toThrow("fixed-host-asset-digest-unavailable");
  }
  expect(await readdir(dir)).toEqual([]);
}));

test("only verified bytes persist; fresh metadata can replace the same named release", () => withCache(async dir => {
  await expect(nativeBytes(asset, async () => replacement)).rejects.toThrow("fixed-host-integrity-failed");
  expect(await readdir(dir)).toEqual([]);
  await nativeBytes(asset, download);
  expect(await readFile(await entry(dir))).toEqual(original);
  expect(await nativeBytes(asset, offline)).toEqual(original);
  await expect(nativeBytes({ ...asset, size: asset.size + 1 }, download)).rejects.toThrow("fixed-host-size-mismatch");
  expect(await nativeBytes(metadata(replacement), async () => replacement)).toEqual(replacement);
  expect(await nativeBytes(asset, offline)).toEqual(original);
  expect(await nativeBytes(metadata(replacement), offline)).toEqual(replacement);
}));

test("a truncated or byte-swapped cache entry needs a fresh verified download and is repaired atomically", () => withCache(async dir => {
  await nativeBytes(asset, download);
  const path = await entry(dir);
  for (const bad of [original.subarray(1), replacement]) {
    await writeFile(path, bad);
    await expect(nativeBytes(asset, offline)).rejects.toThrow("unexpected download");
    expect(await nativeBytes(asset, download)).toEqual(original);
    expect(await readFile(path)).toEqual(original);
    expect(await nativeBytes(asset, offline)).toEqual(original);
  }
}));

test("concurrent cold readers share the download, not a mutable executable or a stale failure", () => withCache(async dir => {
  await expect(nativeBytes(asset, offline)).rejects.toThrow("unexpected download");
  let downloads = 0;
  const results = await Promise.all(Array.from({ length: 8 }, () => nativeBytes(asset, async () => {
    downloads++;
    return download();
  })));
  expect(downloads).toBe(1);
  for (const result of results) expect(original.equals(result)).toBe(true);
  results[0]![0] = 0;
  for (const result of results.slice(1)) expect(original.equals(result)).toBe(true);
  expect(await readFile(await entry(dir))).toEqual(original);
  expect(await nativeBytes(asset, offline)).toEqual(original);
}));

test("an absent cache never bypasses download verification or reuses local bytes", () => withCache(async dir => {
  delete process.env.OMP_LOCAL_CACHE_DIR;
  expect(await nativeBytes(asset, download)).toEqual(original);
  await expect(nativeBytes(asset, offline)).rejects.toThrow("unexpected download");
  await expect(nativeBytes(asset, async () => replacement)).rejects.toThrow("fixed-host-integrity-failed");
  expect(await readdir(dir)).toEqual([]);
}));

test("a directory swapped for a link during the download cannot redirect publication", () => withCache(async dir => {
  const outside = join(dirname(dir), "outside");
  await mkdir(outside);
  await expect(nativeBytes(asset, async () => {
    await rename(dir, join(dirname(dir), "old-cache"));
    await symlink(outside, dir, process.platform === "win32" ? "junction" : "dir");
    return download();
  })).rejects.toThrow("native-cache-invalid");
  expect(await readdir(outside)).toEqual([]);
}));

test("a linked cache root or entry cannot authorize bytes or redirect a write", () => withCache(async dir => {
  const root = dirname(dir);
  const elsewhere = join(root, "outside");
  await writeFile(elsewhere, original);
  await nativeBytes(asset, download);
  const path = await entry(dir);
  await unlink(path);
  await link(elsewhere, path);
  await expect(nativeBytes(asset, download)).rejects.toThrow("native-cache-invalid");
  await unlink(path);
  if (process.platform !== "win32") {
    await symlink(elsewhere, path);
    await expect(nativeBytes(asset, download)).rejects.toThrow("native-cache-invalid");
    await unlink(path);
  }
  const alias = join(root, "alias");
  await symlink(dir, alias, process.platform === "win32" ? "junction" : "dir");
  process.env.OMP_LOCAL_CACHE_DIR = alias;
  await expect(nativeBytes(asset, download)).rejects.toThrow("native-cache-invalid");
  expect(await readdir(dir)).toEqual([]);
  expect(await readFile(elsewhere)).toEqual(original);
}));
