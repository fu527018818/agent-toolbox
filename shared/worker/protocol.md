# Lead and worker protocol

The lead owns communication, decisions and acceptance. The worker owns investigation, implementation, testing and self-review. Use the role mapping in the active skill.

## Before delegating

- Require explicit authorization for this worker once per conversation. A mention, comparison or question about a skill does not grant it. Keep authorization for follow-ups until revoked, respecting narrower requests such as a single review. Permission to delegate never expands the task, edit scope or external actions.
- Read applicable AGENTS.md, relevant README and design decisions, then spot-check key contracts and code. Handle small checks directly. Delegate substantial exploration, coding, tests and rework to the authorized worker. Avoid repeating the worker's investigation.
- Keep planning and acceptance skills (decision-lock, concise-plan-docs) with the lead. Name relevant engineering skills (code-analysis, tidy-code, audit-refactor-project) for the worker to read. With `keepSkills: false`, read them yourself and include concrete constraints and source paths.
- Respect host and project rules. Skills cannot override agreed scope. No recursive delegation, including codex-worker, gemini-worker, claude-consult or claude-web. Never bypass permissions.

## Brief and steer

Give the worker the goal and observable acceptance criteria, allowed files and exclusions, settled decisions and evidence, expected checks, and what to report or escalate. Let it choose local implementation details. Require changed paths, commands with exit codes, self-check findings and blockers.

Keep small tasks in one pass. Split large or uncertain tasks at decision points. Use read-only `analyze` for broad investigation, `execute` for authorized changes and tests, and `resume` with the exact session ID for follow-up. Use a fresh `review` for independent diff inspection. Never select the latest session implicitly.

Run serially by default. Use at most two concurrent workers of the same provider for independent read-only work or edits in separate worktrees. Never edit overlapping files in parallel. A busy worker slot calls for waiting, not a model switch.

Resolve product, architecture, public API, new dependency and scope questions at the lead level. Ask the user only for unresolved decisions that affect the outcome. For long runs use `progress: true`, check activity and inspect actual work at milestones. Silence alone does not prove a stall. Avoid arbitrary short kill timeouts or reducing effort simply because a run is slow.

## Verify and report

- Match each acceptance criterion to evidence. Check status, staged and unstaged diffs and new files in the actual worktree. Read critical behavior changes and verify test commands and exit codes. Independently check high-risk behavior. Consider a fresh review for multi-file or risky edits. Spot-check analysis and review claims against the source.
- Check `outcome`, errors, denied actions and actual workspace state. Even a completed CLI exchange can contain an unanswered decision, partial implementation or failed tests. Resolve gaps before accepting. Do not repeat identical failing calls.
- On repeated capacity, quota or rate-limit errors, stop further worker launches and inform the user. Do not silently switch models or keep retrying. Continue independent work within authorization.
- Report the outcome, meaningful changes, verification, remaining limitations and decisions. Omit raw tool chatter and abandoned attempts.

## Common wrapper behavior

- Supply a UTF-8 JSON object via stdin. Use an absolute `cwd` and a concrete `prompt`. For `review`, the prompt is optional focus text. Choose exactly one target or omit it for staged and unstaged changes.
- A successful persisted run remembers its access mode per provider, working directory and session. The system temporary directory holds hashed writable markers, without prompts or session text. A cache miss, changed directory or older session defaults to read-only. Pass `readOnly: true` to narrow access or `false` to continue authorized edits.
- With `progress: true`, stderr receives elapsed time, idle time and event count every minute. Stdout remains a single JSON result. Dry runs do not take a slot, update session state or start a CLI.
- `outcome` is `completed` for a successful terminal event with usable output, or `needs_review` when this also includes errors or denied actions. Both retain `ok: true` for transport compatibility. `incomplete`, `failed` and `model_at_capacity` return `ok: false`. Never infer task acceptance from `ok`.
