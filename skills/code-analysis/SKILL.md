---
name: code-analysis
description: >-
  Investigate a specific performance, reentrancy or concurrency question
  in a function, module or flow. Use for "why is this slow?", "could this
  callback re-enter?" or a suspected race. Read-only diagnosis with measured
  or traced evidence. Use audit-refactor-project for system-wide assessment
  and tidy-code for authorized local optimization.
---

# Code Analysis

Answer the requested question with the smallest investigation that can distinguish the likely causes. Edit no files and write no replacement code. A negative result or an identified evidence gap is a valid outcome.

## Frame the investigation

- Identify the requested dimension (performance, reentrancy/concurrency, or both), affected flow and explicit exclusions. For performance, identify the metric, scenario and scale. State reasonable assumptions. Ask when missing information would change the investigation.
- Treat "check only this function" as a boundary. Explain what that boundary leaves unresolved. Treat "I suspect this function" as a hypothesis when the question concerns a broader symptom. Test it first, then follow relevant upstream triggers and downstream costs within scope, even if the suspicion came from the lead.
- Label evidence for each conclusion. `MEASURED` cites a run, profile, log or trace. `DERIVED` gives a calculation or execution sequence and its assumptions. `UNVERIFIED` identifies a missing observation or contract and stays outside findings. Reuse representative measurements. Take a new one only when authorized and proportionate, without writing to the workspace or changing persistent state.

## Performance

1. Trace the scenario from the relevant entry point to the work that determines the metric. Count invocations, loop sizes, queries, copies, serialization, retained memory and serial versus overlapping waits as relevant. Relate growth to realistic input sizes.
2. Attribute costs using the same workload, units and time window. Group repeated work by cause across sites. Count exclusive time once, exclude nested duplicates and distinguish total work from latency on the critical path. If overlap is unknown, give bounds or request a trace.
3. Check competing explanations. Prioritize the dominant cost and contributions around 20% or more as a reporting guide. Honor user targets first. Include smaller costs when their combined effect, frequency, tail latency, retained growth, budget violation or scaling at credible volumes makes them material. Show the evidence for significance.
4. Separate observed cost from recoverable savings. Fewer operations can be derived from code. Confirm a speedup only with comparable before/after measurements.

## Reentrancy and concurrency

1. Establish the responsibility, readable state, permitted writes and calls, and lifecycle of the API, hook or callback. Use the authoritative contract and intended production role. Visibility, overridability, a shared phase or a test that can make the call is not permission. If permission is unclear, report the missing contract evidence. Avoid inventing permission or declaring a use unsupported to dismiss it.
2. Trace a normal supported call sequence through the relevant callback, observer, await or external call. Confirm how the operation can occur in production. An existing caller can violate the contract. Missing in-repo callers alone cannot rule out supported public use.
3. Locate both partially updated state and reads carried across the boundary. Identify which later writes, notifications or resource releases depend on those earlier reads.
4. Check whether ordering or current state already makes the sequence correct. Finishing related writes before a hook closes an inconsistent observation window. Separately verify that the old flow can safely continue after a permitted callback establishes new state.
5. Show where control leaves, which permitted operation runs, what state changes, where old work resumes and the exact wrong result.

Report a runtime finding only when the operation is permitted, the supported sequence is reachable, and the harmful result is demonstrated. Mention explicitly excluded calls only to clarify scope. Missing permission evidence leaves the verdict open. A test cannot establish contractual permission.

In single-threaded code, trace actual synchronous callbacks and await continuations. Avoid imaginary parallelism and exhaustive interleaving lists. Use smart-contract assumptions only for smart contracts. For proven stale work, check whether existing ownership, relationships or reference identity already distinguish the new state before suggesting extra coordination.

## Stop and report

Follow up only when a specific missing fact could change the verdict. Stop when the question is answered, the principal causes account for the symptom or the next check would exceed scope, cost more than it resolves, or repeat an inconclusive investigation. Honor requests for comprehensive coverage within the named scope. State what remains unexamined.

- **Verdict** — confirmed problem, no significant problem in the checked scenario, or insufficient evidence.
- **Findings** — give the location, mechanism, evidence label, calculation or sequence, and resulting effect. Limit each fix direction to one sentence with the likely scope of change. Skip generic tuning advice.
- **Limits** — distinguish ruled-out suspects from unexamined paths. Name any missing contract clarification, measurement or reproduction needed when the result is uncertain.

Keep negative results short. Flag a serious incidental correctness issue separately without expanding the investigation. Leave implementation to a separately authorized step. A plain bug fix needs no automatic refactor. If the original task includes a fix, use its existing authorization for the implementation step.
