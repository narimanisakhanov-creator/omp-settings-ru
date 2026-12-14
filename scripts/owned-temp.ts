import { lstat, mkdtemp, readdir, readlink, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Ожидание освобождения файла/каталога, который держит только что завершившийся нативный хост.
 *
 * На Windows маппинг `pi_natives*.node`, открытые дескрипторы и рабочий каталог дочернего процесса
 * освобождаются заметно позже `child.exited`, поэтому первый `rm`/`unlink` падает EPERM/EBUSY.
 * Это ожидание внешнего события ОС: сигнала, который можно было бы дождаться, нет, а поддельные
 * таймеры не могут разблокировать чужой file mapping. После обрыва PTY демон OMP может ждать
 * переподключения 15 с и ещё 3 с до выхода (daemon/protocol.ts). Оставляем запас на завершение
 * процесса, но не скрываем ошибку, если файл всё ещё занят.
 */
const RELEASE_CODES: Readonly<Record<string, true>> = { EPERM: true, EBUSY: true, EACCES: true, ENOTEMPTY: true };
const RELEASE_DEADLINE_MS = 25_000;

export async function withWindowsRelease<T>(operation: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + RELEASE_DEADLINE_MS;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || code === undefined || !Object.hasOwn(RELEASE_CODES, code) || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

async function removeWindowsEntry(path: string): Promise<void> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  // Bun's rm(force) reports EFAULT on a mapped .node; unlink preserves the retryable EPERM.
  if (stat.isSymbolicLink() || !stat.isDirectory()) return unlink(path);
  // Junction может выглядеть как каталог. Не читаем его содержимое даже в этом случае.
  try {
    await readlink(path);
    return unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EINVAL") throw error;
  }
  for (const name of await readdir(path)) await removeWindowsEntry(join(path, name));
  await rmdir(path);
}

/** Удаление одноразового корня, под которым работал нативный хост. */
export async function removeOwnedTemp(path: string): Promise<void> {
  if (process.platform === "win32") return withWindowsRelease(() => removeWindowsEntry(path));
  await rm(path, { recursive: true, force: true });
}

/** Own only the directory we created. A cleanup error must not hide a failed smoke. */
export async function withOwnedTemp<T>(prefix: string, run: (root: string) => T | Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  let failure: { error: unknown } | undefined;
  try {
    return await run(root);
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    try {
      await removeOwnedTemp(root);
    } catch (cleanup) {
      if (!failure) throw cleanup;
      const reason = (cleanup as NodeJS.ErrnoException).code ?? "unknown";
      throw new AggregateError([failure.error, cleanup], `${failure.error}; cleanup failed: ${reason}`);
    }
  }
}
