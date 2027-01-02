import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { requestModelJSON } from "../scripts/maintenance/model";

const saved = { key: process.env.MAINTENANCE_API_KEY, base: process.env.MAINTENANCE_BASE_URL, model: process.env.MAINTENANCE_MODEL };
const restore = () => { for (const [key, value] of Object.entries({ MAINTENANCE_API_KEY: saved.key, MAINTENANCE_BASE_URL: saved.base, MAINTENANCE_MODEL: saved.model })) value === undefined ? delete process.env[key] : process.env[key] = value; };
afterEach(restore);

async function server(response: string | ((request: Request) => Response | Promise<Response>), init?: { status?: number }) {
  const instance = Bun.serve({ port: 0, fetch(request) {
    return typeof response === "function" ? response(request) : new Response(response, { status: init?.status ?? 200, headers: { "content-type": "application/json" } });
  }});
  return { instance, url: `http://127.0.0.1:${instance.port}/v1` };
}
function configure(url: string) { process.env.MAINTENANCE_API_KEY = "secret"; process.env.MAINTENANCE_BASE_URL = url; process.env.MAINTENANCE_MODEL = "test-model"; }
const messages = [{ role: "user" as const, content: "translate" }];

describe("strict model JSON client", () => {
  test("reports a 403 without exposing provider data or configuration", async () => {
    const secret = "sensitive-provider-value";
    const { instance, url } = await server(secret, { status: 403 });
    const previousActions = process.env.GITHUB_ACTIONS;
    const previousError = console.error;
    const lines: string[] = [];
    try {
      configure(url);
      process.env.MAINTENANCE_API_KEY = secret;
      process.env.MAINTENANCE_MODEL = secret;
      process.env.GITHUB_ACTIONS = "true";
      console.error = (...args: unknown[]) => { lines.push(args.join(" ")); };
      await expect(requestModelJSON([{ role: "user", content: secret }])).rejects.toThrow("model-http-403");
      const events = lines.filter(line => line.startsWith("maintenance-diagnostic ")).map(line => JSON.parse(line.slice("maintenance-diagnostic ".length)));
      expect(events.some(event => event.operation === "model-attempt" && event.status === 403 && event.result === "failure" && event.attempt === 1)).toBe(true);
      expect(lines.join("\n")).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(url);
    } finally {
      console.error = previousError;
      if (previousActions === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = previousActions;
      instance.stop();
    }
  });

  test("posts the exact OpenAI-compatible envelope and returns exact content bytes/hash", async () => {
    const content = '{"label":"Перевод"}';
    const { instance, url } = await server(request => {
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe("Bearer secret");
      expect(request.headers.get("content-type")).toBe("application/json");
      return request.json().then(body => {
        expect(body).toEqual({ model: "test-model", messages, stream: false });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { headers: { "content-type": "application/json" } });
      });
    });
    try {
      configure(url);
      await expect(requestModelJSON(messages)).resolves.toEqual({ value: { label: "Перевод" }, bytes: content, sha256: createHash("sha256").update(content).digest("hex") });
    } finally { instance.stop(); }
  });

  test("a pause after HTTP 429 stops the transport retry without exporting the local model key", async () => {
    const seen: (string | null)[] = [];
    const { instance, url } = await server(request => {
      seen.push(request.headers.get("authorization"));
      return new Response(null, {status: 429});
    });
    try {
      configure("http://127.0.0.1:1/v1");
      const config = { MAINTENANCE_API_KEY: "local-only", MAINTENANCE_MODEL: "local-model", MAINTENANCE_BASE_URL: url };
      await expect(requestModelJSON(messages, { config, beforeAttempt: async () => {
        expect(process.env.MAINTENANCE_API_KEY).toBe("secret");
        if (seen.length) throw Error("maintenance-paused");
      } })).rejects.toThrow("maintenance-paused");
      expect(seen).toEqual(["Bearer local-only"]);
      await expect(requestModelJSON(messages, {config: {}, beforeAttempt: async () => {}})).rejects.toThrow("model-config-missing");
    } finally { instance.stop(); }
  });

  test("an explicit 404 releases its reservation before the retry guard and never books the refused retry", async () => {
    const effects: string[] = [];
    const { instance, url } = await server(() => {
      effects.push("send");
      return new Response(null, {status: 404});
    });
    try {
      const config = { MAINTENANCE_API_KEY: "local-only", MAINTENANCE_MODEL: "local-model", MAINTENANCE_BASE_URL: url };
      await expect(requestModelJSON(messages, {
        config, beforeAttempt: async () => {
          effects.push("guard");
          if (effects.includes("send")) throw new Error("candidate-source-drift");
        },
        reservation: {begin: () => effects.push("reserve"), reject: () => effects.push("clear")},
      })).rejects.toThrow("candidate-source-drift");
      expect(effects).toEqual(["guard", "reserve", "send", "clear", "guard"]);
    } finally { instance.stop(); }
  });

  test("a dropped local response does not authorize another paid request", async () => {
    const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("lost response"));
    try {
      await expect(requestModelJSON(messages, {
        config: { MAINTENANCE_API_KEY: "local-only", MAINTENANCE_MODEL: "local-model", MAINTENANCE_BASE_URL: "http://127.0.0.1:1/v1" },
        beforeAttempt: async () => {},
      })).rejects.toThrow("model-result-unconfirmed");
      expect(network).toHaveBeenCalledTimes(1);
    } finally { network.mockRestore(); }
  });
  test("rejects credentials, query/fragment, non-loopback HTTP and duplicate JSON keys", async () => {
    for (const base of ["http://user:pass@127.0.0.1:1/v1", "http://127.0.0.1:1/v1?x=1", "http://127.0.0.1:1/v1#x", "http://example.com/v1"]) {
      process.env.MAINTENANCE_API_KEY = "secret"; process.env.MAINTENANCE_BASE_URL = base; process.env.MAINTENANCE_MODEL = "m";
      await expect(requestModelJSON(messages)).rejects.toThrow();
    }
    const { instance, url } = await server('{"choices":[{"message":{"content":"{\\"x\\":1,\\"x\\":2}"}}]}');
    try { configure(url); await expect(requestModelJSON(messages)).rejects.toThrow(); } finally { instance.stop(); }
  });

  test("rejects refusal/tool calls, HTTP errors, redirects, and oversized responses", async () => {
    for (const response of [
      JSON.stringify({ choices: [{ message: { refusal: "no" } }] }),
      JSON.stringify({ choices: [{ message: { content: "{}", tool_calls: [{ id: "call_1", type: "function", function: { name: "x", arguments: "{}" } }] } }] }),
    ]) {
      const { instance, url } = await server(response);
      try { configure(url); await expect(requestModelJSON(messages)).rejects.toThrow(); } finally { instance.stop(); }
    }
    const error = await server("provider details", { status: 500 });
    try { configure(error.url); await expect(requestModelJSON(messages)).rejects.toThrow(/model-http-500/); } finally { error.instance.stop(); }
  });
});
