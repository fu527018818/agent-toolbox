---
name: audit-refactor-project
description: >-
  Audit a repository or several interacting modules for duplicated ownership,
  unnecessary complexity and performance costs. Also use for authorized
  cross-feature simplification and refactoring. Audits, diagnoses and plans
  are read-only by default. Use code-analysis for one performance or
  concurrency question and tidy-code for a local cleanup.
---

# Audit and Refactor a Project

Trace required behavior across features, locate the earliest responsible owner and recommend the simplest change that preserves the real contracts. Select the mode from the requested deliverable and scope.

## Modes

- **Audit** — for review, assessment, system-wide diagnosis or a proposed plan, inspect and report only. Use read-only checks. Leave edits, automatic fixes and side-effecting verification for authorized implementation. Acknowledging findings or approving an assessment alone gives no permission to edit.
- **Refactor** — an explicit request to implement, clean up, simplify or refactor authorizes complete behavior-preserving internal changes within the stated boundary. Proceed on settled details without asking again. An announcement or a lack of objections cannot expand scope.
- **Both modes** — preserve required behavior, access controls, data integrity, resource limits, agreed internal boundaries, phase limits and exclusions. Changing a frozen decision or removing a user-visible feature, workflow or public contract needs explicit authority for that change. Where intent remains unclear, continue read-only work and clarify only the blocking decision.

## 1. Map the scope and baseline

Read applicable instructions, project structure, relevant decisions, contracts and worktree status. Preserve unrelated changes. List in-scope modules and production flows, exclusions and dependencies. Exclude generated and vendored code unless implicated. Prioritize the highest-impact paths first. For a comprehensive audit, track coverage until all agreed areas are checked or explicitly reported as gaps. A sample supports conclusions only about that sample.

Reuse current evidence for unchanged inputs. Identify required checks and existing failures. In refactor mode, run practical baseline checks and capture representative metrics for hot paths before editing. Separate prior failures from regressions.

Only the lead can split work across agents, and only when delegation is authorized. A delegated worker handles its assigned scope, never calls another agent and sends conflicting evidence, options and unresolved decisions back to the lead. When working alone, proceed by subsystem without adding a delegation step.

## 2. Trace real flows

Follow each relevant entry point to its side effects and output. Identify producers, owners, allowed reads and writes, callbacks, lifecycle, persistence, external calls and consumers. Compare code, tests and current contracts. A test or caller can violate the contract. For guards and fallbacks, establish which supported paths require them and where the underlying guarantee is made.

Before recommending or making local changes, apply the failure semantics and [Source and trust](../tidy-code/SKILL.md#source-and-trust) criteria in [tidy-code](../tidy-code/SKILL.md). When working from a brief, use the equivalent constraints supplied there. Check every supported input path and callback sequence.

Investigate repeated parsing, copies, scans, queries in loops, serial waits, unbounded retention, eager work and algorithmic costs at realistic scale. Use existing profiles, counts or calculations. For deeper performance or callback questions apply `code-analysis` to the disputed flow. Keep suspicions with assumptions and a proposed check separate from confirmed findings. Protect streaming, batching and incremental behavior.

### Cross-feature consistency

Finish tracing each candidate flow before merging anything. Compare interpretation, normalization, validation, defaults, units, filtering, ordering, state changes, errors, publication, persistence and output. Answer these questions before consolidating.

- Which fact or rule belongs to one domain owner? Where does each consumer independently reinterpret it?
- Where do the paths legitimately diverge? What behavior or change obligation requires the difference?
- Would sharing make a future rule change local to one owner, or add flags, optional fields and weaker types?

Share only the stage whose semantics agree. Use a canonical representation there and derive feature-specific values at the first real difference. Keep independent policies separate even when today's formulas match. Respect selected separation of ownership and avoid universal processors that erase meaningful distinctions.

## 3. Rank findings and decide

For each material finding, cite its location, cause, affected users or callers, consequence and confidence. Weigh frequency, reach, measured cost, maintenance burden, fix effort and migration risk. Use the following priorities as a guide.

- **P0** — demonstrated critical correctness or data integrity failures.
- **P1** — dominant bottlenecks or conflicting ownership with significant impact.
- **P2** — demonstrated maintenance costs and unnecessary structure.
- **P3** — minor local improvements worth mentioning in scope.

Internally distinguish required, externally constrained, redundant, speculative, obsolete and unresolved items. Only remove internal mechanisms after establishing their obligations are covered or obsolete. A repository search cannot exclude external use.

Keep user-visible features, workflows and public or uncertain exports in a **separate removal-candidate inventory**. Include count, evidence, expected gain, affected contract, migration cost, risk, confidence and recommendation (keep, investigate or request approval). Do not remove candidates without explicit authorization.

**Stop here for an audit** and report coverage, ranked evidence, candidates and recommended next steps. For an authorized subsystem rewrite, explain the evidence, expected gain, scope and trade-offs first. The lead resolves technical choices within the agreed boundaries. Obtain user approval for scope extensions, changes to public contracts or settled architecture, and new dependencies unless the user already authorized them. New evidence that undermines the approach pauses those edits. Continue independent authorized work.

## 4. Repair in ownership order

1. Demonstrate each approved issue with the real flow, cost or a focused failure. Repair the earliest owner of malformed data, repeated work or conflicting state.
2. Define the shared stage once. Migrate every affected in-scope caller and test. Confirm that consumers retain their distinct semantics. If a coherent migration needs broader scope, resolve this before the affected edits.
3. Remove superseded internal branches, wrappers, helpers, imports, configuration and compatibility paths with no remaining obligation. Search for old symbols and downstream reinterpretations. Leave no partial migrations or speculative extension points.

## 5. Verify and report

Run focused tests as work progresses. Honor project requirements and run the broadest practical checks for the changed scope, including formatting, type checks, lint, tests, builds, documentation and end-to-end flows for a full refactor. Test the canonical stage and each consumer's distinct behavior. Compare hot paths on the same workload before and after. Report regressions and avoid speed claims without measurements.

Recheck the diff and production flows for missed consumers, duplicate ownership, weakened types, altered contracts, leftover workarounds and unrelated edits. Report actual coverage, fixes, unresolved candidates, exact checks and results, remaining risks and verification blockers. Separate recommendations from completed changes.
