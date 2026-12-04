import type { Harness } from "../types.ts";
import { codexAdapter } from "./codex.ts";
import { agyAdapter } from "./agy.ts";
import type { WorkerAdapter } from "./types.ts";

const adapters: Record<Harness, WorkerAdapter> = {
  codex: codexAdapter,
  agy: agyAdapter,
};

export function adapterFor(harness: Harness): WorkerAdapter {
  return adapters[harness];
}
