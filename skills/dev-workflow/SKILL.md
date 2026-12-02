---
name: dev-workflow
description: >-
  Orchestrate multi-step engineering tasks using the Antigravity + Codex
  toolbox (decision-lock, concise-plan-docs, audit-refactor-project,
  code-analysis, tidy-code, and codex-worker) by routing each phase to the
  right skill and execution owner. Use when the user asks to follow the
  standard workflow, run a structured multi-phase task, or combine planning,
  auditing, Codex delegation, and verification. Skip unused phases; not for
  simple one-off questions.
---

# Development Workflow

Route each phase of a multi-step engineering task to the single skill that owns it, keeping Antigravity in charge of architecture, contracts, and verification while optionally delegating bounded execution to local Codex CLI.

## Skill routing

Load only the skills needed for the current task. Do not duplicate their rules here—read the target skill's `SKILL.md` when entering its phase.

| Phase | Trigger / Need | Skill | Owner |
| --- | --- | --- | --- |
| 1. Lock boundaries | Decisions, scope, or non-goals are agreed or frozen | `decision-lock` | Antigravity |
| 2. Plan & contract | Creating or updating specs, numbered decisions (`D1`...), plans, or execution records | `concise-plan-docs` | Antigravity |
| 3. Diagnose / Audit | Whole-repo structural or performance audit/refactor | `audit-refactor-project` | Antigravity (+ optional `codex-worker` `analyze` for broad mechanical sweeps) |
| 3b. Focused analysis | Single-dimension read-only performance or reentrancy/concurrency check | `code-analysis` | Antigravity |
| 4. Implement | Local cleanup, simplification, or bounded module refactor | `tidy-code` | Antigravity |
| 4b. Delegate execution | Bounded batch edits, caller updates, or test-fix loops (only when Codex is authorized) | `codex-worker` (`execute`) | Codex CLI, directed by Antigravity |
| 5. Review & verify | Independent diff review (only when Codex is authorized) | `codex-worker` (`review`) | Codex CLI, spot-checked by Antigravity |
| 6. Final gate | Confirm `git status`, `git diff`, verification commands, and frozen direction | `decision-lock` (+ `concise-plan-docs` `RECORD` if tracking) | Antigravity |

## Operating rules

1. **Right-size the ceremony.** Skip phases that do not apply. A single-module cleanup goes straight to `tidy-code`; a single-flow performance question goes straight to `code-analysis`.
2. **Keep core architecture in Antigravity.** Read core contracts, entry points, and state transitions directly before planning or delegating. Never rely solely on secondhand summaries for design decisions.
3. **Respect Codex authorization.** Never invoke `codex-worker` until the user authorizes Codex in the current conversation (e.g., `@codex`, `/codex-worker`, or an explicit request). Once authorized, actively offload bounded sweeps, edits, test-fix loops, and diff reviews within the `codex-worker` concurrency cap (prefer 1, max 2).
4. **Decide here; execute there.** Apply `decision-lock`, `concise-plan-docs`, and `tidy-code` judgments in Antigravity, then give `codex-worker` concrete file boundaries, non-goals, and exact verification commands.
5. **Verify before reporting.** Treat every `codex-worker` result as a worker report—inspect `git status`, `git diff`, and actual test output before declaring completion.
