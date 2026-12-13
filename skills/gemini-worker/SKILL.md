---
name: gemini-worker
description: >-
  Delegate codebase exploration, implementation, test-fix loops, self-checks,
  and diff reviews to local Antigravity CLI (`agy`) running Gemini as a worker
  with non-recursive skills enabled by default. Codex owns user communication,
  requirement clarification, big-picture direction, task briefing/negotiation,
  holistic final judgment, and noise filtering; Gemini owns hands-on reading,
  skill application, coding, verification, and self-checking. Use when the user
  authorizes Gemini in this conversation (for example with "@gemini",
  "$gemini-worker", or phrases like "let gemini handle this", "have gemini
  implement this", "ask gemini to review this diff", "offload this to gemini");
  once authorized in a conversation, authorization stays active for follow-up
  turns until the user asks to stop using Gemini. Without prior authorization in
  the conversation, handle the task directly.
---

# Gemini Worker

Pair Codex (lead / user communicator / final judge) with local Antigravity CLI `agy` (worker running Gemini by default). Codex understands user intent, keeps the big picture, clarifies gaps with the user, negotiates details with Gemini during execution, judges the overall result, and filters out unnecessary noise; Gemini reads relevant non-recursive skills and code directly, does the heavy lifting, runs verification, and self-checks before reporting back.

## Division of responsibility

- **Conversation-level authorization; then delegate execution actively.** Do not invoke Gemini in a new conversation until the user authorizes it once (for example with `@gemini`, `$gemini-worker`, or an explicit request). Once authorized in the current conversation, that authorization stays active for follow-up messages—do not require the user to repeat `@gemini` every turn—until the user explicitly says to stop using Gemini. While active, do not take over heavy code reading, implementation, or test-fix loops out of habit: actively delegate exploration, coding, batch updates, test writing, verification loops, rework, and independent `review` to Gemini.
- **Codex owns user alignment, big picture, negotiation, final judgment, and noise filtering.**
  - **Ground direction with docs + targeted code evidence before aligning or briefing**:
    1. Proactively check the target repository's `AGENTS.md`, `README.md`, and high-level `docs/` (architecture specs, decision records, active plan documents) to capture project goals, settled decisions, and phase boundaries.
    2. **Skim relevant structure and spot-read key code directly for evidence** (module layout, main entry points, core contracts/types, critical state transitions, or any anchor where docs might lag behind the actual codebase) so the big-picture direction is anchored in real code, not docs alone.
    3. Reserve Gemini `analyze` for **broad or deep exploration** (repo-wide reference sweeps, tracing call chains across many files, complex root-cause diagnosis, or large module deep dives) rather than spinning up `agy` just to check a few key files.
  - **Split skills by role**: when a task hits governance or planning skills that govern direction, locked decisions, or acceptance boundaries (such as `decision-lock` or `concise-plan-docs`), read their `SKILL.md` in Codex so user alignment and final judgment stay accurate. For hands-on execution, coding, audit, or analysis skills (such as `tidy-code`, `audit-refactor-project`, `code-analysis`), use their short description to decide whether to name them in the brief and let Gemini read and apply the full `SKILL.md` on site.
  - Talk with the user to uncover real intent, fill requirement gaps, and settle product/architecture trade-offs.
  - Negotiate with Gemini as work progresses: refine details, resolve reported ambiguities or conflicts, and steer direction. Follow up with `resume` using the returned `sessionId` so Gemini keeps its context instead of cold-starting.
  - Judge results holistically against user intent and filter out verbose trial-and-error, raw tool chatter, and irrelevant details before reporting crisp conclusions and decision points to the user.
- **Gemini owns hands-on execution, skill reading, and self-checking (non-recursive skills enabled by default).**
  - By default (`keepSkills: true`, `rawPrompt: false`), the bundled wrapper lets Gemini discover, read, and apply relevant non-recursive skills (`SKILL.md`) and `AGENTS.md` directly while stripping desktop noise (notifications, slash command expansion, artifact feedback pauses, and MCP servers) and hard-denying recursive delegation commands (`codex`, `agy`, `run-codex.mjs`, `run-gemini.mjs`).
  - **Strict precedence**: `(1) explicit goals, scope, boundaries, and user/Codex decisions in the prompt > (2) repository AGENTS.md > (3) skills (SKILL.md)`. Skills guide *how* Gemini executes and self-checks within bounds; they must never widen scope or override settled decisions.
  - Gemini must self-check before finishing (review its own diff, run relevant lint/type/test/build checks) and stop to escalate ambiguities or conflicts with options instead of guessing.
  - Pass `keepSkills: false` only when you intentionally want strict no-skills mechanical isolation (in that case, Codex must read `AGENTS.md` and every required `SKILL.md` itself and distill concrete constraints into the prompt).
- **Hard concurrency cap of 2 (prefer serial = 1).** Default to 1 active `agy` process at a time when tasks are sequential, dependent, or touch the same files. When two tasks are genuinely independent (such as disjoint read-only sweeps or edits in separate Git worktrees passed via `cwd`), you may run up to **2** `agy` processes concurrently—never exceed 2, to avoid account quota or rate-limit issues.
- **No recursive delegation.** Never let Gemini invoke `codex-worker`, `gemini-worker`, `claude-consult`, `claude-web`, `codex`, `agy`, or nested worker sessions.

## Modes

Choose the mode that fits the task:

- **`analyze` (read-only)**: default effort `medium` (escalate to `high`, `xhigh`, or `max` for complex diagnosis). Enforces `permissions.deny` on `write_file(*)` while allowing read-only `git` inspection (`status`, `diff`, `log`, `show`, `rev-parse`, `branch`, `ls-files`, `grep`). Makes no file edits.
- **`execute` (primary implementation & self-check)**: `--mode accept-edits` with workspace-scoped edits (`allowNonWorkspaceAccess: false`), `toolPermission: "always-proceed"` for build/lint/test commands, and `permissions.deny` blocking recursive delegation and MCP (unless `keepMcp: true`). Default effort `max`. Always specify goals, scope/boundaries, key decisions, and verification expectations. For isolated parallel edits, create a Git worktree first and pass its path as `cwd`.
- **`resume` (multi-turn negotiation & continuation)**: continue a previous `agy` conversation using its exact `sessionId` (`--conversation <id>`), default effort `max`. Ideal for clarifying details, answering Gemini's escalations, or steering follow-up fixes without losing context. Set `readOnly: true` when continuing an `analyze` or `review` session. Never use `--continue` / `-c`.
- **`review` (independent read-only diff review)**: fresh conversation with `write_file(*)` hard-denied and read-only `git` commands allowed; supports `review: { uncommitted?, base?, commit?, title? }`, default effort `high` (escalate to `xhigh` or `max` for high-risk diffs). Use as a clean-context cross-check for medium/high-risk changes to catch same-session self-check blind spots.

Never pass `--dangerously-skip-permissions` unless the user explicitly asks for it and accepts the risk.

## Running the worker

Read [references/usage.md](references/usage.md) for full options and examples. Always invoke the bundled `scripts/run-gemini.mjs` via stdin JSON so multiline UTF-8 prompts and quotes never break in Windows PowerShell:

```powershell
@'
{
  "mode": "execute",
  "cwd": "D:/path/to/repo",
  "prompt": "Goal: ... Scope: ... Settled decisions: ... Verification: ..."
}
'@ | node "D:/code/agent-toolbox/skills/gemini-worker/scripts/run-gemini.mjs"
```

Resolve `scripts/run-gemini.mjs` relative to this skill's directory. The wrapper uses `agy --input-format stream-json --output-format stream-json --print-timeout 0s`, follows the default `agy` model unless `model` is explicitly passed, waits until Gemini finishes naturally with no kill timeout, and prints a single compact JSON summary (`ok`, `mode`, `effort`, `exitCode`, `status`, `sessionId`, `durationMs`, `lastMessage`, `usage`, `deniedActions`, `errors`). Never wrap `run-gemini.mjs` in an artificial short kill timeout, and never downgrade `execute` or `resume` below `max` merely because a run takes several minutes—let it run to completion and judge by `ok`, `status`, and `exitCode`.

## Briefing and negotiation contract

Every worker brief MUST clearly state:

1. **Goal & acceptance criteria**: what user outcome or behavior defines done.
2. **Scope & boundaries**: target files/modules plus explicit non-goals or off-limits paths.
3. **Settled decisions & guardrails**: user/Codex decisions, relevant authoritative `docs/` paths or decision IDs from grounding, trade-offs, and any skills to apply or avoid (explicitly taking precedence over skill defaults). When `keepSkills: false` is used, include distilled concrete constraints with source paths instead of referencing skill names.
4. **Verification & self-check**: expected build/lint/test commands (or instruct Gemini to run the relevant repo checks and self-review its diff).
5. **Escalation & report format**: stop and escalate ambiguities/conflicts with concrete options rather than guessing; return concise facts (changed files, verification commands and exit codes, self-check findings, blockers).

Keep briefs concrete and outcome-oriented. Avoid vague "make it better" requests, and avoid micromanaging line-by-line code edits that Gemini can figure out better on site.

## Judge holistically and filter noise before reporting

Treat Gemini output as an engineer's report, not blind proof of completion:

- After **`execute`**, inspect `git status` and `git diff --stat` (and spot-check critical contract/behavior diffs in the workspace or worktree), verify the reported test/build commands and exit codes, check `deniedActions` for any soft-denied tool calls, and judge whether the result truly solves the user's need without unintended scope creep.
- For medium-to-high-risk or multi-file changes, consider running an independent **`review`** pass (`review: { uncommitted: true }`) so a fresh Gemini context cross-checks for regressions or blind spots.
- After **`analyze`** or **`review`**, spot-check critical claims or file paths before basing big decisions on them.
- **Filter noise for the user**: strip out intermediate command chatter, dead-end attempts, and redundant logs; report only clear outcomes, key changes, verification status, and any choices that genuinely need the user's input.
- If Gemini repeatedly hits capacity, quota, or rate-limit errors (whether aborted automatically by `run-gemini.mjs` with `abortedReason: "model_at_capacity"`, or observed across retries/consecutive runs), **stop the task immediately and report it to the user**. Do not keep retrying the same model, do not silently switch to another model on your own, and do not launch further `agy` runs until the user says how to proceed.
- If a run fails or returns `ok: false`, inspect the exact error, `deniedActions`, and workspace state before retrying or negotiating via `resume`; do not silently loop identical failing calls.
