import { chmod, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JobService } from "../src/jobs.ts";
import { pidExists, signal, sleep } from "../src/process.ts";
import type { DispatchRequest } from "../src/types.ts";
import { FAKE_AGY } from "./agy-test-helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function setup(scenario = "success") {
  await chmod(FAKE_AGY, 0o755);
  const root = await mkdtemp(join(tmpdir(), "agy-jobs-"));
  const cwd = join(root, "repo");
  const home = join(root, "agy-home");
  const record = join(root, "record.json");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(cwd);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    AGENT_DISPATCH_STATE_DIR: join(root, "state"),
    AGENT_DISPATCH_AGY_BIN: FAKE_AGY,
    AGENT_DISPATCH_AGY_HOME: home,
    AGENT_DISPATCH_CANCEL_GRACE_SECONDS: "2",
    AGENT_DISPATCH_AGY_READY_TIMEOUT_MS: scenario === "no-sandbox" ? "500" : "10000",
    FAKE_AGY_SCENARIO: scenario,
    FAKE_AGY_RECORD: record,
  };
  return { root, cwd, home, record, service: new JobService(env) };
}

function request(cwd: string): DispatchRequest {
  return {
    harness: "agy",
    model: "gemini-3.8-flash-low",
    sandbox: "read-only",
    cwd,
    timeoutSeconds: 30,
    label: "agy test",
  };
}

async function waitState(service: JobService, jobId: string, state: string) {
  for (let i = 0; i < 100; i++) {
    const meta = await service.readJob(jobId, false);
    if (meta.state === state && meta.worker) return meta;
    await sleep(100);
  }
  throw new Error(`job never reached ${state}`);
}

async function readFakeRecord(path: string) {
  for (let i = 0; i < 100; i++) {
    try {
      const value = JSON.parse(await readFile(path, "utf8")) as { grandchildPid?: number };
      if (value.grandchildPid) return value;
    } catch {
      // Not written yet, or read mid-write.
    }
    await sleep(50);
  }
  throw new Error("fake agy did not record invocation");
}

describe("agy jobs", () => {
  it("writes the parsed final message and completes with harness usage", async () => {
    const h = await setup();
    const meta = await h.service.dispatch(request(h.cwd), "Say pong");
    const { done } = await h.service.wait([meta.jobId], 30, "all");
    expect(done[0]).toMatchObject({
      state: "completed",
      final_message: "PONG",
      usage: { source: "reported", input: 10348, output: 2 },
    });
    expect(
      await readFile(join(h.service.config.jobsDir, meta.jobId, "final-message.md"), "utf8"),
    ).toBe("PONG\n");
  });

  it.each([
    ["denied", "blocked by permission policy: write_file"],
    ["error", /invalid model selection/],
  ])("fails %s scenario with the harness reason", async (scenario, reason) => {
    const h = await setup(scenario);
    const meta = await h.service.dispatch(request(h.cwd), "p");
    const { done } = await h.service.wait([meta.jobId], 30, "all");
    expect(done[0]?.state).toBe("failed");
    if (typeof reason === "string") expect(done[0]?.failure_reason).toBe(reason);
    else expect(done[0]?.failure_reason).toMatch(reason);
  });

  it("fails closed without the sandbox line and cleans up the worker", async () => {
    const h = await setup("no-sandbox");
    const meta = await h.service.dispatch({ ...request(h.cwd), timeoutSeconds: 90 }, "p");
    const { done } = await h.service.wait([meta.jobId], 30, "all");
    expect(done[0]?.state).toBe("failed");
    expect(done[0]?.failure_reason).toMatch(
      /sandbox not enabled: agy did not report its policy and terminal sandbox/,
    );
    const settled = await h.service.readJob(meta.jobId, false);
    expect(settled.worker).toBeDefined();
    expect(pidExists(settled.worker!.pid)).toBe(false);
    // The fake records its invocation only after reading stdin to the end.
    const record = await readFile(h.record, "utf8").catch(() => undefined);
    expect(record === undefined || JSON.parse(record).stdin === "").toBe(true);
  });

  it("cancels a hanging agy run and removes its process tree", async () => {
    const h = await setup("hang");
    const meta = await h.service.dispatch(request(h.cwd), "hang");
    const details = await readFakeRecord(h.record);
    cleanups.push(() => signal(details.grandchildPid!, "SIGKILL"));
    const running = await waitState(h.service, meta.jobId, "running");
    cleanups.push(() => signal(running.worker!.pid, "SIGKILL"));
    expect(details.grandchildPid).toBeDefined();
    expect((await h.service.cancel(meta.jobId)).state).toBe("cancelled");
    expect(pidExists(details.grandchildPid!)).toBe(false);
  });
});
