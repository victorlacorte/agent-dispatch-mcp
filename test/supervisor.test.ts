import { stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { createJobDir, writeMeta, writePrivateFile } from "../src/store.ts";
import { runJob } from "../src/supervisor.ts";
import type { Launch, WorkerAdapter } from "../src/adapters/types.ts";
import type { DispatchRequest, JobMeta } from "../src/types.ts";
import { fakeEnv, makeSandbox } from "./helpers.ts";

const request = (cwd: string): DispatchRequest => ({
  harness: "codex",
  model: "test-model",
  effort: "medium",
  sandbox: "read-only",
  cwd,
  timeoutSeconds: 30,
  label: "supervisor-test",
});

async function prepareJob() {
  const sandbox = await makeSandbox("supervisor");
  const config = loadConfig(fakeEnv(sandbox));
  const { jobId, dir } = await createJobDir(config.jobsDir, "supervisor-test");
  const meta: JobMeta = {
    version: 1,
    jobId,
    createdAt: new Date().toISOString(),
    request: request(sandbox.cwd),
    state: "queued",
  };
  await writePrivateFile(join(dir, "prompt.md"), "test prompt");
  await writeMeta(dir, meta);
  return { sandbox, config, dir };
}

function adapter(
  launch: (paths: { finalMessage: string; jobDir: string }) => Promise<Launch> | Launch,
): WorkerAdapter {
  return {
    harness: "codex",
    cancelSignal: "SIGINT",
    validate: () => undefined,
    version: async () => undefined,
    launch: async (_request, _prompt, paths) => launch(paths),
    createParser: () => ({
      push: () => undefined,
      result: () => ({ completed: true, warnings: [] }),
    }),
    enrich: async () => ({}),
  };
}

const consumeStdin =
  "let input=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', x => input += x); process.stdin.on('end', () => require('node:fs').writeFileSync(process.env.MARKER, input));";

describe("supervisor adapter hooks", () => {
  it("writes stdin after readiness and persists a private parsed final message", async () => {
    const { sandbox, config, dir } = await prepareJob();
    const marker = join(sandbox.root, "stdin.txt");
    const testAdapter = adapter(() => ({
      command: process.execPath,
      args: ["-e", consumeStdin],
      env: { MARKER: marker },
      stdin: "test prompt",
      ready: async () => undefined,
    }));
    testAdapter.createParser = () => ({
      push: () => undefined,
      result: () => ({ completed: true, warnings: [], finalMessage: "adapter answer" }),
    });

    await runJob(dir, config, testAdapter);

    expect(await readFile(marker, "utf8")).toBe("test prompt");
    expect(await readFile(join(dir, "final-message.md"), "utf8")).toBe("adapter answer");
    expect((await stat(join(dir, "final-message.md"))).mode & 0o777).toBe(0o600);
  });

  it("holds stdin back until the readiness check resolves", async () => {
    const { sandbox, config, dir } = await prepareJob();
    const marker = join(sandbox.root, "stdin.txt");
    let earlyStdin: string | undefined;
    const testAdapter = adapter(() => ({
      command: process.execPath,
      args: ["-e", consumeStdin],
      env: { MARKER: marker },
      stdin: "test prompt",
      ready: async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        earlyStdin = await readFile(marker, "utf8").catch(() => undefined);
        return undefined;
      },
    }));

    await runJob(dir, config, testAdapter);

    expect(earlyStdin).toBeUndefined();
    expect(await readFile(marker, "utf8")).toBe("test prompt");
  });

  it("keeps a final message the harness wrote itself", async () => {
    const { config, dir } = await prepareJob();
    const testAdapter = adapter((paths) => ({
      command: process.execPath,
      args: ["-e", "require('node:fs').writeFileSync(process.env.FINAL, 'harness answer')"],
      env: { FINAL: paths.finalMessage },
      stdin: "",
    }));
    testAdapter.createParser = () => ({
      push: () => undefined,
      result: () => ({ completed: true, warnings: [], finalMessage: "adapter answer" }),
    });

    await runJob(dir, config, testAdapter);

    expect(await readFile(join(dir, "final-message.md"), "utf8")).toBe("harness answer");
  });

  it("fails with the readiness message and stops the worker", async () => {
    const { sandbox, config, dir } = await prepareJob();
    const stopMarker = join(sandbox.root, "stop.txt");
    const startedMarker = join(sandbox.root, "started.txt");
    const stdinMarker = join(sandbox.root, "stdin.txt");
    const testAdapter = adapter(() => ({
      command: process.execPath,
      args: [
        "-e",
        "process.on('SIGINT', () => { require('node:fs').writeFileSync(process.env.STOP_MARKER, 'stop'); process.exit(0); }); process.stdin.on('data', x => require('node:fs').writeFileSync(process.env.STDIN_MARKER, x)); require('node:fs').writeFileSync(process.env.STARTED_MARKER, 'started'); setInterval(() => {}, 1000)",
      ],
      env: { STOP_MARKER: stopMarker, STARTED_MARKER: startedMarker, STDIN_MARKER: stdinMarker },
      stdin: "test prompt",
      ready: async () => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          try {
            await readFile(startedMarker, "utf8");
            return "sandbox readiness line missing";
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("worker did not install its SIGINT handler before readiness timed out");
      },
    }));

    await runJob(dir, config, testAdapter);

    const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as JobMeta;
    expect(meta.state).toBe("failed");
    expect(meta.failureReason).toBe("sandbox readiness line missing");
    expect(await readFile(stopMarker, "utf8")).toBe("stop");
    await expect(readFile(stdinMarker, "utf8")).rejects.toThrow("ENOENT");
  });

  it("skips stdin when the worker exits while readiness is pending", async () => {
    const { sandbox, config, dir } = await prepareJob();
    const marker = join(sandbox.root, "stdin.txt");
    const testAdapter = adapter(() => ({
      command: process.execPath,
      args: ["-e", `require('node:fs').writeFileSync(process.env.MARKER, 'exited')`],
      env: { MARKER: marker },
      stdin: "test prompt",
      ready: () => new Promise(() => undefined),
    }));

    await runJob(dir, config, testAdapter);

    expect(await readFile(marker, "utf8")).toBe("exited");
    const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8")) as JobMeta;
    expect(meta.state).toBe("completed");
  });
});
