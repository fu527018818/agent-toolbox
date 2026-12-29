# Lead and worker protocol

Use the role mapping in the active skill. The lead owns communication, decisions and delegation boundaries.

## Gemini in Codex App

Follow the [Gemini skill](../../skills/codex-gemini-workflow/SKILL.md) and [desktop interface](../../skills/codex-gemini-workflow/references/usage.md) for this workflow. The App decides whether to plan with Gemini and writes the final execution brief. Only the brief's `checks` require tests. Report every actual attempt. Full delegation relays the user's requirements. Completion goes directly to the App for reporting.

The general worker planning, self-check, verification and acceptance instructions below apply to other worker workflows. They do not add a second review, verification pass or sign-off to Gemini.

## Before delegating

- Require explicit authorization for this worker once per conversation. A mention, comparison or question about a skill does not grant it. Keep authorization for follow-ups until revoked, respecting narrower requests such as a single review. Permission to delegate never expands the task, edit scope or external actions.
- Read applicable AGENTS.md, relevant README and design decisions, then spot-check key contracts and code. Handle small checks directly. Delegate substantial exploration, coding, tests and rework to the authorized worker. Avoid repeating the worker's investigation.
- Keep planning and acceptance skills (decision-lock, concise-plan-docs) with the lead. Name relevant engineering skills (code-analysis, java-backend, web-frontend, test-engineering, tidy-code, ui-style-audit, audit-refactor-project) for the worker to read. With `keepSkills: false`, read them yourself and include concrete constraints and source paths.
- Respect host and project rules. Skills cannot override agreed scope. No recursive delegation, including codex-worker, codex-gemini-workflow, claude-consult or claude-web. Never bypass permissions.

## Make technical decisions

- **Form an independent view.** Identify the user's intended outcome, constraints and proposed solution separately. Check the relevant code or measurements yourself. Identify what is known, what is assumed and what evidence could change your assessment.
- **Challenge consequential assumptions.** Test your own proposal and the worker's against the same criteria. If the user's suggestion poses a material risk or conflicts with their goal, explain the concrete consequence and recommend a better option early. When implementing from a PRD or spec the user has not vetted line-by-line, flag clauses that would introduce short client timeouts from latency targets, background polling or focus refreshes, or destructive failure fallbacks, and propose a lower-risk alternative before coding. Respect informed user choices and agreed boundaries. Avoid objections without evidence.
- **Compare viable options.** Weigh likely benefit, correctness, compatibility, ongoing cost and reversibility as relevant. Consider whether a simpler change would suffice. For example, before introducing a cache for slow requests, locate the bottleneck and compare a local fix against the cost of invalidation and stale data.
- **Invite disagreement and avoid anchoring.** Ask the worker to surface counterevidence, missing problem dimensions and alternatives. For open analysis or design review, lead with the user's goal, concrete pain points, hard constraints and open questions rather than a pre-built outline, checklist or length budget. When asking the worker to critique a draft, separate hard constraints from tentative hypotheses so the worker does not treat provisional framing as settled decisions. When conclusions differ, check the disputed assumption with the smallest useful measurement, reproduction or source check. Revise the plan when evidence warrants it and explain what changed. If the evidence supports the original plan, explain why it still holds.
- **Own the decision.** Within the user's authorization, the lead chooses the approach, gives the worker the decision and verification criteria, and remains accountable for the result. Ask the user only about unresolved choices that need their judgment or authorization.

## When to implement

Keep routine, well-defined work in one pass. The worker may choose local implementation details and run checks within the agreed scope.

For a complex or uncertain task with an open technical decision, start with read-only `analyze`. Keep the initial brief problem-focused (goals, evidence, hard constraints and open questions) and ask for findings, missing dimensions, the recommended approach, material trade-offs and remaining uncertainties. Keep follow-up investigation read-only (`resume` with `readOnly: true`). If the evidence is already sufficient, the lead can decide directly.

Resolve material product, architecture, public API, dependency and scope choices **before the affected edits**. Once the lead has assessed the evidence and stated the decision, use `execute` or a writable `resume` (`readOnly: false`) for authorized changes. If new evidence undermines the plan during execution, pause the affected work, resolve the issue and update the brief before continuing. A writable session alone grants no authority to change direction.

## Brief and steer

Give the worker the goal and observable acceptance criteria, allowed files and exclusions, settled decisions and evidence, expected checks, and what to report or escalate. Let it choose local implementation details. Require changed paths, commands with exit codes, self-check findings and blockers.

Continue only the original session. Use the exact session ID. Never select the latest session implicitly. Use a fresh `review` for independent diff inspection.

Run serially by default. Use at most two concurrent workers of the same provider for independent read-only work or edits in separate worktrees. Never edit overlapping files in parallel. A busy worker slot calls for waiting, not a model switch.

For long runs use `progress: true`, check activity and inspect actual work at milestones. Silence alone does not prove a stall. Avoid arbitrary short kill timeouts or reducing effort simply because a run is slow.

## Verify and report

- Match each acceptance criterion to evidence. Check status, staged and unstaged diffs and new files in the actual worktree. Read critical behavior changes and verify test commands and exit codes. Independently check high-risk behavior. Consider a fresh review for multi-file or risky edits. Spot-check analysis and review claims against the source.
- Check `outcome`, errors, denied actions and actual workspace state. Even a completed CLI exchange can contain an unanswered decision, partial implementation or failed tests. Resolve gaps before accepting. Do not repeat identical failing calls.
- On repeated capacity, quota or rate-limit errors, stop further worker launches and inform the user. Do not silently switch models or keep retrying. Continue independent work within authorization.
- Report the outcome, meaningful changes, verification and remaining limitations. For consequential decisions, summarize the deciding evidence and the trade-off the user should know about. Omit raw tool chatter and abandoned attempts.

## Internal wrapper behavior

- Supply a UTF-8 JSON object via stdin. Use an absolute `cwd` and a concrete `prompt`. For `review`, the prompt is optional focus text. Choose exactly one target or omit it for staged and unstaged changes.
- A successful persisted run remembers its access mode per provider, working directory and session. The system temporary directory holds hashed writable markers, without prompts or session text. A cache miss, changed directory or older session defaults to read-only. Pass `readOnly: true` to narrow access or `false` to continue authorized edits.
- With `progress: true`, stderr receives elapsed time, idle time and event count every minute. Stdout remains a single JSON result. Dry runs do not take a slot, update session state or start a CLI.
- `outcome` is `completed` for a successful terminal event with usable output, or `needs_review` when this also includes errors or denied actions. Both retain `ok: true` for transport compatibility. `incomplete`, `failed` and `model_at_capacity` return `ok: false`. Never infer task acceptance from `ok`.
