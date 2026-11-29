import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { chmod, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { DEPTH_ENV } from "../config.ts";
import type { DispatchRequest, Usage } from "../types.ts";
import type { Enrichment, EventParser, ParsedRun, WorkerAdapter } from "./types.ts";

const execFileAsync = promisify(execFile);
const SANDBOX_LINE = "Print mode: enabling terminal sandbox for this session";
const permissionRules = (rulePaths: string[], action: string) =>
  rulePaths.map((path) => `${action}(${path.endsWith("/") ? path : `${path}/`})`);

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseObject(line: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function mappedUsage(raw: Record<string, unknown>): Omit<Usage, "source"> {
  const usage: Omit<Usage, "source"> = {};
  const input = raw.input_tokens;
  const cache = raw.cache_read_tokens;
  const output = raw.output_tokens;
  const thinking = raw.thinking_tokens;
  if (typeof input === "number" && Number.isFinite(input))
    usage.inputTokens = input + (typeof cache === "number" && Number.isFinite(cache) ? cache : 0);
  if (typeof cache === "number" && Number.isFinite(cache)) usage.cachedInputTokens = cache;
  if (typeof output === "number" && Number.isFinite(output)) usage.outputTokens = output;
  if (typeof thinking === "number" && Number.isFinite(thinking)) {
    usage.reasoningOutputTokens = thinking;
  }
  return usage;
}

function addUsage(
  previous: Omit<Usage, "source"> | undefined,
  next: Omit<Usage, "source">,
): Omit<Usage, "source"> {
  const total = { ...previous };
  for (const key of [
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "reasoningOutputTokens",
  ] as const) {
    const value = next[key];
    if (value !== undefined) total[key] = (total[key] ?? 0) + value;
  }
  return total;
}

export function createAgyParser(): EventParser {
  let sessionId: string | undefined;
  let usage: Omit<Usage, "source"> | undefined;
  let completed = false;
  let error: string | undefined;
  let finalMessage: string | undefined;
  return {
    push(line) {
      const event = parseObject(line);
      if (!event) return;
      if (event.event === "init" && typeof event.conversation_id === "string") {
        sessionId = event.conversation_id;
        return;
      }
      if (event.event === "step_update") {
        const step = asObject(event.step_update);
        const increment = asObject(step?.usage);
        if (increment) usage = addUsage(usage, mappedUsage(increment));
        return;
      }
      if (event.event !== "result") return;
      const result = asObject(event.result);
      if (!result) return;
      const deniedActions = Array.isArray(result.denied_actions) ? result.denied_actions : [];
      const denied = deniedActions
        .map((item) => asObject(item)?.action)
        .filter((action): action is string => typeof action === "string");
      if (result.status === "SUCCESS" && deniedActions.length === 0) {
        completed = true;
        if (typeof result.response === "string") finalMessage = result.response;
      } else if (result.status === "SUCCESS") {
        error = `blocked by permission policy: ${denied.length ? denied.join(", ") : "unknown action"}`;
      } else if (typeof result.error === "string") {
        error = result.error;
      }
      const terminalUsage = asObject(result.usage);
      if (terminalUsage) usage = mappedUsage(terminalUsage);
    },
    result() {
      const parsed: ParsedRun = { completed, warnings: [] };
      if (sessionId) parsed.sessionId = sessionId;
      if (usage) parsed.usage = { source: "reported", ...usage };
      if (error) parsed.error = error;
      if (finalMessage !== undefined) parsed.finalMessage = finalMessage;
      return parsed;
    },
  };
}

async function waitForSandbox(
  logPath: string,
  timeoutMs: number,
  pollMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const log = await readFile(logPath, "utf8").catch(() => "");
    if (log.includes(SANDBOX_LINE)) return undefined;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))),
    );
  }
  return `sandbox not enabled: agy did not report enabling its terminal sandbox within ${Math.ceil(timeoutMs / 1000)}s`;
}

/** Adapter factory exposes readiness timing for deterministic tests. */
export function createAgyAdapter(readyTimeoutMs = 3_000, readyPollMs = 100): WorkerAdapter {
  return {
    harness: "agy",
    validate(_request: DispatchRequest) {
      return undefined;
    },
    cancelSignal: "SIGINT",
    async version(config) {
      try {
        const { stdout } = await execFileAsync(config.agy.bin, ["--version"], { timeout: 10_000 });
        return stdout.trim() || undefined;
      } catch {
        return undefined;
      }
    },
    async launch(request, prompt, paths, config) {
      const cwd = await realpath(request.cwd);
      const writableDirs = await Promise.all(
        (request.writableDirs ?? []).map((dir) => realpath(dir)),
      );
      const allow = ["read_file(*)"];
      if (request.sandbox === "workspace-write") {
        allow.push(...permissionRules([cwd, ...writableDirs], "write_file"));
        if (request.network) allow.push("read_url(*)");
      }
      const deny = ["mcp(*)"];
      if (request.sandbox === "workspace-write") {
        deny.push(`write_file(${join(cwd, ".git")}/)`);
      } else {
        deny.push(`write_file(${cwd}/)`, "write_file(*)");
      }
      const settingsPath = join(paths.jobDir, "agy-settings.json");
      await writeFile(
        settingsPath,
        `${JSON.stringify({
          agentMode: "accept-edits",
          toolPermission: "proceed-in-sandbox",
          enableTerminalSandbox: true,
          allowNonWorkspaceAccess: false,
          permissions: { allow, deny },
        })}\n`,
        { mode: 0o600 },
      );
      await chmod(settingsPath, 0o600);
      const logPath = join(paths.jobDir, "agy.log");
      return {
        command: config.agy.bin,
        args: [
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--model",
          request.model,
          ...(request.effort === undefined ? [] : ["--effort", request.effort]),
          "--sandbox",
          "--mode",
          "accept-edits",
          "--disable-slash-commands",
          "--settings",
          settingsPath,
          "--log-file",
          logPath,
          ...writableDirs.flatMap((dir) => ["--add-dir", dir]),
        ],
        env: { [DEPTH_ENV]: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        stdin: `${JSON.stringify({ event: "user", message: { content: [{ type: "text", text: prompt }] } })}\n`,
        ready: () => waitForSandbox(logPath, readyTimeoutMs, readyPollMs),
      };
    },
    createParser: createAgyParser,
    async enrich(parsed, config) {
      if (!parsed.sessionId || !/^[0-9a-f-]{36}$/i.test(parsed.sessionId)) return {};
      const path = join(
        config.agy.home,
        "brain",
        parsed.sessionId,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      );
      try {
        const enrichment: Enrichment = { sessionLog: path };
        let totals: Omit<Usage, "source"> | undefined;
        const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
        for await (const line of lines) {
          const step = parseObject(line);
          if (!step) continue;
          const raw = {
            ...(typeof step.input_tokens === "number" ? { input_tokens: step.input_tokens } : {}),
            ...(typeof step.output_tokens === "number"
              ? { output_tokens: step.output_tokens }
              : {}),
            ...(typeof step.cache_read_tokens === "number"
              ? { cache_read_tokens: step.cache_read_tokens }
              : {}),
          };
          if (Object.keys(raw).length) totals = addUsage(totals, mappedUsage(raw));
          if (typeof step.model === "string") enrichment.observed = { model: step.model };
        }
        if (totals) {
          delete totals.reasoningOutputTokens;
          enrichment.sessionUsage = totals;
        }
        return enrichment;
      } catch {
        return {};
      }
    },
  };
}

const configuredReadyTimeout = Number(process.env.AGENT_DISPATCH_AGY_READY_TIMEOUT_MS);
export const agyAdapter = createAgyAdapter(
  Number.isInteger(configuredReadyTimeout) && configuredReadyTimeout > 0
    ? configuredReadyTimeout
    : undefined,
);
