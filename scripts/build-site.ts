import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BaselineSnapshot } from "../src/report";
import { ru } from "../src/translations/ru";
import { readSupportedHosts, snapshotPath } from "./maintenance/paths";
import { compareVersions } from "./maintenance/policy";

// Read the active window only. Dynamic keybinding templates need a live host.
const versions = readSupportedHosts().versions.map(host => host.version).sort(compareVersions);
const version = versions.at(-1)!;
const platform = "win32";
const snapshot: BaselineSnapshot = JSON.parse(readFileSync(snapshotPath(version, platform), "utf8"));
if (snapshot.platform !== platform || snapshot.version !== version) throw new Error("site-snapshot-mismatch");
const items = [];
for (const [path, source] of Object.entries(snapshot.settings)) {
  const match = ru.settings[path]?.variants.find(v => v.sourceHash === source.sourceHash && v.platforms.includes(platform));
  if (!match) throw new Error(`site-missing-translation:${path}`);
  if (match.descriptionSource || !match.label || !match.description || !source.description) continue;
  items.push({ path, en: { label: source.label, description: source.description },
    ru: { label: match.label, description: match.description } });
}
if (!items.length) throw new Error("site-no-examples");
const out = "dist/site";
const assets = join(out, "assets");
mkdirSync(assets, { recursive: true });
cpSync("site", out, { recursive: true });
for (const name of ["logo.svg", "favicon.svg"]) copyFileSync(join("assets", name), join(assets, name));
for (const name of ["settings-en.png", "settings-ru.png", "settings-ru-search.png"]) {
  copyFileSync(join("docs/screenshots", name), join(assets, name));
}
for (const name of ["social-en.png", "social-ru.png", "demo.mp4", "demo-en.mp4"]) {
  copyFileSync(join(process.argv[2] ?? "recordings/showcase", name), join(assets, name));
}
writeFileSync(join(out, "catalog.js"), `window.OMP_CATALOG=${JSON.stringify({ version, versions, items })};\n`);
console.log(`OMP ${version}: ${items.length} static examples`);
