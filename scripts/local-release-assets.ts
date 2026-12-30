import { lstat, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { buildMarketplaceCatalog, CATALOG_ASSET, readField, sha256Bytes, type MarketplaceCatalog } from "./marketplace-catalog";
import { packageIdentity, type ReleaseAssetSpec } from "./release-actions";
import { packPackage } from "./npm-pack";

const repository = "narimanisakhanov-creator/omp-settings-ru";

export interface LocalReleaseAssets {
  readonly repository: string;
  readonly version: string;
  readonly tag: string;
  readonly hostVersion: string;
  readonly commitSha: string;
  readonly notes: string;
  readonly catalog: MarketplaceCatalog;
  readonly assets: readonly ReleaseAssetSpec[];
  readonly directory: string;
}

function releaseNotes(changelog: string, version: string): string {
  const sections = changelog.split(/(?=^ {0,3}#{1,2}(?:[ \t]|$))/m);
  const matches = sections.filter(section => {
    const heading = /^ {0,3}##[ \t]+(?:\[([^\]]+)\](?:\([^\r\n]*?\))?|([^\s]+))(?=[ \t]|$)/m.exec(section);
    return (heading?.[1] ?? heading?.[2]) === version;
  });
  const notes = matches[0]?.trim();
  if (matches.length !== 1 || !notes || !/\n\s*\S/.test(notes)) throw new Error("release-changelog-invalid");
  return notes;
}

async function pack(root: string, directory: string, name: string): Promise<ReleaseAssetSpec> {
  const output = await packPackage(root, directory);
  const files = await readdir(directory);
  if (output.trim() !== name || files.length !== 1 || files[0] !== name) throw new Error("release-pack-output-invalid");
  const path = join(directory, name);
  const stat = await lstat(path);
  if (!stat.isFile() || !stat.size) throw new Error("release-pack-archive-invalid");
  return { name, sha256: sha256Bytes(await readFile(path)) };
}

async function stageText(directory: string, name: string, text: string): Promise<ReleaseAssetSpec> {
  const bytes = Buffer.from(text);
  await writeFile(join(directory, name), bytes, { flag: "wx" });
  return { name, sha256: sha256Bytes(bytes) };
}

export async function buildLocalReleaseAssets(root: string, directory: string, commitSha: string): Promise<LocalReleaseAssets> {
  const checkout = await realpath(root);
  const staging = await realpath(directory);
  const path = relative(checkout, staging);
  if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) throw new Error("release-staging-inside-checkout");
  if ((await readdir(staging)).length) throw new Error("release-staging-not-empty");

  const pkg: unknown = JSON.parse(await readFile(join(checkout, "package.json"), "utf8"));
  const source = readField(pkg, "repository");
  if (readField(pkg, "name") !== "omp-settings-ru" || readField(pkg, "private") !== true ||
      readField(source, "type") !== "git" || readField(source, "url") !== `git+https://github.com/${repository}.git`) {
    throw new Error("release-package-identity-invalid");
  }
  const expected = readField(pkg, "version");
  if (typeof expected !== "string") throw new Error("release-package-version-invalid");
  const { version, hostVersion } = packageIdentity(pkg, expected);
  const catalog = buildMarketplaceCatalog({ version, commitSha, repository, description: "Русский перевод панели /settings OMP" });
  const notes = releaseNotes(await readFile(join(checkout, "CHANGELOG.md"), "utf8"), version);
  const archive = await pack(checkout, staging, `omp-settings-ru-${version}.tgz`);
  const sums = await stageText(staging, "SHA256SUMS", `${archive.sha256}  ${archive.name}\n`);
  const marketplace = await stageText(staging, CATALOG_ASSET, JSON.stringify(catalog, null, 2) + "\n");
  return {
    repository, version, tag: `v${version}`, hostVersion, commitSha, notes, catalog,
    assets: [archive, sums, marketplace], directory: staging,
  };
}
