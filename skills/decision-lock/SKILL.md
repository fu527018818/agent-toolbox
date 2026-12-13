---
name: decision-lock
description: >-
  Preserve or explicitly revise user-approved decisions, phase boundaries and
  non-goals while reviewing plans or making authorized changes. Use for
  "follow the agreed plan", "keep the architecture", "revise D12", or
  when a proposed change conflicts with a settled direction. Skip for open
  design comparisons with no user decision and for ordinary status or
  verification reports without a decision at stake.
---

# Decision Lock

Protect the user's chosen outcomes and boundaries. Challenge weak assumptions and improve open details within the requested scope.

## Establish the contract

Identify the current deliverable, settled decisions, explicit exclusions, open questions and permitted actions. Reuse existing decision IDs. Preserve the user's wording where meaning depends on it. Show this breakdown only if it helps resolve ambiguity.

- Distinguish a decision ("use SQLite") from a preference ("SQLite might work"), a question or a request to investigate. Preserve time limits such as "for the prototype". Treat unclear commitments as open and avoid changing them silently. Ask only if the uncertainty blocks a material choice.
- Only the user's explicit choice, including adoption of a named specification, can create, replace or revoke a frozen decision. Apply a later correction to the affected part only. Keep unrelated decisions in force. Repetition in code, tests, generated documents or prior assistant summaries cannot freeze a proposal.
- Respect the current task's permissions independently. Agreeing that an issue exists does not authorize a fix. Analysis, review and planning stay read-only unless changes are requested. An authorized document edit covers the relevant text and in-scope consistency updates, without authorizing implementation.

## What to protect and what to examine

Protect selected architecture, ownership, API semantics, terminology, phase boundaries, non-goals and explicitly rejected alternatives. An internal choice remains reviewable unless the user selected it. Existing public contracts and compatibility obligations still constrain changes even when they are outside this list.

Within applicable instructions, resolve conflicting claims using the user's current decisions, then designated specifications in their scope, current source evidence, other documents and historical drafts, then prior assistant output. Code shows what happens today. Identify any gap between observed and required behavior.

Follow the relevant flow from producer through ownership, writes, consumers and persistence to verification. Trace the affected decisions into the sections and code paths that must honor them. Check the following where relevant.

- contradictions across active documents, missing owners or consumers and hidden dependencies
- incomplete transitions, no-ops, clearing, failure handling, infeasible sequencing or work leaking across phases
- repeated work, redundant abstractions, performance risks at realistic scale and missing acceptance tests

Review implementation details on their merits. Extra calls may represent separate lifecycles. Treat them as a defect only with evidence of a violated requirement or broken flow. Differences in naming or storage alone justify no new abstractions. Fix the earliest responsible step within scope. A settled outcome can still permit substantial internal refactoring when requested.

## Decide how to act

Classify findings by their effect. Use the labels when they help distinguish actions.

- `IN_BOUNDS_DEFECT` contradicts required behavior, source evidence or a related active rule. Correct it when authorized. Otherwise report it.
- `IN_BOUNDS_OPTIMIZATION` improves an open detail without changing the contract. Apply it only within an authorized improvement task.
- `DIRECTION_CONFLICT` requires changing a frozen decision. Pause the affected branch and follow the conflict protocol.
- `OUT_OF_SCOPE` falls outside the deliverable. Leave it unchanged. Surface important dependencies or risks separately.

## Conflict protocol

1. Raise material risks early, even for a settled choice. Cite the specific evidence, affected scenario, impact and uncertainty. Separate a defective implementation from a limitation of the decision itself. Distinguish the best observed result from a proven upper bound.
2. Seek a remedy within the decision. Compare its feasibility and cost against the user's requirements. Preserve the direction when an authorized remedy suffices.
3. If a change of direction is necessary or has a material advantage worth the user's attention, present the smallest alternative, trade-offs and migration cost. The lead may recommend a change. Only the user can approve it. Continue unaffected work and keep the current boundary until then.
4. Respect an informed choice. Revisit it only when new evidence or a changed requirement matters. A delegated worker pauses the affected work and brings counterevidence and alternatives to the lead.

## When the user changes course

Discard the rejected assumption, locate dependent conclusions and replace stale active rules, plans, acceptance checks and implementation within scope. Check for renamed or indirect remnants. Preserve accurate historical records. Report any remaining conflicts outside the authorized work. Verify phase dependencies before moving work across stages.

## Working with other skills

If delegating, distinguish user decisions from lead-assigned technical constraints in the brief. Specify non-goals, open choices, edit authority and acceptance checks. Both kinds of constraint bind the worker. The lead can revise its own technical instructions on evidence within the user's scope. The lead maintains the decision record and verifies the returned work against it. Use the relevant skills for the actual task only.

- For plans, specs and records, `concise-plan-docs` governs document roles and how to update references.
- For a bounded simplification or API review, `tidy-code` supplies caller and implementation criteria. For a single performance or concurrency question use `code-analysis`. For a system-wide investigation, `audit-refactor-project` traces ownership across features.

Finish by checking the requested deliverable against the affected decisions and exclusions. Verify authorized changes proportionately, including relevant tests and stale references. Distinguish facts, inferences and proposals. Report checks as `EXECUTED` with evidence, `PLANNED` or `NOT_CHECKED`. Claim performance gains only with comparable before/after measurements.
