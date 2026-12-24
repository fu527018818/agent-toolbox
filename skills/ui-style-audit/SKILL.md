---
name: ui-style-audit
description: >-
  Diagnose, fix or verify UI appearance and layout in web, native or
  custom-rendered interfaces. Use for styling, typography, themes, icons,
  overlays, clipping, flicker, layout shifts or mismatches between visible
  controls and their hit areas. Skip logic, data, API, copy or cleanup
  tasks without a visual requirement.
---

# UI Style Audit

Identify the visible difference and the observation that would distinguish its likely causes. Trace the result to the component, state or rendering step that controls it.

## Choose the mode and scope

Select by deliverable. A complaint or screenshot alone authorizes investigation only.

- `AUDIT` — explain the discrepancy, cite the evidence and recommend a correction. Leave files unchanged.
- `FIX` — make the requested visual change within scope. Compare the affected state before and after the change where possible.
- `VERIFY` — check the existing result against the supplied expectations. Report mismatches and gaps without editing files or adding tests.

Honor project instructions and the worker brief, including command limits, permitted writes and required checks. A frontend file alone is no reason to start a visual audit.

Use `tidy-code` for local simplification and `test-engineering` for test design, automation or suite review. In a mixed task, apply this workflow only to the requested visual outcome.

## Establish the visual contract

Identify the element, expected appearance and state from the user's decisions, design reference and project conventions. When available, compare an equivalent component in the same state to check spacing, type, color and hierarchy. Respect intentional variants and flag conflicting expectations before changing a shared rule.

Reproduce the relevant content, viewport, theme and interaction when permitted. Record the observed difference and a baseline when available. A screenshot of the defect alone cannot establish the intended result.

For flicker or movement, capture the transition from before the trigger through the settled frame. Correlate the first divergent frame with state updates, resource loads or layout passes. A stable final frame can hide the failure.

Choose a comparison that distinguishes plausible causes. For a misaligned icon, compare the painted glyph, its box and the adjacent text baseline before changing spacing.

## Locate the cause

Check whether the expected element exists, receives the right data and state, and uses the intended assets. Distinguish a wrong render branch, missing resource or stale measurement from a styling problem. Avoid hiding a state error with a visual override.

Follow the affected constraint in the actual renderer. Compare measurements in the same coordinate space.

- For native views, inspect the view hierarchy, layout constraints, insets and display scale.
- For drawn content, trace coordinates, transforms, clip bounds and paint order.

For DOM and CSS, inspect the relevant layers below. Stop once the evidence explains the discrepancy and identifies affected consumers.

1. **Ancestors and defaults** — inspect browser defaults, resets, global rules, inherited values and theme scope. Identify the containers that determine available space, positioning and clipping.
2. **Target** — locate the actual DOM node and active state. Trace matching declarations through origin, importance, cascade layers, specificity and source order. Check inline styles, scoped selectors, generated CSS and active queries where relevant.
3. **Children and paint** — inspect component internals, slots, pseudo-elements, icons and SVG paths. Identify which node draws the visible content and which rule supplies its value.

For a portal or teleported popup, open it and locate its actual mount point. Trace its DOM ancestors separately. The trigger's theme variables, inherited values and selector scope may no longer apply.

## Check relevant failure mechanisms

- **Inheritance** — trace missing color and font declarations to their resolved source. Check whether a reset, control default or child declaration replaces the inherited value.
- **Icons** — inspect the painting node's `color`, `fill` and `stroke`. A fixed child value can defeat a parent color change. Use `currentColor` only where the icon should follow the element's color.
- **Opacity** — check ancestor group opacity, child opacity and color alpha together. An ancestor can dim the entire group even when the child computes to full opacity.
- **Units** — compare authored values with emitted CSS. Check build-time unit transforms, root font size for `rem` and the relevant font size for `em` before changing dimensions.
- **Themes** — resolve the active token and fallback at the consuming node. Check light and dark overrides where supported and preserve intentional state differences.
- **Sizing** — inspect available space, intrinsic sizes, flex shrinking, automatic minimum sizes, padding and `box-sizing`. Check wrapping, truncation and overflow against the content requirement.
- **Overlays** — identify clipping ancestors, containing blocks and competing stacking contexts. Raising `z-index` inside one context cannot escape an ancestor's clip.
- **States** — check affected hover, focus, disabled, selected or error rules. For responsive changes, compare the relevant container or viewport at the transition and on either side.
- **Content** — when layout depends on text or data, try representative extremes such as translated labels, right-to-left text, larger type or empty and populated states. Preserve required content and actions.
- **Interaction** — when appearance and behavior disagree, check which element receives input at the affected point. Compare visible and interactive bounds, scroll reachability and focus indication. Check disabled state and event handling before attributing a missed action to overlap.

## Correct the cause

In `FIX`, change the narrowest source that owns the intended behavior. Prefer established tokens, component inputs and supported styling hooks. For a local exception, prefer a scoped variant.

Before changing a shared default, identify which consumers should change and which must stay unchanged. Choose a representative check for each affected group.

Justify changes to specificity, minimum sizes, overflow or stacking order with the observed cause. Avoid broad overrides that conceal the defect or break an adjacent state.

Preserve interaction and focus behavior. If the correction requires a new design decision or crosses the authorized scope, report the evidence, impact and options before expanding the change.

## Verify and report

Use available inspection tools within scope. Never install rendering infrastructure solely to follow this workflow. Match the evidence to the claim.

- Source inspection identifies candidate rules. Emitted CSS establishes build transformations. Neither shows which rule wins in the live state.
- On the web, use matched rules to identify the winning declaration and `getComputedStyle()` for resolved values. Compare `getBoundingClientRect()` results for size and position.
- In other renderers, use the platform inspector or a frame trace to check final layout and paint bounds. Geometry alone cannot prove visibility or hit testing.
- Inspect the rendered state or a screenshot for visible alignment, compositing and clipping. A screenshot alone cannot identify the responsible rule.

For stable comparisons, wait for the relevant fonts, content and transitions to settle. For transient defects, replay the original sequence, including cold or cached loading as applicable.

After a fix, repeat the same observation with comparable content, scale, viewport and state. Check at-risk variants and unaffected consumers of a shared change. Use the project's comparison tolerance where defined. Explain differences in rendering conditions before interpreting pixel differences.

Report the expected and observed result, affected state, confirmed cause or remaining hypothesis, changed paths and checks run. Include commands and exit codes where applicable.

Separate live observations from source findings and supplied evidence. If rendering was unavailable, state the blocker and the smallest remaining check. A passing build or lint run cannot establish visual correctness.
