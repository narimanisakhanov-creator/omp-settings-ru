import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readPublicChannel } from "./local-publish";
import { REPOSITORY } from "./maintenance/local-git";
import { buildMarketplaceCatalog } from "./marketplace-catalog";

function usage(): never {
  throw new Error("usage: --build --version V --commit SHA --output FILE | --served");
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--served") {
  const identity = await readPublicChannel(REPOSITORY);
  console.log(JSON.stringify({ ok: true, identity }, null, 2));
} else if (args.length === 7 && args[0] === "--build") {
  const values = new Map<string, string>();
  for (let i = 1; i < args.length; i += 2) {
    const name = args[i]!, value = args[i + 1];
    if (!["--version", "--commit", "--output"].includes(name) || values.has(name) || !value || value.startsWith("--")) usage();
    values.set(name, value);
  }
  const catalog = buildMarketplaceCatalog({ version: values.get("--version")!, commitSha: values.get("--commit")!,
    repository: REPOSITORY, description: "Русский перевод панели /settings OMP" });
  await writeFile(resolve(values.get("--output")!), JSON.stringify(catalog, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({ ok: true, catalog }, null, 2));
} else usage();
