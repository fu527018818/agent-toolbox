---
name: web-frontend
description: >-
  Implement or review web or desktop-web frontend behavior involving API
  requests, loading and empty states, refresh or polling triggers, caching,
  routing or keep-alive lifecycles, authentication recovery, and client-side
  error handling. Follow the project's actual framework version and request
  conventions. Skip pure styling or layout changes without data or lifecycle
  behavior (use ui-style-audit), focused performance or race diagnosis (use
  code-analysis), local refactoring (use tidy-code), dedicated test work
  (use test-engineering) and cross-feature audits (use audit-refactor-project).
---

# Web Frontend

Trace the requested frontend behavior from its real entry point—mount, route transition, event or user action—through the shared request layer to the rendered UI state. Check only the boundaries the change can affect. Keep reviews read-only and limit implementation to the authorized scope.

## Establish the runtime constraints

1. Read applicable project instructions and inspect a comparable flow in the same app. Identify who owns requests, error toasts, auth/session state, caching and route lifecycles.
2. Check the effective framework, router, state manager and HTTP client versions, including global request defaults (such as default timeout, base URL, response unwrapping and silent-error flags). Do not assume newer framework APIs or default client behaviors without verifying them.
3. Inspect the real mount/unmount and keep-alive behavior of the hosting layout and router. A route change may either destroy and remount a view or only toggle activation hooks depending on layout and deployment configuration.

Reuse existing request wrappers, stores and lifecycle conventions. Do not introduce a new client wrapper, global cache or dependency unless the requirement demonstrates a need.

## Vet risky spec clauses before coding

Users often hand over a PRD or specification without reviewing every operational detail. Before implementing, pause and flag clauses whose literal translation would create production instability, offering a concrete lower-risk alternative:

- **Latency targets vs. client timeouts** — a spec target such as "load within 1s" is a backend or SLO goal, not a reason to hardcode a short client request timeout that aborts healthy slow responses. Inherit the global request timeout unless an explicit contract requires overriding it.
- **Casual freshness vs. background polling** — do not introduce `setInterval` polling or `window.focus` / `document.visibilitychange` auto-refreshes solely to satisfy an incidental "updates within 60s" note on low-priority content. Propose refreshing on view entry / re-entry and confirm the trade-off with the user first.
- **Destructive fallbacks** — reject any design where a transient refresh failure clears already-visible content.

Skip questioning routine, low-risk details; raise only clauses that materially affect runtime reliability, state integrity or resource usage.

## Preserve displayed state across failures

- **Separate failure from legitimate empty** — distinguish transport errors, timeouts, HTTP errors, auth unavailability, business failures (`success: false` / non-zero code) and malformed payloads from a valid empty response (`[]` or empty object). Never collapse failures and valid empties into the same `[]` or `null` return value just to keep callers short.
- **Never wipe displayed content on failed refresh** — when a view already holds rendered data, a failed re-fetch must leave the displayed data intact (with silent or non-destructive handling per contract). Only a confirmed valid empty response may clear displayed items (such as unpublished or removed entries).
- **Decouple independent sections** — when a view loads multiple independent widgets or endpoints, fetch and commit each independently with its own sequence guard. A slow or failing endpoint must neither delay nor wipe sibling sections.
- **Preserve interceptor compatibility** — check how the project's request interceptor resolves or rejects non-standard payloads (such as bare arrays or custom error codes) and handle both paths consistently without silently treating explicit error envelopes as empty data.

## Own refresh triggers and lifecycles

- **Explicit, minimal triggers** — load on genuine entry and user-approved re-entry paths (initial mount, route return, relevant context switch). Do not add background polling intervals or `focus` / `visibilitychange` listeners unless explicitly approved, and avoid redundant duplicate fetches between parent and child mounts.
- **Cover every lifecycle boundary**:
  - **Background / hidden entry** — do not skip an initial mount fetch solely because `document.hidden` is true when no later visibility refresh exists.
  - **Keep-alive / cached views** — guard initial `mounted + activated` against double-fetching, refresh once on genuine re-activation after `deactivated`, and invalidate stale in-flight requests on deactivation so slow old responses cannot overwrite fresh state or block re-entry.
  - **In-place actions** — separate unrelated side effects (such as refreshing a sibling list) from reloading static/banner sections when removing redundant refresh calls.
  - **Auth / offline recovery** — if an initial load is blocked by temporary auth recovery (such as token refresh on startup or wake-from-sleep), trigger a one-shot recovery only for the blocked module once credentials become sendable; routine background token renewals must not re-fetch unrelated views.
- **Decouple state from timers** — use explicit liveness and monotonic request-sequence guards (`alive` / `isActive` + `requestSeq`) for async commits and `try / finally` for loading flags. Never overload a polling timer handle as a component-alive guard. Clean up all timers, listeners and watchers on unmount or deactivation.

## Verify and report

Match verification evidence to the behavior claimed.

| Claim | Evidence to seek |
| --- | --- |
| Global timeout & silent error contract | Assert the real request call passes no custom short timeout and preserves required silent/local error options. |
| Failure preserves displayed state | Populate the view, trigger refresh with network error, timeout, HTTP 5xx, business failure and malformed payload, and assert existing UI remains intact; then verify a valid empty response clears it. |
| No unwanted polling or focus refresh | Advance fake timers over an idle period and dispatch real `focus` / `visibilitychange` events on the mounted view; assert zero additional requests and clean timer teardown on unmount. |
| Entry, re-entry & race safety | Exercise route leave/return (both destroy-remount and keep-alive if applicable), overlapping/stale responses and auth-blocked recovery; assert exact request counts and final rendered state. |

A mock API test cannot prove live proxy routing, real backend response envelopes or deployed keep-alive configuration. Report what ran (commands and exit codes), what was simulated versus live, and any remaining manual or end-to-end checks.
