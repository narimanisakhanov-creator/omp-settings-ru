type DiagnosticField = string | number | boolean | undefined;

// Callers must supply fixed labels, validated identifiers, or scalar measurements.
// Do not pass raw errors, command arguments, URLs, headers, or request/response data.
export function diagnostic(operation: string, fields: Readonly<Record<string, DiagnosticField>>): void {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  const bounded = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, typeof value === "string" && value.length > 256 ? "omitted:too-long" : value]));
  console.error(`maintenance-diagnostic ${JSON.stringify({ operation, ...bounded })}`);
}

// Only fixed route templates may cross the diagnostic boundary; never emit path segments or queries.
export function githubRoute(path: string): string {
  if (path === "user") return "user";
  const match = /^repos\/[^/]+\/[^/]+\/(.*)$/.exec(path.split("?", 1)[0] ?? "");
  const tail = match?.[1] ?? "";
  const patterns: readonly [RegExp, string][] = [
    [/^pulls$/, "pulls"], [/^pulls\/[^/]+\/files$/, "pulls/{number}/files"], [/^pulls\/[^/]+$/, "pulls/{number}"],
    [/^git\/ref\/heads\/.+$/, "git/ref/heads/{ref}"], [/^git\/refs\/heads\/.+$/, "git/refs/heads/{ref}"],
    [/^git\/ref\/tags\/.+$/, "git/ref/tags/{tag}"], [/^git\/tags\/[^/]+$/, "git/tags/{sha}"], [/^git\/refs$/, "git/refs"],
    [/^commits\/[^/]+\/check-runs$/, "commits/{sha}/check-runs"], [/^actions\/runs$/, "actions/runs"],
    [/^actions\/runs\/[^/]+\/attempts\/[^/]+\/jobs$/, "actions/runs/{run_id}/attempts/{attempt}/jobs"],
    [/^actions\/runs\/[^/]+\/attempts\/[^/]+$/, "actions/runs/{run_id}/attempts/{attempt}"],
    [/^actions\/runs\/[^/]+\/jobs$/, "actions/runs/{run_id}/jobs"], [/^actions\/runs\/[^/]+\/artifacts$/, "actions/runs/{run_id}/artifacts"],
    [/^actions\/runs\/[^/]+$/, "actions/runs/{run_id}"], [/^actions\/artifacts\/[^/]+\/zip$/, "actions/artifacts/{artifact_id}/zip"],
    [/^actions\/artifacts\/[^/]+$/, "actions/artifacts/{artifact_id}"], [/^actions\/workflows\/[^/]+\/runs$/, "actions/workflows/{workflow}/runs"],
    [/^releases$/, "releases"], [/^releases\/latest$/, "releases/latest"], [/^releases\/tags\/[^/]+$/, "releases/tags/{tag}"],
    [/^releases\/assets\/[^/]+$/, "releases/assets/{asset_id}"], [/^releases\/[^/]+$/, "releases/{id}"],
    [/^actions\/workflows\/[^/]+\/dispatches$/, "actions/workflows/{workflow}/dispatches"], [/^compare\/.+$/, "compare/{base}...{head}"],
  ];
  const route = patterns.find(([pattern]) => pattern.test(tail))?.[1];
  return route ? `repos/{owner}/{repo}/${route}` : "other";
}

export function githubCommandMetadata(args: readonly string[]): { route: string; method: string } {
  if (args[0] === "api") {
    const index = args.indexOf("--method");
    const candidate = index < 0 ? "GET" : args[index + 1];
    const method = candidate === "POST" || candidate === "PUT" || candidate === "PATCH" || candidate === "DELETE" ? candidate : "GET";
    const path = args.find((value, i) => i > 0 && (value === "user" || value.startsWith("repos/"))) ?? "";
    return { route: githubRoute(path), method };
  }
  if (args[0] === "pr" && (args[1] === "ready" || args[1] === "merge")) return { route: `pr-${args[1]}`, method: "COMMAND" };
  if (args[0] === "run" && (args[1] === "download" || args[1] === "rerun")) return { route: `run-${args[1]}`, method: "COMMAND" };
  if (args[0] === "workflow" && args[1] === "run") return { route: "workflow-run", method: "COMMAND" };
  if (args[0] === "release" && (args[1] === "create" || args[1] === "upload")) return { route: `release-${args[1]}`, method: "COMMAND" };
  return { route: "other", method: "COMMAND" };
}

interface GitHubFailure {
  httpStatus?: number;
  networkCategory?: string;
}

export function githubFailure(stderr: string): GitHubFailure {
  const status = /\(HTTP ([1-5]\d\d)\)/.exec(stderr)?.[1];
  if (status) return { httpStatus: Number(status) };
  if (/could not resolve host|no such host|ENOTFOUND|EAI_AGAIN/i.test(stderr)) return { networkCategory: "dns" };
  if (/connection refused|ECONNREFUSED/i.test(stderr)) return { networkCategory: "connection-refused" };
  if (/connection reset|ECONNRESET/i.test(stderr)) return { networkCategory: "connection-reset" };
  if (/timed out|ETIMEDOUT/i.test(stderr)) return { networkCategory: "timeout" };
  if (/TLS|certificate|SSL/i.test(stderr)) return { networkCategory: "tls" };
  return {};
}

/** Drain a subprocess pipe without retaining unbounded stderr or emitting its text. */
export async function githubStreamFailure(stream: ReadableStream<Uint8Array>): Promise<GitHubFailure> {
  let prefix = "";
  const decoder = new TextDecoder();
  try {
    for await (const bytes of stream) {
      if (prefix.length < 4096) prefix += decoder.decode(bytes.subarray(0, 4096 - prefix.length), { stream: true });
    }
  } catch { return {}; }
  return githubFailure(prefix);
}

/** Log only metadata from response headers; callers retain their own body checks. */
export async function diagnosticDownload(resource: string, url: string, options?: RequestInit): Promise<Response> {
  const started = performance.now();
  try {
    const response = await fetch(url, options);
    diagnostic("download", { resource, phase: response.ok ? "response" : "failure", httpStatus: response.status, elapsedMs: Math.round(performance.now() - started) });
    return response;
  } catch (error) {
    const kind = options?.signal?.aborted ? "timeout-or-abort" : "network";
    diagnostic("download", { resource, phase: "failure", kind, elapsedMs: Math.round(performance.now() - started) });
    throw error;
  }
}
