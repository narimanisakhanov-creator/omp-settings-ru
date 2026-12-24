import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canStartPreparation, classifyOutcomeReason, outcomeArtifactName, outcomeFromJobs, parseOutcome, sanitizeOutcomeReason } from "../scripts/maintenance/outcome";

const baseSha = "a".repeat(40);
const blocked = (retryable = true) => parseOutcome({ schemaVersion: 1, baseSha, candidateVersion: "18.13.4", stage: "discover", outcome: "blocked", reason: retryable ? "registry-http-503" : "candidate-content-invalid", retryable });

test("rejects raw diagnostic text rather than retaining possible secrets", () => {
  expect(sanitizeOutcomeReason("timeout\nTOKEN=secret\u001b[31m")).toBe("maintenance-action-blocked");
  expect(sanitizeOutcomeReason("registry-http-503")).toBe("registry-http-503");
});

test("classifies only typed retry reasons at the permitted stages", () => {
  for (const stage of ["discover", "prepare", "translate", "verify", "publish"] as const) {
    for (const reason of ["registry-http-503", "registry-http-429", "registry-timeout", "github-http-429", "github-http-503", "model-http-503", "model-timeout"]) expect(classifyOutcomeReason(reason, stage)).toBe(true);
    for (const reason of ["trusted-command-failed", "github-command-refused:api", "candidate-content-invalid", "model-http-401", "model-http-404", "model-http-403:detail", "github-http-401", "github-http-403", "github-http-404"]) expect(classifyOutcomeReason(reason, stage)).toBe(false);
    for (const reason of ["model-http-402", "model-http-403"]) expect(classifyOutcomeReason(reason, stage)).toBe(stage === "translate");
    for (const reason of ["companion-package-unavailable", "native-asset-unavailable"]) expect(classifyOutcomeReason(reason, stage)).toBe(stage === "discover");
  }
});

test("only exact translate literal mismatches can spend the ordinary retry budget", () => {
  const reason = "translate-failed:translate:translation-technical-literal-mismatch";
  const failure = parseOutcome({ ...blocked(), stage: "translate", reason });
  const version = failure.candidateVersion;
  expect(canStartPreparation([failure], baseSha, version, false)).toBe(true);
  expect(canStartPreparation([failure, failure], baseSha, version, false)).toBe(false);
  expect(canStartPreparation([blocked(), failure], baseSha, version, false)).toBe(false);
  expect(canStartPreparation([parseOutcome({ ...failure, retryable: false })], baseSha, version, false)).toBe(false);
  for (const stage of ["discover", "prepare", "verify", "publish"] as const) {
    expect(() => parseOutcome({ ...failure, stage })).toThrow("maintenance-outcome-invalid");
  }
  for (const other of [`${reason}:detail`, "translate-failed:input:translation-technical-literal-mismatch", "translate-failed:translate:translation-marker-mismatch"]) {
    expect(classifyOutcomeReason(other, "translate")).toBe(false);
  }
});

test("bounds artifacts and refuses unconfirmed retryability", () => {
  expect(outcomeArtifactName("123", "2")).toBe("maintenance-outcome-123-2");
  expect(() => outcomeArtifactName("run-1", "0")).toThrow();
  expect(() => parseOutcome({ ...blocked(), retryable: true, reason: "trusted-command-failed" })).toThrow();
  expect(() => parseOutcome({ ...blocked(), candidateVersion: "unknown" })).toThrow();
  expect(() => parseOutcome({ ...blocked(), reason: "x".repeat(301) })).toThrow();
});

test("enforces durable failure budget and manual reset boundary", () => {
  expect(canStartPreparation([blocked(), blocked()], baseSha, "18.13.4", false)).toBe(false);
  expect(canStartPreparation([blocked(false)], baseSha, "18.13.4", false)).toBe(false);
  expect(canStartPreparation([blocked(false)], baseSha, "18.13.4", true)).toBe(true);
  expect(canStartPreparation([blocked(false), { ...blocked(), retryBlocked: true }], baseSha, "18.13.4", false)).toBe(true);
  expect(canStartPreparation([blocked(false), { ...blocked(), retryBlocked: true }, blocked()], baseSha, "18.13.4", false)).toBe(false);
});

for (const status of [402, 403]) test(`translation ${status} never spends budget but still carries an explicit reset`, () => {
  const legacy = parseOutcome({ ...blocked(false), stage: "translate", reason: `model-http-${status}` });
  const denial = parseOutcome({ ...legacy, retryable: true });
  expect(canStartPreparation([legacy, denial, legacy, blocked()], baseSha, legacy.candidateVersion, false)).toBe(true);
  expect(canStartPreparation([legacy, blocked(), denial, blocked()], baseSha, legacy.candidateVersion, false)).toBe(false);
  expect(canStartPreparation([blocked(false), { ...denial, retryBlocked: true }, legacy, blocked()], baseSha, legacy.candidateVersion, false)).toBe(true);
  expect(canStartPreparation([parseOutcome({ ...legacy, stage: "verify" }), denial], baseSha, legacy.candidateVersion, false)).toBe(false);
  expect(canStartPreparation([parseOutcome({ ...legacy, reason: "model-http-401" }), denial], baseSha, legacy.candidateVersion, false)).toBe(false);
});

for (const status of [402, 403]) test(`a ${status} checkpoint carries an admitted budget, not a reset or an extra failure`, () => {
  const denial = { ...blocked(), stage: "translate", reason: `model-http-${status}` };
  const checkpoint = parseOutcome({ ...denial, ordinaryFailures: 1 });
  expect(canStartPreparation([checkpoint], baseSha, checkpoint.candidateVersion, false)).toBe(true);
  expect(canStartPreparation([checkpoint, blocked()], baseSha, checkpoint.candidateVersion, false)).toBe(false);
  expect(canStartPreparation([checkpoint, parseOutcome({ ...denial, ordinaryFailures: 0, retryBlocked: true }), blocked()], baseSha, checkpoint.candidateVersion, false)).toBe(true);
  for (const invalid of [{ ...denial, ordinaryFailures: 2 }, { ...denial, ordinaryFailures: 1, retryBlocked: true }, { ...blocked(), ordinaryFailures: 0 }, { ...denial, retryable: false, ordinaryFailures: 0 }]) {
    expect(() => parseOutcome(invalid)).toThrow("maintenance-outcome-invalid");
  }
});

test("deferral is neither a failure nor a release and cannot conceal a failed discovery", () => {
  const input = { baseSha, candidateVersion: "18.13.4", mode: "deferred", discover: { result: "success", reason: "translation-access-cooldown" } };
  const deferred = outcomeFromJobs(input);
  expect(deferred).toMatchObject({ stage: "discover", outcome: "deferred", reason: "translation-access-cooldown", retryable: false });
  expect(canStartPreparation([blocked(), deferred!], baseSha, input.candidateVersion, false)).toBe(true);
  expect(canStartPreparation([blocked(), blocked(), deferred!], baseSha, input.candidateVersion, false)).toBe(false);
  expect(outcomeFromJobs({ ...input, discover: { result: "cancelled" } })).toMatchObject({ outcome: "blocked", reason: "discover-cancelled" });
  expect(() => parseOutcome({ ...deferred, stage: "verify" })).toThrow("maintenance-outcome-invalid");
  expect(() => parseOutcome({ ...deferred, retryAfter: 1 })).toThrow("maintenance-outcome-invalid");
});

test("macOS capacity waits survive collection without spending or resetting preparation attempts", () => {
  const reason = "macos-capacity-cooldown";
  const common = { baseSha, candidateVersion: "18.13.4", retryBlocked: true, discover: { result: "success" } };
  const publish = { result: "success", outcome: "deferred", reason };
  for (const mode of ["deferred", "prepare", "resume"]) {
    const input = mode === "deferred" ? { ...common, mode, discover: { result: "success", reason } } : { ...common, mode, publish };
    const wait = outcomeFromJobs(input)!;
    expect(wait).toMatchObject({ stage: mode === "deferred" ? "discover" : "publish", outcome: "deferred", reason, retryable: false });
    expect(wait.retryBlocked).toBeUndefined();
    expect(canStartPreparation([blocked(), wait], baseSha, common.candidateVersion, false)).toBe(true);
    expect(canStartPreparation([blocked(), wait, blocked()], baseSha, common.candidateVersion, false)).toBe(false);
    expect(() => parseOutcome({ ...wait, stage: "verify" })).toThrow("maintenance-outcome-invalid");
  }
  expect(outcomeFromJobs({ ...common, mode: "resume", publish: { ...publish, result: "failure" } })).toMatchObject({ outcome: "blocked" });
  expect(outcomeFromJobs({ ...common, mode: "resume", publish: { ...publish, reason: "unknown" } })).toMatchObject({ outcome: "blocked" });
});

test("only a capacity deferral accepts an optional integer retry deadline", () => {
  const legacy = { ...blocked(false), stage: "publish", outcome: "deferred", reason: "macos-capacity-cooldown" } as const;
  expect(parseOutcome(legacy)).toEqual(legacy);
  const retryAt = 1797976860123;
  const retrySha = "b".repeat(40);
  expect(parseOutcome({ ...legacy, retryAt }).retrySha).toBeUndefined();
  expect(() => parseOutcome({ ...legacy, retrySha })).toThrow("maintenance-outcome-invalid");
  for (const invalid of [null, 123, "b".repeat(39), "z".repeat(40), retrySha + "\nextra=bad"]) {
    expect(() => parseOutcome({ ...legacy, retryAt, retrySha: invalid })).toThrow("maintenance-outcome-invalid");
  }
  for (const invalid of [null, "1797976860123", 0, -1, retryAt + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => parseOutcome({ ...legacy, retryAt: invalid })).toThrow("maintenance-outcome-invalid");
  }
  for (const invalid of [blocked(false), { ...legacy, outcome: "blocked" }, { ...legacy, stage: "discover", reason: "translation-access-cooldown" }]) {
    expect(() => parseOutcome({ ...invalid, retryAt })).toThrow("maintenance-outcome-invalid");
  }
  for (const retry_at of ["1e12", " 123", "0123", "123\nother=bad"]) {
    expect(() => outcomeFromJobs({ baseSha, candidateVersion: "18.13.4", mode: "deferred", discover: { result: "success", reason: legacy.reason, retry_at } })).toThrow("maintenance-outcome-invalid");
  }
});

test("collector forwards the original discovery or finalize deadline to artifact and workflow only during cooldown", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "maintenance-deadline-"));
  try {
    const reason = "macos-capacity-cooldown";
    const retry_at = "1797976860123";
    const retry_sha = "b".repeat(40);
    for (const mode of ["deferred", "prepare", "resume", "no-work"]) {
      const output = join(cwd, mode);
      const discover = { result: "success", outputs: { base: baseSha, version: "18.13.4", mode, ...(mode === "deferred" ? { reason, retry_at, retry_sha } : {}) } };
      const publish = { result: "success", outputs: { outcome: "deferred", reason, retry_at, retry_sha } };
      const needs = mode === "prepare" || mode === "resume" ? { discover, publish } : { discover };
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/maintenance/outcome.ts")], {
        cwd, env: { OUTCOME_NEEDS: JSON.stringify(needs), GITHUB_OUTPUT: output },
      });
      expect(result.exitCode).toBe(0);
      const outcome = parseOutcome(await Bun.file(join(cwd, "maintenance-outcome.json")).json());
      const lines = (await Bun.file(output).text()).split("\n");
      if (mode === "no-work") {
        expect(outcome.retryAt).toBeUndefined();
        expect(lines.some(line => line.startsWith("retry_"))).toBe(false);
      } else {
        expect(outcome).toMatchObject({ stage: mode === "deferred" ? "discover" : "publish", retryAt: 1797976860123 });
        expect(lines).toContain(`retry_at=${retry_at}`);
        expect(outcome.retrySha).toBe(retry_sha);
        expect(lines).toContain(`retry_sha=${retry_sha}`);
      }
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("collector emits a durable rerun marker only for a bound publish timeout", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "maintenance-rerun-"));
  try {
    for (const reason of ["check-rerun-not-started:501:4", "check-rerun-not-started:501", "check-rerun-unconfirmed:501:4"]) {
      const output = join(cwd, "output");
      const needs = { discover: { result: "success", outputs: { base: baseSha, version: "18.13.4", mode: "resume" } }, publish: { result: "failure", outputs: { reason } } };
      const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/maintenance/outcome.ts")], {
        cwd, env: { OUTCOME_NEEDS: JSON.stringify(needs), GITHUB_OUTPUT: output },
      });
      expect(result.exitCode).toBe(0);
      const markers = (await Bun.file(output).text()).split("\n").filter(line => line.startsWith("rerun_guard="));
      expect(markers).toEqual(reason === "check-rerun-not-started:501:4" ? ["rerun_guard=check-rerun-not-started-501-4"] : []);
      await rm(output);
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("writer preserves typed failure and release/retirement distinction", () => {
  const common = { baseSha, candidateVersion: "18.13.4", mode: "prepare", discover: { result: "success" }, prepare: { result: "failure", reason: "registry-http-503", retryable: "true" } };
  expect(outcomeFromJobs(common)).toMatchObject({ stage: "prepare", outcome: "blocked", reason: "registry-http-503", retryable: true });
  expect(outcomeFromJobs({ ...common, prepare: { result: "cancelled" } })).toMatchObject({ stage: "prepare", outcome: "blocked", retryable: false });
  expect(outcomeFromJobs({ ...common, prepare: { result: "success" }, translate: { result: "success" }, verify: { result: "success" }, publish: { result: "success", outcome: "retired" } })).toMatchObject({ stage: "publish", outcome: "retired" });
  expect(outcomeFromJobs({ ...common, candidateVersion: "" })).toBeNull();
  expect(outcomeFromJobs({ ...common, mode: "blocked", discover: { result: "success", reason: "maintenance-paused" } })).toMatchObject({ outcome: "blocked" });
});

test("writer and parser restrict missing prerequisites to discovery", () => {
  for (const reason of ["native-asset-unavailable", "companion-package-unavailable"]) {
    expect(outcomeFromJobs({ baseSha, candidateVersion: "18.13.4", mode: "prepare", discover: { result: "failure", reason, retryable: "true" } })).toMatchObject({ stage: "discover", reason, retryable: true });
    for (const stage of ["prepare", "translate", "verify", "publish"] as const) {
      expect(outcomeFromJobs({ baseSha, candidateVersion: "18.13.4", mode: "prepare", discover: { result: "success" }, [stage]: { result: "failure", reason, retryable: "true" } })).toMatchObject({ stage, reason, retryable: false });
      expect(() => parseOutcome({ ...blocked(), stage, reason })).toThrow("maintenance-outcome-invalid");
    }
  }
  for (const [reason, retryable] of [["github-http-401", false], ["github-http-403", false], ["github-http-404", false], ["github-http-429", true], ["github-http-503", true]] as const) {
    expect(outcomeFromJobs({ baseSha, candidateVersion: "18.13.4", mode: "prepare", discover: { result: "success" }, verify: { result: "failure", reason, retryable: "true" } })).toMatchObject({ stage: "verify", reason, retryable });
  }
});
