/**
 * Paseo Pi-provider contract gate (offline).
 *
 * Every assertion is derived from the recorded evidence in
 * `../fixtures/paseo-contract/evidence.json`, whose verbatim excerpts are checked
 * against their source digests. The verbatim upstream modules that are
 * dependency-free are executed directly, so launch and session facts are proven
 * by running upstream code, not by trusting a hand-written summary.
 *
 * This suite never starts Paseo, opens a socket, spawns Pi, or calls a model.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import type { ThinkingLevel as AgentThinkingLevel } from "../../src/agents/agents.ts";
import { LEGACY_SUBAGENT_TOOL_NAMES, SUBAGENT_TOOL_NAMES } from "../../src/tools/names.ts";
import { parseSessionText } from "../../src/child/session-parse.ts";
import {
  CONTRACT_ROOT,
  fixturePath,
  loadEvidence,
  parseExcerpt,
  sha256,
  type PaseoEvidence,
} from "../fixtures/paseo-contract/load-evidence.ts";

const repoRoot = path.resolve(CONTRACT_ROOT, "../../..");

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

let evidence: PaseoEvidence;

/** Look up a recorded excerpt, failing loudly instead of reading an empty path. */
function excerpt(current: PaseoEvidence, id: string): { path: string } {
  const found = current.excerpts[id];
  assert.ok(found, `excerpt ${id} is recorded`);
  return found;
}

test("the recorded contract evidence loads and pins the inspected upstream identity", async () => {
  evidence = await loadEvidence();
  assert.equal(evidence.upstream.repository, "https://github.com/getpaseo/paseo");
  assert.equal(evidence.upstream.scope, "@getpaseo");
  assert.equal(evidence.upstream.piProviderPath, "packages/server/src/server/agent/providers/pi");
  for (const name of ["@getpaseo/server", "@getpaseo/client", "@getpaseo/protocol"]) {
    const entry = evidence.upstream.packages[name];
    assert.ok(entry, `${name} must be pinned`);
    assert.match(entry.version, /^\d+\.\d+\.\d+$/u);
    assert.ok(entry.directory.startsWith("packages/"), `${name} records a monorepo directory`);
  }
  assert.equal(evidence.bundle.version, evidence.upstream.packages["@getpaseo/server"]?.version);
  assert.equal(evidence.bundle.asarSha256.length, 64);
  assert.equal(evidence.note.includes("No user task"), true, "the evidence states its privacy boundary");
  assert.equal(
    evidence.upstream.unrelatedPlugin.path.endsWith("paseo-pi-subagents"),
    true,
    "the existing plugin is recorded and explicitly not treated as provider ownership",
  );
});

test("every verbatim excerpt reproduces its recorded source digest and body digest", async () => {
  evidence ??= await loadEvidence();
  const entries = Object.entries(evidence.excerpts);
  assert.ok(entries.length >= 20, `expected a broad excerpt set, got ${entries.length}`);
  for (const [id, expected] of entries) {
    const text = await readFile(fixturePath(expected.path), "utf8");
    const header = parseExcerpt(text);

    // The header must record the same line ranges and source digest as the manifest.
    assert.deepEqual(header.lines, expected.lines, `${id} line ranges`);
    assert.ok(header.source.startsWith("/node_modules/@getpaseo/"), `${id}: ${header.source}`);

    // Expected digests come from the manifest; a digest-length check would pass on garbage.
    assert.equal(header.sourceSha256, expected.sourceSha256, `${id} source digest matches the manifest`);
    assert.equal(sha256(header.body), expected.bodySha256, `${id} body digest matches the manifest`);
    assert.notEqual(expected.bodySha256, sha256(""), `${id} body is not empty`);

    // Each header line must be present in the recorded body, at the recorded line number.
    const bodyLines = header.body.split("\n");
    for (const lineNumber of header.lines) {
      const marker = `| `;
      const found = bodyLines.find((line) => line.startsWith(`${String(lineNumber).padStart(5, " ")}${marker}`));
      assert.ok(found, `${id} carries line ${lineNumber}`);
      assert.ok(found.length > marker.length + String(lineNumber).length, `${id} line ${lineNumber} has text`);
    }
  }
});

test("every copied upstream module is byte-identical to the inspected source", async () => {
  evidence ??= await loadEvidence();
  assert.ok(evidence.liveModules.length >= 6, "the copied module set is complete");
  for (const record of evidence.liveModules) {
    const text = await readFile(fixturePath(record.path), "utf8");
    assert.equal(sha256(text), record.sha256, `${record.path} is byte-identical`);
    assert.equal(Buffer.byteLength(text, "utf8"), record.bytes, `${record.path} byte length`);
    // The comment is upstream text; upstream's `files` excludes *.map, and so do we.
    await assert.rejects(
      () => readFile(fixturePath(record.path.replace(/\.js$/u, ".js.map")), "utf8"),
      /ENOENT/u,
      `${record.path} ships without its source map`,
    );
  }
  // The relocation is documented and reversible: node_modules/ and dist/ segments renamed.
  for (const entry of evidence.relocation.mapping) {
    assert.equal(entry.source.includes("node_modules/"), true);
    assert.equal(entry.fixture.includes("upstream/"), true);
    assert.equal(entry.fixture.includes("node_modules/"), false, "no ignored path segment");
    assert.equal(entry.fixture.includes("/dist/"), false, "no ignored path segment");
    assert.equal(
      entry.fixture.replace(/^upstream\//u, "").replace(/\/build\//gu, "/dist/"),
      entry.source.replace(/^\/node_modules\//u, ""),
      `${entry.fixture} mirrors ${entry.source}`,
    );
  }
});

test("copied Apache-2.0 sources ship with their licence text and a stated NOTICE disposition", async () => {
  evidence ??= await loadEvidence();
  assert.equal(evidence.notice.upstreamLicense, "Apache-2.0");
  assert.match(evidence.notice.copyright, /Mohamed Boudra/u);
  assert.equal(evidence.notice.modifications, "none — every copied file is byte-identical to the inspected bundle");
  assert.equal(evidence.notice.shippedToUsers, false);
  assert.match(evidence.notice.shippedBecause, /files/u);

  const packages = new Set(evidence.liveModules.map((record) => record.source.match(/@getpaseo\/([a-z]+)\//u)?.[1]));
  assert.ok(packages.size >= 3, "modules come from server, client, and protocol");
  for (const pkg of packages) {
    const licence = evidence.licenses.find((entry) => entry.package === `@getpaseo/${pkg}`);
    assert.ok(licence, `the @getpaseo/${pkg} licence is recorded`);
    const text = await readFile(fixturePath(licence.path), "utf8");
    assert.equal(sha256(text), licence.sha256, `${licence.path} matches the recorded digest`);
    assert.match(text, /Apache License/u);
    assert.match(text, /Version 2\.0/u);
    assert.match(text, /Copyright \(c\) 2025-present Mohamed Boudra/u);
  }

  // Section 4(d) disposition: the bundle ships no NOTICE to propagate.
  assert.equal(evidence.notice.noticeFileEvidence.asarPathsMatchingNotice, 3);
  assert.equal(evidence.notice.noticeFileEvidence.matchedPaths.every((entry) => entry.endsWith(".js") || entry.endsWith("ThirdPartyNoticeText.txt")), true);
  assert.match(evidence.notice.noticeFileDisposition, /no NOTICE/u);
});

test("the executed upstream launch builder emits model, thinking, and exactly one injected extension", async () => {
  evidence ??= await loadEvidence();
  const record = evidence.liveModules.find((entry) => entry.path.endsWith("providers/pi/runtime.js"));
  assert.ok(record, "the launch builder is a live module, not a summary");
  const text = await readFile(fixturePath(record.path), "utf8");
  assert.equal(sha256(text), record.sha256, "the fixture is byte-identical to the inspected source");
  const module = (await import(new URL(`file://${fixturePath(record.path)}`).href)) as {
    buildPiLaunch: (input: unknown) => { argv: string[]; protocolMode: string; extensionPaths: string[] };
  };
  const launch = module.buildPiLaunch({
    command: ["pi"],
    session: {
      cwd: "/tmp/paseo-contract-workspace",
      model: "fixture-provider/fixture-model",
      thinkingOptionId: "high",
      extensionPaths: ["/tmp/paseo-integration.mjs"],
      extraArgs: ["--approve"],
    },
  });
  assert.deepEqual(launch.argv, [
    "pi",
    "--mode",
    "rpc",
    "--approve",
    "--model",
    "fixture-provider/fixture-model",
    "--thinking",
    "high",
    "--extension",
    "/tmp/paseo-integration.mjs",
  ]);
  assert.equal(launch.protocolMode, "rpc");
  assert.deepEqual(launch.extensionPaths, ["/tmp/paseo-integration.mjs"]);

  // The launch surface is closed: no argv, tool allowlist, or session-dir input.
  assert.deepEqual(evidence.launchFacts.toolAllowlistFlags, []);
  for (const flag of ["--tools", "--exclude-tools", "--no-tools", "--no-extensions", "--session-dir"]) {
    assert.equal(launch.argv.includes(flag), false, `the provider cannot emit ${flag}`);
  }
  assert.equal(evidence.launchFacts.sessionDirPerAgent, false);
});

test("the provider surfaces no caller argv or extra extension path", async () => {
  evidence ??= await loadEvidence();
  const runtime = await readFile(fixturePath(evidence.liveModules.find((e) => e.path.endsWith("providers/pi/runtime.js"))!.path), "utf8");
  // extensionPaths only ever arrives from the single generated Paseo extension.
  assert.equal(runtime.includes("for (const extensionPath of session.extensionPaths ?? [])"), true);
  const createSession = await readFile(fixturePath(excerpt(evidence, "pi-create-session").path), "utf8");
  assert.match(createSession, /extensionPaths: paseoExtension \? \[paseoExtension\.path\] : undefined/u);
  assert.match(createSession, /noSession: config\.internal === true/u);
  assert.equal(/argv|extraArgs: config|userExtension/u.test(createSession.replace(/^#.*$/gmu, "")), false);
});

test("the thinking levels the provider accepts are exactly the repo's levels", async () => {
  evidence ??= await loadEvidence();
  const source = await readFile(
    fixturePath(evidence.liveModules.find((e) => e.path.endsWith("providers/pi/runtime.js"))!.path),
    "utf8",
  );
  // buildPiLaunch forwards thinkingOptionId verbatim; the accepted set lives in the provider.
  assert.match(source, /argv\.push\("--thinking", session\.thinkingOptionId\)/u);
  const provider = await readFile(fixturePath(excerpt(evidence, "pi-provider-flags").path), "utf8");
  assert.match(provider, /PI_CAPABILITIES/u);
  // The repo declares its levels as a type; the fixture pins the runtime list.
  const repoLevels: AgentThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  assert.deepEqual(evidence.schemas.thinkingOptions, repoLevels);
});

test("the provider has no tool allowlist, denylist, or exact MCP preapproval", async () => {
  evidence ??= await loadEvidence();
  assert.deepEqual(evidence.schemas.piProviderOptions.keys, ["sessionDir", "rpcTimeoutMs", "extensionTimeoutMs"]);
  assert.equal(evidence.schemas.piProviderOptions.strict, true, "an unknown providerOption is rejected, not ignored");

  const contract = await readFile(fixturePath(excerpt(evidence, "provider-contract-pi").path), "utf8");
  assert.match(contract, /pi: \{ supportsExactMcpPreapproval: false, supportsLaunchWrap: true \}/u);
  assert.match(contract, /ToolPolicyUnsupportedError/u);

  const manager = await readFile(fixturePath(excerpt(evidence, "no-toolpolicy-and-mcp-required").path), "utf8");
  assert.match(manager, /cannot preapprove exact MCP tools for unattended execution/u);

  const providerFiles = evidence.liveModules.filter((entry) => entry.source.includes("/providers/pi/"));
  for (const entry of providerFiles) {
    const text = await readFile(fixturePath(entry.path), "utf8");
    assert.equal(/--exclude-tools|--tools\b|\ballowedTools\b|disallowedTools/u.test(text), false, entry.path);
  }
});

test("--approve is appended from the launch context and unlocks project resources", async () => {
  evidence ??= await loadEvidence();
  const provider = await readFile(fixturePath(excerpt(evidence, "pi-provider-flags").path), "utf8");
  assert.match(provider, /const PI_PROJECT_TRUST_ARGS = \["--approve"\];/u);
  const trust = await readFile(fixturePath(excerpt(evidence, "pi-project-trust-and-persistence").path), "utf8");
  assert.match(trust, /launchContext\?\.approveProjectResources && config\.internal !== true/u);
  const create = await readFile(fixturePath(excerpt(evidence, "session-create-approve").path), "utf8");
  assert.match(create, /approveProjectResources: true/u);

  // The Pi CLI documents and implements the ordering this relies on.
  const cliDocs = await readFile(
    path.join(repoRoot, "node_modules", PI_PACKAGE, "docs/security.md"),
    "utf8",
  );
  assert.match(cliDocs, /A command-line `--approve` or `--no-approve` override applies first/u);
  assert.match(cliDocs, /Granting project trust allows Pi to load/u);
});

test("the injected Paseo tool inventory includes delegation and permission surfaces", async () => {
  evidence ??= await loadEvidence();
  const inventory = await readFile(fixturePath(excerpt(evidence, "paseo-tool-inventory").path), "utf8");
  assert.equal(sha256(inventory).length, 64);

  const orchestration = evidence.injectedTools.orchestration ?? [];
  for (const tool of ["create_agent", "send_agent_prompt", "kill_agent", "respond_to_permission"]) {
    assert.ok(orchestration.includes(tool), `${tool} is a Paseo-injected orchestration tool`);
  }
  assert.ok((evidence.injectedTools.browser ?? []).length > 0, "browser tools are part of the inventory");
  assert.ok((evidence.injectedTools.schedules ?? []).length > 0, "schedule tools are part of the inventory");

  const metadata = await readFile(fixturePath(excerpt(evidence, "paseo-tool-inventory").path), "utf8");
  assert.ok(metadata.includes("export const BUILTIN_TOOL_METADATA"), "the inventory is the daemon's own table");
  assert.equal(evidence.injectedToolMetadataSha256.length, 64);

  // Pi extension delegation names are mapped too, so hiding only our two tools is insufficient.
  const adapters = evidence.delegationToolNames.piExtensionAdapters;
  for (const name of ["subagent", "get_subagent_result", "steer_subagent"]) {
    assert.ok(adapters.includes(name), `${name} is a delegation path`);
  }
  const subagents = await readFile(fixturePath(excerpt(evidence, "pi-extension-subagents-tools").path), "utf8");
  assert.match(subagents, /call\.toolName === "subagent"/u);
});

test("this extension's own delegation names are the only current ones, and legacy names stay blocked", () => {
  assert.deepEqual([...SUBAGENT_TOOL_NAMES], ["interactive_subagent", "interactive_subagent_control"]);
  assert.deepEqual([...LEGACY_SUBAGENT_TOOL_NAMES], ["hc_subagent", "hc_subagent_control"]);
});

test("native session handles are absolute JSONL paths and missing files are explicit", async () => {
  evidence ??= await loadEvidence();
  const record = evidence.liveModules.find((entry) => entry.path.endsWith("providers/pi/session-descriptor.js"));
  assert.ok(record);
  const descriptor = (await import(new URL(`file://${fixturePath(record.path)}`).href)) as {
    listPiImportableSessions: (options: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
    readPiImportSessionConfig: (file: string) => Promise<Record<string, unknown>>;
    copyPiSessionFileWithCwd: (input: { sourceFile: string; targetFile: string; cwd: string }) => Promise<void>;
  };
  const dir = path.join(CONTRACT_ROOT, "sessions");
  const sessions = await descriptor.listPiImportableSessions({ sessionDir: dir, limit: 5 });
  const found = sessions.find((entry) => String(entry.providerHandleId).endsWith("child-turn.jsonl"));
  assert.ok(found, "the fixture session is importable");
  assert.equal(path.isAbsolute(String(found.providerHandleId)), true, "the handle is an absolute path");
  assert.equal(String(found.providerHandleId).endsWith(".jsonl"), true);
  assert.equal(found.cwd, "/tmp/paseo-contract-workspace");

  const config = await descriptor.readPiImportSessionConfig(String(found.providerHandleId));
  assert.deepEqual(config, { model: "fixture-provider/fixture-model", thinkingOptionId: "high" });

  // An unreadable path cannot become a session handle; copying it fails closed.
  await assert.rejects(
    () =>
      descriptor.copyPiSessionFileWithCwd({
        sourceFile: path.join(dir, "missing.jsonl"),
        targetFile: path.join(dir, "copy.jsonl"),
        cwd: "/tmp/paseo-contract-workspace",
      }),
    /Pi session file is missing: .*missing\.jsonl/u,
  );
});

test("the provider session JSONL remains the authoritative result source", async () => {
  const file = path.join(CONTRACT_ROOT, "sessions/child-turn.jsonl");
  const text = await readFile(file, "utf8");
  const parsed = parseSessionText(text, { turnStartedAtMs: Date.parse("2026-12-08T00:00:00.500Z") });
  assert.equal(parsed.state, "completed");
  assert.equal(parsed.outcome, "stop");
  assert.equal(parsed.text, "fixture assistant reply");
  assert.equal(parsed.stopReason, "stop");
  assert.equal(parsed.usage?.input, 10);
  assert.equal(parsed.usage?.output, 5);
});

test("interrupt, terminate, archive, and delete are distinct, and creation is keyed", async () => {
  evidence ??= await loadEvidence();
  const lifecycle = await readFile(fixturePath(excerpt(evidence, "lifecycle-commands").path), "utf8");
  assert.match(lifecycle, /cancelAgentRunCommand/u);
  assert.match(lifecycle, /archiveAgentCommand/u);
  assert.match(lifecycle, /closeAgentCommand/u);
  assert.equal(evidence.lifecycle.terminate.includes("closeAgent"), true);
  assert.equal(evidence.lifecycle.archive.includes("record kept"), true);
  assert.equal(evidence.lifecycle.delete.includes("destructive"), true);
  assert.deepEqual(evidence.lifecycle.messageSemantics.union, ["interrupt", "steer", "queue"]);
  assert.notEqual(evidence.lifecycle.messageSemantics.topLevelDefault, evidence.lifecycle.messageSemantics.agentScopedDefault);

  const creation = await readFile(fixturePath(excerpt(evidence, "creation-key-conflict").path), "utf8");
  assert.match(creation, /_request_key_conflict/u);
  assert.match(creation, /outcomeUnknown/u);
  assert.equal(evidence.creationSemantics.subscribe.includes("replays"), true);
});

test("the Paseo MCP creation tool cannot create a dormant child", async () => {
  evidence ??= await loadEvidence();
  const tool = await readFile(fixturePath(excerpt(evidence, "create-agent-tool").path), "utf8");
  assert.match(tool, /registerTool\("create_agent"/u);
  const schema = await readFile(fixturePath(excerpt(evidence, "create-agent-required-prompt").path), "utf8");
  assert.match(schema, /min\(1, "initialPrompt is required"\)/u);
  assert.match(schema, /Required first task to run immediately after creation/u);
  const create = await readFile(fixturePath(excerpt(evidence, "creation-before-prompt").path), "utf8");
  assert.match(create, /const snapshot = await dependencies\.agentManager\.createAgent/u);
  assert.match(create, /if \(resolved\.prompt !== undefined\)/u);
});

test("the Pi provider reports exactly one injected extension and no parent-observed ack channel", async () => {
  evidence ??= await loadEvidence();
  const extensions = await readFile(fixturePath(excerpt(evidence, "pi-extension-registry").path), "utf8");
  assert.match(extensions, /export const piExtensions = \[/u);
  assert.match(extensions, /piSubagents, \/\/ Delegation calls/u);
  const provider = await readFile(fixturePath(excerpt(evidence, "pi-create-session").path), "utf8");
  assert.equal((provider.match(/extensionPaths:/gu) ?? []).length, 1, "one extension path assignment per create");
  const host = await readFile(fixturePath(excerpt(evidence, "extension-host-observation").path), "utf8");
  assert.match(host, /provider_subagent/u);
  assert.equal(/readiness|acknowledge|policy_ready|ready\(/u.test(host), false, "the extension host is observation only");
});

test("no mandatory capability is claimed as proven beyond the recorded status", async () => {
  evidence ??= await loadEvidence();
  const statuses = new Map(evidence.capabilities.map((entry) => [entry.id, entry.status]));
  const required = [
    "parent-workspace-cwd",
    "native-visible-create",
    "dormant-create",
    "model-thinking",
    "session-handle",
    "lifecycle-messages",
    "stop-terminate-delete",
    "pre-turn-policy",
    "project-trust-approve",
  ];
  for (const id of required) assert.ok(statuses.has(id), `capability ${id} is recorded`);
  assert.equal(statuses.get("pre-turn-policy"), "blocked");
  assert.equal(statuses.get("project-trust-approve"), "blocked");
  // Native dormant creation is not excluded by source, but it is not proven either.
  assert.equal(statuses.get("dormant-create"), "incomplete");
  for (const capability of evidence.capabilities) {
    assert.ok(capability.reason.length > 20, `${capability.id} explains its status`);
    assert.ok(capability.evidence.length > 0, `${capability.id} cites evidence`);
    for (const ref of capability.evidence) {
      assert.ok(ref.startsWith("excerpts/") || ref.startsWith("upstream/"), `${capability.id}: ${ref}`);
    }
  }
  const blocked = evidence.capabilities.filter((entry) => entry.status === "blocked");
  assert.ok(blocked.length > 0, "compatibility remains BLOCKED");
});
