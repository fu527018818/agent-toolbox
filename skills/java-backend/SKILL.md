---
name: java-backend
description: >-
  Implement or review Java backend behavior involving request handling,
  authorization, Spring transactions, MyBatis or MyBatis-Plus queries,
  mapper XML or database writes.
  Follow the module's actual versions and persistence conventions. Skip
  formatting and unrelated Java edits. Route focused performance or race
  diagnosis to code-analysis, local cleanup to tidy-code, dedicated test
  work to test-engineering and cross-feature audits to audit-refactor-project.
---

# Java Backend

Trace the requested behavior from its real entry point to the observable response, stored state or external effect. Check only the boundaries the change can affect. Keep reviews read-only and limit implementation to the authorized scope.

## Establish the module's constraints

1. Read applicable project instructions and inspect a comparable flow in the same module. Identify the owner of each relevant decision, including validation, access checks, transactions and query construction.
2. Check the effective build settings, parent or dependency management, toolchain and runtime target. Verify that language features, JDK APIs, annotation packages and framework methods exist in the supported versions. A newer local JDK can hide an incompatible API call.
3. Inspect the active configuration, mapper discovery, interceptors and database dialect where relevant. Distinguish settings used by tests from those used by the affected deployment.

Follow explicit project decisions even when older code differs. Where practices vary, compare nearby implementations with the same constraints. If a material choice remains unresolved, explain its impact and ask before changing that boundary.

Reuse existing facilities. Avoid introducing a framework, dependency, abstraction or migration to make the code resemble an example.

## Preserve the request and response contract

- Trace binding and validation through the actual entry point. Preserve the meaning of omitted fields, explicit nulls, empty values and defaults, especially for partial updates.
- Identify the trusted source of caller identity and scope. Check permission for the operation and access to the specific records. A client-supplied owner or tenant field cannot establish that authority.
- Limit writable fields to those the caller controls. Check alternate entry points and bulk operations when they reach the same write.
- Preserve status codes, error translation, field names, types and serialization rules. Check precision, rounding, time zones and date boundaries when conversion changes.
- Inspect what reaches responses, exceptions, logs and traces. Keep credentials and restricted fields out of those destinations, including through automatic object serialization and SQL diagnostics.

## Trace transactions and effects

Start with the required outcome if a later step fails. Identify which writes must commit together, which effects can be observed separately and what the caller should receive.

For Spring-managed transactions, follow the call path through the configured transaction manager and resources.

1. Locate the actual transaction entry. In proxy mode, self-invocation bypasses the inner method's `@Transactional` advice. Check for an existing outer transaction before concluding that the write runs without one.
2. Resolve propagation, rollback rules and exception handling along that path. Check whether a failure escapes the advised method, is translated or caught, or marks the transaction rollback-only. By default Spring rolls back on unchecked exceptions and errors, but a checked exception alone does not trigger rollback.
3. Check thread changes, asynchronous work and separate data sources before assuming operations share the same transaction.
4. Locate external I/O inside the transaction. A slow call can prolong locks or connection use. A database rollback cannot undo a completed remote action. Check ordering, failure and duplicate delivery before moving the call across commit.

For competing writes, trace the condition read and the update that relies on it. Check database constraints, conditional updates and affected-row handling against the required outcome. Add locking, retries or compensation only for an established requirement with defined failure semantics.

## Follow the persistence policy

Determine how this module handles ordinary CRUD and handwritten queries. Reuse the supported approach for the operation, whether a generated method, a query wrapper, an annotation, mapper XML or another project convention. Leave unrelated legacy statements alone.

### Bind the intended statement

- For MyBatis, match the interface and method to the loaded statement. Check resource packaging and scan paths, namespace, statement ID, parameter names including `@Param`, and result mappings or aliases. During migration, check for duplicate registrations.
- Bind data values with `#{}` in MyBatis. `${}` substitutes raw text. Trace each substitution to its source and keep untrusted text out of SQL fragments, including wrapper escape hatches.
- Map user-facing sort keys and directions to an allowlist of fixed expressions. A bound value cannot select a column name. Preserve the specified handling of unknown keys.

### Check the rows reached

Inspect the final predicates for representative branches. Include joins, subqueries, counts and updates where relevant. Verify that tenant, ownership, visibility and deletion restrictions still apply to custom SQL. Confirm which interceptors actually run on this path.

- Distinguish an omitted filter from an empty selection. Check how the installed library renders null or empty collections and skipped conditions. An empty selection must never silently broaden a targeted write.
- For a targeted update or delete, require the intended scope even when every optional condition disappears. Follow the contract for rejection or a no-op and check that unrelated rows remain unchanged.
- Check join cardinality, null handling, stable ordering and page counts. Verify that row multiplication or filtering after pagination cannot change which records a caller receives.
- Trace per-row queries and lazy loads for N+1 behavior. Check row limits and projections, especially large text or binary columns. Use representative query counts and workload evidence before changing fetching or batching.

## Verify and report

Use the project's required checks and the smallest additional observation that distinguishes the intended result from a plausible regression.

| Claim | Evidence to seek |
| --- | --- |
| Compatible implementation | Build the affected module against the supported language and API target. |
| Request or access behavior | Exercise the real binding and authorization path with allowed and denied requests. Inspect returned fields and protected state. |
| Correct mapping and SQL | Load the configured mapper and exercise relevant branches against a compatible database. Check returned values, order and affected rows. |
| Commit or rollback | Call through the managed entry point, force the relevant failure and read state independently after completion. Check external effects separately. |

A mock invocation cannot establish executed SQL. A test's enclosing transaction can conceal a missing production boundary. Report what was real or simulated, the commands and exit codes, observed outcomes and any unverified contract. Give the smallest remaining check when evidence is missing.
