import { describe, expect, test } from "bun:test";
import type { BaselineSnapshot } from "../src/report";
import type { LocalePack } from "../src/translations/types";
import { computeSourceHash } from "../src/source";
import { descriptionTemplates } from "../src/source-templates";
import { translateCandidate } from "../scripts/maintenance/translate";
import { ModelRequestError, type ModelJSONResponse, type ModelMessage } from "../scripts/maintenance/model";

const source = { tab: "general", group: null, label: "Mode", description: "Choose {value}", warning: "Use {value} carefully", options: [{ value: "on", label: "On", description: "Enable {value}" }, { value: "off", label: "Off", description: null }] };
const hash = computeSourceHash(source);
const snapshot: BaselineSnapshot = { version: "18.9.0", platform: "linux", settings: { "test.mode": { ...source, sourceHash: hash } } };
const empty: LocalePack = { locale: "ru", settings: {} };
const valid = { label: "Режим", description: "Выберите {value}", warning: "Используйте {value} осторожно", options: { on: { label: "Вкл", description: "Включить {value}" }, off: { label: "Выкл" } } };
function response(value: unknown, bytes = JSON.stringify(value)): ModelJSONResponse { return { value, bytes, sha256: "a".repeat(64) }; }

describe("candidate translation", () => {
  test("translates one source identity and assigns trusted provenance without a reviewer", async () => {
    const calls: ModelMessage[][] = [];
    const request = async (messages: readonly ModelMessage[]) => {
      calls.push([...messages]);
      return response(valid);
    };
    const result = await translateCandidate({ candidateVersion: "18.9.0", snapshots: [snapshot], catalog: empty, request });
    const variant = result.catalog.settings["test.mode"]!.variants[0]!;
    expect(variant).toMatchObject({ sourceHash: hash, label: "Режим", description: "Выберите {value}", platforms: ["linux"], observedIn: ["18.9.0"] });
    expect(calls).toHaveLength(1);
    const glossary = await Bun.file(new URL("../docs/glossary.md", import.meta.url)).text();
    expect(JSON.parse(calls[0]![1]!.content).glossary).toBe(glossary);
  });

  test("uses the reviewed 19.8.0 display text on every platform without manufacturing model requests", async () => {
    const tunnel = { tab: "providers", group: "Protocol", label: "Stencil Delta Tunnel", description: "Send omp pass requests over one WebSocket per session, uploading only what changed since the previous request; falls back to HTTP when the server refuses it", warning: null, options: null };
    const spotlight = { tab: "tools", group: "Developer", label: "Spotlight Model", description: "Ranker used by Spotlight. For a custom endpoint, set its model ID in spotlight.model.", warning: null, options: [{ value: "whiskers-latest", label: "whiskers-latest", description: null }, { value: "whiskers-1.0.0", label: "whiskers-1.0.0", description: null }] };
    const settings = {
      "providers.stencilDeltaTunnel": { ...tunnel, sourceHash: computeSourceHash(tunnel) },
      "spotlight.model": { ...spotlight, sourceHash: computeSourceHash(spotlight) },
    };
    const platforms = ["darwin", "linux", "win32"];
    const snapshots = platforms.map(platform => ({ version: "19.8.0", platform, settings }));
    const { catalog } = await translateCandidate({ candidateVersion: "19.8.0", snapshots, catalog: empty,
      request: async () => { throw new Error("unexpected-model-request"); },
      onAccepted: async () => { throw new Error("unexpected-model-audit"); },
    });
    expect(catalog.settings["providers.stencilDeltaTunnel"]!.variants[0]!.description).toMatch(/omp pass.*WebSocket.*HTTP/);
    expect(catalog.settings["spotlight.model"]!.variants).toMatchObject([{ label: "Модель Spotlight", platforms, observedIn: ["19.8.0"], options: { "whiskers-latest": { label: "whiskers-latest" }, "whiskers-1.0.0": { label: "whiskers-1.0.0" } } }]);

    const changed = { ...tunnel, description: "Use HTTP" };
    const other = { ...snapshots[0]!, settings: { "providers.stencilDeltaTunnel": { ...changed, sourceHash: computeSourceHash(changed) }, "providers.other": settings["providers.stencilDeltaTunnel"] } };
    const accepted: string[] = [];
    const result = await translateCandidate({ candidateVersion: "19.8.0", snapshots: [other], catalog,
      request: async () => response({ label: "Другой режим", description: "Использовать HTTP" }),
      onAccepted: async messages => { accepted.push(JSON.parse(messages[1]!.content).path); },
    });
    expect(accepted.sort()).toEqual(["providers.other", "providers.stencilDeltaTunnel"]);
    expect(result.catalog.settings["providers.stencilDeltaTunnel"]!.variants[1]!.description).toBe("Использовать HTTP");
  });

  test("an unmatched rewording is translated without descriptionSource", async () => {
    const reworded = { tab: "appearance", group: "Display", label: "Mouse Click-to-Focus", description: "Capture mouse clicks in the main session so cards focus on click", warning: null, options: null };
    const rewordedHash = computeSourceHash(reworded);
    const request = async (_messages: readonly ModelMessage[]) => response({ label: "Фокус по клику", description: "Перехватывать клики мыши в основной сессии, чтобы карточки получали фокус" });
    const result = await translateCandidate({ candidateVersion: "18.14.0", snapshots: [{ version: "18.14.0", platform: "linux", settings: { "tui.mouse": { ...reworded, sourceHash: rewordedHash } } }], catalog: empty, request });
    const variant = result.catalog.settings["tui.mouse"]!.variants[0]!;
    expect(variant.sourceHash).toBe(rewordedHash);
    expect(Object.hasOwn(variant, "descriptionSource")).toBe(false);
  });

  test("stamps the accepted edition that the live text matches", async () => {
    const editions = descriptionTemplates["tui.mouse"]!;
    const newest = editions[editions.length - 1]!;
    const templated = { tab: "appearance", group: "Display", label: "Mouse Click-to-Focus", description: newest, warning: null, options: null };
    const request = async (_messages: readonly ModelMessage[]) => response({ label: "Фокус по клику", description: "Перехватывать клики мыши в основной сессии, чтобы карточки субагентов и строки HUD получали фокус. Выделение текста становится {shift}+перетаскивание, а прокрутка колесом — {shift}+колесо, пока включено" });
    const result = await translateCandidate({ candidateVersion: "18.14.0", snapshots: [{ version: "18.14.0", platform: "linux", settings: { "tui.mouse": { ...templated, sourceHash: computeSourceHash(templated) } } }], catalog: empty, request });
    expect(result.catalog.settings["tui.mouse"]!.variants[0]!.descriptionSource).toBe(newest);
  });

  test("repairs option keys then markers per identity and audits only accepted translations", async () => {
    const settings = { ...snapshot.settings, second: snapshot.settings["test.mode"]! };
    const calls: (readonly ModelMessage[])[] = [];
    const accepted: (readonly ModelMessage[])[] = [];
    const request = async (messages: readonly ModelMessage[]) => {
      calls.push(messages);
      if (calls.length % 3 === 1) return response({ ...valid, options: { on: valid.options.on, privateKey: valid.options.off } });
      if (calls.length % 3 === 2) return response({ ...valid, options: { ...valid.options, on: { label: "Вкл", description: "privateDraft {other}" } } });
      return response(valid);
    };
    const result = await translateCandidate({ candidateVersion: snapshot.version, snapshots: [{ ...snapshot, settings }], catalog: empty, request,
      onAccepted: async (messages, reply) => { expect(reply.value).toEqual(valid); accepted.push(messages); } });
    expect(calls).toHaveLength(6);
    expect(accepted).toEqual([calls[2]!, calls[5]!]);
    const prompts = JSON.stringify(calls);
    expect(prompts).not.toContain("privateKey");
    expect(prompts).not.toContain("privateDraft");
    expect(prompts).not.toContain("{other}");
    for (const index of [0, 3]) {
      const first = JSON.parse(calls[index]![1]!.content);
      expect(first.correction).toBeUndefined();
      expect(JSON.parse(calls[index + 1]![1]!.content).correction).toEqual({ code: "translation-response-option-keys", path: `${first.path}:options`, expected: ["on", "off"] });
      expect(JSON.parse(calls[index + 2]![1]!.content).correction).toEqual({ code: "translation-marker-mismatch", path: `${first.path}:options.on.description`, expected: ["{value}"] });
      expect(result.catalog.settings[first.path]!.variants[0]).toMatchObject(valid);
    }
  });
  test("stops after three invalid drafts without disclosing untrusted fields or accepting a draft", async () => {
    const calls: (readonly ModelMessage[])[] = [];
    let accepted = 0;
    const request = async (messages: readonly ModelMessage[]) => {
      calls.push(messages);
      return response({ ...valid, privateKey: "privateDraft" });
    };
    await expect(translateCandidate({ candidateVersion: snapshot.version, snapshots: [snapshot], catalog: empty, request,
      onAccepted: async () => { accepted++; } })).rejects.toThrow(/^translation-response-fields:test\.mode$/);
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls)).not.toContain("privateKey");
    expect(JSON.stringify(calls)).not.toContain("privateDraft");
    expect(JSON.parse(calls[2]![1]!.content).correction).toEqual({ code: "translation-response-fields", path: "test.mode", expected: ["label", "description", "warning", "options"] });
    expect(accepted).toBe(0);
  });
  test("shares the three attempts across invalid content JSON and validation failures", async () => {
    const calls: (readonly ModelMessage[])[] = [];
    const error = new ModelRequestError("model-content-invalid-json");
    const request = async (messages: readonly ModelMessage[]) => {
      calls.push(messages);
      if (calls.length === 2) return response({ ...valid, warning: null });
      throw error;
    };
    await expect(translateCandidate({ candidateVersion: snapshot.version, snapshots: [snapshot], catalog: empty, request })).rejects.toBe(error);
    expect(calls).toHaveLength(3);
    expect(JSON.parse(calls[1]![1]!.content).correction).toEqual({ code: error.code, path: "test.mode", expected: "One strict JSON object with unique keys, without Markdown or surrounding text." });
    expect(JSON.parse(calls[2]![1]!.content).correction).toEqual({ code: "translation-response-warning", path: "test.mode:warning", expected: "string" });
  });
  test("does not retry provider, transport, envelope or untyped errors", async () => {
    for (const error of [new ModelRequestError("model-response-not-content"), new ModelRequestError("model-http", { status: 503 }), new ModelRequestError("model-request-failed"), new ModelRequestError("model-response-invalid-json"), new Error("model-content-invalid-json")]) {
      let calls = 0;
      const request = async () => { calls++; throw error; };
      await expect(translateCandidate({ candidateVersion: snapshot.version, snapshots: [snapshot], catalog: empty, request })).rejects.toBe(error);
      expect(calls).toBe(1);
    }
  });
  test("does not retry even a content error during acceptance", async () => {
    let calls = 0;
    const error = new ModelRequestError("model-content-invalid-json");
    const request = async () => { calls++; return response(valid); };
    await expect(translateCandidate({ candidateVersion: snapshot.version, snapshots: [snapshot], catalog: empty, request,
      onAccepted: async () => { throw error; } })).rejects.toBe(error);
    expect(calls).toBe(1);
  });
  test("translates slash-separated prose regardless of case while preserving explicit paths", async () => {
    const slashSource = { tab: "providers", group: null, label: "Voice", description: "American/British, female/male; HTTP/HTTPS, /tmp/Cache, ./Cache/Store, ../Cache/Store, Cache/file.json, `Cache/Store`", warning: null, options: null };
    const slashSnapshot: BaselineSnapshot = { version: "18.21.0", platform: "linux", settings: { voice: { ...slashSource, sourceHash: computeSourceHash(slashSource) } } };
    const translated = "Американский/британский английский, женский/мужской; HTTP/HTTPS, /tmp/Cache, ./Cache/Store, ../Cache/Store, Cache/file.json, `Cache/Store`";
    const translate = (description: string) => translateCandidate({ candidateVersion: "18.21.0", snapshots: [slashSnapshot], catalog: empty, request: async () => response({ label: "Голос", description }) });
    expect((await translate(translated)).catalog.settings.voice!.variants[0]!.description).toBe(translated);
    for (const path of ["HTTP/HTTPS", "/tmp/Cache", "./Cache/Store", "../Cache/Store", "Cache/file.json", "`Cache/Store`"]) {
      await expect(translate(translated.replace(path, "удалено"))).rejects.toThrow("translation-technical-literal-mismatch:voice:description");
    }
  });
  test("translates prose around code fences while preserving inline literals", async () => {
    const codeFrame = { tab: "appearance", group: null, label: "Code frame", description: "Show a frame around code blocks between ``` markers instead of hiding the ``` markers. Keep `src/file.ts` and `30s` unchanged.", warning: null, options: null };
    const codeSnapshot: BaselineSnapshot = { version: "18.21.0", platform: "linux", settings: { "tui.codeFrame": { ...codeFrame, sourceHash: computeSourceHash(codeFrame) } } };
    const translated = "Показывать рамку вокруг блоков кода между маркерами ``` вместо скрытия маркеров ```. Сохранять `src/file.ts` и `30s` без изменений.";
    const result = await translateCandidate({ candidateVersion: "18.21.0", snapshots: [codeSnapshot], catalog: empty, request: async () => response({ label: "Рамка кода", description: translated }) });
    expect(result.catalog.settings["tui.codeFrame"]!.variants[0]!.description).toBe(translated);
  });

  test("rejects missing or changed fence delimiters and changed inline code", async () => {
    const codeFrame = { tab: "appearance", group: null, label: "Code frame", description: "Show a frame around code blocks between ``` markers instead of hiding the ``` markers. Keep `src/file.ts` and `30s` unchanged.", warning: null, options: null };
    const codeSnapshot: BaselineSnapshot = { version: "18.21.0", platform: "linux", settings: { "tui.codeFrame": { ...codeFrame, sourceHash: computeSourceHash(codeFrame) } } };
    const translated = "Показывать рамку вокруг блоков кода между маркерами ``` вместо скрытия маркеров ```. Сохранять `src/file.ts` и `30s` без изменений.";
    for (const description of [translated.replace("```", ""), translated.replace("```", "``"), translated.replace("`src/file.ts`", "`src/other.ts`"), translated.replace("`30s`", "`31s`")]) {
      await expect(translateCandidate({ candidateVersion: "18.21.0", snapshots: [codeSnapshot], catalog: empty, request: async () => response({ label: "Рамка кода", description }) })).rejects.toThrow("translation-technical-literal-mismatch:tui.codeFrame:description");
    }
  });
  test("preserves code inside double-backtick spans", async () => {
    const code = { tab: "appearance", group: null, label: "Code", description: "Show ``literal code`` in the frame.", warning: null, options: null };
    const codeSnapshot: BaselineSnapshot = { version: "18.21.0", platform: "linux", settings: { code: { ...code, sourceHash: computeSourceHash(code) } } };
    const translate = (description: string) => translateCandidate({ candidateVersion: "18.21.0", snapshots: [codeSnapshot], catalog: empty, request: async () => response({ label: "Код", description }) });
    const translated = "Показывать ``literal code`` в рамке.";
    expect((await translate(translated)).catalog.settings.code!.variants[0]!.description).toBe(translated);
    await expect(translate("Показывать ``изменённый код`` в рамке.")).rejects.toThrow("translation-technical-literal-mismatch:code:description");
  });
  test("preserves complete double-backtick code containing single backticks", async () => {
    const code = { tab: "appearance", group: null, label: "Code", description: "Show ``foo `bar` baz`` in the frame.", warning: null, options: null };
    const codeSnapshot: BaselineSnapshot = { version: "18.21.0", platform: "linux", settings: { code: { ...code, sourceHash: computeSourceHash(code) } } };
    const translate = (description: string) => translateCandidate({ candidateVersion: "18.21.0", snapshots: [codeSnapshot], catalog: empty, request: async () => response({ label: "Код", description }) });
    const translated = "Показывать ``foo `bar` baz`` в рамке.";
    expect((await translate(translated)).catalog.settings.code!.variants[0]!.description).toBe(translated);
    await expect(translate("Показывать ``changed `bar` baz`` в рамке.")).rejects.toThrow("translation-technical-literal-mismatch:code:description");
    await expect(translate("Показывать ``foo `bar` changed`` в рамке.")).rejects.toThrow("translation-technical-literal-mismatch:code:description");
  });

  test("does not pair double delimiters across a triple fence", async () => {
    const code = { tab: "appearance", group: null, label: "Code", description: "Use `` before the ``` fence and `` afterwards.", warning: null, options: null };
    const codeSnapshot: BaselineSnapshot = { version: "18.21.0", platform: "linux", settings: { code: { ...code, sourceHash: computeSourceHash(code) } } };
    const translated = "Использовать `` перед ограждением ``` и `` после него.";
    const result = await translateCandidate({ candidateVersion: "18.21.0", snapshots: [codeSnapshot], catalog: empty, request: async () => response({ label: "Код", description: translated }) });
    expect(result.catalog.settings.code!.variants[0]!.description).toBe(translated);
  });
  test("reuses existing translation and extends platforms without any model calls", async () => {
    const existing: LocalePack = { locale: "ru", settings: { "test.mode": { variants: [{ sourceHash: hash, label: "Режим", description: "Выберите {value}", warning: "Используйте {value} осторожно", options: { on: { label: "Вкл", description: "Включить {value}" }, off: { label: "Выкл" } }, platforms: ["win32"], observedIn: ["18.8.7"] }] } } };
    const calls: ModelMessage[][] = [];
    const request = async (messages: readonly ModelMessage[]) => { calls.push([...messages]); throw new Error("unexpected-model-request"); };
    const result = await translateCandidate({ candidateVersion: "18.9.0", snapshots: [{ ...snapshot, platform: "win32" }, snapshot], catalog: existing, request });
    expect(calls).toHaveLength(0);
    expect(result.catalog.settings["test.mode"]!.variants[0]!.platforms).toEqual(["linux", "win32"]);
    expect(result.catalog.settings["test.mode"]!.variants[0]!.observedIn).toEqual(["18.8.7", "18.9.0"]);
  });
  test("retains historical platform coverage and merges split same-source variants without model calls", async () => {
    const translated = { sourceHash: hash, label: "Режим", description: "Выберите {value}" };
    const catalog: LocalePack = { locale: "ru", settings: { "test.mode": { variants: [
      { ...translated, platforms: ["win32"], observedIn: ["18.8.0"] },
      { ...translated, platforms: ["linux"], observedIn: ["18.8.7"] },
    ] } } };
    const request = async (_messages: readonly ModelMessage[]) => { throw new Error("unexpected-model-request"); };
    const result = await translateCandidate({ candidateVersion: "18.9.0", snapshots: [snapshot], catalog, request });
    expect(result.catalog.settings["test.mode"]!.variants).toEqual([{ ...translated, platforms: ["linux", "win32"], observedIn: ["18.8.0", "18.8.7", "18.9.0"] }]);
  });

  test("passes prior same-path translation only to translator and preserves old identity", async () => {
    const prior = { sourceHash: "c".repeat(64), label: "Старый режим", description: "Старое описание", platforms: ["linux" as const], observedIn: ["18.8.7"] };
    const catalog: LocalePack = { locale: "ru", settings: { "test.mode": { variants: [prior] } } };
    const payloads: Record<string, unknown>[] = [];
    const request = async (messages: readonly ModelMessage[]) => {
      payloads.push(JSON.parse(messages[1]!.content));
      return response({ label: "Режим", description: "Выберите {value}", warning: "Используйте {value} осторожно", options: { off: { label: "Выкл" }, on: { description: "Включить {value}", label: "Вкл" } } });
    };
    const result = await translateCandidate({ candidateVersion: "18.9.0", snapshots: [snapshot], catalog, request });
    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.previous).toEqual({ label: prior.label, description: prior.description });
    expect(result.catalog.settings["test.mode"]!.variants[0]).toEqual(prior);
    expect(Object.keys(result.catalog.settings["test.mode"]!.variants[1]!.options!)).toEqual(["on", "off"]);
  });
});
