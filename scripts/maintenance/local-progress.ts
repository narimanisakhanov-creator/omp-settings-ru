import { appendFileSync, lstatSync, realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

function plainDirectory(dir: string): boolean {
  return isAbsolute(dir) && lstatSync(dir).isDirectory() && !relative(dir, realpathSync.native(dir));
}

/** Called once under the controller lock. A new run never rewrites an earlier timeline. */
export async function startProgress(root: string, version: string): Promise<void> {
  delete process.env.OMP_LOCAL_CACHE_DIR;
  delete process.env.OMP_LOCAL_PROGRESS_DIR;
  if (!/^\d+\.\d+\.\d+$/.test(version) || !plainDirectory(root)) throw new Error("local-state-dir-invalid");
  const cache = join(root, "cache");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  if (!plainDirectory(cache)) throw new Error("local-cache-dir-invalid");
  process.env.OMP_LOCAL_CACHE_DIR = cache;
  try {
    const parent = join(root, "progress");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (!plainDirectory(parent)) return;
    const dir = join(parent, `${Date.now()}-${process.pid}-${version}`);
    await mkdir(dir, { mode: 0o700 });
    process.env.OMP_LOCAL_PROGRESS_DIR = dir;
    progress("starting");
  } catch { /* Telemetry is never a release gate. */ }
}

/** Only short machine codes, never exception strings, paths, command lines or HTTP bodies. */
export function progress(stage: string, reason?: string): void {
  const dir = process.env.OMP_LOCAL_PROGRESS_DIR;
  if (!dir || !/^[a-z][a-z0-9.-]{0,62}$/.test(stage)) return;
  try {
    if (!plainDirectory(dir)) return;
    const file = join(dir, "timings.jsonl");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024)) return;
    const delay = reason && /^[a-z][a-z0-9.-]{0,62}$/.test(reason) && !/^(?:sk-|bearer|github-|gh[pousr]-)/i.test(reason) ? reason : undefined;
    appendFileSync(file, JSON.stringify({ at: Date.now(), stage, reason: delay }) + "\n", { mode: 0o600 });
  } catch { /* Status is not a checkpoint; recovery trusts only verified candidate bytes. */ }
}
