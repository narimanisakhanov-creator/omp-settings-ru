import type { ControllerPolicy } from "./contracts";
import type { HostedGitHub } from "./actions-github";
import { asRecord, readNumber, readString } from "./json";
import { MACOS_CAPACITY_COOLDOWN, rerunGuardName } from "./outcome";

/**
 * Восстановление обязательного прогона `check.yml` на точном коммите.
 *
 * Контракт: доказательством служит **завершённый успешный** прогон `push`-события на этом SHA и полный набор
 * обязательных job-ов последней попытки. Всё остальное — либо ожидание, либо отказ.
 *
 * Повтор разрешён только как `rerun --failed` того же прогона. Бюджет восстанавливается по истории попыток
 * GitHub. Только доказанная нехватка macOS-раннеров не расходует обычную попытку; у неё отдельный предел.
 *
 * Отказы, которые нельзя обойти: `action_required`, отсутствующий workflow, neutral/skipped обязательный job,
 * чужой репозиторий/SHA/ветка. Они блокируют кандидата до вмешательства человека.
 */

/** Исходная попытка и два повтора для обычных ошибок. */
export const MAX_RUN_ATTEMPTS = 3;
const MAX_CAPACITY_RERUNS = 6;
const CAPACITY_COOLDOWN_MS = 60 * 60_000;

export class MacosCapacityCooldown extends Error {
  constructor(readonly retryAt: number, readonly retrySha: string) { super(MACOS_CAPACITY_COOLDOWN); }
}

/** Повторный POST не отправляется, пока не истёк этот срок наблюдения за новым attempt. */
const RERUN_OBSERVATION_MS = 60_000;
const POLL_INTERVAL_MS = 15_000;

export interface BoundRun {
  readonly id: number;
  readonly attempt: number;
  readonly status: string;
  readonly conclusion: string;
  readonly headSha: string;
  readonly headBranch: string;
}

/** Прогоны `check.yml` этого репозитория на точном SHA и ветке; чужие значения отбрасываются. */
function boundRuns(
  rows: readonly Record<string, unknown>[], repository: string, sha: string, branch: string,
): readonly BoundRun[] {
  const runs: BoundRun[] = [];
  for (const row of rows) {
    if (readString(row, "path") !== ".github/workflows/check.yml") continue;
    if (readString(row, "event") !== "push") continue;
    if (asRecord(row.repository)?.full_name !== repository) continue;
    if (readString(row, "head_sha") !== sha) continue;
    if (readString(row, "head_branch") !== branch) continue;
    const id = readNumber(row, "id");
    const attempt = readNumber(row, "run_attempt");
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0
      || attempt === undefined || !Number.isSafeInteger(attempt) || attempt <= 0) throw new Error(`check-run-binding-invalid:${id ?? 0}`);
    if (runs.some(run => run.id === id)) throw new Error(`check-run-ambiguous:${sha}`);
    runs.push({
      id, attempt,
      status: readString(row, "status") ?? "",
      conclusion: readString(row, "conclusion") ?? "",
      headSha: sha, headBranch: branch,
    });
  }
  return runs.sort((left, right) => right.id - left.id);
}

/** Неполная выдача не доказывает отсутствие других ошибок. Успешные jobs могут быть переиспользованы. */
async function capacityCancellation(github: HostedGitHub, run: BoundRun, attempt: number): Promise<number | undefined> {
  const root = `repos/${github.policy.repository}`;
  const path = `${root}/actions/runs/${run.id}/attempts/${attempt}/jobs?filter=all`;
  const seen = new Set<number>();
  let total: number | undefined;
  let latest: number | undefined;
  for (let page = 1; page <= 100; page++) {
    const response = asRecord(await github.api(`${path}&per_page=100&page=${page}`).catch(() => undefined));
    const jobs = response?.jobs;
    total ??= readNumber(response, "total_count");
    if (!total || !Number.isSafeInteger(total) || response?.total_count !== total || !Array.isArray(jobs)
      || jobs.length !== Math.min(100, total - seen.size)) return undefined;
    for (const raw of jobs) {
      const job = asRecord(raw);
      const id = readNumber(job, "id");
      const origin = readNumber(job, "run_attempt");
      if (!job || !id || !Number.isSafeInteger(id) || id < 1 || seen.has(id) || job.run_id !== run.id
        || job.head_sha !== run.headSha || job.status !== "completed" || !origin || !Number.isSafeInteger(origin)
        || origin < 1 || origin > attempt) return undefined;
      seen.add(id);
      if (job.conclusion === "success") continue;
      if (origin !== attempt || job.conclusion !== "cancelled" || job.runner_id !== 0 || job.runner_name !== ""
        || !Array.isArray(job.steps) || job.steps.length !== 0 || !Array.isArray(job.labels) || job.labels.length !== 1
        || (job.labels[0] !== "macos-15" && job.labels[0] !== "macos-26")
        || !/^check \(macos-15, \d+\.\d+\.\d+\)$/.test(readString(job, "name") ?? "")) return undefined;
      const time = readString(job, "completed_at") ?? "";
      const completed = Date.parse(time);
      if (!Number.isFinite(completed)) return undefined;
      const iso = new Date(completed).toISOString();
      if (time !== iso && time !== iso.replace(".000Z", "Z")) return undefined;
      const annotations = await github.list(`${root}/check-runs/${id}/annotations`).catch(() => undefined);
      if (!annotations) return undefined;
      let acquisitionFailure = false;
      let capacityNotice = false;
      for (const note of annotations) {
        if (note.annotation_level === "failure") {
          if (note.path !== ".github" || note.message !== "The job was not acquired by Runner of type hosted even after multiple attempts") return undefined;
          acquisitionFailure = true;
        } else if (note.path === ".github" && note.annotation_level === "notice"
          && note.message === "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.") capacityNotice = true;
      }
      if (!acquisitionFailure || !capacityNotice) return undefined;
      if (latest === undefined || completed > latest) latest = completed;
    }
    if (seen.size === total) break;
  }
  if (latest === undefined || seen.size !== total) return undefined;
  // Даже при отмене всех macOS jobs сам workflow мог завершиться по таймауту.
  const workflow = attempt === run.attempt ? run
    : await readRun(github, run.id, attempt, run.headSha, run.headBranch).catch(() => undefined);
  if (workflow?.status !== "completed" || (workflow.conclusion !== "failure" && workflow.conclusion !== "cancelled")) return undefined;
  return latest;
}

export async function checkRetryDecision(github: HostedGitHub, run: BoundRun): Promise<"retry" | { readonly retryAt: number; readonly retrySha: string } | "exhausted"> {
  if (run.attempt >= MAX_RUN_ATTEMPTS + MAX_CAPACITY_RERUNS) return "exhausted";
  let ordinary = 0;
  let capacity = 0;
  let retryAt: number | undefined;
  for (let attempt = run.attempt; attempt > 0; attempt--) {
    const completed = attempt === run.attempt && run.conclusion === "timed_out"
      ? undefined : await capacityCancellation(github, run, attempt);
    if (completed === undefined) {
      if (++ordinary >= MAX_RUN_ATTEMPTS) return "exhausted";
    } else {
      if (++capacity > MAX_CAPACITY_RERUNS) return "exhausted";
      if (attempt === run.attempt) retryAt = completed + CAPACITY_COOLDOWN_MS;
    }
    // Не читаем более старые попытки, если они уже не могут исчерпать ни один бюджет.
    const remaining = attempt - 1;
    if (ordinary + remaining < MAX_RUN_ATTEMPTS && capacity + remaining <= MAX_CAPACITY_RERUNS) break;
  }
  return retryAt !== undefined && Date.now() < retryAt ? { retryAt, retrySha: run.headSha } : "retry";
}

// The controller's base may change after merge. The check run and attempt do not.
async function assertNoUnconfirmedRerun(github: HostedGitHub, run: BoundRun): Promise<void> {
  const root = `repos/${github.policy.repository}/actions`;
  const name = rerunGuardName(run.id, run.attempt);
  const page = asRecord(await github.api(`${root}/artifacts?name=${name}&per_page=100&page=1`));
  const artifacts = page?.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length > 100 || artifacts.length !== page?.total_count) throw new Error("check-rerun-history-incomplete");
  for (const raw of artifacts) {
    const artifact = asRecord(raw);
    const origin = asRecord(artifact?.workflow_run);
    const id = readNumber(origin, "id");
    if (artifact?.name !== name || !origin || !id || !Number.isSafeInteger(id) || id < 1) throw new Error("check-rerun-history-invalid");
    if (origin.head_branch !== "main" || origin.head_repository_id !== origin.repository_id) continue;
    const producer = asRecord(await github.api(`${root}/runs/${id}`));
    const repository = asRecord(producer?.repository);
    if (!producer || producer.id !== id || producer.head_sha !== origin.head_sha || producer.head_branch !== origin.head_branch
      || repository?.full_name !== github.policy.repository || repository.id !== origin.repository_id
      || asRecord(producer.head_repository)?.full_name !== github.policy.repository) throw new Error("check-rerun-history-invalid");
    if (producer.path === ".github/workflows/upstream-watch.yml" && (producer.event === "schedule" || producer.event === "workflow_dispatch")) {
      throw new Error(`check-rerun-unconfirmed:${run.id}:${run.attempt}`);
    }
  }
}

/** Значение для сводки: только печатаемые символы, ограниченная длина, без управляющих последовательностей. */
function sanitized(value: string): string {
  return value.replace(/[^\x20-\x7E\u00A0-\uFFFF]/g, "?").slice(0, 120);
}

async function writeSummary(lines: readonly string[]): Promise<void> {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  const existing = await Bun.file(path).exists() ? await Bun.file(path).text() : "";
  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await Bun.write(path, `${existing}${prefix}${lines.join("\n")}\n`, { createPath: true });
}

/**
 * Неуспешные job-ы и шаги попытки: имя, идентификатор и вывод шага. Содержимое логов не копируется, поэтому
 * в сводку не могут попасть токены или сырой stderr.
 */
async function failedJobSummary(github: HostedGitHub, run: BoundRun): Promise<readonly string[]> {
  const root = `repos/${github.policy.repository}`;
  const jobs = await github.list(`${root}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?filter=all`, "jobs");
  const lines = [`- run ${run.id} attempt ${run.attempt} (${sanitized(run.conclusion)})`];
  for (const job of jobs) {
    if (readString(job, "conclusion") === "success") continue;
    const name = sanitized(readString(job, "name") ?? "");
    const id = readNumber(job, "id") ?? 0;
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const failedSteps = steps
      .map(asRecord)
      .filter((step): step is Record<string, unknown> => step !== undefined)
      .filter(step => {
        const conclusion = readString(step, "conclusion");
        return conclusion !== undefined && conclusion !== "success" && conclusion !== "skipped";
      })
      .map(step => `${sanitized(readString(step, "name") ?? "")}(${sanitized(readString(step, "conclusion") ?? "")})`);
    lines.push(`  - ${name} [${id}] ${sanitized(readString(job, "conclusion") ?? "")}${failedSteps.length > 0 ? `: ${failedSteps.join(", ")}` : ""}`);
  }
  return lines;
}

async function readRun(github: HostedGitHub, runId: number, attempt: number, sha: string, branch: string): Promise<BoundRun | undefined> {
  const root = `repos/${github.policy.repository}`;
  const raw = asRecord(await github.api(`${root}/actions/runs/${runId}/attempts/${attempt}`));
  if (!raw) return undefined;
  if (readNumber(raw, "id") !== runId || readNumber(raw, "run_attempt") !== attempt
    || readString(raw, "path") !== ".github/workflows/check.yml" || readString(raw, "event") !== "push"
    || asRecord(raw.repository)?.full_name !== github.policy.repository || readString(raw, "head_sha") !== sha
    || readString(raw, "head_branch") !== branch) throw new Error(`check-run-binding-invalid:${runId}`);
  return {
    id: runId,
    attempt,
    status: readString(raw, "status") ?? "",
    conclusion: readString(raw, "conclusion") ?? "",
    headSha: sha,
    headBranch: branch,
  };
}

/**
 * Дождаться успешного обязательного прогона на `sha`, при необходимости повторив **только упавшие** job-ы.
 *
 * Возвращает управление лишь тогда, когда обязательный набор подтверждён; любой иной исход — исключение с
 * точным кодом, который попадёт в сводку и outcome.
 */
export async function ensureCheckRun(
  github: HostedGitHub, sha: string, versions: readonly string[], branch: string,
): Promise<void> {
  const policy: ControllerPolicy = github.policy;
  const root = `repos/${policy.repository}`;
  let deadline = Date.now() + policy.deadlinesMs.checks;
  let lastRun: BoundRun | undefined;
  while (Date.now() < deadline) {
    const rows = await github.list(`${root}/actions/runs?head_sha=${sha}`, "workflow_runs");
    const runs = boundRuns(rows, policy.repository, sha, branch);
    const run = runs[0];
    if (!run) {
      await Bun.sleep(POLL_INTERVAL_MS);
      continue;
    }
    if (lastRun && (run.id < lastRun.id || (run.id === lastRun.id && run.attempt < lastRun.attempt))) {
      await Bun.sleep(POLL_INTERVAL_MS);
      continue;
    }
    if (lastRun?.id !== run.id || lastRun.attempt !== run.attempt) deadline = Date.now() + policy.deadlinesMs.checks;
    lastRun = run;
    if (run.status !== "completed") {
      // Активный прогон не отменяется: он и есть единственный источник доказательства для этого SHA.
      await Bun.sleep(POLL_INTERVAL_MS);
      continue;
    }
    if (run.conclusion === "success") {
      const verdict = github.checks.requiredChecksPassed(await github.checks.checksFor(sha), sha, versions, run);
      if (verdict.ok) return;
      if (verdict.reason.startsWith("check-pending:")) { await Bun.sleep(POLL_INTERVAL_MS); continue; }
      // Успешный workflow при неполном/чужом обязательном наборе — блокировка, а не ожидание.
      throw new Error(verdict.reason);
    }
    if (!["failure", "cancelled", "timed_out"].includes(run.conclusion)) {
      // action_required, startup_failure, stale, neutral: разрешений и состояния workflow недостаточно.
      throw new Error(`check-run-blocked:${run.conclusion}:${run.id}`);
    }
    const decision = await checkRetryDecision(github, run);
    if (typeof decision === "object") throw new MacosCapacityCooldown(decision.retryAt, decision.retrySha);
    if (decision === "exhausted") throw new Error(`candidate-checks-retries-exhausted:${run.id}`);
    await assertNoUnconfirmedRerun(github, run);
    const summary = await failedJobSummary(github, run);
    await writeSummary(["## Failed required checks", "", ...summary]);
    try {
      await github.command(["run", "rerun", String(run.id), "--repo", policy.repository, "--failed"], true);
    } catch {
      // A rejected POST (including already-running) has the same observation contract.
      // Only an actual API attempt advances the budget; never resend this POST.
    }
    const observedAt = Date.now();
    let started = false;
    while (Date.now() - observedAt < RERUN_OBSERVATION_MS) {
      const observed = await readRun(github, run.id, run.attempt + 1, sha, branch).catch(error => {
        if (error instanceof Error && error.message.startsWith("check-run-binding-invalid:")) throw error;
        return undefined;
      });
      if (observed && observed.attempt > run.attempt) {
        lastRun = observed;
        deadline = Date.now() + policy.deadlinesMs.checks;
        started = true;
        break;
      }
      await Bun.sleep(POLL_INTERVAL_MS);
    }
    if (!started) throw new Error(`check-rerun-not-started:${run.id}:${run.attempt}`);
  }
  throw new Error(lastRun ? `candidate-checks-timeout:${lastRun.id}` : `check-run-missing:${sha}`);
}
