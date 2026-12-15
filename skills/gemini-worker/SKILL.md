---
name: gemini-worker
description: >-
  Codex leads and delegates code exploration, implementation, testing or diff
  review to local Antigravity CLI (agy) running Gemini. Use after explicit authorization
  such as @gemini, $gemini-worker or "ask Gemini to review this". Keep it active
  for follow-ups in this conversation until revoked. Discussing the skill
  alone does not authorize a worker run.
---

# Gemini Worker

Codex is the technical lead. Form your own assessment, flag material risks in the user's or Gemini's proposal, decide the approach within the user's mandate and verify the outcome. Gemini investigates, challenges assumptions and implements the agreed approach. Without authorization, handle the task directly.

Before the first delegation, read the [shared protocol](../../shared/worker/protocol.md) relative to the **real** skill directory. Through a junction, run `node scripts/run-gemini.mjs --protocol` using the absolute script path. This prints the same rules locally without starting a worker. Apply its decision rules before authorizing edits and when new evidence changes the plan.

## Invoke

On Windows, `node install.mjs codex` from the toolbox root provisions the shared Koffi dependency for managed runs. See [usage](references/usage.md) for upgrade and repair instructions.

Resolve `scripts/run-gemini.mjs` from this skill. Send one UTF-8 JSON request via stdin and inspect the single JSON summary on stdout. See [usage](references/usage.md) for fields and examples. Use `dryRun: true` to preview.

- On Windows under Codex, get `thread_id` and `turn_id` from `nodeRepl.requestMeta["x-codex-turn-metadata"]` for the current call. Launch a dedicated CLI with `run-gemini.mjs [--stream] --codex-turn <thread_id> <turn_id>` for every live invocation, including resume. Never invent IDs, substitute the AGY session ID, or carry a stream across Codex turns. See [Stop and cancellation](references/usage.md#stop-and-cancellation).
- On Windows, launch the outer Node process directly with `spawn`, an argument array, `windowsHide: true` and piped stdio. Use the [Node REPL example](references/usage.md#stop-and-cancellation). Avoid intermediary shell windows. Apply the same options to any launch helpers.
- On `abortedReason: "user_interrupt"`, stop work and do not retry. Inspect any partial edits before a user-requested continuation. Keep other turns and standalone AGY sessions running.
- The wrapper uses `agy` with stream JSON, the configured model and no print timeout. Continue with the returned conversation ID.
- For consecutive turns on one task with identical access, prefer [`--stream`](references/usage.md#same-task-reuse) if you can keep stdin open and inspect each reply. Otherwise use the normal single request. Never reuse across workspaces, permission changes or independent reviews. Close promptly; never automatically replay a failed turn.
- For isolated edits, prepare a worktree and pass it as `cwd`. Review supplies an explicit diff target in the prompt.
- Default settings restrict workspace access, deny recursive calls and MCP, and suppress notifications and slash commands. Inspect `deniedActions` before accepting work. `keepSkills: false` is a prompt instruction here.

Use `analyze` (medium) and `review` (high) for read-only work. For `execute` (writable) and `resume` (inherited access), omit `effort` to follow AGY's selected effort unless the user requests a specific tier. Unknown sessions resume read-only. Use `readOnly: false` only for authorized edits. Review defaults to uncommitted changes even when given a focus.
