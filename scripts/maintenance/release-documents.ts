import type { Candidate } from "./actions-bundle";
import { CATALOG_PATH, parseCatalogJSON } from "./catalog";
import { readCommittedBlobs, readCommittedTree } from "./history";
import { catalogEntries, readCatalog, type CoveragePair } from "./semantic";
import { buildReleaseDocuments, type ReleaseDocuments } from "./release-content";
import { snapshotValue } from "./snapshots";
import { SNAPSHOT_PLATFORMS, snapshotPath } from "./paths";
import { asRecord, parseStrictJSON } from "./json";
import type { BaselineSnapshot } from "../../src/report";

/**
 * Сборка пользовательских документов выпуска из проверенных данных.
 *
 * Модуль стоит отдельно от проверки и публикации, потому что оба конца обязаны считать документы одним и тем
 * же кодом: проверка пишет их до коммита, публикация пересчитывает и сверяет байты. Здесь только чтение
 * доверенных объектов (коммит базы, коммит головы или рабочее дерево кандидата) и вызов чистого генератора;
 * ни сети, ни модели, ни права решать, что считать поддержкой.
 */

/** Версия OMP, на которой стояла принятая база: пин devDependency, а не «предыдущая» из манифеста. */
export function pinnedHostVersion(manifest: unknown): string {
  const pinned = asRecord(asRecord(manifest)?.devDependencies)?.["@oh-my-pi/pi-coding-agent"];
  if (typeof pinned !== "string" || !/^\d+\.\d+\.\d+$/.test(pinned)) throw new Error("accepted-pin-invalid");
  return pinned;
}

/** Снимки одной версии из коммита: снимок проходит ту же проверку идентичности, что и данные кандидата. */
export function snapshotsAtCommit(worktree: string, sha: string, version: string): BaselineSnapshot[] {
  const paths = SNAPSHOT_PLATFORMS.map(platform => snapshotPath(version, platform));
  return committedSnapshots(readCommittedTree(worktree, sha, paths), version);
}

function committedSnapshots(files: ReadonlyMap<string, Buffer>, version: string): BaselineSnapshot[] {
  return SNAPSHOT_PLATFORMS.map(platform => {
    const bytes = files.get(snapshotPath(version, platform));
    if (!bytes) throw new Error(`release-content-invalid:snapshot-missing:${version}-${platform}`);
    return snapshotValue(parseStrictJSON(bytes.toString()), version, platform);
  });
}

/** Снимки версии из рабочего дерева кандидата: новые файлы в коммите базы отсутствуют. */
export async function snapshotsInTree(worktree: string, version: string): Promise<BaselineSnapshot[]> {
  const snapshots: BaselineSnapshot[] = [];
  for (const platform of SNAPSHOT_PLATFORMS) {
    const path = `${worktree}/${snapshotPath(version, platform)}`;
    const file = Bun.file(path);
    // Отсутствующий снимок новой версии — отказ генерации с тем же кодом, что и у снимка базы.
    if (!await file.exists()) throw new Error(`release-content-invalid:snapshot-missing:${version}-${platform}`);
    snapshots.push(snapshotValue(parseStrictJSON(await file.text()), version, platform));
  }
  return snapshots;
}

/**
 * Откуда брать итоговые каталог и снимки кандидата.
 *
 * Проверка читает их из рабочего дерева (коммита ещё нет), публикация — из коммита головы. Оба пути дают один
 * и тот же текст на одних данных, поэтому расхождение с байтами коммита — доказательство подмены.
 */
export type ReleaseContentSource =
  | { readonly kind: "worktree"; readonly worktree: string }
  | { readonly kind: "commit"; readonly worktree: string; readonly sha: string };

export interface ReleaseDocumentsInput {
  readonly candidate: Candidate;
  readonly versions: readonly string[];
  readonly coverage: readonly CoveragePair[];
  readonly source: ReleaseContentSource;
}

/**
 * Три пользовательских документа выпуска из уже измеренного доказательства и принятой базы.
 *
 * README и CHANGELOG базы читаются из коммита базы, а не из рабочего дерева: кандидат не имеет права прислать
 * собственные документы и выдать их за принятые. Каталоги, снимки и покрытие — те же измеренные значения, что
 * прошли семантическую проверку; повторного измерения здесь нет.
 */
export async function trustedReleaseDocuments(input: ReleaseDocumentsInput): Promise<ReleaseDocuments> {
  return (await releaseFromFiles(input, false)).documents;
}

/** The caller supplies no reusable bytes. Only this invocation may share the verified head batch. */
async function releaseFromFiles(input: ReleaseDocumentsInput, verify: boolean) {
  const { candidate, versions, coverage, source } = input;
  const base = readCommittedBlobs(source.worktree, candidate.baseSha, ["package.json", CATALOG_PATH, "README.md", "CHANGELOG.md"]);
  const previousHostVersion = pinnedHostVersion(parseStrictJSON(base.get("package.json")!.toString().trim()));
  const head = source.kind === "commit" ? readCommittedTree(source.worktree, source.sha, [
    CATALOG_PATH, ...SNAPSHOT_PLATFORMS.map(platform => snapshotPath(candidate.upstreamVersion, platform)),
    ...(verify ? RELEASE_DOCUMENTS : []),
  ]) : undefined;
  if (head && !head.has(CATALOG_PATH)) throw new Error(`catalog-blob-missing:${candidate.headSha}:ru-catalog.json`);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const documents = buildReleaseDocuments({
    releaseVersion: candidate.releaseVersion,
    previousHostVersion,
    upstreamVersion: candidate.upstreamVersion,
    versions,
    before: catalogEntries(parseCatalogJSON(decoder.decode(base.get(CATALOG_PATH)!))),
    after: head ? catalogEntries(parseCatalogJSON(decoder.decode(head.get(CATALOG_PATH)!))) : await readCatalog(source.worktree),
    previousSnapshots: snapshotsAtCommit(source.worktree, candidate.baseSha, previousHostVersion),
    currentSnapshots: head ? committedSnapshots(head, candidate.upstreamVersion) : await snapshotsInTree(source.worktree, candidate.upstreamVersion),
    coverage,
  }, {
    readme: base.get("README.md")!.toString(),
    changelog: base.get("CHANGELOG.md")!.toString(),
  });
  return { documents, head };
}

/** Документы выпуска: единственный список, по которому идёт сверка байтов коммита. */
const RELEASE_DOCUMENTS = ["README.md", "CHANGELOG.md", "upgrade-report.md"] as const;

/**
 * Сверка байтов коммита с доверенным пересчётом.
 *
 * Публикация не доверяет присланным документам: три файла пересчитываются тем же генератором из базы и
 * проверенных данных головы, и любое расхождение — отказ. Так расширенный allowlist README не превращается в
 * право переписать установочную инструкцию, ссылки или историю CHANGELOG.
 */
export async function verifyReleaseDocuments(
  checkout: string, candidate: Candidate, versions: readonly string[], coverage: readonly CoveragePair[],
): Promise<ReleaseDocuments> {
  if (!candidate.headSha) throw new Error("candidate-head-missing");
  const { documents, head } = await releaseFromFiles({ candidate, versions, coverage, source: { kind: "commit", worktree: checkout, sha: candidate.headSha } }, true);
  const expected: Record<(typeof RELEASE_DOCUMENTS)[number], string> = { "README.md": documents.readme, "CHANGELOG.md": documents.changelog, "upgrade-report.md": documents.report };
  for (const path of RELEASE_DOCUMENTS) {
    if (!head?.get(path)?.equals(Buffer.from(expected[path]))) throw new Error(`candidate-release-content-mismatch:${path}`);
  }
  return documents;
}
