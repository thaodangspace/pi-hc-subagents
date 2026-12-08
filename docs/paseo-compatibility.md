# Paseo-managed Pi subagent backend — compatibility gate

Status: **BLOCKED (upstream change required)**.
Phase 1 of the implementation plan is complete. Phases 2–8 must not start.
Spec: `~/code/brain/spec/2026/Dec/08/05_spec_pi_subagents_paseo_backend.md`.
Plan: `~/code/brain/spec/2026/Dec/08/05_impl_pi_subagents_paseo_backend.md`.

This document separates two things that must not be confused:

| | Meaning | Result here |
|---|---|---|
| **Test result** | The offline suites in this repository pass. | **GREEN** — 15 new contract tests, 10 new unit tests |
| **Capability proof** | Stock Paseo can enforce the approved contract before a child's first model turn. | **BLOCKED** — not proven, and its public surface cannot express it |

A passing "provider unavailable" test is not a passing compatibility gate. The
gate is BLOCKED, and the backend must stay unavailable.

## Actual upstream identity

The Pi provider is **not** in the local plugin workspace. It ships inside Paseo.

| Fact | Value |
|---|---|
| Repository | `https://github.com/getpaseo/paseo` |
| npm scope | `@getpaseo` |
| Relevant packages | `@getpaseo/server`, `@getpaseo/client`, `@getpaseo/protocol`, `@getpaseo/desktop` — all `0.19.3` |
| Monorepo directories | `packages/server`, `packages/client`, `packages/protocol`, `apps/desktop` |
| Pi provider path | `packages/server/src/server/agent/providers/pi` (built: `dist/server/server/agent/providers/pi`) |
| Inspected artifact | `/Applications/Paseo.app/Contents/Resources/app.asar` (sha256 `c801a427…`, 141,684,807 bytes) |
| Inspected CLI | `/Applications/Paseo.app/Contents/Resources/bin/paseo` → version `0.19.3` |
| Pi version used by this repo | `@earendil-works/pi-coding-agent` `1.5.2` (devDependency, unchanged) |

`/Users/dt/code/project/paseo-stuff/paseo-pi-subagents` is the existing
**read-only hc run viewer plugin**. It reads `hc` run metadata and renders it; it
does not implement a provider and is not evidence of provider ownership. It was
not modified.

No npm `gitHead`, no published source map, and no `dist` reference to a `src`
tree is available in the installed bundle, so the exact source revision cannot be
recovered offline. The pins above are package versions plus content digests of
the inspected files. Re-running the inspection against a published tag is the
first upstream task.

### Reproducing the evidence

All of it is offline and read-only:

```bash
# 1. The recorded manifest plus verbatim excerpts and executed modules.
ls test/fixtures/paseo-contract
#   evidence.json           pins, schemas, launch facts, capability status
#   excerpts/*.txt          verbatim upstream text with source digest + line ranges
#   source/…                dependency-free upstream modules, byte-identical, executed by tests
#   sessions/child-turn.jsonl  a synthetic Pi session JSONL (no user data)

# 2. The suites that consume it.
npm run test:contract        # test/contract/paseo-contract.test.ts
npm test                     # includes test/unit/paseo-policy.test.ts
```

`test/contract/paseo-contract.test.ts` compares every excerpt body against a
recorded SHA-256 of that body (and every recorded line range against the text
present), and compares every copied module's bytes against a recorded SHA-256 of
the source file.

Exactly two copied modules are **imported and executed**: the Pi launch builder
(`providers/pi/runtime.js`) and the Pi session descriptor
(`providers/pi/session-descriptor.js`). The other four copies
(`runtime-mcp-config.js`, `utils/path.js`, `agent-labels.js`,
`client/dist/creation/index.js`) are verified byte-for-byte but are **not
imported** by a test: `runtime-mcp-config.js` and `agent-labels.js` have no
dependencies and are quoted only, `utils/path.js` is executed transitively by the
session descriptor, and the client creation module is exercised only through its
source text and the daemon-side creation excerpt. Claims about the injected MCP
server and client idempotency are therefore source-backed, not executed.

## Capability matrix

Required by the spec (FR2, FR3, FR5–FR8; AC3, 5, 6, 8, 9, 11, 14).

| Capability | Status | Evidence |
|---|---|---|
| Parent/workspace/cwd validation before create | `incomplete` | Daemon-side checks exist (`isDirectory`, workspace intent, `requireParentAgent`, child-cwd resolution). Proving them needs a live daemon; Phase 1 is off-line only. |
| Native visible Pi creation + linkage | `incomplete` | `create_agent` / create requests exist and `paseo.parent-agent-id` linkage exists. Native UI visibility needs a live daemon. |
| Dormant create + separate start | `incomplete` | Split by entry point: MCP `create_agent` requires `initialPrompt`; the **native** request's `initialPrompt` is optional and the prompt is sent only when present. Native dormant creation is therefore not excluded by source, but no readiness window or acknowledgement exists on either path. Unproven without a daemon. |
| Model + thinking mapping | `proven` | Executed `buildPiLaunch` emits `--model` and `--thinking`; the accepted thinking ids equal this repo's `ThinkingLevel`. |
| Verified session handle | `proven` | `describePersistence()` returns the absolute JSONL path; the executed descriptor maps provider/model and fails closed on a missing file. |
| Lifecycle + message semantics | `incomplete` | Event names, `clear_queue`+`abort`, and interrupt/steer/queue are source-backed. Ordering and disconnect behavior need a live daemon. |
| Interrupt / terminate / archive / delete + idempotent creation | `partial` | The four are distinct; creation is keyed with fingerprint conflicts and `outcomeUnknown`. Live reconciliation is unproven. |
| **Pre-turn policy readiness** | **BLOCKED** | See below. |
| **`--approve` ordering vs. policy** | **BLOCKED** | See below. |

## Why pre-turn policy readiness is BLOCKED

The approved contract (FR3) requires, **before any task or model turn**: a resolved
tool allowlist and denied set, read-only and allowed-command semantics, no nested
delegation by any name, child instructions, and a versioned acknowledgement bound
to the exact child and policy — none of which may rely on model output, screen
text, or an unverified label.

`test/fixtures/paseo-contract/readiness.ts` is a **test stand-in for that
contract, not enforcement**. It models dormant-create → ack → delivery and binds
the acknowledgement to the provider-assigned child id plus policy and launch
digests. `evaluateReadiness` is pure and never consumes the nonce;
`deliverWhenReady` is the delivery boundary, requires a shared `AckLedger`, and
consumes exactly once — omitting the ledger is a runtime rejection
(`nonce_ledger_missing`), not a silent bypass, so one acknowledgement cannot start
two turns. It proves the contract is expressible and fails closed. It proves
nothing about whether Paseo can satisfy it.

The inspected Pi provider cannot express that:

1. **No tool allowlist or denylist.** The provider never emits `--tools`,
   `--exclude-tools`, `--no-tools`, or `--no-builtin-tools`
   (`providers/pi/runtime.js` `appendPiLaunchArgs`). A child inherits Pi's default
   tool set, which this repo's own agent validation exists to prevent
   (`src/agents/agents.ts` rejects an empty effective allowlist for exactly this
   reason).
2. **No caller argv and exactly one injected extension.** `extensionPaths` is
   always `[paseoExtension.path]`, the generated `paseo-integration.mjs`
   (`agent.js:2286`). There is no request field for an extra `-e`, and
   `PiProviderOptionsSchema` is `.strict()` with only `sessionDir`,
   `rpcTimeoutMs`, `extensionTimeoutMs` — an unknown key is rejected, not ignored.
3. **`toolPolicy` is rejected for `pi`.** `PROVIDER_CONTRACTS.pi` has
   `supportsExactMcpPreapproval: false`; supplying `toolPolicy` throws
   `ToolPolicyUnsupportedError`, and `AgentManager` throws
   "cannot preapprove exact MCP tools for unattended execution".
4. **Paseo's own orchestration tools are injected into every child.**
   `withRuntimePaseoMcpServer` adds an HTTP MCP server named `paseo` whose tool
   table includes `create_agent`, `send_agent_prompt`, `cancel_agent`,
   `archive_agent`, `kill_agent`, `respond_to_permission`, `create_terminal`,
   `send_terminal_keys`. Hiding only `interactive_subagent` and
   `interactive_subagent_control` is therefore insufficient — exactly the failure
   mode FR3 warns about.
5. **No proven dormant create.** This differs by entry point, and only the MCP
   half is closed by source:
   - The MCP `create_agent` tool **requires** `initialPrompt` ("Required first task
     to run immediately after creation"), so that tool cannot create a dormant
     child, and `createAgentCommand` registers then immediately prompts.
   - The native create request does **not** require it: `initialPrompt` is optional
     in `AgentCreateRequestSchema`, and `createAgentCommand` sends the prompt only
     when one was resolved (`if (resolved.prompt !== undefined)`).

   So native dormant creation is *not* excluded by source — it is simply
   **unproven**. What no entry point provides, by any route, is a caller-visible
   readiness window plus a per-child readiness handshake. Proving the native path
   needs a live daemon and remains an open Phase 1 item, recorded as
   `dormant-create: incomplete` rather than passed.
6. **No parent-observed acknowledgement channel.** Nothing in the provider's
   create/session surface carries an acknowledgement, and the extension host
   (`extensions/host.js`) is observation-only (`provider_subagent` events, child
   session following). Nothing in the wire protocol lets the parent confirm the
   child's resolved tool set, injected extensions, or policy digest, and no field
   exists to bind an acknowledgement to a child and policy.

Point 6 is decisive: even if a policy could be installed by some side channel, the
contract requires a *trusted, versioned, child-bound* acknowledgement, and the
provider surface has no place to carry one.

## Why `--approve` is BLOCKED independently

`resolvePiProjectTrustArgs` appends `--approve` whenever the launch context sets
`approveProjectResources`. Session-kind creation sets it unconditionally
(`create-agent/create.js`), and workspace creation can set it when the workspace
is trusted (`bootstrap.js`).

`--approve` is not cosmetic. Verified against Pi 1.5.2 in
`test/unit/paseo-policy.test.ts` with a scratch agent dir and no session:

- With `--approve`, a project extension at `<cwd>/.pi/extensions/project.js` is
  loaded and its command appears in `get_commands`.
- Without `--approve`, the same extension is skipped.

That is a fact about **Pi's own resource resolution**, and it shows the flag
widens the child's surface with resources the parent did not choose.

What is *not* established is any general impossibility claim. Narrowed
accordingly: the blocker is that **stock Paseo sets the flag unconditionally and
exposes no ordering or enforcement guarantee** relative to a per-child policy —
not that `--approve` and policy enforcement are mutually exclusive in every
possible design. A provider change could, for example, make the flag conditional
on a policy-compatible mode, or install policy after project resources are
resolved, and either would need to be proven before it counts. Nothing in this
Phase 1 evidence rules those designs out.

This is also why a globally installed extension plus env injection is only a
candidate: its ordering is not enforced, and the provider gives no way to prove
what the child loaded.

Note the same test proves the constructive half: a Pi extension *can* narrow the
active tool set at `session_start` (observed `["read","grep"]` while
`getAllTools()` still lists every built-in). The blocking issue is delivery and
proof, not mechanism.

## Scoped upstream change required

Owner: the `getpaseo/paseo` monorepo, `packages/server` (Pi provider +
protocol), with a corresponding `@getpaseo/protocol` schema addition.

Minimum viable shape, in the order that unblocks the contract:

1. **Per-child tool policy.** Add an exact allowlist / denylist to the Pi child
   launch (either `PiProviderOptionsSchema` keys or first-class session-config
   fields), emitted as `--tools` / `--exclude-tools`, and include it in the
   creation fingerprint. Must be additive and default-off so existing agents are
   unaffected.
2. **Caller-supplied policy extension slot.** Allow at most one additional
   `--extension` for policy, resolved from a trusted absolute path, with the
   injected Paseo extension kept separate. Reject a second caller extension.
3. **A documented dormant start, on the native path.** The native request already
   accepts a create without `initialPrompt`; what is missing is a *documented,
   supported* contract for it — an explicit start call plus a guarantee that no
   turn runs in between. The MCP tool additionally needs its required
   `initialPrompt` to become optional, or a second tool that creates without one.
4. **Readiness acknowledgement.** Add a request/response that returns, for one
   child, the exact contract version, the resolved active tools, the loaded
   extensions, the denied set, and a digest of the policy actually in force —
   observed by the daemon, not reported by the model. Phase 1 already defines the
   shape it should match (`test/fixtures/paseo-contract/readiness.ts`).
5. **Opt-out of project approval**, or make `--approve` conditional on a
   policy-compatible mode, so approval cannot silently widen the surface.
6. **Paseo MCP tool scoping per child.** Ability to withhold `create_agent`,
   `send_agent_prompt`, `kill_agent`, `respond_to_permission`, and the terminal
   tools from a delegated child, and to withhold them from any Pi extension
   adapter path (`subagent`, `get_subagent_result`, `steer_subagent`, …).

Until all six exist and are proven against an isolated daemon, the Paseo backend
stays unavailable. Do not substitute system-prompt instructions, a global
extension install, or an env marker for any of them.

## What Phase 1 actually proves (and does not)

### Proven by executing code

These assertions run real code — upstream source, this repo's own modules, or the
pinned `pi` binary — and would fail if the behavior changed:

- Launch argv shape, model/thinking mapping, and the closed launch surface
  (executed upstream `buildPiLaunch`).
- Absolute JSONL session handles, provider/model mapping, and fail-closed behavior
  on a missing session file (executed upstream session descriptor, including its
  transitive `utils/path.js`).
- The authority of the Pi session JSONL via **this repo's** `parseSessionText` on
  the fixture session.
- This repo's own command-policy semantics, as data, so the hc and Paseo paths can
  share them (`allowedCommands` prefix matching and fail-closed parsing in
  `src/child/command-allowlist.ts`).
- Pi's project-trust ordering: `--approve` loads a `<cwd>/.pi/extensions/*.js`
  extension and omitting it does not; and a Pi extension can narrow the active
  tool set at `session_start` (pinned `pi` 1.5.2, scratch agent dir, no prompt).
- That the Phase 1 readiness **stand-in** rejects: an absent ack, an ack bound to
  a caller-guessed child, an old contract version, a stale or future ack, a
  missing nonce, a widened policy, a moved cwd, a changed env key set, a forbidden
  write tool, an empty allowlist, every nested-delegation name, every
  permission-answering tool, and any extra injected extension — each delivering
  **zero** tasks and **zero** model turns.
- That the acknowledgement is bound to the id the provider actually returned: a
  guessed UUID is rejected, and a replay of a consumed nonce starts no second
  turn. `deliverWhenReady` fails closed with `nonce_ledger_missing` when the
  shared ledger is absent, so replay protection cannot be skipped.
- That an unavailable provider reports `unavailable` with zero execution.

### Source-backed only (inspected, not executed)

These are read from the recorded upstream excerpts or copied modules. They are
byte-verified but no test runs them, so they are weaker evidence than the list
above:

- Interrupt / terminate / archive / delete are distinct, and creation is keyed
  with fingerprint conflict detection and `outcomeUnknown` (from the lifecycle and
  daemon-side creation excerpts; the client creation copy is **not** imported).
- The injected Paseo tool inventory, including delegation and permission tools
  (from the daemon's `BUILTIN_TOOL_METADATA` excerpt).
- The `paseo` MCP server attach path and native-tool gating (from
  `runtime-mcp-config.js` and `agent-manager.js` excerpts; `runtime-mcp-config.js`
  is copied but not imported).
- Parent-linkage labels (`paseo.parent-agent-id`) from
  `protocol/dist/agent-labels.js`.

Not proven, and not claimed:

- Anything requiring a live daemon: parent/workspace identity, native UI
  visibility, event ordering, disconnect handling, permission routing, live
  reconciliation, authoritative kill vs. delete.
- That a policy extension could be installed at all on a Paseo child. It cannot,
  by the provider's public surface.
- That the native create path can actually be held dormant in practice. Source
  does not require an initial prompt there, but no readiness window is exposed, so
  this stays `incomplete`.
- Anything about the injected MCP server's runtime behavior or client-side
  idempotency beyond their source text; those copies are not executed by a test.
- Any supported version range. 0.19.3 is what was inspected; it is not a
  declared minimum.

## Read-only enforcement is not a sandbox

The existing `allowedCommands` prefix allowlist is a guardrail, not a sandbox: it
rejects chaining, redirection, and substitution and then matches exact prefixes,
but it cannot prove a command is safe. Nothing in this document claims stronger
isolation for Paseo children than the hc path provides. The Phase 1 contract
fixture copies those semantics deliberately, so parity is the goal rather than a
new security model.

## Gate summary

- Test result: **GREEN** (`npm run typecheck`, `npm test`, `npm run test:contract`).
- Compatibility: **BLOCKED**. Pre-turn policy readiness and `--approve` ordering
  are unenforceable on stock Paseo 0.19.3.
- Required next action: decide whether to pursue the six scoped upstream changes in
  `getpaseo/paseo`. Phases 2–8 remain blocked until that lands and this gate is
  re-run against an isolated daemon.

## Fixture licensing and packaging

The four directories under `test/fixtures/paseo-contract/` are test-only:

- `upstream/**` — copied upstream modules plus each package's `LICENSE` (Apache-2.0,
  `Copyright (c) 2025-present Mohamed Boudra`), byte-identical to the inspected
  bundle. The copies sit under `upstream/…/build/…` rather than
  `…/node_modules/…/dist/…` because both path segments are gitignored; the relative
  import layout, and therefore every resolution, is unchanged.
- `excerpts/**` — verbatim line ranges with the source path, source digest, and
  line numbers in the header.
- `evidence.json` — pins, schemas, per-excerpt body digests, licence digests, and
  the NOTICE disposition.
- `sessions/**` — one synthetic Pi JSONL fixture.

NOTICE disposition: no `NOTICE` or attribution file exists in any `@getpaseo/*`
package or anywhere in `app.asar`, so Apache-2.0 §4(d) propagates nothing; this is
recorded with the asar paths that matched (two source modules and a TypeScript
notice file that is not copied). No file is modified. `test/fixtures/**` is not in
`package.json`'s `files`, so none of this ships in the npm tarball.
