import { serializedInstall } from "../scripts/maintenance/install-lock";

/** Serialize Bun installs across parallel test files; Bun's shared package manager is not concurrent-safe. */
export async function withInstallLock<T>(action: () => T | Promise<T>): Promise<T> {
  const result = await serializedInstall(action);
  if (!result) throw new Error("measurement-install-lock-timeout");
  return result.value;
}
