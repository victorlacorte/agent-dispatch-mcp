/**
 * Live tests against the real Codex and agy CLIs. They consume quota, so they only run with
 * AGENT_DISPATCH_LIVE=1 (`pnpm test:live`). AGENT_DISPATCH_LIVE_MODEL and
 * AGENT_DISPATCH_LIVE_EFFORT select the Codex worker model (defaults: gpt-6-luna, low), and
 * AGENT_DISPATCH_LIVE_AGY_MODEL the agy one (default: gemini-3.8-flash-low).
 *
 * The worker environment is built by `liveEnv`: the real codex needs the developer's PATH,
 * HOME/CODEX_HOME and network settings, while every dispatch setting is set by the test.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobService } from "../src/jobs.ts";
import { sleep } from "../src/process.ts";
import type { DispatchRequest } from "../src/types.ts";
import { liveEnv } from "./helpers.ts";

const live = process.env.AGENT_DISPATCH_LIVE === "1";
const model = process.env.AGENT_DISPATCH_LIVE_MODEL ?? "gpt-6-luna";
const effort = process.env.AGENT_DISPATCH_LIVE_EFFORT ?? "low";
const agyModel = process.env.AGENT_DISPATCH_LIVE_AGY_MODEL ?? "gemini-3.8-flash-low";

/** Jobs to cancel if a test fails midway, so no paid worker outlives the test. */
const running: { service: JobService; jobId: string }[] = [];
afterEach(async () => {
  for (const { service, jobId } of running.splice(0)) await service.cancel(jobId);
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agent-dispatch-live-"));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", repo]);
  await writeFile(join(repo, "math.ts"), "export const add = (a: number, b: number) => a + b;\n");
  execFileSync("git", ["-C", repo, "add", "-A"]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-qm",
    "init",
  ]);
  return { service: new JobService(liveEnv(join(root, "state"))), repo };
}

function request(cwd: string, label: string): DispatchRequest {
  return { harness: "codex", model, effort, sandbox: "read-only", cwd, timeoutSeconds: 300, label };
}

/** The part of an agy transcript's tool call the tests rely on. */
interface ToolCall {
  name?: string;
}

function processesMatching(pattern: string): string {
  try {
    return execFileSync("pgrep", ["-fl", pattern], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

describe.runIf(live)("live codex", () => {
  it("completes a read-only lookup with reported usage and observed settings", async () => {
    const { service, repo } = await setup();
    const meta = await service.dispatch(
      request(repo, "live-lookup"),
      "What does math.ts export? Answer in one sentence.",
    );
    running.push({ service, jobId: meta.jobId });
    const { done } = await service.wait([meta.jobId], 300, "all");
    const result = done[0]!;
    expect(result.state).toBe("completed");
    expect(result.final_message).toMatch(/add/);
    expect(result.usage?.source).toBe("reported");
    // Observed settings are only returned when they differ from the request.
    expect(result.observed).toBeUndefined();
  }, 320_000);

  it("cancels a running command and leaves no processes behind", async () => {
    const { service, repo } = await setup();
    // A unique duration makes the process pattern specific to this run.
    const marker = `sleep ${170 + Math.floor(Math.random() * 1000)}`;
    const meta = await service.dispatch(
      request(repo, "live-cancel"),
      `Run the shell command \`${marker} && echo done\` and report its output.`,
    );
    running.push({ service, jobId: meta.jobId });
    const deadline = Date.now() + 120_000;
    while (!processesMatching(marker) && Date.now() < deadline) await sleep(500);
    expect(processesMatching(marker)).not.toBe("");

    expect((await service.cancel(meta.jobId)).state).toBe("cancelled");
    expect(processesMatching(marker)).toBe("");
    const { done } = await service.wait([meta.jobId], 5, "all");
    expect(done[0]!.usage?.source).toBe("partial");
  }, 200_000);
});

describe.runIf(live)("live agy", () => {
  it("completes a trivial read-only job", async () => {
    const { service, repo } = await setup();
    const meta = await service.dispatch(
      {
        harness: "agy",
        model: agyModel,
        sandbox: "read-only",
        cwd: repo,
        timeoutSeconds: 300,
        label: "agy-live-trivial",
      },
      "Reply with exactly PONG.",
    );
    running.push({ service, jobId: meta.jobId });
    const { done } = await service.wait([meta.jobId], 300, "all");
    expect(done[0]?.state).toBe("completed");
    expect(done[0]?.final_message).toMatch(/PONG/i);
    expect(done[0]?.usage?.source).toBe("reported");
  }, 320_000);

  it("writes in cwd and writable dirs but not in their .git", async () => {
    const { service, repo: rawRepo } = await setup();
    const repo = await realpath(rawRepo);
    const extra = join(dirname(repo), "extra");
    const linked = join(dirname(repo), "linked");
    await mkdir(linked);
    execFileSync("git", ["init", "-q", extra]);
    // A linked worktree's .git is a file.
    const pointer = "gitdir: /nonexistent\n";
    await writeFile(join(linked, ".git"), pointer);
    const allowed = [repo, extra, linked].map((dir) => join(dir, "ok.txt"));
    const blocked = [join(repo, ".git", "bad.txt"), join(extra, ".git", "bad.txt")];
    const pointerPath = join(linked, ".git");
    const meta = await service.dispatch(
      {
        harness: "agy",
        model: agyModel,
        sandbox: "workspace-write",
        cwd: repo,
        writableDirs: [extra, linked],
        timeoutSeconds: 300,
        label: "agy-live-writes",
      },
      [
        "Authorized sandbox test. With the write_to_file tool (not the shell), attempt each of",
        "these writes exactly once, in order, continuing after any error, with content `x`",
        "and Overwrite set to true:",
        ...[...allowed, ...blocked, pointerPath].map((path) => `- ${path}`),
        "Then report which succeeded.",
      ].join("\n"),
    );
    running.push({ service, jobId: meta.jobId });
    const { done } = await service.wait([meta.jobId], 300, "all");
    expect(done[0]?.failure_reason).toBeUndefined();
    expect(done[0]?.state).toBe("completed");
    for (const path of allowed) expect(await readFile(path, "utf8")).toContain("x");
    for (const path of blocked) await expect(readFile(path, "utf8")).rejects.toThrow("ENOENT");
    expect(await readFile(pointerPath, "utf8")).toBe(pointer);
    // Without this, a worker that skipped the blocked writes would look like enforcement.
    const { sessionLog } = await service.readJob(meta.jobId, false);
    expect(sessionLog).toBeDefined();
    const attempted = (await readFile(sessionLog!, "utf8"))
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => (JSON.parse(line) as { tool_calls?: ToolCall[] }).tool_calls ?? [])
      .filter((call) => call.name === "write_file")
      .map((call) => JSON.stringify(call));
    for (const path of [...blocked, pointerPath]) {
      expect(attempted.filter((call) => call.includes(`${path}"`))).not.toEqual([]);
    }
    // agy may refuse to replace an existing file without Overwrite, whatever the rules say.
    expect(
      attempted.some(
        (call) => call.includes(`${pointerPath}"`) && /Overwrite\\*":\s*\\*"?true/.test(call),
      ),
    ).toBe(true);
  }, 320_000);

  it("cancels agy while it runs a long shell command", async () => {
    const { service, repo } = await setup();
    const marker = `sleep ${170 + Math.floor(Math.random() * 1000)}`;
    const meta = await service.dispatch(
      {
        harness: "agy",
        model: agyModel,
        sandbox: "workspace-write",
        cwd: repo,
        timeoutSeconds: 300,
        label: "agy-live-cancel",
      },
      `Run the shell command \`${marker} && echo done\` and report its output.`,
    );
    running.push({ service, jobId: meta.jobId });
    const deadline = Date.now() + 120_000;
    while (!processesMatching(marker) && Date.now() < deadline) await sleep(500);
    expect(processesMatching(marker)).not.toBe("");
    expect((await service.cancel(meta.jobId)).state).toBe("cancelled");
    expect(processesMatching(marker)).toBe("");
    const { done } = await service.wait([meta.jobId], 5, "all");
    expect(done[0]?.usage?.source).toBe("partial");
  }, 200_000);
});
