import { createHmac } from "node:crypto";

// Read once, before any helper can spawn git, npm or a candidate. Only pinned
// workers get a new copy. A checkout, a dry run without a key or a corrupt
// record can never manufacture an authenticated success by hashing its input.
const raw = process.env.OMP_LOCAL_CACHE_SECRET;
delete process.env.OMP_LOCAL_CACHE_SECRET;
const key = raw && /^[a-f0-9]{64}$/.test(raw) ? Buffer.from(raw, "hex") : undefined;

export function cacheWorkerEnv(): Record<string, string> {
  return key ? { OMP_LOCAL_CACHE_SECRET: key.toString("hex") } : {};
}

export function cacheSeal(domain: string, value: string): string | undefined {
  return key && createHmac("sha256", key).update(domain).update("\0").update(value).digest("hex");
}
