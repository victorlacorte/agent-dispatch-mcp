import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { DEPTH_ENV } from "../config.ts";
import { sleep } from "../process.ts";
import { writePrivateFile } from "../store.ts";
import type { Usage } from "../types.ts";
import type { Enrichment, EventParser, ParsedRun, WorkerAdapter } from "./types.ts";

const execFileAsync = promisify(execFile);
const SANDBOX_LINE = "Print mode: enabling terminal sandbox for this session";
const SETTINGS_LINE = "CLI settings initialized:";
const READY_POLL_MS = 100;
const NO_AUTO_UPDATE = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };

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
      } else {
        error =
          typeof result.error === "string" && result.error
            ? result.error
            : `agy ended with status ${String(result.status)}`;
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

/**
 * Waits until agy's log shows that this job's deny rules are in effect and that the terminal
 * sandbox was requested. agy logs the effective rules before the sandbox line.
 */
async function waitForPolicy(
  logPath: string,
  denyRules: string[],
  timeoutMs: number,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const log = await readFile(logPath, "utf8").catch(() => "");
    const settings = log.split("\n").findLast((line) => line.includes(SETTINGS_LINE));
    if (settings !== undefined && log.includes(SANDBOX_LINE)) {
      const effective = settings.split("Deny:[")[1]?.split("] Ask:")[0] ?? "";
      const missing = denyRules.filter((rule) => !effective.includes(rule));
      return missing.length
        ? `policy not applied: agy did not report the deny rules ${missing.join(", ")}`
        : undefined;
    }
    await sleep(Math.min(READY_POLL_MS, Math.max(1, deadline - Date.now())));
  }
  return `sandbox not enabled: agy did not report its policy and terminal sandbox within ${timeoutMs}ms`;
}

const directory = (path: string) => (path.endsWith("/") ? path : `${path}/`);

/** Rule syntax has no known escaping, so a path with pattern characters could change a rule. */
function unsafeRulePath(paths: string[]): string | undefined {
  const unsafe = paths.find((path) => /[()*?[\]{}]/.test(path));
  return unsafe && `agy permission rules cannot safely express this path: ${unsafe}`;
}

/** Protects `.git` as a directory (or not yet created) and as a linked worktree's pointer file. */
async function gitDenyRule(root: string): Promise<string> {
  const path = join(root, ".git");
  const info = await stat(path).catch(() => undefined);
  return info?.isFile() ? `write_file(${path})` : `write_file(${directory(path)})`;
}

export const agyAdapter: WorkerAdapter = {
  harness: "agy",
  validate(request) {
    return unsafeRulePath([request.cwd, ...(request.writableDirs ?? [])]);
  },
  cancelSignal: "SIGINT",
  async version(config) {
    try {
      const { stdout } = await execFileAsync(config.agy.bin, ["--version"], {
        timeout: 10_000,
        env: { ...process.env, ...NO_AUTO_UPDATE },
      });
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
    // Checked again after resolving symlinks, since the rules use the resolved paths.
    const unsafe = unsafeRulePath([cwd, ...writableDirs]);
    if (unsafe) throw new Error(unsafe);
    const allow = ["read_file(*)"];
    const deny = ["mcp(*)"];
    if (request.sandbox === "workspace-write") {
      // cwd needs no allow rule: accept-edits mode already permits writes there.
      allow.push(...writableDirs.map((dir) => `write_file(${directory(dir)})`));
      if (request.network) allow.push("read_url(*)");
      deny.push(...(await Promise.all([cwd, ...writableDirs].map(gitDenyRule))));
    } else {
      deny.push(`write_file(${directory(cwd)})`, "write_file(*)");
    }
    const settingsPath = join(paths.jobDir, "agy-settings.json");
    await writePrivateFile(
      settingsPath,
      `${JSON.stringify({
        agentMode: "accept-edits",
        toolPermission: "proceed-in-sandbox",
        enableTerminalSandbox: true,
        allowNonWorkspaceAccess: false,
        permissions: { allow, deny },
      })}\n`,
    );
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
      env: { [DEPTH_ENV]: "1", ...NO_AUTO_UPDATE },
      stdin: `${JSON.stringify({ event: "user", message: { content: [{ type: "text", text: prompt }] } })}\n`,
      ready: () => waitForPolicy(logPath, deny, config.agy.readyTimeoutMs),
    };
  },
  createParser: createAgyParser,
  async enrich(parsed, config, request) {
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
        const usage = mappedUsage(step);
        if (Object.keys(usage).length) totals = addUsage(totals, usage);
        if (typeof step.model === "string") {
          // agy reports the resolved id, which carries the requested effort as a suffix.
          enrichment.observed =
            request.effort !== undefined && step.model === `${request.model}-${request.effort}`
              ? { model: request.model, effort: request.effort }
              : { model: step.model };
        }
      }
      // A result event's usage is authoritative and, unlike the transcript, has thinking tokens.
      const hasResult = parsed.completed || parsed.error !== undefined;
      if (totals && !(hasResult && parsed.usage)) enrichment.sessionUsage = totals;
      return enrichment;
    } catch {
      return {};
    }
  },
};
