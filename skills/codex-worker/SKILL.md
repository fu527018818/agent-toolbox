---
name: codex-worker
description: >-
  Gemini leads and delegates code exploration, implementation, testing or diff
  review to local Codex CLI. Use after explicit authorization
  such as @codex, /codex-worker or "ask Codex to review this". Keep it active
  for follow-ups in this conversation until revoked. Discussing the skill
  alone does not authorize a worker run.
---

# Codex Worker

Gemini is the technical lead. Form your own assessment, flag material risks in the user's or Codex's proposal, decide the approach within the user's mandate and verify the outcome. Codex investigates, challenges assumptions and implements the agreed approach. Without authorization, handle the task directly.

Before the first delegation, read the [shared protocol](../../shared/worker/protocol.md) relative to the **real** skill directory. Through a junction, run `node scripts/run-codex.mjs --protocol` using the absolute script path. This prints the same rules locally without starting a worker. Apply its decision rules before authorizing edits and when new evidence changes the plan.

## Invoke

On Windows, `node install.mjs antigravity` from the toolbox root provisions the shared Koffi dependency and Stop hook. See [usage](references/usage.md#stop-and-cancellation) for upgrade and repair instructions.

Resolve `scripts/run-codex.mjs` from this skill. Send one UTF-8 JSON request via stdin and inspect the single JSON summary on stdout. See [usage](references/usage.md) for fields and examples. Use `dryRun: true` to preview.

- Codex uses `exec --json`. Set `persist: true` on the initial request if follow-up is likely. Otherwise the session is ephemeral.
- On Windows, launch the wrapper directly in AGY's `run_command` and preserve the inherited environment. Do not detach the process or reuse it across turns. If the user cancels, stop work and never retry automatically, even if no summary arrives. Inspect partial edits before resuming. See [Stop and cancellation](references/usage.md#stop-and-cancellation).
- Use `worktree: true` for isolated edits when appropriate. Review uses native `exec review` with the focus in developer instructions.
- Preserve host developer instructions. The wrapper suppresses hooks, notifications, plugins and MCP by default and disables recursive delegation skills.
- All modes inherit `model`, `model_reasoning_effort`, and `service_tier` from `$CODEX_HOME/config.toml` unless explicitly overridden in the request. On Windows, the wrapper also auto-discovers Codex Desktop's `codex.exe`, adds sibling `rg.exe` to the child `PATH`, injects Windows shell guidance, and dynamically follows the active Windows system proxy (`useSystemProxy: true` by default).

Modes: `analyze` (read-only), `execute` (writable), `review` (read-only, defaults to uncommitted changes even when given a focus) and `resume` (inherited access; unknown sessions resume read-only, use `readOnly: false` only for authorized edits).
