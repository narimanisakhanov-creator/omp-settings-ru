import { computeSourceHash } from "../../src/source";
import type { BaselineSnapshot } from "../../src/report";
import { asRecord, parseStrictJSON } from "./json";
import { stableVersion } from "./actions-bundle";
import { SNAPSHOT_PLATFORMS } from "./paths";

/**
 * Проверка снимка метаданных хоста.
 *
 * Снимок — граница данных: и данные кандидата, и коммит базы проходят одну и ту же проверку идентичности и
 * пересчёта `sourceHash`, поэтому «снимок» нельзя выдать за другую версию или платформу и нельзя подменить
 * источник, не изменив хэш. Модуль отдельный, потому что его читают и подготовка кандидата, и генерация
 * пользовательских документов: общий импорт между этими модулями замкнул бы цикл.
 */
const platforms = SNAPSHOT_PLATFORMS;
const SOURCE_FIELDS = ["description", "group", "label", "options", "sourceHash", "tab", "warning"];
const OPTION_FIELDS = ["description", "label", "value"];

type Source = BaselineSnapshot["settings"][string];
type VerifiedSources = Map<string, { serialized: string; source: Source }>;

function exactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function snapshotValue(value: unknown, version?: string, platform?: string): BaselineSnapshot {
  return validateSnapshot(value, version, platform);
}

/** Scope reuse to one history read. Never trust a claimed sourceHash, path, or mutable object identity. */
export function snapshotParser(mode: "strict" | "json") {
  const verified: VerifiedSources = new Map();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return (bytes: Uint8Array, version: string, platform: string): BaselineSnapshot => {
    const text = decoder.decode(bytes);
    const value: unknown = mode === "strict" ? parseStrictJSON(text.trim()) : JSON.parse(text);
    return validateSnapshot(value, version, platform, verified);
  };
}

function validateSnapshot(value: unknown, version?: string, platform?: string, verified?: VerifiedSources): BaselineSnapshot {
  const snapshot = asRecord(value);
  if (!snapshot || !exactFields(snapshot, ["platform", "settings", "version"]) || typeof snapshot.version !== "string" || !stableVersion.test(snapshot.version) || !platforms.includes(snapshot.platform as typeof platforms[number]) || (version && snapshot.version !== version) || (platform && snapshot.platform !== platform)) throw new Error("snapshot-identity-invalid");
  const settings = asRecord(snapshot.settings);
  if (!settings) throw new Error("snapshot-settings-invalid");
  const paths = Object.keys(settings);
  if (!paths.length || paths.length > 10000) throw new Error("snapshot-settings-invalid");
  for (const path of paths) {
    const source = asRecord(settings[path]);
    if (!path || !source || !exactFields(source, SOURCE_FIELDS) || typeof source.tab !== "string" || (source.group !== null && typeof source.group !== "string") || typeof source.label !== "string" || typeof source.description !== "string" || (source.warning !== null && typeof source.warning !== "string") || !(source.options === null || source.options === "runtime" || Array.isArray(source.options))) throw new Error("snapshot-source-invalid");
    if (Array.isArray(source.options)) {
      const values = new Set<string>();
      for (const rawOption of source.options) {
        const option = asRecord(rawOption);
        if (!option || !exactFields(option, OPTION_FIELDS) || typeof option.value !== "string" || typeof option.label !== "string" || (option.description !== null && typeof option.description !== "string") || values.has(option.value)) throw new Error("snapshot-option-invalid");
        values.add(option.value);
      }
    }
    // Only fully typed JSON may use this shortcut: e.g. non-finite numbers also stringify to null.
    if (typeof source.sourceHash !== "string") throw new Error("snapshot-source-hash-mismatch");
    const serialized = verified && JSON.stringify(source);
    const prior = verified?.get(source.sourceHash);
    if (prior && prior.serialized === serialized) {
      settings[path] = prior.source;
      continue;
    }
    const { sourceHash, ...metadata } = source;
    if (sourceHash !== computeSourceHash(metadata as unknown as Source)) throw new Error("snapshot-source-hash-mismatch");
    if (verified) {
      // Only parsed JSON is shared. Freeze every nested value before a caller sees a cacheable result.
      if (Array.isArray(source.options)) {
        for (const option of source.options) Object.freeze(option);
        Object.freeze(source.options);
      }
      Object.freeze(source);
      verified.set(source.sourceHash, { serialized: serialized!, source: source as unknown as Source });
    }
  }
  if (verified) {
    Object.freeze(settings);
    Object.freeze(snapshot);
  }
  return snapshot as unknown as BaselineSnapshot;
}
