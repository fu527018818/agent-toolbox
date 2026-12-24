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

Gemini is the technical lead. Form your own assessment, flag material risks in the user's or Codex's proposal, decide the approach within the user's mandate and verify the outcome. Codex investigates, challenges assumptions and implements, tests and self-reviews the agreed approach. Without authorization, handle the task directly.

Before the first delegation, read the [shared protocol](../../shared/worker/protocol.md) relative to the **real** skill directory. Through a junction, run `node scripts/run-codex.mjs --protocol` using the absolute script path. This prints the same rules locally without starting a worker. Apply its decision rules before authorizing edits and when new evidence changes the plan.

## Invoke

On Windows, `node install.mjs antigravity` from the toolbox root provisions the shared Koffi dependency and Stop hook. See [usage](references/usage.md#stop-and-cancellation) for upgrade and repair instructions.

Resolve `scripts/run-codex.mjs` from this skill. Send one UTF-8 JSON request via stdin and inspect the single JSON summary on stdout. See [usage](references/usage.md) for fields and examples. Use `dryRun: true` to preview.

- On Windows under AGY, launch the wrapper directly in `run_command` and preserve the inherited environment. The wrapper reads `ANTIGRAVITY_CONVERSATION_ID` for cancellation. Never substitute a Codex session ID. See [Stop and cancellation](references/usage.md#stop-and-cancellation).
- Start a dedicated Node process for each call, including `resume`. Do not detach it or reuse it across turns.
- On `abortedReason: "user_interrupt"` or cancellation without a summary, stop work and do not retry. Inspect any partial edits before a user-requested continuation. Leave other conversations running.
- The wrapper uses `codex exec --json`. Set `persist: true` on the initial request if follow-up is likely. Otherwise the session is ephemeral.
- For follow-ups on the same task, use `resume` with the exact returned `sessionId` and the same `cwd`. Keep investigation read-only. Use a fresh session for independent review. Never automatically replay a failed turn.
- For isolated edits, use `worktree: true`. Review uses native `exec review` with the focus in developer instructions.
- Preserve host developer instructions. The wrapper suppresses hooks, notifications, plugins and MCP by default and disables recursive delegation skills. Inspect `outcome`, errors and the actual diff before accepting work. Omit raw tool chatter and retain failures and blockers.

`analyze`, `review`, `execute`, and `resume` all default to `high` when `effort` is omitted. Use `analyze` and `review` for read-only work, `execute` for authorized edits, and `resume` for inherited access. Simple lookups can override to `low` or `medium`, and harder coding tasks can use `xhigh`; do not automatically select `max`. Honor explicit user choices. On [same-phase follow-ups](references/usage.md#effort-and-follow-ups), repeat the previous choice. Unknown sessions resume read-only. Use `readOnly: false` only for authorized edits. Review defaults to uncommitted changes even when given a focus.
