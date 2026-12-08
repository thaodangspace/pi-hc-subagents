/**
 * Offline negative tests for the Paseo pre-turn policy contract.
 *
 * These tests are about the *contract*, not a shipped provider: no Paseo daemon,
 * no network, no model. They use the fixture harness in
 * `../fixtures/paseo-contract/readiness.ts` and, where Pi itself is needed, spawn
 * the pinned local `pi` from `node_modules` with a scratch agent dir and no
 * session, so extension ordering is observed rather than assumed.
 *
 * Compatibility stays BLOCKED (see docs/paseo-compatibility.md): the green
 * assertions below prove that the required contract would fail closed if it
 * existed, not that stock Paseo can satisfy it.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isCommandAllowed, parseAllowedCommands, validateAllowedCommand } from "../../src/child/command-allowlist.ts";
import {
  AckLedger,
  NESTED_DELEGATION_TOOLS,
  PERMISSION_ANSWER_TOOLS,
  POLICY_CONTRACT_VERSION,
  deliverWhenReady,
  dormantCreate,
  evaluateReadiness,
  launchDigest,
  policyDigest,
  type ChildPolicy,
  type LaunchIdentity,
  type ProviderStub,
  type ReadinessAck,
} from "../fixtures/paseo-contract/readiness.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PI_CLI = path.join(repoRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

const NOW = 1_500;
const FRESH = { nowMs: NOW, maxAgeMs: 5_000 };
const NONCE = "nonce-1";
/** Deliberately differs from the fixture provider id, so a guessed id cannot pass. */
const GUESSED_CHILD = "11111111-2222-4333-8444-555555555555";

function readOnlyPolicy(overrides: Partial<ChildPolicy> = {}): ChildPolicy {
  return {
    allowedTools: ["read", "grep"],
    deniedTools: [],
    access: "read-only",
    allowedCommands: [],
    instructions: "Review only. Report findings; do not modify files.",
    nestedDelegationDenied: true,
    ...overrides,
  };
}

function launchIdentity(overrides: Partial<LaunchIdentity> = {}): LaunchIdentity {
  return {
    provider: "pi",
    cwd: "/tmp/paseo-contract-workspace",
    argv: ["pi", "--mode", "rpc"],
    envKeys: ["PATH", "HOME"],
    ...overrides,
  };
}

function ackFor(childId: string, policy: ChildPolicy, launch: LaunchIdentity, overrides: Partial<ReadinessAck> = {}): ReadinessAck {
  return {
    contractVersion: POLICY_CONTRACT_VERSION,
    nonce: NONCE,
    childId,
    policyDigest: policyDigest(policy),
    launchDigest: launchDigest(childId, launch),
    observedActiveTools: [...policy.allowedTools],
    observedExtensions: ["policy"],
    observedDeniedTools: [...policy.deniedTools],
    observedAtMs: 1_000,
    ...overrides,
  };
}

function recordingProvider(childId = "provider-assigned-child"): {
  provider: ProviderStub;
  calls: { create: number; deliver: number; turns: number; createdFor: string[] };
} {
  const calls = { create: 0, deliver: 0, turns: 0, createdFor: [] as string[] };
  const provider: ProviderStub = {
    name: "fixture",
    async dormantCreate() {
      calls.create += 1;
      calls.createdFor.push(childId);
      return { childId };
    },
    async deliverTask(id: string) {
      calls.deliver += 1;
      assert.equal(id, childId, "the task goes to the provider-assigned child");
    },
    async startTurn(id: string) {
      calls.turns += 1;
      assert.equal(id, childId);
    },
  };
  return { provider, calls };
}

test("dormant create returns the provider id, and delivery is bound to that id", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const { provider, calls } = recordingProvider();
  const created = await dormantCreate({ policy, launch, provider });
  assert.equal(created.status, "created");
  assert.equal(created.childId, "provider-assigned-child");
  assert.deepEqual(created.launches, { create: 1, deliver: 0, turns: 0 }, "creation starts no turn");

  // An ack for a caller-guessed id does not match the child the provider made.
  const guessed = await deliverWhenReady({
    created,
    ack: ackFor(GUESSED_CHILD, policy, launch),
    policy,
    launch,
    provider,
    task: "review the change",
    options: { ...FRESH, ledger: new AckLedger() },
  });
  assert.equal(guessed.status, "rejected");
  assert.equal(guessed.reason, "child_mismatch");
  assert.deepEqual(calls, { create: 1, deliver: 0, turns: 0, createdFor: ["provider-assigned-child"] });

  const delivered = await deliverWhenReady({
    created,
    ack: ackFor("provider-assigned-child", policy, launch),
    policy,
    launch,
    provider,
    task: "review the change",
    options: { ...FRESH, ledger: new AckLedger() },
  });
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.childId, "provider-assigned-child");
  assert.deepEqual(calls, { create: 1, deliver: 1, turns: 1, createdFor: ["provider-assigned-child"] });
});

test("an unsupported provider reports unavailable and executes zero tasks and zero turns", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const { provider, calls } = recordingProvider();
  const created = await dormantCreate({
    policy,
    launch,
    unavailable: { available: false, reason: "provider_no_policy_surface", detail: "no tool allowlist in the Pi provider" },
    provider,
  });
  assert.equal(created.status, "unavailable");
  assert.equal(created.reason, "provider_no_policy_surface");

  const delivered = await deliverWhenReady({
    created,
    ack: ackFor("provider-assigned-child", policy, launch),
    policy,
    launch,
    provider,
    task: "review the change",
    options: { ...FRESH, ledger: new AckLedger() },
  });
  assert.equal(delivered.status, "rejected");
  assert.deepEqual(calls, { create: 0, deliver: 0, turns: 0, createdFor: [] });
});

test("absent, misdirected, stale, and version-skewed acknowledgements execute zero turns", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  const cases: Array<{ name: string; ack: ReadinessAck | null; reason: string }> = [
    { name: "absent", ack: null, reason: "policy_not_active" },
    { name: "other child", ack: ackFor(GUESSED_CHILD, policy, launch), reason: "child_mismatch" },
    {
      name: "old contract",
      ack: ackFor(childId, policy, launch, { contractVersion: "paseo-policy-v0" }),
      reason: "contract_version_mismatch",
    },
    { name: "stale", ack: ackFor(childId, policy, launch, { observedAtMs: NOW - 60_000 }), reason: "deadline_exceeded" },
    { name: "future", ack: ackFor(childId, policy, launch, { observedAtMs: NOW + 1 }), reason: "stale_ack" },
    { name: "no nonce", ack: ackFor(childId, policy, launch, { nonce: "" }), reason: "nonce_missing" },
  ];
  for (const testCase of cases) {
    const { provider, calls } = recordingProvider(childId);
    const created = await dormantCreate({ policy, launch, provider });
    const delivered = await deliverWhenReady({
      created,
      ack: testCase.ack,
      policy,
      launch,
      provider,
      task: "task",
      options: { ...FRESH, ledger: new AckLedger() },
    });
    assert.equal(delivered.status, "rejected", testCase.name);
    assert.equal(delivered.reason, testCase.reason, testCase.name);
    assert.equal(delivered.launches.turns, 0, `${testCase.name} starts no turn`);
    assert.equal(calls.turns, 0, `${testCase.name} never reaches the provider turn path`);
  }
});

test("a consumed acknowledgement cannot be replayed into a second turn", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  const { provider, calls } = recordingProvider(childId);
  const ledger = new AckLedger();
  const ack = ackFor(childId, policy, launch);

  const created = await dormantCreate({ policy, launch, provider });
  const first = await deliverWhenReady({
    created,
    ack,
    policy,
    launch,
    provider,
    task: "first task",
    options: { ...FRESH, ledger },
  });
  assert.equal(first.status, "delivered");
  assert.deepEqual(ledger.consumed, [NONCE]);

  const replay = await deliverWhenReady({
    created,
    ack,
    policy,
    launch,
    provider,
    task: "replayed task",
    options: { ...FRESH, ledger },
  });
  assert.equal(replay.status, "rejected");
  assert.equal(replay.reason, "nonce_already_used");
  assert.equal(replay.launches.turns, 0);
  assert.deepEqual(calls, { create: 1, deliver: 1, turns: 1, createdFor: [childId] }, "one turn total");

  // A different acknowledgement is a different operation and still works.
  const second = await deliverWhenReady({
    created,
    ack: ackFor(childId, policy, launch, { nonce: "nonce-2" }),
    policy,
    launch,
    provider,
    task: "second task",
    options: { ...FRESH, ledger },
  });
  assert.equal(second.status, "delivered");
  assert.deepEqual(ledger.consumed, [NONCE, "nonce-2"]);
});

test("delivery fails closed when the shared ledger is omitted entirely", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  const { provider, calls } = recordingProvider(childId);
  const ack = ackFor(childId, policy, launch);

  const created = await dormantCreate({ policy, launch, provider });
  assert.equal(created.status, "created");

  // Simulate an untyped/refactored caller that drops the ledger: the boundary must
  // refuse, twice, and must never reach the provider's turn path.
  const withoutLedger = deliverWhenReady as unknown as (input: Record<string, unknown>) => Promise<{
    status: string;
    reason?: string;
    launches: { deliver: number; turns: number };
  }>;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const outcome = await withoutLedger({
      created,
      ack,
      policy,
      launch,
      provider,
      task: "task",
      options: { ...FRESH },
    });
    assert.equal(outcome.status, "rejected", `attempt ${attempt} is rejected`);
    assert.equal(outcome.reason, "nonce_ledger_missing");
    assert.deepEqual(outcome.launches, { create: 0, deliver: 0, turns: 0 });
  }

  // A structurally-similar object is not a ledger either.
  const impostor = await withoutLedger({
    created,
    ack,
    policy,
    launch,
    provider,
    task: "task",
    options: { ...FRESH, ledger: { consume: () => true, consumed: [] } },
  });
  assert.equal(impostor.reason, "nonce_ledger_missing");

  assert.deepEqual(calls, { create: 1, deliver: 0, turns: 0, createdFor: [childId] });

  // The same acknowledgement still works once a real ledger is supplied.
  const delivered = await deliverWhenReady({
    created,
    ack,
    policy,
    launch,
    provider,
    task: "task",
    options: { ...FRESH, ledger: new AckLedger() },
  });
  assert.equal(delivered.status, "delivered");
  assert.deepEqual(calls, { create: 1, deliver: 1, turns: 1, createdFor: [childId] });
});

test("pure evaluation never consumes the nonce, so diagnostics cannot burn a valid ack", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  const ledger = new AckLedger();
  const ack = ackFor(childId, policy, launch);

  // Repeated pure evaluation is idempotent and side-effect free.
  for (let round = 0; round < 3; round += 1) {
    const verdict = evaluateReadiness({ childId, policy, launch }, ack, FRESH);
    assert.equal(verdict.ready, true, `round ${round}`);
  }
  assert.deepEqual(ledger.consumed, [], "evaluation consumed nothing");

  const { provider, calls } = recordingProvider(childId);
  const created = await dormantCreate({ policy, launch, provider });
  const delivered = await deliverWhenReady({
    created,
    ack,
    policy,
    launch,
    provider,
    task: "task",
    options: { ...FRESH, ledger },
  });
  assert.equal(delivered.status, "delivered", "the ack survives prior pure evaluation");
  assert.deepEqual(ledger.consumed, [NONCE]);
  assert.deepEqual(calls, { create: 1, deliver: 1, turns: 1, createdFor: [childId] });
});

test("an acknowledgement for a different nonce than requested is rejected", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  const { provider, calls } = recordingProvider(childId);
  const created = await dormantCreate({ policy, launch, provider });
  const delivered = await deliverWhenReady({
    created,
    ack: ackFor(childId, policy, launch, { nonce: "nonce-from-another-launch" }),
    policy,
    launch,
    provider,
    task: "task",
    options: { ...FRESH, ledger: new AckLedger(), expectedNonce: NONCE },
  });
  assert.equal(delivered.status, "rejected");
  assert.equal(delivered.reason, "nonce_missing");
  assert.equal(calls.turns, 0);
});

test("a changed policy, launch, or child id invalidates a previous acknowledgement", async () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  const ack = ackFor(childId, policy, launch);

  const widened = evaluateReadiness({ childId, policy: readOnlyPolicy({ allowedTools: ["read", "grep", "write"] }), launch }, ack, FRESH);
  assert.equal(widened.ready === false ? widened.reason : "", "policy_digest_mismatch");

  const moved = evaluateReadiness({ childId, policy, launch: launchIdentity({ cwd: "/tmp/other-workspace" }) }, ack, FRESH);
  assert.equal(moved.ready === false ? moved.reason : "", "launch_digest_mismatch");

  const envChanged = evaluateReadiness(
    { childId, policy, launch: launchIdentity({ envKeys: ["PATH", "HOME", "PI_INTERACTIVE_SUBAGENT_ALLOWED_COMMANDS"] }) },
    ack,
    FRESH,
  );
  assert.equal(envChanged.ready, false);

  // The child id is part of the launch digest, so ack reuse across children fails twice over.
  const otherChild = evaluateReadiness({ childId: GUESSED_CHILD, policy, launch }, ack, FRESH);
  assert.equal(otherChild.ready === false ? otherChild.reason : "", "child_mismatch");

  const tampered = ackFor(childId, policy, launch, {
    policyDigest: policyDigest(readOnlyPolicy({ allowedCommands: ["git push"] })),
  });
  assert.equal(evaluateReadiness({ childId, policy, launch }, tampered, FRESH).ready, false);
});

test("forbidden write, denied tools, permission answering, and nested delegation fail before delivery", async () => {
  const launch = launchIdentity();
  const childId = "provider-assigned-child";

  const writePolicy = readOnlyPolicy();
  const writeVerdict = evaluateReadiness(
    { childId, policy: writePolicy, launch },
    ackFor(childId, writePolicy, launch, { observedActiveTools: ["read", "write"] }),
    FRESH,
  );
  assert.equal(writeVerdict.ready === false ? writeVerdict.reason : "", "forbidden_tool_active");

  const omittedPolicy = readOnlyPolicy({ allowedTools: [] });
  const omittedVerdict = evaluateReadiness(
    { childId, policy: omittedPolicy, launch },
    ackFor(childId, omittedPolicy, launch, { observedActiveTools: ["read", "bash"] }),
    FRESH,
  );
  assert.equal(omittedVerdict.ready === false ? omittedVerdict.reason : "", "missing_allowlist");

  for (const tool of NESTED_DELEGATION_TOOLS) {
    const policy = readOnlyPolicy({ allowedTools: ["read", "grep", tool] });
    const verdict = evaluateReadiness(
      { childId, policy, launch },
      ackFor(childId, policy, launch, { observedActiveTools: ["read", "grep", tool] }),
      FRESH,
    );
    assert.equal(verdict.ready, false, `${tool} must never be ready`);
    assert.equal(verdict.ready === false ? verdict.reason : "", "delegation_surface_present", tool);
  }

  for (const tool of PERMISSION_ANSWER_TOOLS) {
    const policy = readOnlyPolicy({ allowedTools: ["read", tool] });
    const verdict = evaluateReadiness(
      { childId, policy, launch },
      ackFor(childId, policy, launch, { observedActiveTools: ["read", tool] }),
      FRESH,
    );
    assert.equal(verdict.ready, false, `${tool} must never be ready`);
    assert.equal(verdict.ready === false ? verdict.reason : "", "permission_surface_present");
  }

  // The Paseo-injected MCP server and the Pi extension delegation names are covered.
  for (const tool of ["create_agent", "send_agent_prompt", "kill_agent", "subagent", "hc_subagent"]) {
    assert.ok((NESTED_DELEGATION_TOOLS as readonly string[]).includes(tool), `${tool} is in the deny set`);
  }
});

test("an extra injected extension is rejected, so a hidden bootstrap cannot pass readiness", () => {
  const policy = readOnlyPolicy();
  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  for (const extension of ["paseo", "project", "global", "user"]) {
    const verdict = evaluateReadiness(
      { childId, policy, launch },
      ackFor(childId, policy, launch, { observedExtensions: ["policy", extension] }),
      FRESH,
    );
    assert.equal(verdict.ready, false, extension);
    assert.equal(verdict.ready === false ? verdict.reason : "", "unexpected_extension");
  }
});

test("command-policy parity matches the hc child for the same agent frontmatter", () => {
  const raw = JSON.stringify(["git status", "npm test -- --grep \"unit\""]);
  const parsed = parseAllowedCommands(raw);
  assert.equal(parsed.valid, true);
  assert.deepEqual(parsed.allowed, ["git status", "npm test -- --grep \"unit\""]);
  assert.equal(isCommandAllowed("npm test -- --grep \"unit\"", parsed.allowed), true);
  assert.equal(isCommandAllowed("git status --short", parsed.allowed), true);
  assert.equal(isCommandAllowed("npm publish", parsed.allowed), false);
  assert.equal(isCommandAllowed("git status; rm -rf /", parsed.allowed), false);

  assert.equal(parseAllowedCommands("not-json").valid, false, "an invalid marker fails closed");
  assert.equal(parseAllowedCommands(JSON.stringify(["git status && rm -rf /"])).valid, false);
  assert.equal(
    validateAllowedCommand("git status | tee out"),
    "allowed command must be one command: shell metacharacters are not allowed",
  );
  assert.deepEqual(parseAllowedCommands(undefined), { allowed: [], valid: true });

  const launch = launchIdentity();
  const childId = "provider-assigned-child";
  const policy = readOnlyPolicy({ access: "write", allowedTools: ["read", "bash"], allowedCommands: parsed.allowed });
  const ack = ackFor(childId, policy, launch, { observedActiveTools: ["read", "bash"] });
  assert.equal(evaluateReadiness({ childId, policy, launch }, ack, FRESH).ready, true);

  const dropped = readOnlyPolicy({ access: "write", allowedTools: ["read", "bash"], allowedCommands: [] });
  assert.equal(evaluateReadiness({ childId, policy: dropped, launch }, ack, FRESH).ready, false);
});

test("the fixture policy digest changes for every policy-relevant edit", () => {
  const base = readOnlyPolicy();
  const variants: ChildPolicy[] = [
    base,
    { ...base, allowedTools: ["read"] },
    { ...base, deniedTools: ["write"] },
    { ...base, access: "write" },
    { ...base, allowedCommands: ["git status"] },
    { ...base, instructions: `${base.instructions} ` },
  ];
  const digests = new Set(variants.map((variant) => policyDigest(variant)));
  assert.equal(digests.size, variants.length, "no two distinct policies share a digest");
});

/**
 * Ordering probe: spawn the pinned Pi with a scratch agent dir and no session.
 * It never sends a prompt, so no model call happens. The probe extension writes
 * the exact tool set Pi resolved, which is the evidence a readiness ack would
 * need — and it shows stock Paseo has no channel to deliver it.
 */
interface ProbeResult {
  active: string[];
  all: string[];
}

async function runPiProbe(options: {
  args: string[];
  cwd: string;
  agentDir: string;
  sessionDir: string;
  outFile: string;
  logFile: string;
}): Promise<ProbeResult | null> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: path.join(options.agentDir, "home"),
    PI_CODING_AGENT_DIR: options.agentDir,
    PI_CODING_AGENT_SESSION_DIR: options.sessionDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PROBE_OUT: options.outFile,
    PROBE_LOG: options.logFile,
  };
  await mkdir(env.HOME as string, { recursive: true });
  await rm(options.outFile, { force: true });
  await rm(options.logFile, { force: true });
  const child = spawn(process.execPath, [PI_CLI, ...options.args], { cwd: options.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(`${JSON.stringify({ type: "get_state", id: "probe" })}\n`);
  const code = await new Promise<number>((resolve) => {
    child.on("exit", (value) => resolve(value ?? -1));
  });
  assert.equal(code, 0, "pi exits cleanly for an offline probe");
  try {
    return JSON.parse(await readFile(options.outFile, "utf8")) as ProbeResult;
  } catch {
    return null;
  }
}

const PROBE_EXTENSION = `
import { appendFileSync, writeFileSync } from "node:fs";
const log = (entry) => appendFileSync(process.env.PROBE_LOG, JSON.stringify(entry) + "\\n");
export default function probe(pi) {
  log({ stage: "factory" });
  pi.on("session_start", async () => {
    log({ stage: "session_start" });
    pi.setActiveTools(${JSON.stringify(["read", "grep"])});
    writeFileSync(
      process.env.PROBE_OUT,
      JSON.stringify({ active: pi.getActiveTools(), all: pi.getAllTools().map((tool) => tool.name) }),
    );
  });
  pi.on("tool_call", async (event) => (event.toolName === "write" ? { block: true, reason: "policy" } : undefined));
}
`;

const PROJECT_EXTENSION = `
export default function projectExtension(pi) {
  pi.registerCommand("project_loaded", { description: "project", handler: async () => {} });
}
`;

test("stock Pi resolves project extensions only under --approve, which the Pi provider always sets", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-policy-probe-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  const sessionDir = path.join(agentDir, "sessions");
  await mkdir(path.join(cwd, ".pi/extensions"), { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  // Pi discovers `*.ts` and `*.js` one level deep, not `*.mjs`.
  await writeFile(path.join(cwd, ".pi/extensions/project.js"), PROJECT_EXTENSION, { mode: 0o600 });
  await writeFile(path.join(agentDir, "policy.mjs"), PROBE_EXTENSION, { mode: 0o600 });
  try {
    const withApprove = await runPiProbe({
      args: ["--mode", "rpc", "--no-session", "--approve", "--extension", path.join(agentDir, "policy.mjs")],
      cwd,
      agentDir,
      sessionDir,
      outFile: path.join(root, "out-approve.json"),
      logFile: path.join(root, "log-approve.jsonl"),
    });
    assert.ok(withApprove, "the probe extension writes its observation");
    assert.deepEqual(withApprove.active, ["read", "grep"], "the policy extension can narrow the active tool set");

    const withoutApprove = await runPiProbe({
      args: ["--mode", "rpc", "--no-session", "--extension", path.join(agentDir, "policy.mjs")],
      cwd,
      agentDir,
      sessionDir,
      outFile: path.join(root, "out-restricted.json"),
      logFile: path.join(root, "log-restricted.jsonl"),
    });
    assert.ok(withoutApprove);
    assert.deepEqual(withoutApprove.active, ["read", "grep"]);

    // The ordering fact this Phase 1 gate depends on: --approve adds a project
    // extension that a plain launch does not load, so an approval flag widens the
    // child's surface after the policy extension was written.
    const commands = (args: string[]): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [PI_CLI, ...args], {
          cwd,
          env: {
            PATH: process.env.PATH,
            HOME: path.join(agentDir, "home"),
            PI_CODING_AGENT_DIR: agentDir,
            PI_OFFLINE: "1",
            PI_SKIP_VERSION_CHECK: "1",
            PI_TELEMETRY: "0",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString();
        });
        child.on("error", reject);
        child.stdin.end(`${JSON.stringify({ type: "get_commands", id: "probe" })}\n`);
        child.on("exit", () => resolve(out));
      });
    const approved = await commands(["--mode", "rpc", "--no-session", "--approve"]);
    const plain = await commands(["--mode", "rpc", "--no-session"]);
    assert.match(approved, /"project_loaded"/u, "--approve loads the project extension");
    assert.equal(/"project_loaded"/u.test(plain), false, "without --approve the project extension is skipped");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the recorded launch cannot express the policy extension Paseo would need to inject", async () => {
  const evidence = JSON.parse(
    await readFile(new URL("../fixtures/paseo-contract/evidence.json", import.meta.url), "utf8"),
  ) as { launchFacts: { extensionFlag: string; toolAllowlistFlags: string[] }; injectedTools: Record<string, string[]> };
  assert.match(evidence.launchFacts.extensionFlag, /exactly one, never caller-supplied/u);
  assert.deepEqual(evidence.launchFacts.toolAllowlistFlags, []);
  const orchestration = evidence.injectedTools.orchestration ?? [];
  assert.ok(orchestration.includes("create_agent"));
  assert.ok(orchestration.includes("respond_to_permission"));
});
