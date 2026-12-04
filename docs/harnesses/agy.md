# Antigravity CLI (`agy`) as a worker

Verified on agy 1.5.20, 2026-11-29, macOS arm64, personal account, with `AGY_CLI_DISABLE_AUTO_UPDATE=true`. Facts below are verified in this environment unless labeled **Reported**. Record `agy --version` per job and re-verify after upgrades; releases were frequent during this verification period (**Reported** ([official CLI releases](https://github.com/google-antigravity/antigravity-cli/releases))).

## Invocation

```sh
agy --input-format stream-json --output-format stream-json \
  --model <model> [--effort <effort>] \
  --sandbox --mode accept-edits --disable-slash-commands \
  --settings <job-settings.json> --log-file <job-log> \
  [--add-dir <dir>]...
```

- Send one user event as a JSON line on stdin, then close stdin. The exact event is `{"event":"user","message":{"content":[{"type":"text","text":"<prompt>"}]}}`. Stream input requires stream-json output. agy runs one turn per line and exits when stdin closes. This keeps the prompt out of argv. Workers set `AGY_CLI_DISABLE_AUTO_UPDATE=true` because agy updates itself.
- Base model IDs can take a separate `--effort`; for example, `gemini-3.8-flash --effort high` resolves to `gemini-3.8-flash-high`. The adapter omits the flag when effort is absent. Unknown models, invalid or conflicting effort flags, `--effort` on Claude models, and unknown `--conversation` values fail validation: agy exits 1 immediately, emits a `result` with `status: ERROR` and `finished_reason: error`, and writes a one-line `error:` to stderr. No model call is made.
- **Reported:** available models and effort levels depend on account and model. Use `agy models` as the local list ([headless CLI docs](https://antigravity.google/docs/cli/headless/), [model docs](https://antigravity.google/docs/models/)).
- **Reported:** authenticate once with an interactive `agy` session before headless use ([install docs](https://antigravity.google/docs/install/), [headless CLI docs](https://antigravity.google/docs/cli/headless/)).

## Event stream (`--output-format stream-json`)

| Event | Meaning |
| --- | --- |
| `init` | Session start; includes `conversation_id` and `init` data such as model, cwd, tools and permission mode. |
| `step_update` | Progress with step index, state (`ACTIVE`, `DONE`, `ERROR`), type, text delta, tool details and sometimes usage. |
| `result` | Terminal event with conversation ID, status, response, error, duration, turn count, usage, finish reason and denied actions. |

`result.response` is the final message. Init lists about 60 built-in tools, including browser control, web search, `schedule`, `send_message` and image generation. MCP calls go through `call_mcp_tool`. A soft-denied action ends the turn with `status: SUCCESS`, empty response, exit 0 and populated `denied_actions`; the adapter must treat that as incomplete work.

## Session records

- agy's per-session full transcript under its brain directory records model and per-step input, output and cache-read tokens. Their sums matched result usage for completed and cancelled runs; thinking tokens are absent. The adapter reads this record for the observed model, and for usage only when the run ended without a result event.
- agy also writes a conversation database, a presence lock and history entry. The database contains SQLite protobuf blobs and could not be opened in place during verification. Retention is managed by `agy conversations clean`.

## Cancellation

- SIGINT and SIGTERM both ended agy in about one second with exit 1 and a final `ERROR` result marked `interrupted`, including usage so far. The foreground tool process group was killed.
- An agent-started `nohup cmd &` is reparented to init immediately and cannot be captured by tree tracking. Codex has the same limitation.

## Sandbox and permissions

- `--settings <file>` replaces the user's `permissions` block. The adapter sets explicit settings and enables the terminal sandbox with `--sandbox`. The log line `Print mode: enabling terminal sandbox for this session` appears about 2 seconds before agy reads the prompt from stdin, after `CLI settings initialized: permissions=...`, which shows the effective rules. The adapter holds the prompt until the sandbox line appears and the logged rules include every deny rule of the job. Otherwise it fails the job without sending the prompt.
- Workspace-write allows cwd writes without an allow rule (`--mode accept-edits`), and `--add-dir <dir>` plus `write_file(<dir>/)` allows writes to that extra directory. Writes elsewhere are blocked; network is unavailable by default. `allow: [read_url(*)]` enables shell network access to any host.
- Read-only denies writes with both `write_file(<cwd>/)` and `write_file(*)`. The explicit `write_file(<cwd>/)` deny removes the sandbox write mount for cwd. `write_file(*)` alone does not: shell writes in cwd remain possible.
- `.git` needs an explicit `write_file(<cwd>/.git/)` deny because the file tool could otherwise write there. The adapter adds the same deny for each writable directory, and `write_file(<dir>/.git)` without the slash where `.git` is a file (a linked worktree). Verified 2026-11-30 (agy 1.5.20, live test): with these rules, file-tool writes to a writable directory's `.git/` and to a `.git` pointer file in a writable directory were blocked, and agy logged both forms verbatim. A linked worktree as cwd was not tested. Reads outside the workspace require `read_file(*)`; without it, file-tool and shell reads are denied.
- A `git commit` fails because Seatbelt blocks reading the local Git configuration file; workers cannot commit.
- **Reported:** sandbox availability varies by platform and account. Without it, `--sandbox` has no effect and `proceed-in-sandbox` asks before running commands ([sandbox docs](https://antigravity.google/docs/sandbox)). Asking headlessly is a soft denial, which fails the job. Not verified: whether the sandbox log line still appears in that case, so the line alone does not prove that the sandbox is enforced.
- The adapter rejects a cwd or writable directory containing any of `()*?[]{}`: how rules escape pattern characters is unknown.

## MCP and recursion guard

- Workspace `.agents/mcp_config.json` loads without a trust prompt, and its server process starts even when MCP calls are denied. It inherits `AGENT_DISPATCH_DEPTH=1`.
- **Residual risk:** agy starts those server processes itself, so a repository can presumably run commands outside the terminal sandbox at startup, in read-only jobs too (inferred). Only dispatch agy workers into repositories whose `.agents/` configuration is trusted.
- `deny: [mcp(*)]` blocks MCP calls with a user-configured deny error. Workers receive no MCP tools.
- Global and plugin MCP sources were not tested. `mcp(*)` is source-independent, and the depth marker covers the dispatched server.

## Shell environment

The worker inherits the parent environment, including `CLAUDE_CODE_*`, and agy adds `ANTIGRAVITY_*` variables and `AI_AGENT`. This matches Codex's environment exposure.

## Configuration overrides

- Per-session `--settings` supplies the worker's permission settings. The server writes explicit policy keys so the user's permission rules do not change the worker sandbox.
- **Reported:** the default CLI settings file is in the user's agy configuration directory ([CLI reference](https://antigravity.google/docs/cli/reference/)).

## Cost observations

- Usage has `input_tokens`, `output_tokens`, `thinking_tokens`, `cache_read_tokens` and `total_tokens`. `input_tokens` excludes cached tokens. Observed `total_tokens` equaled input plus output, so `output_tokens` is inferred to include thinking tokens.
- Transcript per-step token sums matched result usage on completed and cancelled runs; transcript records do not include thinking tokens.
- A trivial run took about 5 seconds and about 10.3k input tokens with no cache. Codex's trivial runs take roughly 40k input tokens, mostly cached.

## Not yet verified

- Whether hooks in a repository's `.agents/hooks.json` run for an untrusted cwd.
- Global and plugin MCP sources.
- How the policy treats non-shell tools such as browser control, `search_web`, `schedule` and `send_message`, in particular web access without `network`.
- The `.git` deny with a linked worktree as cwd, shell writes to `.git` in writable directories, and behavior when the terminal sandbox is unavailable.
- Whether agy can orchestrate this MCP server safely: its `timeoutSeconds` default may cut a 600 s `wait` short.
- The CLI releases frequently, and documentation may lag the binary. Re-verify behavior after upgrades.
