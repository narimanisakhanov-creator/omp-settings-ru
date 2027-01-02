import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { availableParallelism, freemem, tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG_PATH, parseCatalogJSON, readCatalogJSON, translationFieldsHash } from "./catalog";
import type { LocalePack, SourcePlatform } from "../../src/translations/types";
import type { BaselineSnapshot } from "../../src/report";
import { snapshotValue } from "./snapshots";
import { approvedDelta, dispose, exportHostSnapshot, hostAliasOf, lockVerdict, prepareToolRoot, type ApprovedDelta } from "./measurement-environment";
import { SUPPORTED_HOSTS, SUPPORT_WINDOW_SIZE, supportWindow, validateSupportedHostsManifest, snapshotPath, type SupportedHostsManifest } from "./paths";
import { asRecord, parseStrictJSON } from "./json";
import { compareVersions, secretFreeEnvironment } from "./policy";
import { readCommittedTree, readWorktreeHistory } from "./history";
import { progress } from "./local-progress";

import type { ControllerPolicy } from "./contracts";
/** Candidate catalog bytes are strict JSON data; executable code always comes from the accepted base. */

export interface OptionTranslation {
  readonly label?: string;
  readonly description?: string;
}

export interface CatalogEntry {
  readonly path: string;
  readonly sourceHash: string;
  readonly translationHash: string;
  readonly label?: string;
  readonly description?: string;
  readonly descriptionSource?: string;
  readonly warning?: string;
  readonly options?: Readonly<Record<string, OptionTranslation>>;
  readonly platforms: readonly SourcePlatform[];
  readonly observedIn: readonly string[];
}

export interface ReviewRow {
  readonly path: string;
  readonly sourceHash: string;
  /** Хеш перевода варианта — строка ревью обязана относиться к точному переводу этого варианта. */
  readonly translationHash: string;
  readonly reviewedAtVersion: string;
  readonly platforms: readonly string[];
  readonly review: "independently-confirmed";
  readonly comparison: string;
  readonly reviewTask: string;
  readonly evidence: string;
}

/** Artifact content comes from the trusted caller, never from a candidate review row.
 * Digest-only artifacts are allowed only after that caller has measured the actual sanitized bytes.
 */
export type ReviewContentArtifact =
  | { readonly bytes: string; readonly sha256?: string }
  | { readonly bytes?: never; readonly sha256: string };

export interface ReviewProofContext {
  readonly runId: string;
  readonly runAttempt: string;
  /** Keys are exactly `${path}:${sourceHash}`. Values bind sanitized reviewer content, not report JSON. */
  readonly artifacts: ReadonlyMap<string, ReviewContentArtifact>;
}

export interface CoveragePair {
  readonly version: string;
  readonly platform: string;
  readonly complete: number;
  readonly total: number;
}

export interface DriftPair {
  readonly version: string;
  readonly platform: string;
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
}

export interface SemanticEvidence {
  readonly candidateVersion: string;
  readonly supportedVersions: readonly string[];
  readonly coverage: readonly CoveragePair[];
  readonly drift: readonly DriftPair[];
  readonly reviewRows: readonly ReviewRow[];
  readonly changedPaths: readonly string[];
  /** Source identities are exactly path/sourceHash/platform/observedIn, never translation hashes. */
  readonly identities: readonly string[];
  /** Идентичности каталога в базе: ничего из этого набора не может исчезнуть. */
  readonly identitiesBefore: readonly string[];
  readonly translationIdentities: readonly string[];
  readonly translationIdentitiesBefore: readonly string[];
  /** Записи с шаблоном исходника и переводом — источник проверки маркеров. */
  readonly markerPairs: readonly { path: string; sourceHash: string; translationHash: string; field: string; source: string; ru: string }[];
  /**
   * Новые identities и расширения платформ с полной строкой требования: путь настройки, `sourceHash`,
   * `translationHash` и точный набор платформ, где этот вариант действительно отдаётся базовыми снимками.
   * Ключ — пара «путь настройки + sourceHash»: у одного пути бывает несколько исторических вариантов.
   */
  readonly changedCatalogVariants: readonly {
    readonly path: string;
    readonly sourceHash: string;
    readonly translationHash: string;
    readonly platforms: readonly string[];
  }[];
  /**
   * Nonempty semantic delta always requires independent proof. Preparation may collect evidence,
   * but cannot declare semantic approval until exact review rows are supplied.
   */
  readonly reviewRequired: boolean;
}

export type SemanticVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const MARKER = /\{[A-Za-z0-9_]+\}|\{\{[^{}]+\}\}|%\d*\$?[sdif]|<[a-z][A-Za-z0-9_-]*>/g;

/** Маркеры подстановки, которые обязаны выжить в переводе. */
export function markers(text: string): readonly string[] {
  const matches = text.match(MARKER);
  if (!matches) return [];
  return matches.length === 1 ? matches : [...new Set(matches)].sort();
}

export function missingMarkers(source: string, translation: string): readonly string[] {
  const present = new Set(markers(translation));
  return markers(source).filter(marker => !present.has(marker));
}

/** Shared insertion-order-sensitive display hash; platform/version provenance is excluded. */
export const translationHash = translationFieldsHash;

// Exact historical review rows at immutable commit 370b2028798c5f5c1da797e0d321191ae1780d88,
// src/translations/variant-review.json. Only this already-shipped description mapping is approved.
const HISTORICAL_MARKER_TRANSLATIONS: Readonly<Record<string,string>> = {
  d6bcd3d11e4d2ce2eba1cc7b75e5bc9c4589d1fe5bb1a174cfcd37d977ba285e: "9dbad3a9e55dc9a065ffd495403e4063cfa21de916b3a0bd6b7fd14f222bd894",
  e0a244746eda55072d4fe4c3a75f3238565ccf3857190875d8aef6b58d323927: "575a3dfe997e1dc5e826c1fb041a45b4c390d73e81636c844d68a2305ea0f4da",
};

export function catalogEntries(pack: LocalePack): readonly CatalogEntry[] {
  return Object.entries(pack.settings).flatMap(([path, setting]) => setting.variants.map(variant => ({
    path, ...variant, translationHash: translationFieldsHash(variant),
  }))).sort((left, right) => left.path.localeCompare(right.path) || left.sourceHash.localeCompare(right.sourceHash));
}

const CATALOG_FILES = ["ru-catalog.json", "variant-review.json"] as const;
const CATALOG_DIR = "src/translations/";
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Области, изменение которых отменяет силу измерения: покрытие и дрейф считают скрипты репозитория, и
 * кандидат, переписавший измерительный код (или его вспомогательные модули), мог бы доказать что угодно.
 * Единственное исключение — данные каталога перевода: они и есть предмет сопровождения.
 */
const MEASUREMENT_ROOTS = ["scripts", "src"] as const;
/**
 * Конфигурация разрешения модулей: `tsconfig.json` меняет, какой код реально подхватывается (path aliases),
 * поэтому он часть измерительного кода и обязан совпадать с базой. `package.json` и `bun.lock` здесь
 * намеренно НЕ перечислены: разрешённая дельта манифеста накладывается на принятую базу, а граф lockfile
 * сверяется с независимо сгенерированным доверенным Bun графом.
 */
const MEASUREMENT_CONFIG = ["tsconfig.json"] as const;
const MEASUREMENT_EXEMPT = CATALOG_FILES.map(name => `${CATALOG_DIR}${name}`);
/**
 * Файлы сценариев приёмки: список приходит из единственного источника истины, а не дублируется здесь.
 * Доказательство продюсера состоит именно из факта их прогона, поэтому кандидат, переписавший собственный
 * сценарий, не может быть проверен тем же прогоном. Сравнение идёт с базовым блобом — как у прочего
 * измерительного кода, — поэтому правка сценария отменяет силу измерения до первого подпроцесса.
 */
const MEASUREMENT_SCENARIOS: readonly string[] = [
  "test/maintenance-actions.e2e.test.ts", "test/maintenance-translation.test.ts",
  "test/maintenance-github.e2e.test.ts", "test/maintenance-tree.test.ts",
  "test/maintenance-semantic.test.ts", "test/maintenance-measurement-environment.test.ts",
];

function isMeasurementPath(path: string): boolean {
  if ((MEASUREMENT_CONFIG as readonly string[]).includes(path)) return true;
  if (MEASUREMENT_SCENARIOS.includes(path)) return true;
  return MEASUREMENT_ROOTS.some(root => path === root || path.startsWith(`${root}/`)) && !MEASUREMENT_EXEMPT.includes(path);
}

function gitBytes(worktree: string, args: readonly string[]) {
  return Bun.spawnSync(["git", "--no-replace-objects", ...args], {
    cwd: worktree, env: secretFreeEnvironment(), stdout: "pipe", stderr: "pipe",
  });
}

/** Resolve a caller's HEAD once, never between the tree listing and the read of its objects. */
function baseCommit(worktree: string, revision: string): string {
  if (revision !== "HEAD") return revision;
  const head = gitBytes(worktree, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head.exitCode !== 0) throw new Error("measurement-baseline-unavailable");
  return head.stdout.toString().trim();
}

/**
 * Изменившиеся файлы измерительного кода: базовый коммит против фактического рабочего дерева.
 *
 * Сравнивается весь код под `scripts/` и `src/` (кроме JSON-данных каталога/ревью), а не только две точки
 * входа: иначе изменение вспомогательного модуля прошло бы мимо проверки. Пустое множество — измерительный
 * код не тронут, и его результату можно верить.
 */
export async function measurementChanges(worktree: string, baseSha: string): Promise<readonly string[]> {
  return (await inspectMeasurement(worktree, baseCommit(worktree, baseSha), [])).changed;
}

async function inspectMeasurement(worktree: string, baseSha: string, inputs: readonly string[]) {
  const pathspec = [...MEASUREMENT_ROOTS, ...MEASUREMENT_CONFIG, ...MEASUREMENT_SCENARIOS];
  let accepted: ReadonlyMap<string, Buffer>;
  try { accepted = readCommittedTree(worktree, baseSha, [...pathspec, ...inputs]); }
  catch { throw new Error("measurement-baseline-unavailable"); }
  const working = gitBytes(worktree, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspec]);
  if (working.exitCode !== 0 || working.stdout.length && working.stdout.at(-1) !== 0) throw new Error("measurement-worktree-unavailable");
  const names = utf8.decode(working.stdout).split("\0");
  const workingPaths = new Set(names.filter(isMeasurementPath));
  const changed: string[] = [];
  for (const [path, bytes] of accepted) {
    if (!isMeasurementPath(path)) continue;
    if (!workingPaths.delete(path)) {
      changed.push(path);
      continue;
    }
    const file = join(worktree, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== bytes.length || !bytes.equals(await Bun.file(file).bytes())) changed.push(path);
  }
  for (const path of workingPaths) changed.push(path);
  return { accepted, changed: changed.sort() };
}


/** Compare JSON meaning without making property order part of the manifest contract. */
function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  const record = asRecord(value);
  return record ? `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJSON(record[key])}`).join(",")}}` : JSON.stringify(value);
}

/** The accepted executable aliases must describe exactly the accepted active support. */
function acceptedAliasesFailure(accepted: Record<string, unknown>, support: SupportedHostsManifest): string | undefined {
  const expected = Object.fromEntries(support.versions.map(row => [row.package, `npm:@oh-my-pi/pi-coding-agent@${row.version}`]));
  const actual = Object.fromEntries(Object.entries(asRecord(accepted.devDependencies) ?? {}).filter(([name]) => name.startsWith("omp-host-")));
  return canonicalJSON(actual) === canonicalJSON(expected) ? undefined : "accepted-active-aliases-invalid";
}

interface ValidatedSupportTransition {
  readonly base: SupportedHostsManifest;
  readonly after: SupportedHostsManifest;
  readonly baseSnapshots: readonly BaselineSnapshot[];
  readonly afterSnapshots: readonly BaselineSnapshot[];
}

/** Freeze every preexisting row and snapshot before installing any candidate dependency. */
async function validatedSupportTransition(
  worktree: string, baseSha: string, candidateVersion: string, base: SupportedHostsManifest, previous?: ValidatedSupportTransition,
): Promise<ValidatedSupportTransition> {
  const after = validateSupportedHostsManifest(await Bun.file(join(worktree, SUPPORTED_HOSTS)).json());
  const {versions: _beforeActive, historical: _beforeHistory, ...baseFields} = base;
  const {versions: _afterActive, historical: _afterHistory, ...afterFields} = after;
  if (canonicalJSON(baseFields) !== canonicalJSON(afterFields)) throw new Error("supported-fields-changed");
  if (base.versions.some(row => row.version === candidateVersion) || base.historical?.some(row => row.version === candidateVersion)) throw new Error(`supported-candidate-already-present:${candidateVersion}`);
  if (base.versions.some(row => compareVersions(row.version, candidateVersion) >= 0)) throw new Error("supported-candidate-not-newer");
  const active = supportWindow([...base.versions.map(row => row.version), candidateVersion]);
  if (canonicalJSON(after.versions.map(row => row.version)) !== canonicalJSON(active)) throw new Error("supported-active-transition-invalid");
  const history = [...(base.historical ?? []), ...base.versions.filter(row => !active.includes(row.version))].sort((a,b) => compareVersions(a.version,b.version));
  if (canonicalJSON(after.historical) !== canonicalJSON(history)) throw new Error("supported-history-transition-invalid");
  for (const row of base.versions.filter(row => active.includes(row.version))) {
    if (canonicalJSON(after.versions.find(next => next.version === row.version)) !== canonicalJSON(row)) throw new Error(`supported-row-changed:${row.version}`);
  }
  return readWorktreeHistory(worktree, baseSha, base, after, { candidateVersion, previous });
}

/**
 * Манифест против базы: ранний отказ на посторонние поля и зависимости.
 * Полная допустимость дельты и сгенерированный граф lockfile проверяются доверенной средой ниже;
 * сравнение байтов lockfile здесь намеренно не применяется.
 */
export async function packageChanges(worktree: string, baseSha: string, candidateVersion: string): Promise<readonly string[]> {
  const files = readCommittedTree(worktree, baseCommit(worktree, baseSha), ["package.json", SUPPORTED_HOSTS]);
  const result = await inspectPackage(worktree, files, candidateVersion);
  return "failure" in result ? [result.failure] : [];
}

async function inspectPackage(worktree: string, files: ReadonlyMap<string, Buffer>, candidateVersion: string): Promise<{
  acceptedManifest: string; candidateManifest: Buffer; base: SupportedHostsManifest; delta: ApprovedDelta;
} | { failure: string }> {
  const accepted = files.get("package.json");
  if (!accepted) throw new Error("package-baseline-unavailable");
  const acceptedManifest = utf8.decode(accepted);
  const path = join(worktree, "package.json");
  if (!await Bun.file(path).exists()) throw new Error("package-json-missing");
  const candidateManifest = await readFile(path);
  const before = JSON.parse(acceptedManifest) as Record<string, unknown>;
  const after: unknown = JSON.parse(utf8.decode(candidateManifest));
  const support = files.get(SUPPORTED_HOSTS);
  if (!support) return { failure: "supported-hosts-baseline-unavailable" };
  const base = validateSupportedHostsManifest(JSON.parse(utf8.decode(support)));
  const aliasFailure = acceptedAliasesFailure(before, base);
  if (aliasFailure) return { failure: aliasFailure };
  const approved = approvedDelta(before, after, candidateVersion);
  if ("failure" in approved) return { failure: approved.failure };
  if (!await Bun.file(join(worktree, "bun.lock")).exists()) return { failure: "bun-lock-missing" };
  return { acceptedManifest, candidateManifest, base, delta: approved.delta };
}

/**
 * Версии, объявленные манифестом поддержанных хостов рабочего дерева.
 *
 * Манифест — недоверенная граница кандидата: объявленная версия расширяет сетку обязательных измерений,
 * поэтому разбор строгий (схема, semver, уникальность пар «версия × платформа») и отказ приходит до первого
 * подпроцесса. Дубль версии или платформы означал бы, что часть заявленного набора не проверяется, а пропуск
 * записи — что заявленная поддержка ничем не подтверждена.
 */
export async function claimedVersions(worktree: string): Promise<readonly string[]> {
  const file = Bun.file(join(worktree, SUPPORTED_HOSTS));
  if (!await file.exists()) throw new Error("supported-hosts-unreadable");
  let parsed: unknown;
  try { parsed = JSON.parse(await file.text()) as unknown; } catch { throw new Error("supported-hosts-unreadable"); }
  return validateSupportedHostsManifest(parsed).versions.map(row => row.version);
}

/** Only the effective JSON catalog is a candidate input; old TS layouts are deliberately unsupported. */
export async function readCatalog(worktree: string): Promise<readonly CatalogEntry[]> {
  return catalogEntries(await readCatalogJSON(worktree));
}

export function readCatalogAtCommit(worktree: string, sha: string): readonly CatalogEntry[] {
  const blob = readCommittedTree(worktree, baseCommit(worktree, sha), [CATALOG_PATH]).get(CATALOG_PATH);
  if (!blob) throw new Error(`catalog-blob-missing:${sha}:ru-catalog.json`);
  return catalogEntries(parseCatalogJSON(utf8.decode(blob)));
}

/** Every source/platform observation is independently preserved; new observations are additive. */
export function identitiesOf(entries: readonly CatalogEntry[]): readonly string[] {
  const identities: string[] = [];
  for (const entry of entries) for (const platform of entry.platforms) {
    const prefix = `${entry.path}:${entry.sourceHash}:${platform}:`;
    for (const version of entry.observedIn) identities.push(prefix + version);
  }
  return identities.sort();
}

/** Historical Russian bytes are protected separately from source provenance. */
export function translationIdentitiesOf(entries: readonly CatalogEntry[]): readonly string[] {
  const identities: string[] = [];
  for (const entry of entries) for (const platform of entry.platforms) {
    identities.push(`${entry.path}:${entry.sourceHash}:${platform}:${entry.translationHash}`);
  }
  return identities.sort();
}

/** Every display field is paired with source metadata of the exact source identity. */
export function markerPairsOf(entries: readonly CatalogEntry[], snapshots: readonly BaselineSnapshot[]): SemanticEvidence["markerPairs"] {
  const pairs: { path: string; sourceHash: string; translationHash: string; field: string; source: string; ru: string }[] = [];
  for (const entry of entries) {
    const source = snapshots.find(snapshot => snapshot.settings[entry.path]?.sourceHash === entry.sourceHash)?.settings[entry.path];
    if (!source) throw new Error(`catalog-source-missing:${entry.path}:${entry.sourceHash}`);
    const add = (field: string, english: unknown, russian: unknown) => {
      if (typeof english === "string" && typeof russian === "string") pairs.push({ path: entry.path, sourceHash: entry.sourceHash, translationHash: entry.translationHash, field, source: english, ru: russian });
      else if (typeof english === "string" || typeof russian === "string") throw new Error(`catalog-field-source-mismatch:${entry.path}:${field}`);
    };
    add("label", source.label, entry.label);
    if (entry.descriptionSource !== undefined && entry.descriptionSource !== source.description) throw new Error(`catalog-description-source-mismatch:${entry.path}`);
    add("description", source.description, entry.description);
    add("warning", source.warning, entry.warning);
    const sourceOptionKeys = entry.options && new Set<string>();
    if (Array.isArray(source.options)) for (const option of source.options) {
      sourceOptionKeys?.add(option.value);
      add(`options.${option.value}.label`, option.label, entry.options?.[option.value]?.label);
      add(`options.${option.value}.description`, option.description, entry.options?.[option.value]?.description);
    }
    if (entry.options && Object.keys(entry.options).some(value => !sourceOptionKeys!.has(value))) throw new Error(`catalog-option-source-mismatch:${entry.path}`);
  }
  return pairs;
}

export function validateSemantic(
  evidence: SemanticEvidence, policy: ControllerPolicy, proof?: ReviewProofContext, semanticReviewDisabled = false,
): SemanticVerdict {
  // Пустой фактический каталог или пустая база — это не «нечего проверять»: каталог проекта всегда непуст,
  // поэтому пустое множество идентичностей означает непрочитанный/неполный каталог и обязано отказать.
  if (evidence.identities.length === 0) return { ok: false, reason: "catalog-empty" };
  if (evidence.identitiesBefore.length === 0) return { ok: false, reason: "baseline-catalog-empty" };
  const expected = [...new Set([...evidence.supportedVersions, evidence.candidateVersion])].sort();
  const seen = new Set(evidence.coverage.map(pair => pair.version));
  for (const version of expected) {
    if (!seen.has(version)) return { ok: false, reason: `coverage-missing:${version}` };
  }
  // Сетка «версия × платформа» обязана быть полной и без дублей: покрытие по одному платформы не доказывает
  // остальные, а повтор одного ключа маскирует пропущенный.
  const coverageKeys = new Set<string>();
  for (const pair of evidence.coverage) {
    if (!expected.includes(pair.version)) return { ok: false, reason: `coverage-unexpected-version:${pair.version}` };
    const key = `${pair.version}:${pair.platform}`;
    if (coverageKeys.has(key)) return { ok: false, reason: `coverage-duplicate:${pair.version}-${pair.platform}` };
    coverageKeys.add(key);
  }
  for (const version of expected) {
    for (const platform of MATRIX_PLATFORMS) {
      if (!coverageKeys.has(`${version}:${platform}`)) return { ok: false, reason: `coverage-missing:${version}-${platform}` };
    }
  }
  for (const pair of evidence.coverage) {
    if (pair.total <= 0 || pair.complete !== pair.total) {
      return { ok: false, reason: `coverage-incomplete:${pair.version}-${pair.platform}` };
    }
  }
  const driftKeys = new Set<string>();
  for (const pair of evidence.drift) {
    const key = `${pair.version}:${pair.platform}`;
    if (driftKeys.has(key)) return { ok: false, reason: `drift-duplicate:${pair.version}-${pair.platform}` };
    driftKeys.add(key);
    if (pair.added || pair.removed || pair.changed) {
      return { ok: false, reason: `drift-nonzero:${pair.version}-${pair.platform}` };
    }
  }
  if (evidence.drift.length !== evidence.coverage.length) return { ok: false, reason: "drift-incomplete" };
  for (const version of expected) {
    for (const platform of MATRIX_PLATFORMS) {
      if (!driftKeys.has(`${version}:${platform}`)) return { ok: false, reason: `drift-missing:${version}-${platform}` };
    }
  }

  for (const path of evidence.changedPaths) {
    const allowed = policy.executorPaths.some(pattern => {
      const expanded = pattern.replaceAll("<candidate>", evidence.candidateVersion);
      return expanded.endsWith("/") ? path.startsWith(expanded) : path === expanded;
    });
    if (!allowed) return { ok: false, reason: `path-outside-policy:${path}` };
    // Only the two explicit JSON data files are mutable under translations; runtime modules are protected.
    const name = path.startsWith(CATALOG_DIR) ? path.slice(CATALOG_DIR.length) : undefined;
    if (name !== undefined && !(CATALOG_FILES as readonly string[]).includes(name)) {
      return { ok: false, reason: `unknown-catalog-file:${path}` };
    }
  }

  // Сохранность истории — по множеству идентичностей, а не по количеству: замена одного варианта другим с
  // тем же числом записей недопустима.
  const current = new Set(evidence.identities);
  for (const identity of evidence.identitiesBefore) {
    if (!current.has(identity)) return { ok: false, reason: `historical-identity-removed:${identity}` };
  }
  const translations = new Set(evidence.translationIdentities);
  for (const identity of evidence.translationIdentitiesBefore) {
    if (!translations.has(identity)) return { ok: false, reason: `historical-translation-changed:${identity}` };
  }

  // Review rows cover the semantic delta exactly: path/sourceHash, display hash, and observed platforms.
  // A changed JSON file does not invalidate unchanged identities.
  const key = (path: string, sourceHash: string): string => `${path}:${sourceHash}`;
  if (semanticReviewDisabled) {
    if (evidence.reviewRows.length > 0) return { ok: false, reason: "review-rows-unexpected" };
  } else if (!evidence.reviewRequired && evidence.changedCatalogVariants.length === 0) {
    if (evidence.reviewRows.length > 0) return { ok: false, reason: "review-rows-unexpected" };
  } else {
    const byVariant = new Map<string, Map<string, ReviewRow | null>>();
    for (const row of evidence.reviewRows) {
      let rows = byVariant.get(row.path);
      if (!rows) byVariant.set(row.path, rows = new Map());
      rows.set(row.sourceHash, rows.has(row.sourceHash) ? null : row);
    }
    for (const variant of evidence.changedCatalogVariants) {
      const keyed = key(variant.path, variant.sourceHash);
      const row = byVariant.get(variant.path)?.get(variant.sourceHash);
      if (row === undefined) return { ok: false, reason: `review-row-missing:${keyed}` };
      if (row === null) return { ok: false, reason: `review-row-duplicate:${keyed}` };
      if (row.review !== "independently-confirmed" || typeof row.comparison !== "string" || !row.comparison.trim() || typeof row.reviewTask !== "string" || !/^\d+:\d+$/.test(row.reviewTask) || typeof row.evidence !== "string" || !/^[a-f0-9]{64}$/.test(row.evidence)) {
        return { ok: false, reason: `review-proof-invalid:${keyed}` };
      }
      if (row.translationHash !== variant.translationHash) {
        return { ok: false, reason: `review-translation-mismatch:${keyed}` };
      }
      const submitted = [...row.platforms].sort().join(",");
      const required = [...variant.platforms].sort().join(",");
      if (submitted !== required) return { ok: false, reason: `review-platform-mismatch:${keyed}` };
    }
    const expectedSet = new Set(evidence.changedCatalogVariants.map(variant => key(variant.path, variant.sourceHash)));
    const unexpected = evidence.reviewRows.find(row => !expectedSet.has(key(row.path, row.sourceHash)));
    if (unexpected) return { ok: false, reason: `review-row-unknown:${key(unexpected.path, unexpected.sourceHash)}` };
    const byPath = new Map<string, Set<string>>();
    if (evidence.reviewRows.length) for (const identity of evidence.identities) {
      const index = identity.indexOf(":");
      const path = identity.slice(0, index);
      if (!byVariant.has(path)) continue;
      const sourceHash = identity.slice(index + 1, identity.indexOf(":", index + 1));
      let set = byPath.get(path);
      if (!set) byPath.set(path, set = new Set<string>());
      set.add(sourceHash);
    }
    for (const row of evidence.reviewRows) {
      if (row.reviewedAtVersion !== evidence.candidateVersion) return { ok: false, reason: `review-stale-version:${row.path}` };
      const actual = byPath.get(row.path);
      if (!actual || !actual.has(row.sourceHash)) return { ok: false, reason: `review-hash-mismatch:${row.path}` };
    }
    if (evidence.changedCatalogVariants.length > 0) {
      if (!proof) return { ok: false, reason: "review-context-missing" };
      if (!/^\d+$/.test(proof.runId) || !/^\d+$/.test(proof.runAttempt)) return { ok: false, reason: "review-context-invalid" };
      for (const row of evidence.reviewRows) {
        const keyed = key(row.path, row.sourceHash);
        if (row.reviewTask !== `${proof.runId}:${proof.runAttempt}`) return { ok: false, reason: `review-task-mismatch:${keyed}` };
        const artifact = proof.artifacts.get(keyed);
        if (!artifact) return { ok: false, reason: `review-artifact-missing:${keyed}` };
        const digest = artifact.bytes === undefined ? artifact.sha256 : createHash("sha256").update(artifact.bytes, "utf8").digest("hex");
        if (!/^[a-f0-9]{64}$/.test(digest) || (artifact.sha256 !== undefined && artifact.sha256 !== digest) || row.evidence !== digest) {
          return { ok: false, reason: `review-evidence-mismatch:${keyed}` };
        }
      }
    }
  }

  for (const pair of evidence.markerPairs) {
    const historical = pair.path === "statusLine.compactThinkingLevel" && pair.field === "description"
      && Object.hasOwn(HISTORICAL_MARKER_TRANSLATIONS,pair.sourceHash)
      && HISTORICAL_MARKER_TRANSLATIONS[pair.sourceHash] === pair.translationHash
      && pair.source.includes("<level>") && pair.ru.includes("<уровень>");
    const russian = historical ? pair.ru.replaceAll("<уровень>","<level>") : pair.ru;
    if (markers(pair.source).join("\0") !== markers(russian).join("\0")) {
      return { ok: false, reason: `placeholder-mismatch:${pair.path}:${pair.field}` };
    }
  }
  return { ok: true };
}

// Keep the evidence's original ordering, even when the manifest lists darwin before linux.
const MATRIX_PLATFORMS = ["win32", "linux", "darwin"] as const;

function pathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(path => typeof path === "string");
}

/** Each CLI owns its own process. Foreign branches also run in a fresh registry worker per pair. */
async function measureColumn(
  worktree: string, versions: readonly string[], platform: string, deadlineMs: number,
  kind: "coverage" | "drift", coverage: CoveragePair[], drift: DriftPair[],
): Promise<string | undefined> {
  const script = kind === "coverage" ? "scripts/check-coverage.ts" : "scripts/diff-upstream.ts";
  const selection = versions.length > 1 ? [platform] : [versions[0]!, platform];
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", script, ...selection], {
    cwd: worktree, env: secretFreeEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: deadlineMs,
  });
  const [code, output] = await Promise.allSettled([child.exited, new Response(child.stdout).text()]);
  const failed = `${kind}-run-failed:${versions[0]}-${platform}`;
  if (code.status !== "fulfilled" || output.status !== "fulfilled") return failed;
  let result: Record<string, unknown> | undefined;
  try { result = asRecord(parseStrictJSON(output.value)); }
  catch { return failed; }
  if (!result || !Array.isArray(result.pairs) || result.pairs.length !== versions.length) return failed;
  const expectedEvidence = platform === process.platform ? "native-package-registry" : "source-derived";
  for (const [index, version] of versions.entries()) {
    const pair = asRecord(result.pairs[index]);
    const failure = `${kind}-run-failed:${version}-${platform}`;
    if (!pair || pair.hostVersion !== version || pair.platform !== platform || pair.evidence !== expectedEvidence || pair.installedPanel !== false || pair.ok !== true) return failure;
    if (kind === "coverage") {
      const report = asRecord(pair.report);
      if (result.locale !== "ru" || !report || typeof report.totalUiSettings !== "number" || !Number.isSafeInteger(report.totalUiSettings) || report.totalUiSettings <= 0
        || typeof report.completeSettings !== "number" || report.completeSettings !== report.totalUiSettings || report.translatedSettings !== report.completeSettings || report.partialSettings !== 0
        || !pathList(report.stalePaths) || ![report.partialPaths, report.untranslatedPaths, report.sourceHashMismatches, report.optionMismatches].every(value => Array.isArray(value) && !value.length)) return failure;
      coverage.push({ version, platform, complete: report.completeSettings, total: report.totalUiSettings });
    } else {
      if (pair.baseline !== snapshotPath(version, platform) || !pathList(pair.addedPaths) || !pathList(pair.removedPaths) || !pathList(pair.changedPaths)
        || pair.addedPaths.length || pair.removedPaths.length || pair.changedPaths.length) return failure;
      drift.push({ version, platform, added: pair.addedPaths.length, removed: pair.removedPaths.length, changed: pair.changedPaths.length });
    }
  }
  if (code.value !== 0 || result.ok !== true) return failed;
}

/** Batch only the complete foreign window. Never import two native host versions into the same process. */
export async function collectCoverageAndDrift(
  worktree: string, versions: readonly string[], deadlineMs = 120_000,
): Promise<{ coverage: readonly CoveragePair[]; drift: readonly DriftPair[] } | { readonly failure: string }> {
  const coverage: CoveragePair[] = [];
  const drift: DriftPair[] = [];
  for (const platform of MATRIX_PLATFORMS) {
    const batch = platform !== process.platform && versions.length === SUPPORT_WINDOW_SIZE;
    const groups = batch ? [versions] : versions.map(version => [version]);
    for (const group of groups) {
      const parallel = availableParallelism() >= 4 && freemem() >= 3 * 1024 ** 3;
      progress("semantic-matrix", parallel ? "coverage-and-drift" : "single-worker");
      const run = (kind: "coverage" | "drift") => measureColumn(worktree, group, platform, deadlineMs, kind, coverage, drift);
      if (parallel) {
        // Do not dispose the tool root while a sibling still has it open, including on launch failure.
        const results = await Promise.allSettled([run("coverage"), run("drift")]);
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          if (result.value) return { failure: result.value };
        }
      } else {
        const failure = await run("coverage") ?? await run("drift");
        if (failure) return { failure };
      }
    }
  }
  // Column batches arrive platform-major. Restore version-major order without changing any reported key.
  const order = (a: CoveragePair | DriftPair, b: CoveragePair | DriftPair) => versions.indexOf(a.version) - versions.indexOf(b.version);
  return { coverage: coverage.sort(order), drift: drift.sort(order) };
}

/** Настройка доверенного реестра вызывающим кодом, не данными кандидата или переменными окружения. */
export interface MeasurementEnvironmentOptions {
  readonly registry?: string;
  readonly deadlineMs?: number;
  /** Optional parse reuse only. All Git, file, manifest and catalog checks still run. */
  readonly previousPreflight?: SemanticPreflight;
}
export interface SemanticPreflight {
  readonly acceptedSha: string;
  readonly catalogProof: CatalogProof;
  readonly transition: ValidatedSupportTransition;
  readonly entries: readonly CatalogEntry[];
  readonly before: readonly CatalogEntry[];
  readonly acceptedManifest: string;
  readonly delta: ApprovedDelta;
}

/** Shared file/git-only gate: no dependency resolution, installation or candidate execution. */
export async function semanticPreflight(
  worktree: string, baseSha: string, candidateVersion: string, previous?: SemanticPreflight,
): Promise<SemanticPreflight | { readonly failure: string }> {
  try {
    progress("semantic-preflight", "measurement-bytes");
    const sha = baseCommit(worktree, baseSha);
    const { accepted, changed } = await inspectMeasurement(worktree, sha, ["package.json", SUPPORTED_HOSTS]);
    if (changed.length) return { failure: `measurement-code-changed:${changed[0]}` };
    const pkg = await inspectPackage(worktree, accepted, candidateVersion);
    if ("failure" in pkg) return { failure: pkg.failure };
    progress("semantic-history", "baseline-bytes");
    const transition = await validatedSupportTransition(worktree, sha, candidateVersion, pkg.base, previous?.transition);
    const entries = await readCatalog(worktree);
    const catalog = accepted.get(CATALOG_PATH);
    if (!catalog) return { failure: `catalog-blob-missing:${baseSha}:ru-catalog.json` };
    const before = catalogEntries(parseCatalogJSON(utf8.decode(catalog)));
    if (!entries.length) return { failure: "catalog-unreadable" };
    if (!before.length) return { failure: "baseline-catalog-unreadable" };
    const catalogProof = checkedIdentities(entries, before);
    if ("failure" in catalogProof) return catalogProof;
    // Re-read the mutable input at the original final gate. Only the exact bytes already approved may pass.
    if (!pkg.candidateManifest.equals(await Bun.file(join(worktree, "package.json")).bytes())) return { failure: "manifest-changed-during-preflight" };
    return { acceptedSha: sha, transition, entries, before, catalogProof, acceptedManifest: pkg.acceptedManifest, delta: pkg.delta };
  } catch (error) { return { failure: error instanceof Error ? error.message : String(error) }; }
}

/** Measure accepted code with the independently reconstructed approved graph. */
export async function collectSemanticEvidence(
  worktree: string, baseSha: string, candidateVersion: string,
  _supportedVersions: readonly string[], changedPaths: readonly string[],
  review?: readonly ReviewRow[], environment: MeasurementEnvironmentOptions = {},
): Promise<SemanticEvidence | { readonly failure: string }> {
  const deadlineMs = environment.deadlineMs ?? 120_000;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) return { failure: "measurement-deadline-invalid" };
  const preflight = await semanticPreflight(worktree, baseSha, candidateVersion, environment.previousPreflight);
  if ("failure" in preflight) return preflight;
  const { transition, entries, before, delta, catalogProof } = preflight;
  const manifest = transition.after;
  const versions = manifest.versions.map(row => row.version);
  const prepared = await prepareToolRoot({
    checkout: worktree, baseSha: preflight.acceptedSha, root: join(tmpdir(), `omp-measurement-${randomUUID()}`),
    delta, deadlineMs, registry: environment.registry,
  });
  if ("failure" in prepared) return prepared;
  try {
    for (const version of versions) {
      if (!prepared.hosts.some(host => host.alias === hostAliasOf(version) && host.version === version)) {
        return { failure: `host-identity-missing:${hostAliasOf(version)}` };
      }
    }
    const candidateRow = manifest.versions.find(row => row.version === candidateVersion);
    if (!candidateRow) return { failure: `supported-version-missing:${candidateVersion}` };
    for (const platform of candidateRow.platforms) {
      const exported = await exportHostSnapshot({ root: prepared.root, alias: candidateRow.package, version: candidateRow.version, platform, lock: prepared.lock, deadlineMs });
      if ("failure" in exported) return { failure: `candidate-snapshot-source-mismatch:${candidateRow.version}-${platform}` };
      const expected = transition.afterSnapshots.find(snapshot => snapshot.version === candidateRow.version && snapshot.platform === platform)!;
      let actual: BaselineSnapshot;
      try { actual = snapshotValue(exported.snapshot, candidateRow.version, platform); }
      catch { return { failure: `candidate-snapshot-source-mismatch:${candidateRow.version}-${platform}` }; }
      // Both are schema-checked JSON snapshots. Compare all fields without sorting/serializing every subtree.
      if (!Bun.deepEquals(actual, expected)) return { failure: `candidate-snapshot-source-mismatch:${candidateRow.version}-${platform}` };
    }
    const lock = lockVerdict(prepared.lock, await Bun.file(`${worktree}/bun.lock`).text(), Bun.version);
    if ("failure" in lock) return lock;
    const measured = await collectCoverageAndDrift(prepared.root, versions, deadlineMs);
    if ("failure" in measured) return measured;
    const requirements = changedVariants(entries, before, transition.afterSnapshots, transition.baseSnapshots);
    if ("failure" in requirements) return requirements;
    const snapshots = transition.afterSnapshots;
    let markerPairs: SemanticEvidence["markerPairs"];
    try { markerPairs = markerPairsOf(entries, snapshots); }
    catch (error) { return { failure: error instanceof Error ? error.message : String(error) }; }
    return {
      candidateVersion, supportedVersions: versions,
      coverage: measured.coverage, drift: measured.drift,
      reviewRows: review ?? [], reviewRequired: requirements.variants.length > 0 || review !== undefined, changedPaths,
      changedCatalogVariants: requirements.variants,
      identities: catalogProof.identities, identitiesBefore: catalogProof.identitiesBefore, markerPairs,
      translationIdentities: catalogProof.translationIdentities, translationIdentitiesBefore: catalogProof.translationIdentitiesBefore,
    };
  } finally {
    await dispose(prepared.root);
  }
}

/** Pure semantic delta over the complete active + historical source corpus on both sides. */
export function catalogDelta(
  currentEntries: readonly CatalogEntry[], baseEntries: readonly CatalogEntry[],
  afterSnapshots: readonly BaselineSnapshot[], baseSnapshots: readonly BaselineSnapshot[],
): { readonly variants: SemanticEvidence["changedCatalogVariants"] } | { readonly failure: string } {
  const proof = checkedIdentities(currentEntries, baseEntries);
  if ("failure" in proof) return proof;
  return changedVariants(currentEntries, baseEntries, afterSnapshots, baseSnapshots);
}

type CatalogProof = Pick<SemanticEvidence, "identities" | "identitiesBefore" | "translationIdentities" | "translationIdentitiesBefore">;

function checkedIdentities(currentEntries: readonly CatalogEntry[], baseEntries: readonly CatalogEntry[]): CatalogProof | { failure: string } {
  const identities = identitiesOf(currentEntries);
  const identitiesBefore = identitiesOf(baseEntries);
  const removed = missingIdentity(identities, identitiesBefore);
  if (removed !== undefined) return { failure: `historical-identity-removed:${removed}` };
  const translationIdentities = translationIdentitiesOf(currentEntries);
  const translationIdentitiesBefore = translationIdentitiesOf(baseEntries);
  const changed = missingIdentity(translationIdentities, translationIdentitiesBefore);
  if (changed !== undefined) return { failure: `historical-translation-changed:${changed}` };
  return { identities, identitiesBefore, translationIdentities, translationIdentitiesBefore };
}

/** Only for the sorted lists produced here, not untrusted proof arrays. Keep set semantics for duplicates. */
function missingIdentity(current: readonly string[], before: readonly string[]): string | undefined {
  let index = 0;
  for (const identity of before) {
    while (index < current.length && current[index]! < identity) index++;
    if (current[index] !== identity) return identity;
  }
}
function changedVariants(
  currentEntries: readonly CatalogEntry[], baseEntries: readonly CatalogEntry[],
  afterSnapshots: readonly BaselineSnapshot[], baseSnapshots: readonly BaselineSnapshot[],
): { readonly variants: SemanticEvidence["changedCatalogVariants"] } | { readonly failure: string } {
  // Shared objects came from a byte-verified intersection. Distinct objects with the same version still get scanned.
  const old = new Set(baseSnapshots);
  const active = new Set(afterSnapshots);
  type Observations = { before: Set<string>; after: Set<string> };
  const observations = new Map<string, Map<string, Observations>>();
  function observe(snapshot: BaselineSnapshot, before: boolean, after: boolean) {
    for (const path of Object.keys(snapshot.settings)) {
      let sources = observations.get(path);
      if (!sources) observations.set(path, sources = new Map());
      const hash = snapshot.settings[path]!.sourceHash;
      let seen = sources.get(hash);
      if (!seen) sources.set(hash, seen = { before: new Set<string>(), after: new Set<string>() });
      if (before) seen.before.add(snapshot.platform);
      if (after) seen.after.add(snapshot.platform);
    }
  }
  for (const snapshot of old) observe(snapshot, true, active.has(snapshot));
  for (const snapshot of active) if (!old.has(snapshot)) observe(snapshot, false, true);
  const previous = new Map<string, Set<SourcePlatform>>();
  for (const entry of baseEntries) {
    const key = `${entry.path}\0${entry.sourceHash}\0${entry.translationHash}`;
    let platforms = previous.get(key);
    if (!platforms) previous.set(key, platforms = new Set<SourcePlatform>());
    for (const platform of entry.platforms) platforms.add(platform);
  }
  const variants: {path:string;sourceHash:string;translationHash:string;platforms:readonly string[]}[] = [];
  for (const entry of currentEntries) {
    const key = `${entry.path}\0${entry.sourceHash}`;
    const translated = previous.get(`${key}\0${entry.translationHash}`);
    const observed = observations.get(entry.path)?.get(entry.sourceHash);
    const extended = entry.platforms.some(platform => !translated?.has(platform) || (observed?.after.has(platform) && !observed.before.has(platform)));
    if (translated && !extended) continue;
    const platforms = [...(observed?.after ?? [])].filter(platform => entry.platforms.includes(platform as SourcePlatform)).sort();
    if (!platforms.length) return { failure: `catalog-variant-without-baseline:${entry.path}:${entry.sourceHash}` };
    if (platforms.join(",") !== [...entry.platforms].sort().join(",")) return { failure: `catalog-platform-mismatch:${entry.path}:${entry.sourceHash}` };
    variants.push({ path: entry.path, sourceHash: entry.sourceHash, translationHash: entry.translationHash, platforms });
  }
  return { variants };
}

/** File adapter: registry/active window arguments never narrow the historical source corpus. */
export async function changedCatalogRequirements(
  worktree: string, baseSha: string, _versions: readonly string[],
): Promise<{ readonly variants: SemanticEvidence["changedCatalogVariants"] } | { readonly failure: string }> {
  try {
    const current = await readCatalog(worktree);
    const sha = baseCommit(worktree, baseSha);
    const accepted = readCommittedTree(worktree, sha, [CATALOG_PATH, SUPPORTED_HOSTS]);
    const catalog = accepted.get(CATALOG_PATH);
    if (!catalog) return { failure: `catalog-blob-missing:${baseSha}:ru-catalog.json` };
    const before = catalogEntries(parseCatalogJSON(utf8.decode(catalog)));
    const afterManifest = validateSupportedHostsManifest(await Bun.file(join(worktree, SUPPORTED_HOSTS)).json());
    const support = accepted.get(SUPPORTED_HOSTS);
    if (!support) return { failure: "supported-hosts-baseline-unavailable" };
    const baseManifest = validateSupportedHostsManifest(JSON.parse(utf8.decode(support)));
    const { afterSnapshots, baseSnapshots } = await readWorktreeHistory(worktree, sha, baseManifest, afterManifest);
    return catalogDelta(current, before, afterSnapshots, baseSnapshots);
  } catch (error) { return {failure:error instanceof Error ? error.message : String(error)}; }
}
