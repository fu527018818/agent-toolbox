---
name: test-engineering
description: >-
  Design test cases from requirements, implement focused automated tests,
  audit existing tests for gaps, weak assertions, flakiness or leaks,
  reproduce a defect with a test, or run and assess a requested test suite.
  Routine implementation checks, formatting, builds or lint alone do not
  require this workflow.
---

# Test Engineering

Identify the behavior at risk and the observation that would distinguish a correct result from a plausible defect. Choose the smallest test that can make that distinction.

## Choose the mode and scope

Select by deliverable. Combine modes when explicitly requested. No mode requires completing the others first.

- `CASES` — design cases with preconditions, actions and expected outcomes. Answer in the conversation unless a written artifact is requested.
- `IMPLEMENT` — add or change the requested tests and supporting fixtures within scope. Editing production code requires its own authorization.
- `AUDIT` — review existing coverage, assertions, isolation and reliability. Report evidence and missing checks. Leave files unchanged.
- `VERIFY` — run the requested checks and assess the results. Report uncovered risks without adding tests, expanding the run or editing files.

Honor project instructions and the worker brief, including required checks, command limits, permitted writes and exclusions. Report a blocked check and its consequence. A focused run cannot replace a required suite.

Use `concise-plan-docs` for planning documents and `decision-lock` for settled decisions. A delegated worker leaves both with the lead and reports conflicts. Use `code-analysis` for a specific performance or concurrency question, `tidy-code` for local cleanup and `audit-refactor-project` for a cross-feature audit or refactor.

## Map requirements to risks

Derive expected results from the user's decisions and the governing contract. Trace the relevant production paths and existing tests. A legacy assertion, snapshot or implementation quirk can contradict the requirement. Flag unresolved expectations before encoding them.

Prioritize failures by impact and likelihood. When a shared contract, state or fixture changes, consider which existing callers and behaviors could regress. Keep the assessment within the requested scope.

One line can cover a single regression. For larger tasks, map each risk to its cases, observable outcomes, existing coverage and gaps. Distinguish cases designed, implemented, executed and passing.

- Choose representative inputs from each group with distinct behavior. Check both sides of meaningful limits and the limit itself.
- When conditions interact, cover combinations that change the result or expose a rule taking precedence. Avoid repeating the same check at the same boundary. Keep checks at different boundaries when they catch different failures.
- Follow supported state transitions, including repeated actions, rejection and recovery where relevant. Identify what must remain unchanged on failure. For refreshable or re-fetched views, include a failure-preserves-state check (populated state encountering transport, timeout or business failure leaves existing content intact while a legitimate empty response clears it); never encode a defect such as failure-clears-UI as the expected passing assertion.
- Include applicable non-functional risks such as latency, resource use and concurrency. State the workload, conditions and acceptance criterion where known.

Follow the project's naming and ID conventions. Preserve stable IDs and avoid introducing numbering where none exists.

In an audit, trace each claimed check to the assertion that would fail. Cite the test location, the defect it could miss and the smallest check that would expose it. Distinguish an observed failure from a suspected gap.

## Exercise the intended boundary

Follow the repository's test framework, layout, naming, fixtures and discovery rules. Read the project helper's source or the installed library's interface before calling it. Reuse existing support and add dependencies only when authorized.

1. Choose the entry point that owns the behavior. Set up a supported starting state and exercise the same path a real caller uses.
2. For test-driven development or defect reproduction, run the focused test before changing production code. Confirm the test fails because the required behavior is missing or wrong. A broken fixture or missing dependency proves nothing about that behavior.
3. After an authorized change, rerun the same test. For a refactor, establish a passing baseline for required behavior and preserve it across the change. Avoid freezing incidental call order, private methods or intermediate representations.

Keep the behavior under test real. Use doubles only for collaborators outside the boundary being verified. State what each double cannot prove. A recording fake can show which write was requested. It cannot establish persistence in the real store.

## Assert outcomes and isolate effects

Assert the observable business result, including relevant values, state transitions and failure invariants. An HTTP 200 or the presence of an element suffices only when that is the full contract. Derive expected values independently of the logic under test.

For a write, read the result back independently and check required side effects at their destination. For rejection, assert the expected error and verify that protected state is unchanged and prohibited effects did not occur.

- Give each test its own data and resources. Register cleanup as soon as each resource is acquired so partial setup and failed assertions leave no leaks. Restore shared settings and release only resources the test owns.
- Report cleanup errors even when the test also fails. Preserve the original failure and identify anything left behind.
- Control time, randomness and scheduling where they affect the result. Await signals or poll observable conditions with bounded timeouts. Avoid fixed sleeps.
- For a race, confirm the competing operation reached the relevant point before releasing the paused one. Starting a second task alone does not establish overlap.
- Preserve failed attempts, seeds and relevant diagnostics. Use reruns to investigate order, timing or shared state. A later pass cannot erase an earlier failure.

## Verify and report

Run the requested checks and inspect fresh structured results for that invocation when available. Otherwise use the runner's output. Match discovered tests and active filters to the requested scope. Check executed counts, skips, failures and exit code. Treat zero collected tests or a stale report as a verification gap.

Never weaken an assertion, hide a failure, narrow discovery, refresh expected output or add a skip merely to get a passing run. Correct a genuinely wrong expectation only with authoritative contract evidence and permission to edit. Cite the evidence and explain the correction.

Describe the behavior exercised and its scope separately from which dependencies were real or simulated. State what remains unverified. For example, a real CLI process using a stubbed API can verify argument handling while leaving the live service contract untested.

Give the changed paths or findings, exact commands, exit codes and relevant results. Separate product failures from test or environment failures where the evidence permits. Identify unresolved risks and the next check needed to settle each material gap.
