import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { agyAdapter, createAgyAdapter, createAgyParser } from "../src/adapters/agy.ts";
import type { DispatchRequest } from "../src/types.ts";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agy-adapter-"));
  const cwd = join(root, "repo");
  const extra = join(root, "extra");
  const jobDir = join(root, "job");
  await Promise.all([mkdir(cwd), mkdir(extra), mkdir(jobDir)]);
  const config = loadConfig({ AGENT_DISPATCH_AGY_HOME: join(root, "agy-home") });
  const request: DispatchRequest = {
    harness: "agy",
    model: "gemini-3.8-flash",
    effort: "low",
    sandbox: "workspace-write",
    cwd,
    timeoutSeconds: 20,
    label: "test",
  };
  return { root, cwd, extra, jobDir, config, request };
}

describe("agy adapter", () => {
  it("creates read-only launch settings and sends the prompt as one stream-json line", async () => {
    const h = await setup();
    const cwd = await realpath(h.cwd);
    const { effort: _effort, ...readOnlyRequest } = h.request;
    const launch = await agyAdapter.launch(
      { ...readOnlyRequest, sandbox: "read-only" },
      "hello\nworld",
      { jobDir: h.jobDir, finalMessage: join(h.jobDir, "final-message.md") },
      h.config,
    );
    expect(launch.args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-3.8-flash",
      "--sandbox",
      "--mode",
      "accept-edits",
      "--disable-slash-commands",
      "--settings",
      join(h.jobDir, "agy-settings.json"),
      "--log-file",
      join(h.jobDir, "agy.log"),
    ]);
    expect(launch.stdin).toBe(
      `${JSON.stringify({ event: "user", message: { content: [{ type: "text", text: "hello\nworld" }] } })}\n`,
    );
    expect(launch.env).toEqual({ AGENT_DISPATCH_DEPTH: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    const settings = JSON.parse(await readFile(join(h.jobDir, "agy-settings.json"), "utf8"));
    expect(settings).toEqual({
      agentMode: "accept-edits",
      toolPermission: "proceed-in-sandbox",
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: ["read_file(*)"],
        deny: ["mcp(*)", `write_file(${cwd}/)`, "write_file(*)"],
      },
    });
    expect((await stat(join(h.jobDir, "agy-settings.json"))).mode & 0o777).toBe(0o600);
    await writeFile(
      join(h.jobDir, "agy.log"),
      "Print mode: enabling terminal sandbox for this session\n",
    );
    await expect(launch.ready?.()).resolves.toBeUndefined();
    expect(agyAdapter.cancelSignal).toBe("SIGINT");
    expect(agyAdapter.validate(h.request)).toBeUndefined();
  });

  it("adds writable roots and network policy, with absolute add-dir arguments", async () => {
    const h = await setup();
    const cwd = await realpath(h.cwd);
    const extra = await realpath(h.extra);
    const launch = await agyAdapter.launch(
      { ...h.request, writableDirs: [h.extra], network: true },
      "p",
      { jobDir: h.jobDir, finalMessage: "" },
      h.config,
    );
    expect(launch.args).toContain("--effort");
    expect(launch.args).toContain("low");
    expect(launch.args.slice(-2)).toEqual(["--add-dir", extra]);
    const settings = JSON.parse(await readFile(join(h.jobDir, "agy-settings.json"), "utf8"));
    expect(settings.permissions).toEqual({
      allow: ["read_file(*)", `write_file(${cwd}/)`, `write_file(${extra}/)`, "read_url(*)"],
      deny: ["mcp(*)", `write_file(${join(cwd, ".git")}/)`],
    });
  });

  it("parses success, denial, errors, provisional usage and ignores non-JSON", async () => {
    const parser = createAgyParser();
    parser.push("not json");
    parser.push(JSON.stringify({ event: "init", conversation_id: "fake-session" }));
    parser.push(
      JSON.stringify({
        event: "step_update",
        step_update: {
          usage: { input_tokens: 10, cache_read_tokens: 2, output_tokens: 3, thinking_tokens: 1 },
        },
      }),
    );
    expect(parser.result().usage).toEqual({
      source: "reported",
      inputTokens: 12,
      cachedInputTokens: 2,
      outputTokens: 3,
      reasoningOutputTokens: 1,
    });
    parser.push(
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "done",
          denied_actions: [],
          usage: { input_tokens: 5, cache_read_tokens: 4, output_tokens: 2, thinking_tokens: 1 },
        },
      }),
    );
    expect(parser.result()).toMatchObject({
      completed: true,
      finalMessage: "done",
      usage: { inputTokens: 9, cachedInputTokens: 4, outputTokens: 2, reasoningOutputTokens: 1 },
    });
    const denied = createAgyParser();
    denied.push(
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          denied_actions: [{ action: "write_file" }, { action: "run_command" }],
        },
      }),
    );
    expect(denied.result()).toMatchObject({
      completed: false,
      error: "blocked by permission policy: write_file, run_command",
    });
    const error = createAgyParser();
    error.push(
      JSON.stringify({ event: "result", result: { status: "ERROR", error: "invalid model" } }),
    );
    expect(error.result()).toMatchObject({ completed: false, error: "invalid model" });
  });

  it("enriches from transcript steps and times out when sandbox readiness is absent", async () => {
    const h = await setup();
    const sessionId = "00000000-0000-4000-8000-000000000001";
    const transcript = join(
      h.config.agy.home,
      "brain",
      sessionId,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    await mkdir(join(transcript, ".."), { recursive: true });
    const fixture = await readFile(
      join(import.meta.dirname, "fixtures", "agy", "transcript.jsonl"),
      "utf8",
    );
    await writeFile(transcript, fixture);
    expect(await agyAdapter.enrich({ completed: true, warnings: [], sessionId }, h.config)).toEqual(
      {
        sessionLog: transcript,
        sessionUsage: { inputTokens: 10463, cachedInputTokens: 15, outputTokens: 6 },
        observed: { model: "gemini-3.8-flash-low" },
      },
    );
    const launch = await createAgyAdapter(20, 3).launch(
      h.request,
      "p",
      { jobDir: h.jobDir, finalMessage: "" },
      h.config,
    );
    expect(await launch.ready?.()).toMatch(
      /sandbox not enabled: agy did not report enabling its terminal sandbox within 1s/,
    );
  });
});
