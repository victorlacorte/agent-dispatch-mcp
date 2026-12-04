import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { agyAdapter, createAgyParser } from "../src/adapters/agy.ts";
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

async function launchWithLog(log: string, sandbox: DispatchRequest["sandbox"] = "workspace-write") {
  const h = await setup();
  const cwd = await realpath(h.cwd);
  const launch = await agyAdapter.launch(
    { ...h.request, sandbox },
    "p",
    { jobDir: h.jobDir, finalMessage: "" },
    { ...h.config, agy: { ...h.config.agy, readyTimeoutMs: 20 } },
  );
  await writeFile(join(h.jobDir, "agy.log"), log.replaceAll("<cwd>", cwd));
  return launch.ready?.();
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
      allow: ["read_file(*)", `write_file(${extra}/)`, "read_url(*)"],
      deny: ["mcp(*)", `write_file(${cwd}/.git/)`, `write_file(${extra}/.git/)`],
    });
  });

  it("grants no network or extra writes by default, and protects a worktree's .git file", async () => {
    const h = await setup();
    const cwd = await realpath(h.cwd);
    await writeFile(join(cwd, ".git"), "gitdir: /elsewhere\n");
    const launch = await agyAdapter.launch(
      h.request,
      "p",
      { jobDir: h.jobDir, finalMessage: "" },
      h.config,
    );
    expect(launch.args).not.toContain("--add-dir");
    const settings = JSON.parse(await readFile(join(h.jobDir, "agy-settings.json"), "utf8"));
    expect(settings.permissions).toEqual({
      allow: ["read_file(*)"],
      deny: ["mcp(*)", `write_file(${cwd}/.git)`],
    });
  });

  it("refuses paths that could change the meaning of a permission rule", async () => {
    const h = await setup();
    const odd = join(h.root, "a*");
    await mkdir(odd);
    await expect(
      agyAdapter.launch(
        { ...h.request, writableDirs: [odd] },
        "p",
        { jobDir: h.jobDir, finalMessage: "" },
        h.config,
      ),
    ).rejects.toThrow(/cannot safely express/);
    expect(agyAdapter.validate({ ...h.request, writableDirs: [odd] })).toMatch(
      /cannot safely express/,
    );
    expect(agyAdapter.validate({ ...h.request, cwd: odd })).toMatch(/cannot safely express/);
  });

  describe("readiness", () => {
    const sandboxLine = "Print mode: enabling terminal sandbox for this session\n";
    it("passes once the deny rules and the sandbox line are logged", async () => {
      const settings =
        "CLI settings initialized: permissions=&{Allow:[read_file(*)] Deny:[mcp(*) write_file(<cwd>/.git/)] Ask:[]}, toolPermission=proceed-in-sandbox\n";
      expect(await launchWithLog(settings + sandboxLine)).toBeUndefined();
    });

    it("fails without the sandbox line", async () => {
      expect(await launchWithLog("CLI settings initialized: permissions=<nil>\n")).toMatch(
        /^sandbox not enabled: .* within 20ms$/,
      );
    });

    it("fails when a deny rule is not in effect, even if it is listed as allowed", async () => {
      const settings =
        "CLI settings initialized: permissions=&{Allow:[mcp(*)] Deny:[write_file(<cwd>/.git/)] Ask:[]}, toolPermission=x\n";
      expect(await launchWithLog(settings + sandboxLine)).toMatch(
        /^policy not applied: .*mcp\(\*\)$/,
      );
    });

    it.each([
      ["workspace-write", "mcp(*)", "write_file(<cwd>/.git/)"],
      ["read-only", "mcp(*) write_file(<cwd>/)", "write_file(*)"],
      ["read-only", "mcp(*) write_file(*)", "write_file(<cwd>/)"],
    ] as const)("fails in %s when only %s is denied", async (sandbox, logged, missing) => {
      const settings = `CLI settings initialized: permissions=&{Allow:[] Deny:[${logged}] Ask:[]}, toolPermission=x\n`;
      const failure = await launchWithLog(settings + sandboxLine, sandbox);
      expect(failure).toMatch(/^policy not applied/);
      expect(failure?.replaceAll(/write_file\(\/.*?\/repo\//g, "write_file(<cwd>/")).toMatch(
        new RegExp(`deny rules ${RegExp.escape(missing)}$`),
      );
    });

    it("passes in read-only when its deny rules are logged", async () => {
      const settings =
        "CLI settings initialized: permissions=&{Allow:[read_file(*)] Deny:[mcp(*) write_file(<cwd>/) write_file(*)] Ask:[]}, toolPermission=x\n";
      expect(await launchWithLog(settings + sandboxLine, "read-only")).toBeUndefined();
    });

    it("fails when the effective rules are not logged", async () => {
      expect(await launchWithLog(sandboxLine)).toMatch(/^sandbox not enabled/);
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

  it("parses an interrupted run as incomplete, with the usage so far", async () => {
    const parser = createAgyParser();
    const fixture = await readFile(
      join(import.meta.dirname, "fixtures", "agy", "interrupted.jsonl"),
      "utf8",
    );
    for (const line of fixture.split("\n")) parser.push(line);
    const parsed = parser.result();
    expect(parsed).toMatchObject({
      completed: false,
      error: "interrupted",
      usage: { inputTokens: 141283, cachedInputTokens: 107004, reasoningOutputTokens: 1714 },
    });
    expect(parsed.finalMessage).toBeUndefined();
  });

  it("enriches from transcript steps, deferring to a result event's usage", async () => {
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
    const { effort: _effort, ...noEffort } = h.request;
    // No result event: the transcript sum replaces provisional step usage.
    const killed = {
      completed: false,
      warnings: [],
      sessionId,
      usage: { source: "reported" as const, inputTokens: 1 },
    };
    expect(await agyAdapter.enrich(killed, h.config, noEffort)).toEqual({
      sessionLog: transcript,
      sessionUsage: { inputTokens: 10463, cachedInputTokens: 15, outputTokens: 6 },
      observed: { model: "gemini-3.8-flash-low" },
    });
    // With a result event, its usage stands; the resolved id matches model plus effort.
    expect(await agyAdapter.enrich({ ...killed, completed: true }, h.config, h.request)).toEqual({
      sessionLog: transcript,
      observed: { model: "gemini-3.8-flash", effort: "low" },
    });
  });
});
