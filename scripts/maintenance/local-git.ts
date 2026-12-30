import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { withOwnedTemp } from "../owned-temp";
import { candidateDeltaPaths, candidatePaths, git, stableVersion } from "./actions-bundle";
import { approvedDelta, parseLock } from "./measurement-environment";
import { pinnedHostVersion } from "./release-documents";
import { asRecord, parseStrictJSON } from "./json";
import { compareVersions, loadAcceptedPolicy, secretFreeEnvironment } from "./policy";
import { assertCleanWorktree } from "./tree";
import { runGh } from "../marketplace-catalog";

export const REPOSITORY = "narimanisakhanov-creator/omp-settings-ru";
const origin = `https://github.com/${REPOSITORY}.git`;
const owner = REPOSITORY.split("/")[0]!;
const sha = /^[0-9a-f]{40}$/;
const main = "refs/heads/main";

export function mainSha(): string {
  const row = asRecord(parseStrictJSON(runGh([`repos/${REPOSITORY}/git/ref/heads/main`])));
  const object = asRecord(row?.object);
  if (row?.ref !== main || object?.type !== "commit" || typeof object.sha !== "string" || !sha.test(object.sha)) throw new Error("local-main-unavailable");
  return object.sha;
}

export function acceptedJSON(baseSha: string, path: string): unknown {
  return parseStrictJSON(runGh([`repos/${REPOSITORY}/contents/${path}?ref=${baseSha}`, "-H", "Accept: application/vnd.github.raw+json"]));
}

export function checkPublisher(): void {
  // gh --json can report an authentication failure with exit code zero. Never request token data.
  const status = Bun.spawnSync(["gh", "auth", "status", "--hostname", "github.com", "--active", "--no-refresh", "--json", "hosts"], {
    env: secretFreeEnvironment(), timeout: 30_000, stdout: "pipe", stderr: "ignore",
  });
  if (!status.success) throw new Error("local-keyring-required");
  const accounts = asRecord(asRecord(parseStrictJSON(status.stdout.toString()))?.hosts)?.["github.com"];
  const active = Array.isArray(accounts) && accounts.length === 1 ? asRecord(accounts[0]) : undefined;
  if (active?.active !== true || active.state !== "success" || active.tokenSource !== "keyring") throw new Error("local-keyring-required");
  const user = asRecord(parseStrictJSON(runGh(["user"])));
  if (active.login !== owner || user?.login !== owner || user.type !== "User") throw new Error("local-publisher-identity-mismatch");
  const repo = asRecord(parseStrictJSON(runGh([`repos/${REPOSITORY}`])));
  if (repo?.full_name !== REPOSITORY || repo.default_branch !== "main" || asRecord(repo.permissions)?.push !== true) throw new Error("local-publish-access-unavailable");
}

// A fresh clone isolates candidate refs, author identity and the user's index. Never configure the caller's git.
export async function cloneAccepted(root: string, baseSha: string, anchor: string, servedSha: string) {
  const checkout = join(root, "checkout");
  if (git(root, ["ls-remote", "--get-url", origin]) !== origin) throw new Error("local-origin-mismatch");
  const child = Bun.spawnSync(["git", "clone", "--quiet", "--template=", "--single-branch", "--branch", "main", "--no-tags",
    "--config", "core.autocrlf=false", "--config", `user.name=${owner}`, "--config", `user.email=${owner}@users.noreply.github.com`,
    origin, checkout], { cwd: root, env: secretFreeEnvironment(), timeout: 300_000, stdout: "ignore", stderr: "ignore" });
  if (child.exitCode !== 0) throw new Error("local-clone-failed");
  const accepted = await loadAcceptedPolicy(checkout);
  if (accepted.baseSha !== baseSha || git(checkout, ["rev-parse", "HEAD"]) !== baseSha) throw new Error("local-base-drift");
  if (accepted.policy.repository !== REPOSITORY || accepted.policy.controllerLogin !== owner) throw new Error("local-policy-mismatch");
  requireReleaseChain(checkout, anchor, baseSha, servedSha);
  const workflows = git(checkout, ["ls-tree", "-r", "--name-only", baseSha, "--", ".github/workflows"]).split("\n");
  for (const path of workflows) {
    if (!/\.ya?ml$/i.test(path)) continue;
    if (path !== ".github/workflows/pages.yml") throw new Error("local-hosted-workflow-present");
    const triggers = asRecord(asRecord(Bun.YAML.parse(await readFile(join(checkout, path), "utf8")))?.on);
    if (!triggers || Object.keys(triggers).join() !== "workflow_dispatch") throw new Error("local-hosted-workflow-present");
  }
  assertCleanWorktree(checkout);
  return { checkout, policy: accepted.policy };
}

/** The trusted installation can follow its own generated commits, never edits to executable code. */
export function requireReleaseChain(checkout: string, anchor: string, baseSha: string, servedSha: string): void {
  if (![anchor, baseSha, servedSha].every(value => sha.test(value))) throw new Error("local-base-invalid");
  git(checkout, ["merge-base", "--is-ancestor", servedSha, baseSha]);
  if (anchor === baseSha) return;
  git(checkout, ["merge-base", "--is-ancestor", anchor, baseSha]);
  const commits = git(checkout, ["rev-list", "--reverse", "--parents", `${anchor}..${baseSha}`]).split("\n");
  let parent = anchor;
  let previous = parseStrictJSON(git(checkout, ["show", `${anchor}:package.json`]));
  for (const line of commits) {
    const [commit, from, other] = line.split(" ");
    if (!commit || from !== parent || other) throw new Error("local-controller-update-required");
    const pkg = parseStrictJSON(git(checkout, ["show", `${commit}:package.json`]));
    const host = pinnedHostVersion(pkg);
    const version = asRecord(previous)?.version;
    if (typeof version !== "string" || !stableVersion.test(version)) throw new Error("local-controller-update-required");
    const [major, minor] = version.split(".");
    if (asRecord(pkg)?.version !== `${major}.${BigInt(minor!) + 1n}.0` || compareVersions(host, pinnedHostVersion(previous)) <= 0 ||
        "failure" in approvedDelta(previous, pkg, host) || git(checkout, ["log", "-1", "--format=%s", commit]) !== `chore: support OMP ${host}`) {
      throw new Error("local-controller-update-required");
    }
    candidateDeltaPaths(checkout, parent, commit, candidatePaths(host));
    previous = pkg;
    parent = commit;
  }
  // Before any install, refuse a checkpoint that substitutes a file, URL, Git dependency or
  // another workspace in place of the verified registry graph. Only HEAD will be executed.
  const lock = parseLock(git(checkout, ["show", `${baseSha}:bun.lock`]));
  const packages = asRecord(lock?.packages), workspaces = asRecord(lock?.workspaces);
  const workspace = asRecord(workspaces?.[""]), pkg = asRecord(previous);
  if (!packages || !Object.keys(packages).length || !workspace || Object.keys(workspaces!).length !== 1 ||
      !Bun.deepEquals(workspace.devDependencies, pkg?.devDependencies) || !Bun.deepEquals(workspace.peerDependencies, pkg?.peerDependencies) ||
      Object.values(packages).some(row => !Array.isArray(row) || row.length !== 4 || row[1] !== "" ||
        typeof row[0] !== "string" || !/^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(row[0]) ||
        typeof row[3] !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(row[3]))) throw new Error("local-release-lock-invalid");
}

interface Refs { mainSha: string; tagSha?: string }

export function releaseRefs(checkout: string, tag: string, expectedOrigin: string = origin): Refs {
  if (!tag.startsWith("v") || !stableVersion.test(tag.slice(1))) throw new Error("local-release-tag-invalid");
  for (const options of [[], ["--push"]]) {
    if (git(checkout, ["remote", "get-url", ...options, "--all", "origin"]) !== expectedOrigin) throw new Error("local-origin-mismatch");
  }
  const ref = `refs/tags/${tag}`;
  const names = [main, ref, `${ref}^{}`];
  const listed = Bun.spawnSync(["git", "ls-remote", "origin", ...names], { cwd: checkout, env: secretFreeEnvironment(), timeout: 30_000, stdout: "pipe", stderr: "ignore" });
  if (listed.exitCode !== 0) throw new Error("local-refs-unavailable");
  const refs = new Map<string, string>();
  for (const line of listed.stdout.toString().trim().split(/\r?\n/)) {
    const [value, name, extra] = line.split("\t");
    if (!value || !sha.test(value) || !name || !names.includes(name) || refs.has(name) || extra !== undefined) throw new Error("local-refs-invalid");
    refs.set(name, value);
  }
  const mainSha = refs.get(main);
  const peeled = refs.get(`${ref}^{}`);
  if (!mainSha || (peeled && !refs.has(ref))) throw new Error("local-refs-incomplete");
  return { mainSha, tagSha: peeled ?? refs.get(ref) };
}

/** Never move a tag, never push a branch from the developer's checkout, never replay a failed write here. */
export async function pushReleaseRefs(checkout: string, baseSha: string, headSha: string, tag: string, expectedOrigin: string = origin): Promise<void> {
  if (!sha.test(baseSha) || !sha.test(headSha) || git(checkout, ["rev-parse", "HEAD"]) !== headSha) throw new Error("local-release-head-mismatch");
  if (baseSha !== headSha && git(checkout, ["rev-list", "--parents", "-n", "1", headSha]) !== `${headSha} ${baseSha}`) throw new Error("local-candidate-parent-mismatch");
  assertCleanWorktree(checkout);
  const refs = releaseRefs(checkout, tag, expectedOrigin);
  if (refs.tagSha && refs.tagSha !== headSha) throw new Error("local-release-tag-conflict");
  if (refs.mainSha === headSha && refs.tagSha === headSha) return;
  if (refs.mainSha !== baseSha) throw new Error("local-base-drift");
  if (refs.tagSha) throw new Error("local-release-tag-conflict");
  // Check the *push connection's* advertised old OID. Checking ls-remote alone misses a
  // rollback/deletion before the handshake. receive-pack then compares that same old OID
  // when committing the update. Never grant permission to force even a single ref.
  const advance = baseSha !== headSha;
  const pushed = await withOwnedTemp("omp-push-", async hooks => {
    // The only interpolations are checked hex IDs, a strict stable tag and numeric flags.
    const hook = `#!/bin/sh
set -eu
branch=0
tag=0
while read -r src next ref old extra; do
  [ -z "$extra" ] && [ "$next" = '${headSha}' ] || exit 1
  case "$ref" in
    refs/heads/main) [ "$branch" = 0 ] && [ "$old" = '${baseSha}' ] || exit 1; branch=1 ;;
    refs/tags/${tag}) [ "$tag" = 0 ] && [ "$old" = '${"0".repeat(40)}' ] || exit 1; tag=1 ;;
    *) exit 1 ;;
  esac
done
[ "$branch" = ${advance ? 1 : 0} ] && [ "$tag" = 1 ] || exit 1
${advance ? "" : `actual=$(git ls-remote --exit-code origin refs/heads/main) || exit 1
[ "$actual" = '${headSha}\trefs/heads/main' ] || exit 1`}
`;
    await writeFile(join(hooks, "pre-push"), hook, { mode: 0o700, flag: "wx" });
    const args = ["git", "-c", `core.hooksPath=${hooks.replaceAll("\\", "/")}`, "-c", "credential.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential",
      "push", "--atomic", "--no-follow-tags", "origin", ...(advance ? [`${headSha}:${main}`] : []), `${headSha}:refs/tags/${tag}`];
    return Bun.spawnSync(args, { cwd: checkout, env: secretFreeEnvironment(), stdout: "ignore", stderr: "ignore", timeout: 180_000 });
  });
  for (const delay of [0, 500, 1000, 2000]) {
    if (delay) await Bun.sleep(delay);
    const after = releaseRefs(checkout, tag, expectedOrigin);
    if (after.mainSha === headSha && after.tagSha === headSha) return;
    if (after.tagSha && after.tagSha !== headSha) throw new Error("local-release-tag-conflict");
    if (after.mainSha !== baseSha && after.mainSha !== headSha) throw new Error("local-base-drift");
    if (pushed.exitCode !== 0) {
      if (advance && after.mainSha === headSha && !after.tagSha) throw new Error("local-push-tag-missing");
      throw new Error("local-push-not-confirmed");
    }
  }
  throw new Error("local-push-not-observed");
}
