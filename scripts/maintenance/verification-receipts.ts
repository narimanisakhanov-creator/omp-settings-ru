import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { release } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { cacheSeal } from "./local-cache-seal";

export interface VerificationInputs {
  tree: string;
  dependencies: string | undefined;
  native: string;
}

/** An authenticated receipt is valid for one immutable build on this installation, not
 * for a package version. Never reuse live matrix, distribution, security or network gates. */
export function verificationReceipts(inputs: VerificationInputs, commands: string, host: string | undefined) {
  const { OMP_LOCAL_CACHE_DIR: dir, OMP_LOCAL_ACCEPTED_SHA: anchor, OMP_LOCAL_INSTALLATION_ID: installation } = process.env;
  if (!dir || !isAbsolute(dir) || !installation || !/^[a-f0-9]{32}$/.test(installation) ||
      !anchor || !/^[a-f0-9]{40}$/.test(anchor) || !/^[a-f0-9]{40}$/.test(inputs.tree) ||
      !inputs.dependencies || !/^[a-f0-9]{64}$/.test(inputs.dependencies) || !/^[a-f0-9]{64}$/.test(inputs.native) ||
      !host || !/^\d+\.\d+\.\d+$/.test(host)) return;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const localDay = now.toDateString();
  const identity = createHash("sha256").update(JSON.stringify([1, anchor, installation, inputs.tree, inputs.dependencies, inputs.native, host,
    commands, Bun.version, Bun.revision, process.platform, process.arch, release(), Intl.DateTimeFormat().resolvedOptions().timeZone, today, localDay])).digest("hex");
  const entry = (step: string) => {
    if (step !== "typecheck" && step !== "test") return;
    const current = new Date();
    if (today !== current.toISOString().slice(0, 10) || localDay !== current.toDateString()) return;
    const seal = cacheSeal("passed-check-v1", `${identity}:${step}`);
    if (!seal) return;
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || relative(dir, realpathSync.native(dir))) return;
    return { file: join(dir, `check-${identity}-${step}`), seal };
  };
  return {
    hit(step: string) {
      try {
        const item = entry(step);
        if (!item) return false;
        const stat = lstatSync(item.file, { throwIfNoEntry: false });
        return !!stat && stat.isFile() && stat.nlink === 1 && stat.size === 64 && readFileSync(item.file, "utf8") === item.seal;
      } catch { return false; } // An unreadable cache does not replace a check.
    },
    passed(step: string) {
      try {
        const item = entry(step);
        if (!item) return;
        const tmp = `${item.file}.${randomUUID()}`;
        writeFileSync(tmp, item.seal, { mode: 0o600, flag: "wx" });
        renameSync(tmp, item.file);
      } catch { /* No receipt: the next invocation will recheck. */ }
    },
  };
}
