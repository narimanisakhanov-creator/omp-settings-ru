import { appendFile, writeFile } from "node:fs/promises";
import { diagnostic } from "./diagnostics";

export type OutcomeStage = "discover" | "prepare" | "translate" | "verify" | "publish";
export type OutcomeResult = "no-work" | "deferred" | "released" | "retired" | "blocked";
export interface MaintenanceOutcome {
  readonly schemaVersion: 1;
  readonly baseSha: string;
  readonly candidateVersion: string;
  readonly stage: OutcomeStage;
  readonly outcome: OutcomeResult;
  readonly reason: string;
  readonly retryable: boolean;
  /** Unix milliseconds for a confirmed macOS capacity deferral. */
  readonly retryAt?: number;
  /** Exact check run head, not necessarily the controller's original base. */
  readonly retrySha?: string;
  /** A manual dispatch starts a new preparation budget, never a new CI budget. */
  readonly retryBlocked?: true;
  /** Ordinary failures already spent when this translation attempt was admitted. */
  readonly ordinaryFailures?: 0 | 1;
}
const SHA = /^[a-f0-9]{40}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STAGES = ["discover", "prepare", "translate", "verify", "publish"] as const;
const RESULTS = ["no-work", "deferred", "released", "retired", "blocked"] as const;
export const TRANSLATION_COOLDOWN = "translation-access-cooldown";
export const MACOS_CAPACITY_COOLDOWN = "macos-capacity-cooldown";
const STALE_ADMISSION = "fresh-discovery-required";
const TRANSPORT = /^(?:(?:registry|github|model)-http-(?:429|5\d\d)|registry-timeout|model-timeout)$/;

export function sanitizeOutcomeReason(reason: string): string {
  return /^[A-Za-z0-9:._/-]{1,300}$/.test(reason) ? reason : "maintenance-action-blocked";
}
export function isTranslationAccessDenial(reason: string, stage: OutcomeStage): boolean {
  return stage === "translate" && (reason === "model-http-402" || reason === "model-http-403");
}
export function classifyOutcomeReason(reason: string, stage: OutcomeStage): boolean {
  if (stage === "translate" && reason === "translate-failed:translate:translation-technical-literal-mismatch") return true;
  return isTranslationAccessDenial(reason, stage) || TRANSPORT.test(reason) || (stage === "discover" && ["companion-package-unavailable", "native-asset-unavailable"].includes(reason));
}
export function outcomeArtifactName(runId: string, attempt: string): string {
  if (!/^[1-9]\d{0,19}$/.test(runId) || !/^[1-9]\d{0,5}$/.test(attempt)) throw new Error("maintenance-outcome-identity-invalid");
  return `maintenance-outcome-${runId}-${attempt}`;
}
export function parseOutcome(value: unknown): MaintenanceOutcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("maintenance-outcome-invalid");
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some(key => !["schemaVersion", "baseSha", "candidateVersion", "stage", "outcome", "reason", "retryable", "retryAt", "retrySha", "retryBlocked", "ordinaryFailures"].includes(key)) || raw.schemaVersion !== 1 || typeof raw.baseSha !== "string" || !SHA.test(raw.baseSha) || typeof raw.candidateVersion !== "string" || !VERSION.test(raw.candidateVersion) || !STAGES.includes(raw.stage as OutcomeStage) || !RESULTS.includes(raw.outcome as OutcomeResult) || typeof raw.reason !== "string" || sanitizeOutcomeReason(raw.reason) !== raw.reason || typeof raw.retryable !== "boolean" || (raw.retryBlocked !== undefined && raw.retryBlocked !== true) || (raw.retryable && (raw.outcome !== "blocked" || !classifyOutcomeReason(raw.reason, raw.stage as OutcomeStage)))) throw new Error("maintenance-outcome-invalid");
  if ("retryAt" in raw && (raw.outcome !== "deferred" || raw.reason !== MACOS_CAPACITY_COOLDOWN
    || typeof raw.retryAt !== "number" || !Number.isSafeInteger(raw.retryAt) || raw.retryAt <= 0)) throw new Error("maintenance-outcome-invalid");
  if ("retrySha" in raw && (raw.retryAt === undefined || typeof raw.retrySha !== "string" || !SHA.test(raw.retrySha))) throw new Error("maintenance-outcome-invalid");
  if (raw.outcome === "deferred") {
    const allowed = raw.reason === MACOS_CAPACITY_COOLDOWN
      ? raw.stage === "discover" || raw.stage === "publish"
      : raw.stage === "discover" && [TRANSLATION_COOLDOWN, STALE_ADMISSION].includes(raw.reason);
    if (!allowed || raw.retryBlocked) throw new Error("maintenance-outcome-invalid");
  }
  if (raw.ordinaryFailures !== undefined && ((raw.ordinaryFailures !== 0 && raw.ordinaryFailures !== 1) || raw.retryable !== true || !isTranslationAccessDenial(raw.reason, raw.stage as OutcomeStage) || (raw.retryBlocked && raw.ordinaryFailures !== 0))) throw new Error("maintenance-outcome-invalid");
  return raw as unknown as MaintenanceOutcome;
}
export function preparationDebt(history: readonly MaintenanceOutcome[], baseSha: string, candidateVersion: string, retryBlocked: boolean): 0 | 1 | null {
  if (retryBlocked) return 0;
  let used = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    const item = history[index]!;
    if (item.baseSha !== baseSha || item.candidateVersion !== candidateVersion) continue;
    if (item.ordinaryFailures !== undefined) {
      used += item.ordinaryFailures;
      break;
    }
    if (item.outcome === "blocked" && !isTranslationAccessDenial(item.reason, item.stage)) {
      if (!item.retryable || ++used >= 2) return null;
    }
    if (item.retryBlocked) break;
  }
  return used === 0 ? 0 : used === 1 ? 1 : null;
}
export function canStartPreparation(history: readonly MaintenanceOutcome[], baseSha: string, candidateVersion: string, retryBlocked: boolean): boolean {
  return preparationDebt(history, baseSha, candidateVersion, retryBlocked) !== null;
}
export interface JobOutcome { readonly result: string; readonly reason?: string; readonly retryable?: string; readonly outcome?: string; readonly retry_at?: string; readonly retry_sha?: string }
export interface OutcomeJobs {
  readonly baseSha: string; readonly candidateVersion: string; readonly mode: string; readonly retryBlocked?: boolean; readonly ordinaryFailures?: 0 | 1;
  readonly discover: JobOutcome; readonly prepare?: JobOutcome; readonly translate?: JobOutcome; readonly verify?: JobOutcome; readonly publish?: JobOutcome;
}
/** Trusted, secret-free aggregation of typed CLI outputs and runner conclusions. */
export function outcomeFromJobs(input: OutcomeJobs): MaintenanceOutcome | null {
  if (!VERSION.test(input.candidateVersion)) return null;
  const finish = (stage: OutcomeStage, outcome: OutcomeResult, reason: string, retryable = false) => parseOutcome({ schemaVersion: 1, baseSha: input.baseSha, candidateVersion: input.candidateVersion, stage, outcome, reason: sanitizeOutcomeReason(reason), retryable, ...(input.retryBlocked ? { retryBlocked: true } : {}), ...(input.discover.result === "success" && input.mode === "prepare" && input.ordinaryFailures !== undefined && retryable && isTranslationAccessDenial(reason, stage) ? { ordinaryFailures: input.ordinaryFailures } : {}) });
  for (const stage of STAGES) {
    const job = input[stage];
    if (job && !["success", "skipped"].includes(job.result)) {
      const reason = sanitizeOutcomeReason(job.reason ?? `${stage}-${job.result || "unavailable"}`);
      return finish(stage, "blocked", reason, job.retryable === "true" && classifyOutcomeReason(reason, stage));
    }
  }
  // Waiting for a runner neither spends nor resets the preparation budget.
  const waitingAtDiscovery = input.mode === "deferred" && input.discover.result === "success" && input.discover.reason === MACOS_CAPACITY_COOLDOWN;
  const waitingAtPublish = (input.mode === "prepare" || input.mode === "resume") && input.publish?.result === "success"
    && input.publish.outcome === "deferred" && input.publish.reason === MACOS_CAPACITY_COOLDOWN;
  if (waitingAtDiscovery || waitingAtPublish) {
    const stage = waitingAtDiscovery ? "discover" : "publish";
    const deadline = input[stage]?.retry_at;
    const retrySha = input[stage]?.retry_sha;
    if (deadline !== undefined && deadline !== "" && (typeof deadline !== "string" || !/^[1-9]\d{0,15}$/.test(deadline))) throw new Error("maintenance-outcome-invalid");
    return parseOutcome({ schemaVersion: 1, baseSha: input.baseSha, candidateVersion: input.candidateVersion,
      stage, outcome: "deferred", reason: MACOS_CAPACITY_COOLDOWN, retryable: false, ...(deadline ? { retryAt: Number(deadline) } : {}),
      ...(retrySha === undefined || retrySha === "" ? {} : { retrySha }) });
  }
  if (input.mode === "blocked") return finish("discover", "blocked", input.discover.reason ?? "discovery-blocked");
  if (input.mode === "no-work") return finish("discover", "no-work", "no-work");
  if (input.mode === "deferred" && input.discover.result === "success" && input.discover.reason === TRANSLATION_COOLDOWN) return finish("discover", "deferred", TRANSLATION_COOLDOWN);
  if (input.publish?.result === "success" && ["released", "retired"].includes(input.publish.outcome ?? "")) return finish("publish", input.publish.outcome as OutcomeResult, input.publish.outcome!);
  return finish("publish", "blocked", "maintenance-cycle-incomplete");
}
export async function writeOutcome(path: string, outcome: MaintenanceOutcome): Promise<void> {
  await writeFile(path, JSON.stringify(parseOutcome(outcome)) + "\n", { encoding: "utf8" });
}

export function rerunGuardName(runId: number, attempt: number): string {
  if (!Number.isSafeInteger(runId) || runId < 1 || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error("maintenance-outcome-identity-invalid");
  return `check-rerun-not-started-${runId}-${attempt}`;
}

if (import.meta.main) {
  const needs = JSON.parse(process.env.OUTCOME_NEEDS ?? "{}") as Record<OutcomeStage, { result: string; outputs?: Record<string, string> }>;
  const admission = needs.discover?.outputs;
  // A partial rerun may reuse old discover outputs, which cannot summarize this attempt.
  const sameAdmission = admission?.admission_attempt !== undefined && admission.admission_attempt === process.env.GITHUB_RUN_ATTEMPT;
  const admittedDebt = sameAdmission ? admission?.ordinary_failures : undefined;
  const input: OutcomeJobs = {
    baseSha: needs.discover?.outputs?.base ?? process.env.GITHUB_SHA ?? "",
    candidateVersion: needs.discover?.outputs?.version ?? "",
    mode: needs.discover?.outputs?.mode ?? "blocked",
    retryBlocked: process.env.RETRY_BLOCKED === "true" && process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && (!admission?.admission_attempt || sameAdmission),
    ordinaryFailures: admittedDebt === "0" ? 0 : admittedDebt === "1" ? 1 : undefined,
    ...Object.fromEntries(STAGES.map(stage => [stage, { result: needs[stage]?.result ?? "skipped", ...needs[stage]?.outputs }])),
    discover: { result: needs.discover?.result ?? "failure", ...needs.discover?.outputs },
  };
  // Re-running only the collector can replay a previous 402/403. No fresh
  // discovery means the workflow cannot have admitted a new translation.
  const staleAdmission = admission?.mode === "prepare" && admission.admission_attempt !== undefined && !sameAdmission;
  const replayedDenial = input.translate?.result === "failure" && isTranslationAccessDenial(input.translate.reason ?? "", "translate");
  const inactive = (job: JobOutcome | undefined) => !job || job.result === "skipped";
  const noNewWork = (inactive(input.prepare) || input.prepare?.result === "success") && (inactive(input.translate) || replayedDenial)
    && inactive(input.verify) && inactive(input.publish);
  const outcome = staleAdmission && input.discover.result === "success" && noNewWork
    ? parseOutcome({ schemaVersion: 1, baseSha: input.baseSha, candidateVersion: input.candidateVersion, stage: "discover", outcome: "deferred", reason: STALE_ADMISSION, retryable: false })
    : outcomeFromJobs(input);
  for (const stage of STAGES) {
    const result = input[stage]?.result;
    diagnostic("outcome.job", { stage, result: result && ["success", "failure", "cancelled", "skipped"].includes(result) ? result : "unknown" });
  }
  diagnostic("outcome", { version: outcome?.candidateVersion, baseSha: outcome?.baseSha, stage: outcome?.stage, result: outcome?.outcome ?? "no-candidate", retryable: outcome?.retryable, retryBlocked: outcome?.retryBlocked });
  if (outcome) await writeOutcome("maintenance-outcome.json", outcome);
  if (process.env.GITHUB_OUTPUT) {
    const deadline = outcome?.retryAt === undefined ? "" : `retry_at=${outcome.retryAt}\n`;
    const head = outcome?.retrySha === undefined ? "" : `retry_sha=${outcome.retrySha}\n`;
    const timeout = outcome?.stage === "publish" && outcome.outcome === "blocked"
      ? /^check-rerun-not-started:([1-9]\d*):([1-9]\d*)$/.exec(outcome.reason) : null;
    const guard = timeout ? `rerun_guard=${rerunGuardName(Number(timeout[1]), Number(timeout[2]))}\n` : "";
    await appendFile(process.env.GITHUB_OUTPUT, `upload=${outcome !== null}\n${deadline}${head}${guard}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, outcome ? `\n${JSON.stringify(outcome)}\n` : "\nNo candidate selected; outcome artifact intentionally omitted.\n");
}
