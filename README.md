# agent-dispatch-mcp

A local MCP server that lets an orchestrating agent (e.g. Claude Code) dispatch bounded tasks to worker agents in another harness (currently Codex CLI and Antigravity CLI, `agy`) and get back a compact result: the worker's final message, token usage, and paths to the full logs.

Each worker runs under a small detached supervisor, so jobs survive the orchestrator session that started them.

Design, verified harness behavior, research and open questions are in [docs/](docs/README.md).

## Tools

| Tool | Purpose |
| --- | --- |
| `dispatch` | Start a worker (`harness`, `model`, `effort` (required for Codex; omit it for models without effort levels), `sandbox`, `cwd`, optional `writable_dirs` and `network`, `prompt`, `label`, `timeout_s`). Returns a `job_id` immediately. |
| `wait` | Block until `any` or `all` of the given jobs finish, or `timeout_s` passes (capped at 600s). Returns results of finished jobs and the state of pending ones. |
| `cancel` | Stop a job and its whole process tree; returns once termination is confirmed. |
| `list` | Recent jobs, newest first, to recover `job_id`s in a new session. |

A finished job's result is `{job_id, state, final_message, usage, elapsed_s, dir}`, plus `failure_reason` and `exit_code` when relevant. It never includes the worker's raw transcript. The final message is capped (4000 characters by default). Usage reports its source: `reported` by the harness, `partial` (e.g. a cancelled run), or `unknown`; values are never estimated.

A worker cannot dispatch further jobs. Before each Codex run, the server asks Codex for its effective MCP servers (`codex mcp list --json`, including project config) and disables any that point at this server. If that list is unavailable, the job fails instead of running unguarded. agy workers receive no MCP tools; their settings deny `mcp(*)`.

## Requirements

- Node 26.13.1 or later (pinned in `mise.toml`) and pnpm (pinned in `package.json`).
- An installed and authenticated `codex` or `agy` CLI. For agy, complete an interactive `agy` login before starting headless workers.

## Setup

```sh
pnpm install
claude mcp add --scope user agent-dispatch -- node "$PWD/src/main.ts" serve
claude mcp list   # agent-dispatch should show as connected
```

`--scope user` makes the server available in every project; the default `local` scope would limit it to this directory. One server handles any repository, because each `dispatch` names the worker's `cwd`. The server runs with the `node` on Claude Code's `PATH`, which must meet the version above. To unregister, run `claude mcp remove --scope user agent-dispatch`.

TypeScript runs directly through Node's type stripping, so there is no build step. That is also why the server runs from this checkout rather than as a globally installed package: Node does not strip types from files under `node_modules`.

### Dispatch skill

The `dispatch` skill, which teaches an orchestrator when and how to delegate through this server, lives in the [skills repository](https://github.com/victorlacorte/skills) beside `orchestrate`, its native-subagent counterpart, over a shared core. Install it with that repository's `pnpm skills:install`, then invoke it with `/dispatch`. Workers read the core's worker contract by absolute path, so the skill is not needed in the worker's harness.

In Claude Code's auto mode, the permission classifier denied a `dispatch` call for a `workspace-write` worker (observed 2026-11-22, Claude Code 2.1.330). Allow the tool in `~/.claude/settings.json`:

```json
{ "permissions": { "allow": ["mcp__agent-dispatch__dispatch"] } }
```

## Configuration

Environment variables, all optional:

| Variable | Default |
| --- | --- |
| `AGENT_DISPATCH_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/agent-dispatch` |
| `AGENT_DISPATCH_FINAL_MESSAGE_CAP` | `4000` characters |
| `AGENT_DISPATCH_MAX_WAIT_SECONDS` | `600` |
| `AGENT_DISPATCH_RETENTION_DAYS` | `14` (finished jobs are pruned on server start; `0` disables pruning) |
| `AGENT_DISPATCH_CANCEL_GRACE_SECONDS` | `10` |
| `AGENT_DISPATCH_CODEX_BIN` | `codex` |
| `AGENT_DISPATCH_AGY_BIN` | `agy` |
| `AGENT_DISPATCH_AGY_HOME` | `~/.gemini/antigravity-cli` |
| `AGENT_DISPATCH_AGY_READY_TIMEOUT_MS` | `3000` (how long agy may take to report its policy and sandbox before the job fails) |
| `AGENT_DISPATCH_SERVER_NAMES` | `agent-dispatch` (server names disabled for workers, in addition to any server launched from this package) |

Each job lives in `<state dir>/jobs/<YYYYMMDDTHHMMSSZ>-<label>-<hex>/` (UTC; the directory is owner-only) with `meta.json`, `prompt.md`, `final-message.md`, `stderr.log` and `supervisor.log` (agy jobs also have `agy-settings.json` and `agy.log`). The full worker transcript is the harness's own session log, whose path `meta.json` records as `sessionLog`.

## Development

```sh
pnpm test         # unit and integration tests with a fake codex
pnpm test:live    # real codex runs; consumes quota
pnpm typecheck && pnpm lint && pnpm format:check
```
