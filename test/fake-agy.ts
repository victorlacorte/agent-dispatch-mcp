#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("agy 0.0.0-fake");
  process.exit(0);
}
const value = (flag: string) => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};
const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, "fixtures", "agy", name), "utf8");
const conversationId = "00000000-0000-4000-8000-000000000001";
const scenario = process.env.FAKE_AGY_SCENARIO ?? "success";
const logFile = value("--log-file");
if (logFile) {
  const { permissions, toolPermission } = JSON.parse(readFileSync(value("--settings")!, "utf8"));
  const rules = `&{Allow:[${permissions.allow.join(" ")}] Deny:[${permissions.deny.join(" ")}] Ask:[]}`;
  const settings = `CLI settings initialized: permissions=${rules}, toolPermission=${toolPermission}\n`;
  const sandbox = "Print mode: enabling terminal sandbox for this session\n";
  writeFileSync(logFile, scenario === "no-sandbox" ? settings : settings + sandbox);
}
const recordPath = process.env.FAKE_AGY_RECORD;
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const stdin = Buffer.concat(chunks).toString("utf8");
if (recordPath) {
  writeFileSync(
    recordPath,
    JSON.stringify({
      args,
      env: {
        AGENT_DISPATCH_DEPTH: process.env.AGENT_DISPATCH_DEPTH,
        AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
      },
      stdin,
      settings: value("--settings") ? readFileSync(value("--settings")!, "utf8") : null,
      cwd: process.cwd(),
    }),
  );
}
const emitFixture = (name: string) => process.stdout.write(fixture(name));
function writeTranscript() {
  const transcript = join(
    process.env.AGENT_DISPATCH_AGY_HOME!,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, fixture("transcript.jsonl"));
}
if (scenario === "success") {
  emitFixture("success.jsonl");
  writeTranscript();
} else if (scenario === "error") {
  emitFixture("validation-error.jsonl");
  process.exitCode = 1;
} else if (scenario === "denied") {
  emitFixture("denied.jsonl");
} else if (scenario === "hang") {
  const grandchild = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  if (recordPath) {
    const prior = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
    writeFileSync(recordPath, JSON.stringify({ ...prior, grandchildPid: grandchild.pid }));
  }
  process.on("SIGINT", () => {
    emitFixture("interrupted.jsonl");
    process.exit(1);
  });
  setInterval(() => {}, 1000);
}
