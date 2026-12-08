# AGENTS.md

Repository guide for coding agents working on `pi-interactive-subagents`.

## What this package is

A pi extension that delegates self-contained tasks to interactive pi subagents running in
herdr-core (`hc`) terminals. The parent is an orchestrator; the child owns a real
terminal, an isolated context, and an authoritative pi session JSONL. The extension never
scrapes the screen for a final answer and never answers permission dialogs.

## Commands

```bash
npm install
npm run typecheck
npm test                 # unit tests (node:test)
npm run test:contract    # pinned hc schema contract
npm run test:integration # isolated hc core; skips when hc is unavailable
npm run test:all
npm run test:package      # pack, install into a fixture, load the extension from it
npm run version:check     # manifest/tag/files guards (release gate)
npm run version:bump -- patch   # release switch: bumps package.json + lockfile
npm run bench            # opt-in live benchmark, requires BENCH_LIVE_MODEL=1 and BENCH_MODEL
npm pack --dry-run
```

Integration tests always use a scratch `HC_SESSION` and scratch XDG paths. Never point
them at the developer's default core.

## Module map

| Path | Responsibility |
|---|---|
| `index.ts` | Wiring only: session lifecycle, runtime creation, service installation, tool registration. |
| `child.ts` | Optional child entry loaded with `-e`: private pipe server, session label, no `interactive_subagent` or `interactive_subagent_control` tools. |
| `src/core/**` | hc JSON-RPC client, decoders, stable error codes, JSONL framing. No pi imports. |
| `src/backend/**` | Internal terminal port and built-in herdr-core adapter: readiness, launch flags, terminal I/O, and child-side terminal observations. |
| `src/config/**` | Config schema/defaults, precedence, env overrides, warnings, agent-dir resolution. |
| `src/agents/**` | Agent frontmatter/discovery, precedence, access inference, project-agent policy. |
| `src/child/**` | Deterministic spawn plan, run paths, atomic files, command allowlist, session parsing, pipe protocol/transport, pi result adapter. |
| `src/runtime/**` | Registry, scheduler, state machine, monitors, wake gate, settle-hint hub, agent catalog, persistence, reconciliation, retention, result publication, provider-aware run operations. |
| `src/intertool/**` | Service v1, events, provider/result-adapter interfaces and registries, built-in local provider. |
| `src/tools/**` | `interactive_subagent` (single/batch/chain), `interactive_subagent_control`, and `planing` tools. No business logic beyond tool adapters. |
| `src/ui/**` | Widget/footer, renderers, `/interactive-subagents` command. |
| `src/runtime/settle-hints.ts` | Per-child settled-hint hub: one long-lived pipe subscription per child, bounded listener fan-out, de-dupe/staleness, and counters (no task/result text). |
| `src/runtime/agent-catalog.ts` | Bounded agent name/description catalog injected through `before_agent_start`; lazy refresh, omitted in child mode. |
| `src/runtime/wake-gate.ts` | Shared timer/wake/abort wait primitive used by monitors and synchronous waits; a hint shortens a wait but never decides a state. |
| `src/runtime/plan-store.ts` | Plan state for the TUI block: `planing` normalization/bounds, counts, the visible window, the bounded block, the tool ack, and branch restore. Pure: no pi import, no io, no clock; never advances an item by itself. |
| `src/runtime/result-format.ts` | The single model-facing content boundary: handoff extraction, whole-line condensation, the 8 KiB/50 KiB budgets, and the result envelope; `details` flags describe the content it rendered. |
| `src/runtime/summarizer.ts` | Opt-in, gated single-shot report summarizer: the gates, 128 KiB in / 4 KiB out, the 10 s deadline, one call per settled turn, and stable fallback codes. No pi import, no network, no filesystem. |
| `src/runtime/summarizer-gateway.ts` | pi-facing summarizer adapter: model, auth lookup, and `generate` are injected, so this module imports no pi code; a missing model/auth yields `null` plus one warning. |
| `src/runtime/terminal-sweep.ts` | Removal of this parent's own finished hc terminals at `session_start`: `interactive-subagents-parent` label filter, finished-only, unfinished-record protection, bounded batch, contained errors. `lifecycle.ts` removes the same terminals on shutdown. |
| `test/unit` | Pure modules, fakes, security checks. |
| `test/contract` | Pinned `hc schema` contract and minimum-version guard. |
| `test/integration` | Isolated real `hc` cores with fake or real children; the harness stops cores on exit/interrupt and prunes abandoned `hcit-*` roots. |
| `bench/**` | Opt-in delegation benchmark: arms, fixtures, metrics, report, Docker image. |
| `scripts/check-version.mjs` | Release guard: expected scoped name, tag match, `publishConfig`/`repository`/`files` sanity, and existence of every shipped path. |
| `scripts/bump-version.mjs` | Release switch: `patch`/`minor`/`major`/explicit version into `package.json` plus the lockfile. |
| `scripts/package-smoke.sh` | Packs the tarball, installs it into a scratch fixture, and loads the extension from it (CI + release). |
| `.github/workflows/release.yml` | Tag/merge-driven npm publish: registry probe, gates, OIDC or `NPM_TOKEN` auth, registry wait, tag + GitHub release with the published tarball. |

## Invariants

1. **No arbitrary execution.** Children are launched only through the resolved pi
   invocation. The extension exposes no argv/env/shell-line tool. `terminal.run` gets an
   argv, never a `line`.
2. **Session JSONL is authoritative.** `result.json` is a bounded derived artifact.
   Screen output is lossy and only for blocked/error/debug context.
3. **No force and no dialog answering.** The extension never sends `force`, never types
   into a blocked child, and never auto-approves project agents or permission prompts.
4. **Trust and concurrency are mandatory.** Providers must use `ProviderHost` for agent
   resolution, project trust/confirmation, cwd validation, and scheduler admission.
   Registration is trusted code, but it cannot bypass these checks. A live child owns
   its scheduler slot until it settles or exits, even when a sync wait returned
   `timeout` or `blocked`.
5. **Fail closed.** With no core endpoint (no `HC_TERMINAL_SOCKET` and no configured
   `herdrCore.socketPath`), with an old core, or without a resolvable pi, no tools are
   registered. A provider/adapter throw is contained and marks the run failed.
6. **Privacy.** Events, `run.json`, and persistence entries carry IDs, state, paths, and
   usage — never task text, result text, environment variables, or provider keys.
7. **File hygiene.** Atomic writes; run/session directories `0700`; task/system/result/
   run files `0600`; no partial files.
8. **Bounded context.** Task size, result text, screen tails, notifications, and batch
   summaries are bounded. Batch/chain details stay out of the model's compact text.
9. **Per-parent ownership.** `list`/`get`/`cancel`/`send` only see children started by
   the current parent session. Restored runs are never adopted by mtime scanning.
10. **No console noise.** Use `ctx.ui.notify`, custom messages, or files. Do not write to
    stdout from the extension.
11. **Summarizer usage is separate.** `result.json.summaryUsage` and `details.summarizer`
    never add to the child turn's `usage`, `run.json`, events, persistence entries, or
    bench records. The summarizer is injected from `index.ts`; `src/runtime/**` and
    `src/child/**` stay free of pi imports for this feature, and the settle path gains no
    call (and no new `await`) when `resultSummarizer` is `off`.

## Architecture decisions

- **Direct JSON-RPC** to `HC_TERMINAL_SOCKET` instead of shelling out to `hc`; one
  request per connection with bounded in-flight requests. When the parent runs outside
  `hc`, the endpoint comes from `herdrCore.socketPath` / `PI_INTERACTIVE_SUBAGENTS_SOCKET`; inside `hc`
  the environment always wins.
- **Settle hints are advisory.** A child's `settled` pipe frame only shortens a waiter's
  sleep; `terminal.get` plus the state machine stay authoritative, `pollIntervalMs`
  remains the fallback, and a lost or degraded channel is never evidence that the child
  died. `wakeOnSettle: false` constructs no hub and is byte-identical to poll-only.
- **Result notifications are settle-scoped.** A result is deduped per settle
  (`childId:turn:result:<settledAt>`), not per `hc` turn, so a follow-up settle is
  delivered and a replay of one publish is not (SPEC §16.2).
- **External parent mode.** Without `HC_TERMINAL_ID`, children are parented to
  `herdrCore.parentTerminal` / `PI_INTERACTIVE_SUBAGENTS_PARENT_TERMINAL` when set, else started with
  `no_parent: true` (root terminals). The extension still kills owned children on
  shutdown; parentless children are not tied to the parent by hc.
- **Public names.** Use `planing` and `/interactive-subagents`. Do not register `hc_plan`
  or `/hc-subagents` as aliases. Restore plans on reload/resume from both legacy `hc_plan`
  and current `planing` results.
- **Child entry (`child.ts`) only for M3+ pipes.** PTY sends remain a test-only fallback
  and are never a public follow-up path.
- **Child model default.** A child uses the parent's current model and thinking level
  (`ctx.model`, `ctx.thinkingLevel`) unless the agent frontmatter or the tool call pins
  them. Ambient pi defaults are never used for a child, because they can point at a
  different provider and fail on the first turn.
- **Provider boundary.** The service selects the first matching `SubagentProvider`
  (`backend` omitted/`herdr-core` → `HerdrCoreProvider`). `startBackgroundRun` has a
  `prepared` path so the local provider validates through `ProviderHost` and then starts
  without double-acquiring a scheduler slot. Both the tool and service paths use
  the internal `TerminalBackend` for terminal I/O. Pi child files, state, scheduling,
  follow-up delivery, and results stay above that port. Backend registration via
  the existing service API is unchanged; this port is not a new public API.
- **Result adapters.** Custom `ResultAdapter`s run before `PiSessionResultAdapter`, which
  prefers `result.json` and otherwise parses the session JSONL. No screen fallback.
- **Intertool v1** is an in-process symbol/event API. Additive changes stay in v1; a
  breaking change needs a new symbol and event namespace.
- **M4** (Windows named pipes/ConPTY, remote `hc`, worktree isolation, nested delegation)
  is not part of this release.

## Where to change what

| Change | Start here |
|---|---|
| New hc method/wire param | `src/core/core-client.ts`, `src/core/hc-types.ts`, `test/fixtures/hc-schema.json`, `test/contract/hc-schema.test.ts` |
| New config key | `src/config/schema.ts`, `src/config/config.ts`, `test/unit/config.test.ts`, README |
| Start-up terminal sweep | `src/runtime/terminal-sweep.ts`, `index.ts`, `test/unit/terminal-sweep.test.ts`, `test/integration/lifecycle.test.ts`, SPEC §13.6 |
| External parent connection | `src/config/schema.ts` (`herdrCore`), `src/backend/herdr-prerequisites.ts`, `src/core/core-client.ts`, `src/child/child-command.ts`, `test/integration/external-parent.test.ts` |
| Child launch contract | `src/child/child-command.ts`, `test/unit/child-command.test.ts` |
| New result shape/state | `src/runtime/types.ts`, `src/runtime/state-machine.ts`, `src/runtime/finalize.ts`, fixtures/tests |
| New provider | `src/intertool/adapters.ts` types, a provider implementation, service registration test |
| New result adapter | `src/intertool/adapters.ts`, adapter implementation, `test/unit/adapters.test.ts` |
| Intertool API/event | `src/intertool/service.ts`, `src/intertool/events.ts`, SPEC §19, README, tests |
| Settle-hint wake path | frame `src/child/pipe-protocol.ts` / `child.ts`, transport `src/child/pipe-transport.ts`, hub `src/runtime/settle-hints.ts`, gate `src/runtime/wake-gate.ts`, call sites (`src/runtime/async-monitor.ts`, `src/child/wait-child.ts`, `src/runtime/run-background.ts`, `src/runtime/run-ops.ts`), tests |
| Tool schema/UX | `src/tools/**`, `src/ui/**`, tests |
| Plan block / `planing` | `src/runtime/plan-store.ts`, `src/tools/plan-tool.ts`, `src/ui/widget.ts` (`formatWidgetBlock`), `index.ts` (restore + wiring), `src/config/schema.ts` (`ui.plan`), SPEC §17.2, tests |
| Result budget / handoff contract | `src/runtime/result-format.ts`, `src/child/child-prompt.ts`, SPEC §12.6, tests |
| Summarizer budget/prompt/gates | `src/runtime/summarizer.ts`, `src/runtime/summarizer-gateway.ts` (`SUMMARIZER_INSTRUCTIONS`), `src/runtime/result-format.ts` (summarized note), `index.ts` (gateway wiring), `test/unit/summarizer.test.ts`, `test/unit/summarizer-gateway.test.ts`, `test/unit/finalize-summarizer.test.ts`, SPEC §12.7 |
| Benchmark arm/metric | `bench/arms.ts`, `bench/metrics.ts`, `bench/types.ts`, `test/unit/bench-metrics.test.ts` |
| Benchmark task suite | `bench/tasks/<id>.json`, `bench/fixture/<id>/` |

## Testing rules

- New behavior lands with unit or integration coverage.
- External-parent behavior is covered by `test/integration/external-parent.test.ts`
  (parentless spawn, configured anchor, tool registration, and a fake-child tool run).
- Pure modules (`core`, `session-parse`, `state-machine`) are fixture-tested.
- Integration tests use `startIsolatedHc()` from `test/integration/harness.ts` and clean
  up in `finally`. The harness is also a safety net: it stops every core it started on
  `exit`/`SIGINT`/`SIGTERM`, and prunes `hcit-*` roots older than 30 minutes that no
  in-process test still owns (`pruneOrphanedHcRoots`), so `npm run test:integration`
  never leaves cores, holders, or temp dirs behind.
- Do not use `hc server status` as a liveness probe: it starts a core when none is
  running. Check the socket, the recorded pid, or a JSON-RPC call instead.
- Fake children are driven by `PI_INTERACTIVE_SUBAGENTS_TEST_CHILD` and must not require network
  or model credentials. Live model tests are opt-in and skipped by default.
- Never put real credentials or user task/result text into fixtures, labels, logs, or
  snapshots.
- `bench/**` is opt-in and never runs in CI. It spends real tokens, so it is gated by
  `BENCH_LIVE_MODEL=1`, bounded by `BENCH_MAX_COST_USD`, and must keep task/result text
  out of `plan.json`, `trials.jsonl`, `metrics.json`, and the report. Metric math is
  unit-tested on synthetic records.
