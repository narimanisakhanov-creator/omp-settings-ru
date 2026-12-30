import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { buildLocalReleaseAssets } from "../scripts/local-release-assets";

const repository = "narimanisakhanov-creator/omp-settings-ru";
const sha = "a".repeat(40);
const manifest = {
  name: "omp-settings-ru",
  private: true,
  version: "1.2.3",
  repository: { type: "git", url: `git+https://github.com/${repository}.git` },
  devDependencies: { "@oh-my-pi/pi-coding-agent": "19.8.14" },
  files: ["src"],
  scripts: { prepack: "exit 1" },
};

async function fixture(run: (root: string, directory: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "local-release-"));
  try {
    const root = join(base, "checkout");
    const directory = join(base, "сборка & assets");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(directory);
    await writeFile(join(root, "package.json"), JSON.stringify(manifest));
    await writeFile(join(root, "src/index.ts"), "export const isolatedCheckout = true;");
    await writeFile(join(root, "CHANGELOG.md"), "## 1.2.3\n\nRelease notes\n");
    await run(root, directory);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("packs only the isolated package and hashes the three staged assets, not the notes", async () => {
  await fixture(async (root, directory) => {
    const notes = "## [1.2.3](https://example.org/tag) — 2026-10-24\r\n\r\n### RU\r\nТекст";
    await writeFile(join(root, "CHANGELOG.md"), `## 1.2.30\r\nOther\r\n${notes}\r\n\r\n## 1.2.2\r\nOlder`);
    const archive = "omp-settings-ru-1.2.3.tgz";
    await writeFile(join(root, archive), "stale");
    const result = await buildLocalReleaseAssets(root, relative(process.cwd(), directory), sha);
    expect(await readFile(join(root, archive), "utf8")).toBe("stale");
    const names = [archive, "SHA256SUMS", "marketplace.json"];
    expect((await readdir(directory)).sort()).toEqual([...names].sort());
    const assets = await Promise.all(names.map(async name => {
      const bytes = await readFile(join(directory, name));
      return { name, sha256: createHash("sha256").update(bytes).digest("hex") };
    }));
    const tar = Bun.gunzipSync(await readFile(join(directory, archive)));
    expect(Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength).includes("export const isolatedCheckout = true;")).toBe(true);
    expect(await readFile(join(directory, "SHA256SUMS"), "utf8")).toBe(`${assets[0]!.sha256}  ${archive}\n`);
    const catalog = {
      name: "omp-settings-ru", owner: { name: "narimanisakhanov-creator" },
      plugins: [{
        name: "omp-settings-ru", description: "Русский перевод панели /settings OMP", version: "1.2.3",
        source: { source: "github" as const, repo: repository, ref: "v1.2.3", sha },
      }],
    };
    expect(await readFile(join(directory, "marketplace.json"), "utf8")).toBe(JSON.stringify(catalog, null, 2) + "\n");
    expect(result).toEqual({
      repository, version: "1.2.3", tag: "v1.2.3", hostVersion: "19.8.14", commitSha: sha,
      notes, catalog, assets, directory: await realpath(directory),
    });
  });
}, 130_000); // The real npm process has a 120 s deadline; allow time for fixture setup and cleanup.

test("rejects version prefixes, prereleases, empty sections and duplicate headings before packing", async () => {
  await fixture(async (root, directory) => {
    for (const text of [
      "## 1.2.30\nWrong version", "## 1.2.3-rc.1\nPreview", "## 1.2.3\n  \n## 1.2.2\nOther",
      "## 1.2.3\nRelease\n## [1.2.3]\nDuplicate",
    ]) {
      await writeFile(join(root, "CHANGELOG.md"), text);
      await expect(buildLocalReleaseAssets(root, directory, sha)).rejects.toThrow(/changelog/);
    }
    expect(await readdir(directory)).toEqual([]);
  });
});

test("rejects foreign package identity, unstable versions and abbreviated commits before packing", async () => {
  await fixture(async (root, directory) => {
    await expect(buildLocalReleaseAssets(root, directory, sha.slice(0, 7))).rejects.toThrow(/sha-invalid/);
    for (const patch of [
      { name: "other" }, { private: false }, { repository: { type: "git", url: `${manifest.repository.url}.other` } },
      { version: "1.2.3-beta" }, { devDependencies: { "@oh-my-pi/pi-coding-agent": "^19.8.14" } },
    ]) {
      await writeFile(join(root, "package.json"), JSON.stringify({ ...manifest, ...patch }));
      await expect(buildLocalReleaseAssets(root, directory, sha)).rejects.toThrow(/release-(package|host)/);
    }
    expect(await readdir(directory)).toEqual([]);
  });
});

test("never overwrites existing staging files or stages inside the checkout", async () => {
  await fixture(async (root, directory) => {
    const conflict = join(directory, "omp-settings-ru-1.2.3.tgz");
    await writeFile(conflict, "existing");
    await expect(buildLocalReleaseAssets(root, directory, sha)).rejects.toThrow(/staging/);
    expect(await readFile(conflict, "utf8")).toBe("existing");
    const nested = join(root, "assets");
    await mkdir(nested);
    await expect(buildLocalReleaseAssets(root, nested, sha)).rejects.toThrow(/staging/);
    expect(await readdir(nested)).toEqual([]);
  });
});
