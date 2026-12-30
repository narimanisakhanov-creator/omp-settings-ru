import { dirname, join } from "node:path";

// Avoid cmd.exe entirely. Its npm.cmd wrapper can re-resolve npm through a user prefix,
// and on Windows it can keep the output pipe open after the archive has been written.
export async function packPackage(root: string, destination?: string): Promise<string> {
  let command: string[];
  if (process.platform === "win32") {
    const launcher = Bun.which("npm.cmd");
    if (!launcher) throw new Error("release-npm-unavailable");
    const directory = dirname(launcher);
    command = [join(directory, "node.exe"), join(directory, "node_modules/npm/bin/npm-cli.js")];
  } else command = ["npm"];
  const output = destination ? ["--silent", "--pack-destination", destination] : ["--dry-run", "--json"];
  const child = Bun.spawn([...command, "pack", "--offline", "--ignore-scripts", "--no-update-notifier", ...output], {
    cwd: root, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 120_000,
  });
  const [code, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0 || child.signalCode) throw new Error("release-pack-failed");
  return text;
}
