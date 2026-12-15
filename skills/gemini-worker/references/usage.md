# Gemini Worker Usage

By default, `scripts/run-gemini.mjs` accepts one JSON object on `stdin` and writes one JSON summary object to `stdout`. For multiple turns in one process, see [Same-task reuse](#same-task-reuse). The wrapper invokes the local `agy` CLI (`AGY_BIN` overrides the executable name).

On Windows, run `node install.mjs codex` from the toolbox root when installing or upgrading. Both workers share Koffi 3.5.0 in `shared/worker`. To repair just this dependency, run `npm ci --prefix shared/worker --ignore-scripts --include=optional` there. The CLI never installs packages.

Run `node scripts/run-gemini.mjs --protocol` from this skill for common access, progress and outcome rules. The wrapper resolves shared files from the repository through directory links.

## Stop and cancellation

On Windows, launch each managed worker as a dedicated Node process. Hide the outer process when spawning it. The wrapper can only hide its own children. In the Codex Node REPL, set `cli` to the absolute path of `run-gemini.mjs` and `request` to the request object, then run:

```js
const { spawn } = await import("node:child_process");
const { thread_id, turn_id } = nodeRepl.requestMeta["x-codex-turn-metadata"];
const worker = spawn("node", [cli, "--codex-turn", thread_id, turn_id], {
  cwd: request.cwd, windowsHide: true, stdio: "pipe"
});
let stdout = "", stderr = "";
worker.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
worker.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
const finished = new Promise((resolve, reject) => {
  worker.once("error", reject);
  worker.stdin.once("error", reject);
  worker.once("close", code => resolve({ code, stdout, stderr }));
});
worker.stdin.end(JSON.stringify(request));
```

Inspect `nodeRepl.write(await finished)` and parse the JSON on stdout. For long runs, keep the promise across REPL calls and poll with a bounded wait. Keep the IDs out of the prompt. For a stream, put `--stream` first and [keep stdin open](#same-task-reuse).

```text
node scripts/run-gemini.mjs --codex-turn <thread_id> <turn_id>
node scripts/run-gemini.mjs --stream --codex-turn <thread_id> <turn_id>
```

The Windows CLI requires this binding when `CODEX_THREAD_ID` is present. A new Codex turn needs a new process and new binding, even if it resumes the same AGY conversation. Standalone terminal examples below do not require a binding. Dry runs and `--protocol` start no job. Library imports never attach the host process to a job.

- Use the existing [Interrupt hook](../../claude-consult/hooks.example.json) with its installed absolute path and trust it in Codex Settings → Hooks. Preserve any other hooks. Each worker checks the matching cancellation marker at launch, every 200 ms while running, and before accepting a result. It never writes Claude session bindings. The marker remains valid for other workers in the same turn.
- For persisted threads, Node with built-in `node:sqlite` can also check the exact turn's status in Codex's local `thread_history_1.sqlite` index read-only. Only `interrupted` cancels. This fallback depends on the local Codex schema. It reads no transcript. Ephemeral threads require a working hook. An unavailable hook and missing index leave no cancellation signal.
- The dedicated Node process uses Koffi to bind itself to a private kill-on-close Job Object before starting AGY. Binding failure prevents launch. A cancellation exits the wrapper with code 1 and `abortedReason: "user_interrupt"`. Closing the last job handle also stops descendants if the wrapper dies. No background service is installed. An abrupt process kill can leave a slot for the next invocation to reclaim.
- Do not retry an interrupted turn. Confirm exit before reporting that work stopped. Already written files remain on disk and requests already sent may incur usage.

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
| `dryRun` | boolean | `false` | Return the resolved command, args, and session settings without spawning `agy`. |

## Same-task reuse

For short follow-ups on the **same authorized task**, start `node scripts/run-gemini.mjs --stream` and keep its stdin open. This is an opt-in, single-client process, not a shared daemon. Write one UTF-8 JSON line at a time. First send e.g.:

```json
{"mode":"analyze","cwd":"D:/code/my-app","prompt":"Find the failing check.","progress":true}
```

Read the complete JSON response line. Inspect the work and continue **only** on `outcome: "completed"`. Substitute the returned ID and match the boolean `readOnly` exactly:

```json
{"mode":"resume","sessionId":"ID-FROM-RESPONSE","readOnly":true,"prompt":"Explain the edge case without edits."}
```

- Start with `analyze` or authorized `execute`; only `cwd`, `prompt`, `model`, `effort`, `keepSkills`, `denyRules` and `progress` may accompany the mode. Same sandbox and MCP/recursion restrictions as default. An `execute` stream stays writable; every continuation must explicitly pass `readOnly:false`. Follow-ups accept only the four fields shown above. Do not pipeline requests.
- One process holds one worker slot and one conversation. Keep the same directory, identity, permissions and scope. Close stdin after the final response. Idle streams close after 120 seconds **between** turns, not during work. For independent review, changed permissions, dry runs or other settings, use the normal CLI. Stop the old stream first.
- Each turn reports `durationMs`, `firstEventMs` (first AGY event, not first token) and `toolCalls`. A live turn has no process exit code; check the process exit separately. With `progress:true`, stderr reports activity every 60 seconds during work.
- Any non-completed outcome or invalid request ends reuse. Keep both client pipes open until the last reply. Losing either pipe during a turn cancels the worker. If AGY's output closes, the wrapper drains the final reply if present and stops accepting requests. A turn without a final result cannot succeed.
- An interruption may leave partial edits. Confirm shutdown and inspect changes before deciding whether to issue a new single-shot request. No automatic retries. Do not resume the same conversation concurrently elsewhere.

## Windows PowerShell compatibility

Before starting AGY on Windows, the wrapper checks `pwsh.exe` on PATH with a hidden, non-interactive `exit 0` and a three-second timeout per probe. Only an explicit CET startup failure triggers a fallback. The wrapper omits the failing directory from AGY's PATH if another PowerShell installation starts successfully. Other tools in that directory also become unavailable to AGY. With no working fallback, the original PATH is preserved.

If Codex omits `PATHEXT`, the wrapper sets it to `.COM;.EXE;.BAT;.CMD` in the Windows child environment before shell detection. This lets AGY resolve bare commands such as `git` even when no fallback is needed. Existing values, the parent environment and system settings stay unchanged. Dry runs skip detection. A stream checks once at startup and reuses the same child environment for subsequent turns.

## Isolation defaults

Every invocation passes a per-session `--settings` JSON object (never saved to `~/.gemini/antigravity-cli/settings.json`) plus headless flags:

- `--input-format stream-json --output-format stream-json --print-timeout 0s --disable-slash-commands` so multiline UTF-8 prompts never hit shell quoting/length limits and slash commands never expand accidentally.
- `notifications: false`, `disableSlashCommands: true`, `artifactReviewPolicy: "always-proceed"`, `allowNonWorkspaceAccess: false`, `enableTerminalSandbox: true`.
- Hard-denies recursive delegation via `permissions.deny`: `command(codex)`, `command(agy)`, `command(regex:.*run-codex\.mjs.*)`, `command(regex:.*run-gemini\.mjs.*)`, plus `mcp(*)` unless `keepMcp: true`.
- In **`analyze`**, **`review`** and read-only **`resume`**, the worker denies `write_file(*)`. The default prompt requires inspection only and forbids changing local or remote state. With `rawPrompt: true`, include these instructions yourself.
- The per-session Git rule allows all subcommands, including commands that can write or push. Read-only Git use relies on the prompt. Run one direct command per tool call, such as `git merge-base origin/main HEAD`. Shell wrappers, command chains and redirects do not match the rule. The rule also excludes shell operators inside quoted arguments.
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
