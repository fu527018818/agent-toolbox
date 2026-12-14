# Gemini Worker Usage

`scripts/run-gemini.mjs` accepts one JSON object on `stdin` and writes one JSON summary object to `stdout`. It uses only Node.js built-ins and invokes the local `agy` CLI (`AGY_BIN` overrides the executable name).

Run `node scripts/run-gemini.mjs --protocol` from this skill for common access, progress and outcome rules. The wrapper resolves shared files from the repository through directory links.

## Request fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `"analyze" \| "execute" \| "review" \| "resume"` | `"analyze"` | Execution mode and permission policy. |
| `cwd` | string | `process.cwd()` | Repository or target working directory. |
| `prompt` | string | required (optional in `review`) | Concrete task instructions sent to `agy` over `stream-json` stdin. |
| `effort` | `"low" \| "medium" \| "high" \| "xhigh"` | `medium` (`analyze`), `high` (`review`), AGY default (`execute`/`resume`) | When following AGY, the wrapper omits `--effort` and reports `effort: null`. Check available tiers with `agy -p /effort --output-format json`. |
| `model` | string | `agy` default | Optional explicit model slug override (`--model`, see `agy models`). |
| `sessionId` | string | required in `resume` | Exact `sessionId` (`conversation_id`) returned from an earlier call. `--continue` / `-c` / `--last` are rejected. |
| `addDir` | string[] | `[]` | Extra directories added to the workspace (`--add-dir`). |
| `review` | `{ uncommitted?, base?, commit?, title? }` | `{ uncommitted: true }` | Diff target for `review` mode. Supply at most one of `uncommitted`, `base`, or `commit`. |
| `outputSchema` | string | omitted | Optional JSON Schema string or `.json` file path (`--json-schema`). |
| `allowCommands` | string[] | `[]` | Extra `permissions.allow` rules merged into the per-session `--settings` (useful in `analyze`/`review` if read-only verification commands beyond `git` are needed). |
| `denyRules` | string[] | `[]` | Extra `permissions.deny` rules merged into the per-session `--settings`. |
| `capacityThreshold` | integer >= 1 | `2` | Aborts `agy` immediately once capacity/quota/rate-limit error events reach this count, returning `abortedReason: "model_at_capacity"`. |
| `rawPrompt` | boolean | `false` | Opt-in to skip prepending the default worker preamble to the prompt. |
| `keepSkills` | boolean | `true` | Enabled by default so Gemini can discover, read, and apply relevant non-recursive skills (`SKILL.md`). Pass `false` to forbid skill use in the preamble. This requires `rawPrompt: false`. |
| `keepMcp` | boolean | `false` | Keep MCP servers allowed. By default `mcp(*)` is denied in per-session `--settings`. |
| `sandbox` | boolean | `true` | Pass `--sandbox` and set `enableTerminalSandbox: true` in `--settings` (no-ops gracefully if OS sandboxing is unavailable). |
| `readOnly` | boolean | inherited or `true` | Only applies to `resume`. Set `false` for authorized edits when needed. |
| `progress` | boolean | `false` | Emit activity summaries to stderr every minute. |
| `useSystemProxy` | boolean | `true` | On Windows, dynamically read the active Windows System Proxy (`HKCU\...\Internet Settings`) at runtime and override stale injected `http_proxy`/`https_proxy`/`all_proxy` env vars for the child process. Set `false` to inherit process env proxies as-is. |
| `dryRun` | boolean | `false` | Return the resolved command, args, and session settings without spawning `agy`. |

## Isolation defaults

Every invocation passes a per-session `--settings` JSON object (never saved to `~/.gemini/antigravity-cli/settings.json`) plus headless flags:

- `--input-format stream-json --output-format stream-json --print-timeout 0s --disable-slash-commands` so multiline UTF-8 prompts never hit shell quoting/length limits and slash commands never expand accidentally.
- `notifications: false`, `disableSlashCommands: true`, `artifactReviewPolicy: "always-proceed"`, `allowNonWorkspaceAccess: false`, `enableTerminalSandbox: true`.
- Hard-denies recursive delegation via `permissions.deny`: `command(codex)`, `command(agy)`, `command(regex:.*run-codex\.mjs.*)`, `command(regex:.*run-gemini\.mjs.*)`, plus `mcp(*)` unless `keepMcp: true`.
- In **`analyze`** and **`review`** modes (and `resume` with `readOnly: true`): hard-denies `write_file(*)` and allows read-only `git` commands (`status`, `diff`, `log`, `show`, `rev-parse`, `branch` without arguments or with `--show-current`, `ls-files`, `grep`).
- In **`execute`** mode (and writable `resume`): passes `--mode accept-edits` and sets `toolPermission: "always-proceed"` so workspace edits and build/test commands run without headless soft-denial, while `permissions.deny` (`Deny > Ask > Allow`) remains enforced.
- Note: `agy` headless runs always record a conversation ID (`sessionId`), and `agy` has no built-in `--worktree` flag. For parallel isolated edits, create a Git worktree in advance and pass it as `cwd`.

## Examples

### 1. Read-only analysis (`analyze`)

```powershell
@'
{
  "mode": "analyze",
  "cwd": "D:/code/my-app",
  "effort": "medium",
  "prompt": "Read src/sync/ and list every place where network retries happen, with file paths, line numbers, and stop conditions."
}
'@ | node "D:/code/agent-toolbox/skills/gemini-worker/scripts/run-gemini.mjs"
```

### 2. Bounded edit and test run (`execute`)

```powershell
@'
{
  "mode": "execute",
  "cwd": "D:/code/my-app",
  "progress": true,
  "prompt": "In src/parser.ts only, replace the manual query-string loop with URLSearchParams while preserving duplicate keys. Do not edit other source files. Run `npm test` and report the exact command and exit code."
}
'@ | node "D:/code/agent-toolbox/skills/gemini-worker/scripts/run-gemini.mjs"
```

### 3. Independent diff review (`review`)

```powershell
@'
{
  "mode": "review",
  "cwd": "D:/code/my-app",
  "review": { "uncommitted": true },
  "prompt": "Check for regressions, missing error propagation, or unintended API changes. Skip style nits."
}
'@ | node "D:/code/agent-toolbox/skills/gemini-worker/scripts/run-gemini.mjs"
```

### 4. Multi-turn follow-up (`resume`)

Capture `sessionId` from the first call's JSON response, then send the follow-up:

```powershell
@'
{
  "mode": "resume",
  "cwd": "D:/code/my-app",
  "sessionId": "<exact-session-id-from-step-1>",
  "readOnly": false,
  "prompt": "Now update tests/parser.test.ts to cover empty values and rerun `npm test`."
}
'@ | node "D:/code/agent-toolbox/skills/gemini-worker/scripts/run-gemini.mjs"
```

## Response shape

```json
{
  "ok": true,
  "outcome": "completed",
  "readOnly": true,
  "mode": "analyze",
  "effort": "medium",
  "exitCode": 0,
  "status": "SUCCESS",
  "sessionId": "055a398f-db14-4c5f-abbb-1bf03f8120a7",
  "durationMs": 6840,
  "lastMessage": "...",
  "numTurns": 1,
  "usage": {
    "input_tokens": 10415,
    "output_tokens": 657,
    "thinking_tokens": 616,
    "cache_read_tokens": 8113,
    "total_tokens": 11072
  }
}
```
