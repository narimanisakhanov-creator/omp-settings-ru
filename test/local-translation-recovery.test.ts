import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { computeSourceHash } from "../src/source";
import { withOwnedTemp } from "../scripts/owned-temp";

const oldBase = "58324762c2aeedc93b0b6a4cbd12406eedf53c31", base = "e".repeat(40), version = "19.9.0";
const source = {tab: "General", group: null, label: "Mode", description: "Delay 5", options: null, warning: null};
const sourceHash = computeSourceHash(source);
const fields = {label: "Режим", description: "Задержка 5"};
const paths = ["one", "two", "three", "four", "five", "six"];
const settings = Object.fromEntries(paths.map(path => [path, {...source, sourceHash}]));

// Each invocation has fresh module state (in particular a fresh signing key import).
// Exercise the real model adapter and cache, with a transport that cannot reach the network.
const child = `
import { appendFileSync, realpathSync } from "node:fs";
import { openTranslations } from ${JSON.stringify(new URL("../scripts/maintenance/local-translations.ts", import.meta.url).href)};
import { translateCandidate } from ${JSON.stringify(new URL("../scripts/maintenance/translate.ts", import.meta.url).href)};
import { requestModelJSON } from ${JSON.stringify(new URL("../scripts/maintenance/model.ts", import.meta.url).href)};
const mode = process.env.MODE;
const root = realpathSync(process.cwd());
const version = "${version}";
const config = mode === "migrate" ? {} : { MAINTENANCE_API_KEY: "test-only", MAINTENANCE_MODEL: "fixture", MAINTENANCE_BASE_URL: "https://invalid.test" };
const all = ${JSON.stringify(settings)};
const selected = mode === "empty" ? {} : mode === "reject" ? {one: all.one} :
  mode === "approve" || mode === "carry" ? {one: all.one, two: all.two} : all;
const catalog = mode === "new-platform" ? {two: {variants: [{sourceHash: all.two.sourceHash,
  label: "Режим", description: "Задержка 9", platforms: ["linux"], observedIn: ["19.8.0"]}]}} : {};
let requests = 0;
globalThis.fetch = async () => {
  appendFileSync("attempts", "request\\n");
  if (mode === "kill") process.exit(17);
  requests++;
  if (mode === "reject" && requests > 1) return new Response(null, {status: 402});
  if (mode === "reject" || mode === "approve") {
    const body = mode === "approve" && requests === 1 ? ${JSON.stringify(fields)} : {wrong: "draft"};
    return Response.json({choices: [{message: {content: JSON.stringify(body)}}]});
  }
  return new Response(null, { status: Number(mode) || 400 });
};
let cache;
try {
  cache = openTranslations(root, process.env.BASE, version, mode !== "carry", {
    from: process.env.FROM || (mode === "migrate" ? "${oldBase}" : undefined), ledger: process.env.LEDGER || undefined,
    proveIntermediate: origin => { if (origin !== process.env.INTERMEDIATE) throw Error("base-not-proven"); },
  });
  const result = await translateCandidate({
    candidateVersion: version, snapshots: [{version, platform: "win32", settings: selected}],
    catalog: {locale: "ru", settings: catalog}, progress: cache.progress,
    request: (messages, reservation) => requestModelJSON(messages, {config, reservation, beforeAttempt: async () => {}}),
  });
  console.log(JSON.stringify({ledger: cache.ledger, settings: result.catalog.settings}));
} catch (error) {
  console.log(JSON.stringify({reason: error.message}));
} finally { cache?.close(); }
`;

function invoke(root: string, mode: string, options: {base?: string; key?: string; ledger?: string; from?: string; intermediate?: string} = {}) {
  const proc = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", child], {
    cwd: root, timeout: 5_000, stdout: "pipe", stderr: "pipe", stdin: "ignore",
    env: {PATH: "", SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, LOCALAPPDATA: root,
      OMP_LOCAL_CACHE_SECRET: options.key ?? "a".repeat(64), BASE: options.base ?? base, MODE: mode, LEDGER: options.ledger ?? "",
      FROM: options.from ?? "", INTERMEDIATE: options.intermediate ?? ""},
  });
  expect(proc.exitCode, proc.stderr.toString()).toBe(mode === "kill" ? 17 : 0);
  if (mode !== "kill") return JSON.parse(proc.stdout.toString());
}

async function legacy(root: string, invalid = false, invalidPath = "one") {
  const file = join(await realpath(root), "local-translations.sqlite");
  const db = new Database(file, {create: true});
  try {
    db.run(`CREATE TABLE translations (base TEXT NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL, source TEXT NOT NULL,
      failures INTEGER NOT NULL, accepted TEXT, digest TEXT NOT NULL, PRIMARY KEY (base,version,path,source)) STRICT`);
    for (const path of paths) {
      const body = JSON.stringify(invalid && path === invalidPath ? {...fields, description: "Задержка 9"} : fields);
      const row = [oldBase, version, path, sourceHash, 1, body];
      const digest = createHash("sha256").update(JSON.stringify(row)).digest("hex");
      db.run("INSERT INTO translations VALUES(?,?,?,?,?,?,?)", [...row, digest]);
    }
  } finally { db.close(); }
  return file;
}

test("six legacy 58324762 translations for 19.9.0 survive a technical commit without model credentials", () => withOwnedTemp("paid-", async root => {
  const file = await legacy(root);
  const result = invoke(root, "migrate");
  expect(result.settings).toEqual(Object.fromEntries(paths.map(path => [path, {variants: [{...fields, sourceHash, platforms: ["win32"], observedIn: [version]}]}])));
  expect(result.ledger).toMatch(/^[a-f0-9]{64}$/);
  const db = new Database(file, {readonly: true});
  try {
    expect(db.query("SELECT base, failures, COUNT(*) AS n, SUM(digest LIKE 'v2:%') AS signed FROM translations GROUP BY base, failures ORDER BY base").all())
      .toEqual([{base: oldBase, failures: 1, n: 6, signed: 0}, {base, failures: 1, n: 6, signed: 6}]);
  } finally { db.close(); }
  expect(invoke(root, "resume", {ledger: result.ledger})).toEqual(result);
  expect(await Bun.file(join(root, "attempts")).exists()).toBe(false);
}), 15_000);

test("A rejection, B approval and a second exhausted path survive migration to C without another payment", () => withOwnedTemp("paid-", async root => {
  const {ledger} = invoke(root, "empty", {base: oldBase});
  expect(ledger).toMatch(/^[a-f0-9]{64}$/);
  expect(invoke(root, "reject", {base: oldBase, ledger})).toEqual({reason: "model-http-402"});
  expect(invoke(root, "approve", {from: oldBase, ledger})).toEqual({reason: "translation-attempts-exhausted"});
  const next = {base: "d".repeat(40), from: oldBase, ledger};
  expect(invoke(root, "carry", next)).toEqual({reason: "base-not-proven"});
  expect(invoke(root, "carry", {...next, intermediate: base})).toEqual({reason: "translation-attempts-exhausted"});
  const db = new Database(join(root, "local-translations.sqlite"), {readonly: true});
  try {
    expect(db.query("SELECT failures, accepted FROM translations WHERE base=? AND path='one'").get(next.base))
      .toEqual({failures: 1, accepted: JSON.stringify(fields)});
  } finally { db.close(); }
  expect(await readFile(join(root, "attempts"), "utf8")).toBe("request\n".repeat(6));
}), 20_000);

test("a signed empty inventory can migrate, but a missing journal or an empty legacy source cannot", () => withOwnedTemp("paid-", async root => {
  const file = await legacy(root);
  const db = new Database(file);
  try { db.run("DELETE FROM translations"); } finally { db.close(); }
  expect(invoke(root, "empty", {from: oldBase})).toEqual({reason: "translation-cache-invalid"});
  const {ledger} = invoke(root, "empty", {base: oldBase});
  expect(ledger).toMatch(/^[a-f0-9]{64}$/);
  expect(invoke(root, "empty", {from: oldBase, ledger})).toEqual({ledger, settings: {}});
  const changed = new Database(file);
  try { changed.run("DELETE FROM ledger"); } finally { changed.close(); }
  expect(invoke(root, "empty", {from: oldBase, ledger})).toEqual({reason: "translation-cache-invalid"});
  expect(await Bun.file(join(root, "attempts")).exists()).toBe(false);
}), 15_000);

test("legacy text with a valid old digest but changed literals is refused before copying or dispatch", () => withOwnedTemp("paid-", async root => {
  const file = await legacy(root, true);
  expect(invoke(root, "migrate").reason).toContain("translation-technical-literal-mismatch");
  const db = new Database(file, {readonly: true});
  try { expect(db.query("SELECT DISTINCT base FROM translations").all()).toEqual([{base: oldBase}]); }
  finally { db.close(); }
  expect(await Bun.file(join(root, "attempts")).exists()).toBe(false);
}), 15_000);

test("an invalid final paid key stops the earlier cache miss before any dispatch or copy", () => withOwnedTemp("paid-", async root => {
  const file = await legacy(root, true, "two");
  const db = new Database(file);
  try { db.run("DELETE FROM translations WHERE path='five'"); } finally { db.close(); }
  expect(invoke(root, "resume", {from: oldBase}).reason).toContain("translation-technical-literal-mismatch");
  expect(await Bun.file(join(root, "attempts")).exists()).toBe(false);
  const inspect = new Database(file, {readonly: true});
  try { expect(inspect.query("SELECT base, COUNT(*) AS n FROM translations GROUP BY base").all()).toEqual([{base: oldBase, n: 5}]); }
  finally { inspect.close(); }
}), 15_000);

test("a late catalog defect on a new platform prevents earlier paid requests and migration copies", () => withOwnedTemp("paid-", async root => {
  const file = await legacy(root);
  const db = new Database(file);
  try { db.run("DELETE FROM translations WHERE path='five'"); } finally { db.close(); }
  expect(invoke(root, "new-platform", {from: oldBase}).reason).toContain("translation-technical-literal-mismatch");
  expect(await Bun.file(join(root, "attempts")).exists()).toBe(false);
  const inspect = new Database(file, {readonly: true});
  try { expect(inspect.query("SELECT base, COUNT(*) AS n FROM translations GROUP BY base").all()).toEqual([{base: oldBase, n: 5}]); }
  finally { inspect.close(); }
}), 15_000);

test("a write failure on the last migration rolls back all copies and leaves a reusable signed inventory", () => withOwnedTemp("paid-", async root => {
  const file = await legacy(root);
  const db = new Database(file);
  try {
    db.run(`CREATE TRIGGER stop_copy BEFORE INSERT ON translations WHEN NEW.path='two'
      BEGIN SELECT RAISE(ABORT, 'fixture-write-failed'); END`);
  } finally { db.close(); }
  expect(invoke(root, "migrate").reason).toContain("fixture-write-failed");
  const inspect = new Database(file);
  try {
    expect(inspect.query("SELECT base, COUNT(*) AS n FROM translations GROUP BY base").all()).toEqual([{base: oldBase, n: 6}]);
    inspect.run("DROP TRIGGER stop_copy");
  } finally { inspect.close(); }
  expect(invoke(root, "migrate").settings.two.variants[0]).toMatchObject(fields);
  expect(await Bun.file(join(root, "attempts")).exists()).toBe(false);
}), 15_000);

for (const mode of ["kill", "408", "503"]) test(`model ${mode} leaves a durable reservation even across manual retry and rebase`, () => withOwnedTemp("paid-", async root => {
  const reply = invoke(root, mode, {base: oldBase});
  if (mode !== "kill") expect(reply).toEqual({reason: "model-result-unconfirmed"});
  expect(invoke(root, "resume", {base: oldBase})).toEqual({reason: "model-result-unconfirmed"});
  expect(invoke(root, "resume")).toEqual({reason: "model-result-unconfirmed"});
  expect(await readFile(join(root, "attempts"), "utf8")).toBe("request\n");
}), 20_000);

for (const tamper of ["identity", "ledger", "key", "missing-key"]) test(`a changed ${tamper} cannot silently turn a paid row into a cache miss`, () => withOwnedTemp("paid-", async root => {
  const file = await legacy(root);
  const {ledger} = invoke(root, "migrate");
  expect(ledger).toMatch(/^[a-f0-9]{64}$/);
  const db = new Database(file);
  try {
    if (tamper === "identity") db.run("UPDATE translations SET path='onea' WHERE base=? AND path='one'", [base]);
    if (tamper === "ledger") db.run("DELETE FROM ledger");
  } finally { db.close(); }
  expect(invoke(root, "resume", {ledger, key: tamper === "key" ? "b".repeat(64) : tamper === "missing-key" ? "" : undefined}))
    .toEqual({reason: "translation-cache-invalid"});
  expect(await Bun.file(join(root, "attempts")).exists()).toBe(false);
}), 15_000);
