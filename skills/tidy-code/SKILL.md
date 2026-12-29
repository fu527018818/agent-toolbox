---
name: tidy-code
description: >-
  Review or simplify a bounded module, feature or file. Use for local
  refactoring, removing unnecessary layers, improving a caller-facing API
  or implementing a performance fix. Review alone is read-only. Route
  single-flow performance or concurrency diagnosis to code-analysis and
  cross-feature audits to audit-refactor-project. A routine bug fix or typo
  does not by itself call for refactoring.
---

# Tidy Code

Evaluate simplicity across callers and implementation together. Preserve business behavior, data integrity, safety, access controls, established contracts, agreed internal boundaries and required performance, resource and compatibility targets. Within those constraints, compare readability, change cost, caller effort, runtime cost and migration risk on the actual workload.

## Decide the scope

- **Review** — inspect the specified area, show the evidence and recommend changes. Stop before edits. A complaint about speed or complexity alone authorizes investigation only.
- **Implementation** — make the requested change within scope. Trace the relevant callers, producers, publication order, failure paths and tests first. Reuse verified findings. Inspect project conventions, dependencies and configuration as needed.
- Prefer a local repair when it fully resolves the cause. A broader rewrite inside the agreed area needs evidence that a smaller fix leaves wrong ownership, parallel flows or unnecessary state. Trace a representative flow first. Identify affected callers, benefit, migration risk and test coverage before expanding the change.
- If the fix would cross the authorized scope, change a public promise, break a settled internal boundary or require a new architecture decision, pause the affected work. Give the lead or user the evidence, consequence and options. Recommend a wider audit only for a systemic problem.

## Callers and publication

- Keep one canonical implementation for each rule or operation. Share only when meaning, ownership and change requirements coincide. Similar expressions can implement independent rules.
- Prefer one direct call for one common intent. Keep filtering, bookkeeping, sequencing and notification suppression with the owner. Separate calls can represent independently valid actions or lifecycles.
- Interpret mixed set-and-clear updates once. Define omission, explicit clearing, null-like values, merging and replacement consistently across types, documentation and runtime behavior.
- Reject input only for a concrete domain, safety, impossible-state or external-contract reason. Avoid new errors for values the contract can interpret safely.
- Publish each logical success coherently. Complete the required writes before the corresponding hooks, notifications, commits and invalidation. Preserve separately observable stages when required.

### Failure semantics

One logical update alone provides no basis for adding transactions, compensation, rollback, retries, locks, revisions, sessions, preflight, receipts or custom errors. Require a concrete user-selected or authoritative domain contract for such mechanisms. Keep required handling and surface failures at their proper boundary.

- Retry needs an explicit contract with retryable failures, idempotency, limits and stopping behavior.
- Rollback needs a contract defining what is undone and how.
- A custom error needs an existing consumer that acts on the distinction.
- Locking or revision state needs a demonstrated coordination requirement.

Catch, translate, suppress or continue only where this layer owns required cleanup, cancellation, recovery, observability or an external error contract. Do not collapse request or business failures and legitimate empty results into the same fallback value (such as `[]` or `null`) just to shorten code or remove branches, especially when a refresh can overwrite already-displayed state.

### Source and trust

Fix a broken invariant at the earliest responsible producer, data model or boundary. Verify all relevant input paths before relying on it. Once established, use the canonical value without repeated checks, copies or fallbacks while the guarantee still holds.

Check the justification in both directions.

| Mechanism | Establish before adding | Verify before removing |
| --- | --- | --- |
| Validation | A supported source and a concrete requirement at this boundary | All supported paths, including legacy storage and external input, provide the same guarantee |
| Copy or snapshot | Separate ownership, isolation, lifetime or measured performance need | No shared mutation, lifetime conflict or hot-path regression |
| Callback guard | A permitted operation, reachable ordering and concrete harm | All callbacks and continuations served by the guard remain correct |
| Wrapper | A real domain, policy, compatibility or integration responsibility | No supported consumer depends on that boundary, including external callers |
| Cache or precomputation | Representative cost and explicit freshness requirements | Recomputed work, latency and resource use remain acceptable |

For callbacks, establish the permitted reads, writes, calls and lifecycle before judging a guard. Visibility or a permissive test double alone gives no permission. Check partial state at notification and stale reads when old work resumes after a callback or await. Prefer existing ownership, relationships or reference identity over extra flags. Use `code-analysis` for a disputed execution sequence.

Where a safeguard has an unresolved purpose, keep it and identify the missing evidence. Remove an existing check only when every supported path remains covered or its need is ruled out. A missing in-repo caller alone cannot disprove public use. A test or existing caller can violate the contract. Cover rare supported flows, required rejection, cleanup and legal re-entry. Document excluded uses without inventing results or incidental error strings for them. Migrate tests that only encode obsolete mechanics.

## Reuse and readability

- Check for canonical project APIs, shared utilities and installed dependencies with the required semantics. Prefer them over reimplementations. Follow project import conventions. For example, where `lodash-es` is standard, use the matching direct import, preserve its name and declare the dependency in each consuming package. Confirm new dependencies with the user unless already authorized.
- Give each concept one precise name. Group related definitions, state changes, publication and owned error handling in execution order. Use early returns when they clarify the main path.
- Keep simple local conditions inline. Extract functions for recurring decisions and objects or components for cohesive responsibilities. Split by role. Avoid fragmenting the reading path or trading clarity for fewer lines.
- Remove a private pass-through with no independent responsibility and migrate its callers. Preserve even a one-line boundary when it owns a stable plugin entry, third-party isolation, authorization, persistence, transactions, cancellation, cleanup or error translation.

## Performance

Trace work at realistic scale. Remove unnecessary parsing, serialization, repeated queries, copies and scans before adding complexity. Check data structure choice, independent waits and work inside loops. Confirm that removing repeated reads preserves freshness and ordering.

Require workload evidence or an explicit requirement for batching, memoization, pooling or concurrency. Address invalidation, ordering, resource limits and failures where applicable. For a hot path, capture a representative baseline before editing. Compare the same workload after the change. Report any regressions. If measurement is unavailable, distinguish removed operations from predicted savings and state the blocker.

## Implement and verify

1. Capture the relevant supported behavior and failure semantics with focused tests where coverage is thin.
2. Fix the owning source, update every affected in-scope caller and migrate the relevant tests. Remove superseded paths, helpers, symbols, dependencies, configuration and stale comments once their remaining obligations are ruled out. Keep adapters only for a concrete compatibility need.
3. Search for stale references and duplicated rules. Review the resulting diff for behavior, ordering, readable flow, clear failures and unrelated changes.
4. Honor required project checks. For a local change, format affected files and run focused checks. Add type, lint, build, integration and regression checks as the affected contracts and risk warrant. Independently verify critical behavior. Report results, unresolved risks and skipped checks accurately.
