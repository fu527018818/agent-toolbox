---
name: concise-plan-docs
description: >-
  Write or maintain implementation plans, specifications, numbered decisions,
  acceptance criteria, task boards and execution records. Use for bounded
  updates or expressly requested consolidation of project planning documents.
  Keep each rule in one authoritative place. Ordinary code edits, README copy,
  API reference and general prose do not require this workflow.
---

# Concise Plan Docs

Make the requested change easy to implement and verify. Give every rule one authoritative home. Plans reference that definition and state the local action. Analysis and history explain it without changing it.

## Choose the smallest useful deliverable

Honor the requested format. Answer questions and propose plans in the conversation unless a file is requested or part of the agreed deliverable. Routine code changes need no automatic documentation package. Prefer a focused update to an existing document. A long project may benefit from separately maintained decisions, milestones and execution records.

These roles can share a file through distinct sections. Create separate documents only where they help readers or clarify ownership.

- **CONTRACT** defines required behavior, ownership, user-visible boundaries, data and persistence semantics, exclusions, approved exceptions and decision status.
- **PLAN** describes deliverables, sequence, dependencies, owners, verification commands and exit criteria. Cite decision IDs and give the consequence for this work.
- **ANALYSIS** distinguishes observations, measurements, derivations, proposals and unresolved questions.
- **RECORD** states what actually ran, when, the evidence and remaining gaps. Retain accurate historical outcomes even when the current contract changes.
- **INDEX** points to the owners and tracks status without restating rules.

For a new or structurally revised document, make its role, authority, scope and permitted definitions clear in the existing style. An edit to a single decision or acceptance criterion rarely needs metadata changes. Use the project's language and conventions.

## Resolve authority before writing

Identify the current deliverable, permitted mutations, non-goals and authoritative owner of the subject. Read the governing definition first. Within applicable instructions, the user's latest explicit decision governs the affected requirement, followed by the designated specification in its scope. Use source and measurements to establish current behavior. A plan, record or previous assistant summary cannot redefine either kind of fact.

For settled boundaries, apply `decision-lock`. An idea under discussion stays a proposal. If implementation differs from the target, record the gap. If a correction would change a settled decision, raise the smallest `DIRECTION_CONFLICT` to the lead or user with evidence and options. Proceed on independent in-scope work.

## Select the mode by intent

- `ANALYSIS` — assess evidence or discuss whether a change is needed. Leave files unchanged unless the user requests a written artifact.
- `AUTHORITY_CHANGE` — create or amend a contract when a rule change is explicitly requested. A reference to a decision ID alone gives no authority to change it.
- `PLAN_CHANGE` — update tasks, sequencing, dependencies, ownership or acceptance checks under the existing contract. Escalate any new product requirement.
- `RECORD` — record verified work and distinguish planned or unchecked items.
- `DOC_CONSOLIDATION` — reorganize or deduplicate documents only when requested.

When only editorial details are unclear, follow local conventions. If edit permission or the intended decision itself is unclear, analyze the effect first. Ask only for the choice needed to proceed. Scope to edit documents does not imply permission to implement code.

## Make a bounded change

1. For an authorized rule change, update its single definition first. For other modes, edit the document or section that owns the requested work.
2. Check dependent references. Classify hits by meaning. Update only active, in-scope instructions, acceptance checks and derived conclusions that would otherwise produce obsolete behavior. Replace superseded text in place. Flag material conflicts outside scope.
3. Preserve historic records, valid citations, unrelated matches, metadata and headings. For example, changing supported upload formats affects the current format acceptance tests described in the plan. Keep earlier test results and unrelated download rules intact.
4. Stop when the requested scope is internally consistent. Avoid global replacements and unrelated wording cleanup.

For consolidation, move definitions to their proper owners and replace duplicate definitions with links or decision IDs plus local consequences. Check for stale rules and contradictions. Preserve examples, tables, code and edge cases that change a reader's choices about behavior, ownership, sequencing, migration, interfaces, persistence or verification. No arbitrary length target applies.

## Verify and report

An actionable handoff explains the objective and rationale, settled and open choices, scope, dependencies, when to pause for a decision and observable completion criteria. Include only what the work needs. Check links, identifiers and acceptance checks against their owners. Keep the past and planned work distinguishable.

Where helpful use `LOCKED`, `DERIVED`, `PROPOSED`, `OPEN` or `DEFERRED` for decision status, `FACT` or `RECORD` for evidence and `EXECUTED`, `PLANNED` or `NOT_CHECKED` for verification. Avoid labels when the section makes the distinction clear.

Report changes, verification and unresolved decisions. Mention unchanged items only when the reason matters, such as an out-of-scope dependency. Omit work diaries and inventories of unrelated files.
