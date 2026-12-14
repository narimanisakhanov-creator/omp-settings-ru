import { expect, test } from "bun:test";
import type { HostMetadata } from "../src/host-types";
import type { LocalePack } from "../src/translations/types";
import { computeSourceHash, normalizeSource } from "../src/source";
import { LanguageController } from "../src/language-controller";

function fixture() {
  const ui = { tab: "interaction", label: "Mode", description: "Choose mode" };
  const host: HostMetadata = { version: "18.8.0", platform: "win32", schema: { mode: { type: "boolean", default: false, ui } } };
  const mode: LocalePack["settings"][string] = { variants: [{ sourceHash: computeSourceHash(normalizeSource(ui)), label: "Режим", description: "Выберите режим", platforms: ["win32"], observedIn: [] }] };
  const pack: LocalePack = { locale: "ru", settings: { mode, alternateMode: mode } };
  return { host, ui, controller: new LanguageController(async () => host, pack) };
}

test("child transitions and shutdown cannot undo main-session language", async () => {
  const { ui, controller } = fixture();
  await controller.setLanguage("ru", "main");
  expect(ui.label).toBe("Режим");
  await controller.setLanguage("en", "task");
  await controller.shutdown("task");
  expect(ui.label).toBe("Режим");
  await controller.shutdown("main");
  expect(ui.label).toBe("Mode");
});

test("queued language choices finish in user order, then restore on shutdown", async () => {
  const { ui, controller } = fixture();
  await Promise.all([controller.setLanguage("ru", "main"), controller.setLanguage("en", "main"), controller.setLanguage("ru", "main")]);
  expect(ui.label).toBe("Режим");
  await controller.setLanguage("ru", "main");
  await controller.setLanguage("en", "main");
  expect(ui.label).toBe("Mode");
});

test("no source match warns in English mode and allows retry after the source recovers", async () => {
  const { ui, controller } = fixture();
  ui.description = "New behavior";
  expect(await controller.setLanguage("ru", "main")).toMatch(/перевод/i);
  expect(controller.language).toBe("en");
  expect(controller.restorationPending).toBe(false);
  expect(ui.label).toBe("Mode");

  ui.description = "Choose mode";
  expect(await controller.setLanguage("ru", "main")).toBeUndefined();
  expect(controller.language).toBe("ru");
  expect(ui.label).toBe("Режим");
  expect(await controller.shutdown("main")).toBeUndefined();
  expect(ui.label).toBe("Mode");
});

test("Russian mode translates only matching sources and leaves changed ones in English", async () => {
  const { host, ui, controller } = fixture();
  const changed = { ...ui, description: "New behavior" };
  host.schema.alternateMode = { type: "boolean", default: false, ui: changed };
  expect(await controller.setLanguage("ru", "main")).toBeUndefined();
  expect(controller.language).toBe("ru");
  expect(ui.label).toBe("Режим");
  expect(changed.label).toBe("Mode");
  expect(changed.description).toBe("New behavior");
  expect(await controller.setLanguage("en", "main")).toBeUndefined();
  expect(ui.label).toBe("Mode");
  expect(changed.description).toBe("New behavior");
});

test("incompatible hosts warn in Russian without exposing source exception details", async () => {
  const host: HostMetadata = { version: "99.0.0", platform: "unsupported", schema: {} };
  const pack: LocalePack = { locale: "ru", settings: {} };
  const controller = new LanguageController(async () => host, pack);
  expect(await controller.setLanguage("ru", "main")).toMatch(/[а-я]/i);
  expect(controller.language).toBe("en");
  const unavailable = new LanguageController(async () => { throw new Error("private-machine-path"); }, pack);
  expect(await unavailable.setLanguage("ru", "main")).not.toContain("private-machine-path");
});

test("unfinished rollback remains pending until English or shutdown restores it", async () => {
  for (const viaShutdown of [false, true]) {
    const ui = { tab: "interaction", label: "Mode", description: "Choose mode" };
    let rejecting = true;
    const proxy = new Proxy(ui, { defineProperty(target, key, descriptor) {
      if (rejecting && (key === "description" || key === "label" && descriptor.value === "Mode")) return false;
      return Reflect.defineProperty(target, key, descriptor);
    } });
    const host: HostMetadata = { version: "18.8.0", platform: "win32", schema: { mode: { type: "boolean", default: false, ui: proxy } } };
    const pack: LocalePack = { locale: "ru", settings: { mode: { variants: [{ sourceHash: computeSourceHash(normalizeSource(ui)), label: "Режим", description: "Выберите режим", platforms: ["win32"], observedIn: [] }] } } };
    const controller = new LanguageController(async () => host, pack);
    expect(await controller.setLanguage("ru", "main")).toBeDefined();
    expect(ui.label).toBe("Режим");
    expect(controller.restorationPending).toBe(true);
    expect(await controller.setLanguage("en", "main")).toBeDefined();
    rejecting = false;
    expect(await (viaShutdown ? controller.shutdown("main") : controller.setLanguage("en", "main"))).toBeUndefined();
    expect(ui.label).toBe("Mode");
    expect(ui.description).toBe("Choose mode");
    expect(controller.restorationPending).toBe(false);
  }
});
