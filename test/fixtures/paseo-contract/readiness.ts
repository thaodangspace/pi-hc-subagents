/**
 * Offline proof harness for the Paseo pre-turn policy contract.
 *
 * This is a TEST FIXTURE, not production enforcement, and it proves nothing about
 * stock Paseo. It models the contract the backend would have to satisfy and is
 * driven only by facts recorded in `evidence.json`. It never spawns a process,
 * opens a socket, or calls a model.
 *
 * The model is two-phase on purpose, matching the spec's launch sequence:
 *
 *   1. `dormantCreate` asks the provider for a child and returns its id. The
 *      caller does not choose that id.
 *   2. `deliverWhenReady` binds the readiness acknowledgement to the id actually
 *      returned, plus the exact policy, plus the launch identity, and only then
 *      delivers the task and starts the turn.
 *
 * An acknowledgement is a one-shot consumable nonce. `evaluateReadiness` is a
 * pure evaluation and never consumes; `deliverWhenReady` is the delivery boundary
 * and REQUIRES a shared `AckLedger`. A delivery attempt without one fails closed
 * at runtime, so a caller cannot bypass replay protection by omitting the ledger.
 */

export const POLICY_CONTRACT_VERSION = "paseo-policy-v1";

/** The child controls that must be active before any task or model turn. */
export interface ChildPolicy {
  /** Explicit tool allowlist; an empty list means "no tools", never "defaults". */
  allowedTools: string[];
  /** Tools removed even when inherited. */
  deniedTools: string[];
  /** `read-only` forbids write/edit and any other write-capable tool. */
  access: "read-only" | "write";
  /** Conservative shell prefix allowlist, mirroring the hc path. */
  allowedCommands: string[];
  /** Instructions delivered through the provider's system-instruction field. */
  instructions: string;
  /** Child mode must not offer any delegation or permission-answering surface. */
  nestedDelegationDenied: true;
}

/** The launch identity a readiness acknowledgement is bound to. */
export interface LaunchIdentity {
  provider: string;
  cwd: string;
  argv: string[];
  envKeys: string[];
}

/**
 * What the provider must report back, bound to one child and one launch.
 * `nonce` is the one-shot consumption token; it is never model output, screen
 * text, or a label.
 */
export interface ReadinessAck {
  contractVersion: string;
  nonce: string;
  childId: string;
  policyDigest: string;
  launchDigest: string;
  /** Active tools as observed by the child, after every injection. */
  observedActiveTools: string[];
  observedExtensions: string[];
  observedDeniedTools: string[];
  /** When the child reported this state, Unix ms. */
  observedAtMs: number;
}

/**
 * Rejection reasons. `nonce_ledger_missing` and `nonce_already_used` can only be
 * produced by the delivery boundary (`deliverWhenReady`), never by the pure
 * `evaluateReadiness`.
 */
export type ReadinessRejection =
  | "contract_version_mismatch"
  | "nonce_missing"
  | "nonce_ledger_missing"
  | "nonce_already_used"
  | "child_mismatch"
  | "policy_digest_mismatch"
  | "launch_digest_mismatch"
  | "stale_ack"
  | "deadline_exceeded"
  | "policy_not_active"
  | "unexpected_extension"
  | "delegation_surface_present"
  | "permission_surface_present"
  | "forbidden_tool_active"
  | "missing_allowlist";

export type ReadinessVerdict =
  | { ready: true; childId: string; policyDigest: string; launchDigest: string; nonce: string }
  | { ready: false; reason: ReadinessRejection; detail: string };

/** Delegation surfaces that must never be active in a child, in any naming scheme. */
export const NESTED_DELEGATION_TOOLS = [
  // this extension, current and legacy
  "interactive_subagent",
  "interactive_subagent_control",
  "hc_subagent",
  "hc_subagent_control",
  // Paseo's injected orchestration MCP server
  "create_agent",
  "send_agent_prompt",
  "cancel_agent",
  "archive_agent",
  "kill_agent",
  // Pi extension delegation adapters Paseo maps
  "subagent",
  "subagent_resume",
  "Agent",
  "get_subagent_result",
  "steer_subagent",
] as const;

/**
 * Tools that answer a human's permission request. A child must never hold one:
 * the human answers in Paseo, and the parent never answers on their behalf.
 * `ask_user` is intentionally absent — asking is allowed, answering is not.
 */
export const PERMISSION_ANSWER_TOOLS = ["respond_to_permission"] as const;

const WRITE_TOOLS = new Set(["write", "edit", "bash", "powershell"]);

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Canonical digest of the exact policy. Any edit changes the digest. */
export function policyDigest(policy: ChildPolicy): string {
  return stableJson({
    allowedTools: [...policy.allowedTools].sort(),
    deniedTools: [...policy.deniedTools].sort(),
    access: policy.access,
    allowedCommands: [...policy.allowedCommands].sort(),
    instructions: policy.instructions,
    nestedDelegationDenied: policy.nestedDelegationDenied,
  });
}

/** Canonical digest of the launch identity. */
export function launchDigest(childId: string, launch: LaunchIdentity): string {
  return stableJson({
    childId,
    provider: launch.provider,
    cwd: launch.cwd,
    argv: launch.argv,
    envKeys: [...launch.envKeys].sort(),
  });
}

/** One-shot consumption of readiness acknowledgements. */
export class AckLedger {
  private readonly used = new Set<string>();

  consume(nonce: string): boolean {
    if (nonce.trim().length === 0 || this.used.has(nonce)) return false;
    this.used.add(nonce);
    return true;
  }

  get consumed(): readonly string[] {
    return [...this.used];
  }
}

export interface EvaluateOptions {
  /** Unix ms used for staleness checks. Injected, never `Date.now()`. */
  nowMs: number;
  /** How long an acknowledgement stays valid after `observedAtMs`. */
  maxAgeMs: number;
  /** Guard against a fresh acknowledgement being obsolete before it is used. */
  expectedNonce?: string;
}

/**
 * Decide whether an already-created dormant child may receive its task.
 *
 * Pure: it never consumes the nonce and holds no state, so it can be called for
 * diagnostics. Fails closed: an absent acknowledgement, a different child, a stale
 * acknowledgement, a changed policy, or any extra injected extension is a
 * rejection. Nothing here inspects model output, screen text, or labels.
 *
 * A `ready` verdict is necessary but not sufficient to deliver; `deliverWhenReady`
 * additionally requires the shared ledger and consumes the nonce.
 *
 * The child id is an input, so an acknowledgement can only ever match the child
 * the provider actually returned — never a caller-guessed id.
 */
export function evaluateReadiness(
  input: { childId: string; policy: ChildPolicy; launch: LaunchIdentity },
  ack: ReadinessAck | null | undefined,
  options: EvaluateOptions,
): ReadinessVerdict {
  if (!ack) return { ready: false, reason: "policy_not_active", detail: "no readiness acknowledgement" };
  if (typeof ack.nonce !== "string" || ack.nonce.trim().length === 0) {
    return { ready: false, reason: "nonce_missing", detail: "an ack must carry a consumption nonce" };
  }
  if (options.expectedNonce !== undefined && ack.nonce !== options.expectedNonce) {
    return { ready: false, reason: "nonce_missing", detail: "ack is not for the requested nonce" };
  }
  if (ack.contractVersion !== POLICY_CONTRACT_VERSION) {
    return { ready: false, reason: "contract_version_mismatch", detail: `got ${JSON.stringify(ack.contractVersion)}` };
  }
  if (ack.childId !== input.childId) {
    return { ready: false, reason: "child_mismatch", detail: `ack is for ${ack.childId}, child is ${input.childId}` };
  }
  const policy = policyDigest(input.policy);
  const launch = launchDigest(input.childId, input.launch);
  if (ack.policyDigest !== policy) {
    return { ready: false, reason: "policy_digest_mismatch", detail: "policy changed after the ack" };
  }
  if (ack.launchDigest !== launch) {
    return { ready: false, reason: "launch_digest_mismatch", detail: "launch identity changed after the ack" };
  }
  if (!Number.isFinite(ack.observedAtMs) || ack.observedAtMs > options.nowMs) {
    return { ready: false, reason: "stale_ack", detail: "ack timestamp is not usable" };
  }
  if (options.nowMs - ack.observedAtMs > options.maxAgeMs) {
    return { ready: false, reason: "deadline_exceeded", detail: `age ${options.nowMs - ack.observedAtMs}ms` };
  }

  const active = new Set(ack.observedActiveTools);
  if (input.policy.allowedTools.length === 0) {
    if (active.size > 0) return { ready: false, reason: "missing_allowlist", detail: `active: ${[...active].join(",")}` };
  } else {
    const allowed = new Set(input.policy.allowedTools);
    const extra = [...active].filter((tool) => !allowed.has(tool));
    if (extra.length > 0) {
      return { ready: false, reason: "forbidden_tool_active", detail: `not allowlisted: ${extra.join(",")}` };
    }
  }
  const denied = new Set([...input.policy.deniedTools, ...NESTED_DELEGATION_TOOLS]);
  const deniedActive = [...active].filter((tool) => denied.has(tool));
  if (deniedActive.length > 0) {
    return { ready: false, reason: "delegation_surface_present", detail: deniedActive.join(",") };
  }
  const permissionActive = [...active].filter((tool) =>
    (PERMISSION_ANSWER_TOOLS as readonly string[]).includes(tool),
  );
  if (permissionActive.length > 0) {
    return { ready: false, reason: "permission_surface_present", detail: permissionActive.join(",") };
  }
  if (input.policy.access === "read-only") {
    const writes = [...active].filter((tool) => WRITE_TOOLS.has(tool));
    if (writes.length > 0) {
      return { ready: false, reason: "forbidden_tool_active", detail: `write-capable: ${writes.join(",")}` };
    }
  }
  const unexpectedExtension = ack.observedExtensions.filter((ext) => ext !== "policy");
  if (unexpectedExtension.length > 0) {
    return { ready: false, reason: "unexpected_extension", detail: unexpectedExtension.join(",") };
  }
  if (ack.observedDeniedTools.length === 0 && input.policy.deniedTools.length > 0) {
    return { ready: false, reason: "policy_not_active", detail: "child reported no denied tools" };
  }
  // Pure evaluation: the nonce is NOT consumed here. Consumption belongs to the
  // delivery boundary, which owns the ledger.
  return { ready: true, childId: input.childId, policyDigest: policy, launchDigest: launch, nonce: ack.nonce };
}

/** Result a provider adapter reports when policy readiness cannot be enforced. */
export interface Unavailable {
  available: false;
  reason:
    | "provider_no_policy_surface"
    | "provider_approves_project_resources"
    | "provider_dormant_create_unsupported"
    | "parent_identity_unverified";
  detail: string;
}

/**
 * The single launch entry point. It refuses to touch the provider unless the
 * provider is available, so an unavailable backend executes zero tasks by
 * construction rather than by convention.
 */
export interface ProviderStub {
  readonly name: string;
  /** Returns the id the provider assigned; the caller never picks it. */
  dormantCreate(input: { policy: ChildPolicy; launch: LaunchIdentity }): Promise<{ childId: string }>;
  deliverTask(childId: string, task: string): Promise<void>;
  /** Any invocation counts as a model turn for the zero-execution assertion. */
  startTurn(childId: string): Promise<void>;
}

export interface LaunchCalls {
  create: number;
  deliver: number;
  turns: number;
}

export interface DormantOutcome {
  status: "created" | "unavailable";
  childId?: string;
  reason?: string;
  launches: LaunchCalls;
}

export interface DeliveryOutcome {
  status: "delivered" | "rejected";
  childId?: string;
  reason?: string;
  launches: LaunchCalls;
}

function emptyCalls(): LaunchCalls {
  return { create: 0, deliver: 0, turns: 0 };
}

/** Phase 1: create the dormant child. No task, no turn. */
export async function dormantCreate(input: {
  policy: ChildPolicy;
  launch: LaunchIdentity;
  unavailable?: Unavailable;
  provider: ProviderStub;
}): Promise<DormantOutcome> {
  const launches = emptyCalls();
  if (input.unavailable) {
    return { status: "unavailable", reason: input.unavailable.reason, launches };
  }
  launches.create += 1;
  const created = await input.provider.dormantCreate({ policy: input.policy, launch: input.launch });
  return { status: "created", childId: created.childId, launches };
}

/**
 * Phase 2: the delivery boundary. Delivers the task only when the acknowledgement
 * is bound to the child the provider created. `created.childId` is authoritative;
 * a caller-supplied id cannot substitute for it.
 *
 * The shared `AckLedger` is mandatory here, and is re-checked at runtime so a
 * caller that omits it (untyped JS, a refactor, a spread) cannot deliver twice
 * with one acknowledgement. Replay protection is therefore not opt-in.
 */
export async function deliverWhenReady(input: {
  created: DormantOutcome;
  ack: ReadinessAck | null | undefined;
  policy: ChildPolicy;
  launch: LaunchIdentity;
  provider: ProviderStub;
  task: string;
  options: EvaluateOptions & { ledger: AckLedger };
}): Promise<DeliveryOutcome> {
  const launches = emptyCalls();
  if (input.created.status !== "created" || !input.created.childId) {
    return { status: "rejected", reason: input.created.reason ?? "no_child", launches };
  }
  const childId = input.created.childId;
  // Fail closed before any evaluation result can be trusted: no ledger, no delivery.
  const ledger: AckLedger | undefined = input.options?.ledger;
  if (!(ledger instanceof AckLedger)) {
    return { status: "rejected", childId, reason: "nonce_ledger_missing", launches };
  }
  const verdict = evaluateReadiness({ childId, policy: input.policy, launch: input.launch }, input.ack, input.options);
  if (!verdict.ready) {
    return { status: "rejected", childId, reason: verdict.reason, launches };
  }
  // Consume at the boundary, after every other check passed.
  if (!ledger.consume(verdict.nonce)) {
    return { status: "rejected", childId, reason: "nonce_already_used", launches };
  }
  launches.deliver += 1;
  await input.provider.deliverTask(childId, input.task);
  launches.turns += 1;
  await input.provider.startTurn(childId);
  return { status: "delivered", childId, launches };
}
