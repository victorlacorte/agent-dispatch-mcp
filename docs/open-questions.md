# Open questions

Unresolved design questions. When one is decided, record the decision and its reason in [architecture.md](architecture.md) and remove it here.

- **Recursion guard:** does Codex pass `AGENT_DISPATCH_DEPTH` to the MCP servers it starts? It matters less now that servers pointing at this package are disabled by command.
- **agy hooks:** do hooks in a repository's `.agents/hooks.json` run for an untrusted cwd?
- **agy MCP sources:** global and plugin MCP sources were not tested. Workspace MCP servers load, inherit `AGENT_DISPATCH_DEPTH`, and calls are blocked by `mcp(*)` (verified in [agy harness](harnesses/agy.md)).
- **agy workspace MCP servers:** a repository's `.agents/mcp_config.json` servers start without a trust prompt (verified), presumably outside the terminal sandbox (inferred, since agy starts them itself). Can this be disabled per run?
- **agy non-shell tools:** does the policy restrict browser control, `search_web` and `send_message` when `network` is off?
- **agy sandbox availability:** does the `enabling terminal sandbox` log line still appear where the sandbox is unavailable?
- **agy as orchestrator:** the MCP `timeoutSeconds` default may cut a 600 s `wait` short. Check this before recommending agy as an orchestrator.
- **agy release cadence:** releases have been frequent and docs may lag the binary. Re-verify after upgrades.
- **Claude Code recursion guard:** the server is registered at user scope, so a Claude Code worker would load it too. `--strict-mcp-config` with a config that omits this server is watertight but drops the user's other MCP servers. `--disallowedTools` naming this server's tools would keep them; unverified whether it accepts a whole-server pattern and makes the tools truly unavailable. Also unverified: whether Claude Code passes `AGENT_DISPATCH_DEPTH` to its MCP servers.
- **Shared sandbox field:** how should `read-only` and `workspace-write` map to Claude Code permission modes?
- **Command runner:** should the server offer a plain "run a command" tool that uses no model, as a baseline for verification tasks? A second use is a preflight: running `command -v <tool>` the way a worker would. It would have caught the missing-PATH failure in [Shell environment](harnesses/codex.md#shell-environment) before any model run was spent on it. Open point: whether `codex sandbox` runs the command through the same login shell as a model run.
- **`JobMeta` type:** should it become a union type with one variant per state, so the compiler enforces the per-state invariants, when the second adapter lands?
- **Distribution:** the usual way to ship a Node MCP server is an npm package run with `npx -y <package>`. Node does not strip types under `node_modules`, so publishing would need a build step, which the project avoids today. Until then the server runs from a checkout.
