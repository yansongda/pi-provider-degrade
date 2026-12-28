English | [简体中文](README.zh-CN.md)

# @yansongda/pi-provider-degrade

An extension for [Pi](https://pi.dev): **virtual models + automatic fallback when quota runs out**.

It registers a virtual model for every configured entry (mounted under the `yansongda` provider by default, e.g. `yansongda/deepseek-v4.1-flash`) and routes requests to `chain[0]`; as soon as a **quota / subscription / overdue**-class error appears, it advances along `chain[1..]` and writes the degraded state into a shared state file, so it takes effect **across sessions, across processes, and across parent/child subagents**.

## Features

- **Only quota-class errors trigger fallback**: transient 429 rate limits, 5xx, and network errors are left alone and handed back to Pi's own retry.
- **Unavailable chain entries trigger fallback too**: when a `chain` entry does not exist (typo / wrong case) or has no configured credentials, the level is advanced as well and reported in-session (one notice per step) and in the footer, instead of silently jumping to a backup.
- **Three trigger paths**: the `retry` fast path (retryable quota errors); the `agent_before_settle` backstop (non-retryable errors — the failed message is dropped and the run continues once); the `route()` availability probe (the model at the current level is unavailable).
- **Cache-friendly**: `retry` stays on the same level, `continuation` reuses the previous physical model, so the prompt cache / thinking signature is invalidated as rarely as possible.
- **Explainable**: a notify message, plus a footer that **permanently shows the current target physical model** (`⓪` while the chain's first provider is in use; a level badge such as `①` plus the earliest recovery time and the provider it belongs to once degraded), plus a visible transcript entry (prefix `[pi-provider-degrade]`, **never sent to the model context**).
- **Automatic recovery**: the degradation window is parsed from the `reset at ...` in the error, falling back to a default duration; once the window expires, the first successful primary request reports recovery.
- **Zero runtime dependencies**: only the host packages Pi provides (as peers), no transitive dependencies.

## Installation

```bash
# Install from npm
pi install npm:@yansongda/pi-provider-degrade

# Local path (for development; changes need no reinstall)
pi install /Users/yansongda/000-Coding/pi-provider-degrade
pi list
```

After installing, configure `~/.pi/agent/provider-degrade.json` (or `$PI_CODING_AGENT_DIR/provider-degrade.json`); a complete example lives in [`examples/provider-degrade.json`](examples/provider-degrade.json) and field descriptions in [`examples/README.md`](examples/README.md). Run `/reload` or start a new session for changes to take effect. With pi-subagents, the child session also has to load this extension (one `npm:@yansongda/pi-provider-degrade` line is enough) — see [Use with pi-subagents](#use-with-pi-subagents).

## Configuration

The minimal working config (you only have to declare one primary model; see the example file for every optional field):

```json
{
  "virtualProvider": "yansongda",
  "models": [
    {
      "id": "deepseek-v4.1-flash",
      "name": "DeepSeek V4.1 Flash · auto",
      "chain": ["volcengine/deepseek-v4.1-flash", "workbuddy/deepseek-v4.1-flash"]
    }
  ]
}
```

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `virtualProvider` | ✅ | - | Provider id the virtual models are mounted under (you may reuse an existing provider, or use a brand-new id) |
| `models[].id` | ✅ | - | Virtual model id; must not be identical to a physical model id under `virtualProvider`; duplicates within one config raise an error |
| `models[].name` | - | `models[].id` | Name shown in the `/model` list (ignored when not a string) |
| `models[].thinkingLevels` | - | all levels | Thinking levels available for selection (non-array, or empty after filtering, falls back to all levels) |
| `models[].input` | - | host default (text + image) | Input kinds this virtual model accepts; only `text` / `image` are valid (other values are dropped, duplicates removed); when omitted the field is not sent |
| `models[].contextWindow` | - | not declared | Limit shown before the first response (ignored when not a positive number) |
| `models[].maxTokens` | - | not declared | Limit shown before the first response (ignored when not a positive number) |
| `models[].chain[]` | ✅ | - | The chain: `chain[0]` is the primary, everything after it is an ordered backup (`provider/id`); an invalid `chain[0]` raises an error, later invalid entries are silently ignored; an entry must not point at a virtual model this extension registers (its `chain[0]` raises an error, later ones are ignored); **a total chain length ≤ 5 is recommended** (the common gateway cap — an over-long chain makes one failure pay the failure cost on provider after provider) |
| `degradePatterns[]` | - | 24 built-ins | Keywords that trigger a fallback on match (case-insensitive; a non-empty list **fully overrides** the defaults, an empty/all-whitespace list falls back to the built-in defaults) |
| `resetPattern` | - | built-in regex | Regex that parses the recovery time out of the error text (capture group 1/2 is date/time, optional group 3 is the timezone) |
| `defaultDegradeMs` | - | `3600000` (1h) | Fallback duration when no recovery time can be parsed (clamped to `[1min, maxDegradeMs]`) |
| `maxDegradeMs` | - | `2592000000` (30d) | **Hard cap** on the fallback duration; clamps the parsed reset time, `defaultDegradeMs`, and a manual `/provider-degrade degrade <duration>`; a configured value below 1min is treated as 1min |
| `transcriptNotice` | - | `true` | Whether to append a visible entry to the transcript (does not affect the model context) |
| `stateFile` | - | `~/.pi/agent/provider-degrade-state.json` | State file path (supports `~`; relative paths resolve against `agentDir`) |

Built-in default `degradePatterns`: `AccountQuotaExceeded`, `QuotaExceeded`, `AgentPlanQuotaExceeded`, `SetLimitExceeded`, `InvalidSubscription`, `subscription has expired`, `AccountOverdueError`, `ServiceOverdue`, `overdue balance`, `usage quota`, `exceeded the quota`, `insufficient_quota`, `out of budget`, `billing`, `GoUsageLimitError`, `FreeUsageLimitError`, `Monthly usage limit reached`, `available balance`, `subscription_sharing_usage_limit_exceeded`, `subscription_sharing_workplace_individual_usage_limit_exceeded`, `Monthly Google AI Ultra allowance reached`, `is not available on the Google AI Ultra plan`, `reached your monthly`, `reached today's`. The last 10 entries mirror the host's non-retryable quota/subscription limit errors (pi 1.10 `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`), which Pi never retries and which only reach the `agent_before_settle` backstop.

> Plain words/phrases automatically get word boundaries (`\bbilling\b`) to reduce false positives; entries containing `_`, digits, or camelCase are matched verbatim.

## Use with pi-subagents

Virtual models are registered by this extension when it loads. A foreground child **inherits the providers the parent's extensions registered, but not virtual models registered with `pi.registerVirtualModel()`**, so a subagent that inherits a virtual model (for example the default model `yansongda/s-main`) fails to start because the model does not resolve; the error states `It inherits the providers they registered, but not virtual models registered with pi.registerVirtualModel().`. Let the child session load this extension as well:

```json
{
  "subagents": {
    "defaultSubagentOnlyExtensions": ["npm:@yansongda/pi-provider-degrade"]
  }
}
```

Put this in `~/.pi/agent/settings.json` (or `$PI_CODING_AGENT_DIR/settings.json`). Values go through Pi's package-source resolution: `npm:@yansongda/pi-provider-degrade` is installed from npm into `<agentDir>/tmp/extensions/npm/<hash>/` on the first child launch and reused — **no path to remember**; an extension file path (absolute, `~/` expanded) works too.

- **Use a path for local development**: the `npm:` form loads the **published copy** from npm, which is not the same tree as a `pi install <local path>` working copy and leads to parent/child version drift; then use the absolute path to `extensions/provider-degrade/index.ts` in the repository.
- The `npm:` form needs network access for that first install; `PI_OFFLINE=1` **silently skips** the source (the child gets no extension), so use a path in that case.
- `subagents.defaultSubagentOnlyExtensions` only **adds** loads to child sessions and does **not** change ambient extension discovery; do not use `subagents.defaultExtensions` instead, since its mere presence (even as `[]`) disables ambient discovery for children.
- To affect a single agent, put `subagentOnlyExtensions:` (additive, keeps ambient) or `extensions:` (**present at all — including `[]` — disables ambient discovery for that child**) in its frontmatter.
- A background (`async: true`) child loads ambient extensions by default and usually needs no extra configuration.
- A capability ceiling with `capabilityCeiling.denyExtensions` overrides everything above.
- Verify by launching a subagent that inherits a virtual model, or by having the agent call `subagent({ action: "get", agent: "<name>" })` to see the effective `Subagent-only extensions`; `/subagents-doctor` shows diagnostics.
- Children share `provider-degrade-state.json` with the parent session, so the degradation level applies across processes.

## Commands

| Command | Description |
| --- | --- |
| `/provider-degrade` or `/provider-degrade status` | Currently selected model, config and state file paths, and every virtual model's chain and degradation state (subcommands are completed) |
| `/provider-degrade degrade [duration]` | Manually fall back to `①` (the first backup; `30m` / `2h` / `1d`; defaults to `defaultDegradeMs`, clamped to `[1min, maxDegradeMs]`) |
| `/provider-degrade reset` | Clear the degradation state of the provider the current model belongs to (aliases `primary` / `clear`) |
| `/provider-degrade reload` | Reload the extension and config (equivalent to `/reload`; needs an idle session — while streaming or compacting it only warns) |

## State file

`~/.pi/agent/provider-degrade-state.json` by default:

```json
{
  "version": 1,
  "degraded": {
    "volcengine": { "level": 1, "until": 1793203199000, "reason": "AccountQuotaExceeded", "at": 1792055998922 }
  }
}
```

- The key is the **provider of `chain[0]`** (all virtual models under one provider share the level).
- The file is only read when `version` is `1`; a missing/unsupported version is treated as empty state (never guessed).
- Writes use `tmp + rename` atomic replacement; concurrent writes are merged monotonically ("for the same key keep the deeper active level, and for the same level the later recovery time"), so a parent and a child process never push the level back on each other or shorten a window.
- There is no file lock between read and write: if two processes degrade **different** providers **at the same moment**, a record can theoretically be lost; the provider's next request will degrade again, so it self-heals.
- Every write prunes historical entries older than `until + 24h`.
- After recovery a tombstone entry with `level: 0, reason: "recovered"` is written: it makes the "recovered" notice appear exactly once, and under concurrency it never overwrites an active degradation another process just wrote (the monotonic merge keeps the deeper level).
- When the write fails, the fallback still applies in this process, and a message states that "the state file write failed, so this fallback only applies to the current process".

## How it works

```
Selected yansongda/deepseek-v4.1-flash (virtual model)
        │  route(request, ctx)
        ▼
read state file → level (0 = primary, 1..n = backup chain index; an expired window falls back to 0 automatically)
        │
        ├─ retry, and the error text matches degradePatterns → advance the level and write state (fast path)
        ├─ the model at the current level is unavailable (missing / no credentials) → advance the level step by step and write state (probe path)
        ├─ retry / continuation, and it failed or the previous model is the current level → reuse it (cache-friendly)
        ├─ otherwise walk forward from the current level for a model with credentials, then fall back backwards
        ▼
return the physical model + thinking level (the assistant message records the physical model)
```

Non-retryable quota errors (such as a 403 subscription expiry) go through the `agent_before_settle` backstop: on a match it writes the degraded state first, then drops that failed message and continues the run once; if the entry holding the failed message cannot be located (so it cannot be dropped), the state is still written so the next request goes to a backup.

When the model at the current level is unavailable (a misspelled model name in `chain`, or a provider without configured credentials), `route()` advances step by step to the next available level: each step writes state (`reason: "unavailable"`, window = `defaultDegradeMs`) and emits one notify message plus one transcript entry, naming the unavailable `provider/id` and distinguishing "model not found, check spelling/case" from "no credentials configured". Nothing is repeated within the window; once it expires the primary is probed again, and after fixing the config `/provider-degrade reset` returns to the primary immediately. If no model in the chain is available, no state is written and the request falls back to the primary so Pi reports the real error.

The footer permanently shows the target physical model of the **currently selected model** (`⓪ volcengine/…` while the chain's first provider is in use; `① workbuddy/… · volcengine 2026-10-28 23:59 恢复` while degraded — the badge is the chain slot, the timestamp is the earliest recovery among the chain's active degrade entries and the preceding name is the provider it belongs to; all timestamps are `YYYY-MM-DD HH:mm`; if the state level itself is unavailable — e.g. a manual fallback to `①` while `①` has no credentials — the footer shows the fallback level that will actually be dispatched, and `/provider-degrade status` adds an `实际:` line, while the state file keeps the original level) — degradation info for other models is listed in full by `/provider-degrade status`. Transcript entries are prefixed with `[pi-provider-degrade]` and come in five visible kinds: degraded (`kind: "degrade"`, with the limited provider `from`, the `reason`, and the trigger path `trigger` — `retry` or `settle`; the same sentence as the notify message), manual (`kind: "manual"`, written by `/provider-degrade degrade`; the same sentence as the notify message), unavailable (`kind: "unavailable"`, naming the unavailable `provider/id` and a `reason` code (`missing` / `noauth`), with the item list and fix hint when expanded; the same sentence as the notify message), recovered (`kind: "recover"`; the same sentence as the notify message), and routing error (`kind: "error"`, which falls back to the chain's first provider but leaves the exception in the transcript for troubleshooting).

## Development

```bash
bun install       # install devDeps / peers
bun run test      # bun test: run every node:test case under tests/
bun run typecheck # tsc --noEmit
bun run pack      # bun pm pack --dry-run, inspect the published contents

# The same suite also runs straight from TS on Node ≥ 22.19 (no test framework); CI guards this promise on Node 24
bun run test:node # equivalent to node --test "tests/**/*.test.ts"
```

```
extensions/provider-degrade/index.ts      Wiring layer (registers virtual models / events / commands / renderers + ctx→ports adapter)
src/constants.ts                      Machine constants + user-facing message templates (leaf module, zero deps)
src/model-ref.ts                      provider/id parsing
src/degrade.ts                        Degradation decision and time parsing (pure functions)
src/state.ts                          State file read/write (atomic write / monotonic merge / pruning)
src/config.ts                         Config loading and validation
src/route-policy.ts                   Routing decision (pure functions)
src/router.ts                         Degradation state machine and decisions (ports injected, unit-testable)
src/transcript.ts                     Transcript entry contract and session traversal (pure functions)
src/command.ts                        /provider-degrade argument parsing (pure functions)
src/ui.ts                             User-facing message assembly (notify / footer / transcript entries / command output)
examples/                             Copy-pasteable config example + field descriptions
tests/                                node:test unit tests (incl. an assembly integration test with a stubbed pi)
docs/                                 Current-state architecture document (`docs/architecture.md`)
```

## License

MIT
