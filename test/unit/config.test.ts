import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { formatConfigDiagnostics, loadConfig } from "../../src/config/config.ts";
import {
  DEFAULT_CONFIG,
  applyConfigLayer,
  cloneDefaultConfig,
  envOverrides,
  validateConfig,
} from "../../src/config/schema.ts";

async function scratch(): Promise<string> {
  return mkdtemp(path.join("/tmp", "hc-cfg-"));
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value), "utf8");
}

test("defaults match the approved configuration", () => {
  assert.equal(DEFAULT_CONFIG.maxConcurrency, 4);
  assert.equal(DEFAULT_CONFIG.defaultMode, "sync");
  assert.equal(DEFAULT_CONFIG.startupTimeoutMs, 60_000);
  assert.equal(DEFAULT_CONFIG.waitTimeoutMs, 600_000);
  assert.equal(DEFAULT_CONFIG.pollIntervalMs, 750);
  assert.equal(DEFAULT_CONFIG.killOnAbort, true);
  assert.equal(DEFAULT_CONFIG.killOnTimeout, false);
  assert.equal(DEFAULT_CONFIG.agentScope, "user");
  assert.equal(DEFAULT_CONFIG.parallelWrites, false);
  assert.equal(DEFAULT_CONFIG.cleanup, "keep");
  assert.equal(DEFAULT_CONFIG.sweepFinishedTerminals, true);
  assert.equal(DEFAULT_CONFIG.retentionDays, 14);
  assert.equal(DEFAULT_CONFIG.wakeOnSettle, true);
  assert.deepEqual(DEFAULT_CONFIG.excludeTools, ["interactive_subagent", "interactive_subagent_control"]);
  assert.equal(DEFAULT_CONFIG.exposure, "direct");
  assert.deepEqual(DEFAULT_CONFIG.intertool, {
    exposeService: true,
    emitEvents: true,
    includeTaskPreview: false,
  });
  assert.deepEqual(DEFAULT_CONFIG.ui, { status: "detail", plan: "on" });
  assert.deepEqual(DEFAULT_CONFIG.herdrCore, { socketPath: null, parentTerminal: null });
});

test("precedence is env > project > global > defaults", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(agentDir, "interactive-subagents.json"), {
      maxConcurrency: 2,
      waitTimeoutMs: 120_000,
      defaultMode: "async",
      herdrCore: { socketPath: "/tmp/global.sock", parentTerminal: "t1" },
    });
    await writeJson(path.join(cwd, ".pi", "interactive-subagents.json"), {
      maxConcurrency: 3,
      cleanup: "remove",
      herdrCore: { parentTerminal: "t2" },
    });

    const loaded = await loadConfig({
      cwd,
      trusted: true,
      agentDir,
      env: { PI_INTERACTIVE_SUBAGENTS_MAX_CONCURRENCY: "5", PI_INTERACTIVE_SUBAGENTS_SOCKET: "/tmp/env.sock" },
    });
    assert.equal(loaded.config.maxConcurrency, 5);
    assert.equal(loaded.config.waitTimeoutMs, 120_000);
    assert.equal(loaded.config.defaultMode, "async");
    assert.equal(loaded.config.cleanup, "remove");
    assert.deepEqual(loaded.config.herdrCore, { socketPath: "/tmp/env.sock", parentTerminal: "t2" });
    assert.equal(loaded.warnings.length, 0);
    assert.equal(loaded.paths.projectIgnored, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a legacy config file is read only when the canonical file is absent", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(agentDir, "hc-subagents.json"), { maxConcurrency: 2, hc: { socketPath: "/tmp/old.sock" } });

    const legacy = await loadConfig({ cwd, trusted: true, agentDir, env: {} });
    assert.equal(legacy.config.maxConcurrency, 2);
    assert.deepEqual(legacy.config.herdrCore, { socketPath: "/tmp/old.sock", parentTerminal: null });
    assert.ok(legacy.paths.legacyGlobal?.endsWith("hc-subagents.json"));
    assert.match(formatConfigDiagnostics(legacy), /legacy config in use/);

    // A canonical file wins outright: two files for one scope would need an
    // ordering rule, so the legacy file is not merged.
    await writeJson(path.join(agentDir, "interactive-subagents.json"), { maxConcurrency: 7 });
    const canonical = await loadConfig({ cwd, trusted: true, agentDir, env: {} });
    assert.equal(canonical.config.maxConcurrency, 7);
    assert.equal(canonical.paths.legacyGlobal, null);
    assert.doesNotMatch(formatConfigDiagnostics(canonical), /legacy config in use/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a legacy project config still needs project trust", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(cwd, ".pi", "hc-subagents.json"), { maxConcurrency: 9 });

    const untrusted = await loadConfig({ cwd, trusted: false, agentDir, env: {} });
    assert.equal(untrusted.config.maxConcurrency, DEFAULT_CONFIG.maxConcurrency);
    assert.equal(untrusted.paths.projectIgnored, true);

    const trusted = await loadConfig({ cwd, trusted: true, agentDir, env: {} });
    assert.equal(trusted.config.maxConcurrency, 9);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an untrusted project config is ignored", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(agentDir, "interactive-subagents.json"), { maxConcurrency: 2 });
    await writeJson(path.join(cwd, ".pi", "interactive-subagents.json"), { maxConcurrency: 9, cleanup: "remove" });

    const loaded = await loadConfig({ cwd, trusted: false, agentDir, env: {} });
    assert.equal(loaded.config.maxConcurrency, 2);
    assert.equal(loaded.config.cleanup, "keep");
    assert.equal(loaded.paths.projectIgnored, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid known fields warn once and keep the lower-precedence value", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(agentDir, "interactive-subagents.json"), {
      maxConcurrency: 99,
      pollIntervalMs: "fast",
      agentScope: "everyone",
      excludeTools: ["a", 3, "a"],
      intertool: { exposeService: "yes", emitEvents: false },
      unknownField: true,
    });

    const loaded = await loadConfig({ cwd, trusted: true, agentDir, env: {} });
    assert.equal(loaded.config.maxConcurrency, DEFAULT_CONFIG.maxConcurrency);
    assert.equal(loaded.config.pollIntervalMs, DEFAULT_CONFIG.pollIntervalMs);
    assert.equal(loaded.config.agentScope, DEFAULT_CONFIG.agentScope);
    assert.deepEqual(loaded.config.excludeTools, ["a"]);
    assert.equal(loaded.config.intertool.exposeService, true);
    assert.equal(loaded.config.intertool.emitEvents, false);
    const fields = loaded.warnings.map((warning) => warning.field).sort();
    assert.deepEqual(fields, ["agentScope", "excludeTools", "intertool.exposeService", "maxConcurrency", "pollIntervalMs"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("malformed config files warn without crashing", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    await writeFile(path.join(agentDir, "interactive-subagents.json"), "{not json", "utf8");
    const loaded = await loadConfig({ cwd: root, trusted: true, agentDir, env: {} });
    assert.equal(loaded.config.maxConcurrency, DEFAULT_CONFIG.maxConcurrency);
    assert.equal(loaded.warnings[0]?.source, "global");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("environment overrides accept valid values and warn about invalid ones", () => {
  const valid = envOverrides({
    PI_INTERACTIVE_SUBAGENTS_MAX_CONCURRENCY: "8",
    PI_INTERACTIVE_SUBAGENTS_WAIT_TIMEOUT_MS: "900000",
    PI_INTERACTIVE_SUBAGENTS_AGENT_SCOPE: "both",
  });
  assert.deepEqual(valid.warnings, []);
  assert.equal(valid.value.maxConcurrency, 8);
  assert.equal(valid.value.waitTimeoutMs, 900_000);
  assert.equal(valid.value.agentScope, "both");

  const invalid = envOverrides({
    PI_INTERACTIVE_SUBAGENTS_MAX_CONCURRENCY: "0",
    PI_INTERACTIVE_SUBAGENTS_POLL_MS: "5",
    PI_INTERACTIVE_SUBAGENTS_AGENT_SCOPE: "all",
  });
  assert.equal(invalid.value.maxConcurrency, undefined);
  assert.equal(invalid.value.pollIntervalMs, undefined);
  assert.equal(invalid.value.agentScope, undefined);
  assert.equal(invalid.warnings.length, 3);
});

test("ui.status accepts the three modes and warns otherwise", () => {
  for (const status of ["off", "count", "detail"] as const) {
    const result = validateConfig({ ui: { status } }, "project");
    assert.deepEqual(result.value, { ui: { status } });
    assert.deepEqual(result.warnings, []);
  }

  const invalid = validateConfig({ ui: { status: "loud" } }, "global");
  assert.deepEqual(invalid.value, { ui: {} });
  assert.deepEqual(invalid.warnings.map((warning) => warning.field), ["ui.status"]);

  const notAnObject = validateConfig({ ui: "detail" }, "global");
  assert.deepEqual(notAnObject.value, {});
  assert.deepEqual(notAnObject.warnings.map((warning) => warning.field), ["ui"]);

  const merged = applyConfigLayer(cloneDefaultConfig(), { ui: { status: "count" } });
  assert.deepEqual(merged.ui, { status: "count", plan: "on" });
  const untouched = applyConfigLayer(cloneDefaultConfig(), {});
  assert.deepEqual(untouched.ui, { status: "detail", plan: "on" });
  assert.notEqual(untouched.ui, cloneDefaultConfig().ui);
});

test("ui.plan accepts on|off and warns otherwise", () => {
  for (const plan of ["on", "off"] as const) {
    const result = validateConfig({ ui: { plan } }, "project");
    assert.deepEqual(result.value, { ui: { plan } });
    assert.deepEqual(result.warnings, []);
  }

  const invalid = validateConfig({ ui: { plan: "full" } }, "global");
  assert.deepEqual(invalid.value, { ui: {} });
  assert.deepEqual(invalid.warnings.map((warning) => warning.field), ["ui.plan"]);

  // A bad plan does not discard a valid status in the same layer.
  const mixed = validateConfig({ ui: { status: "count", plan: true } }, "global");
  assert.deepEqual(mixed.value, { ui: { status: "count" } });
  assert.deepEqual(mixed.warnings.map((warning) => warning.field), ["ui.plan"]);

  const merged = applyConfigLayer(cloneDefaultConfig(), { ui: { plan: "off" } });
  assert.deepEqual(merged.ui, { status: "detail", plan: "off" });
});

test("validateConfig ignores unknown fields and deep-merges intertool", () => {
  const result = validateConfig({ intertool: { emitEvents: false }, nothing: 1 }, "global");
  assert.deepEqual(result.value, { intertool: { emitEvents: false } });
  assert.deepEqual(result.warnings, []);
});

test("herdrCore connection settings validate paths and terminal ids", () => {
  const valid = validateConfig(
    { herdrCore: { socketPath: " /tmp/core.sock ", parentTerminal: "t7" } },
    "global",
  );
  assert.deepEqual(valid.value.herdrCore, { socketPath: "/tmp/core.sock", parentTerminal: "t7" });
  assert.deepEqual(valid.warnings, []);

  const cleared = validateConfig({ herdrCore: { socketPath: null, parentTerminal: null } }, "global");
  assert.deepEqual(cleared.value.herdrCore, { socketPath: null, parentTerminal: null });

  const invalid = validateConfig(
    { herdrCore: { socketPath: "relative.sock", parentTerminal: "not a terminal" } },
    "global",
  );
  assert.deepEqual(invalid.value.herdrCore, {});
  assert.deepEqual(
    invalid.warnings.map((warning) => warning.field),
    ["herdrCore.socketPath", "herdrCore.parentTerminal"],
  );
});

test("the legacy hc connection key is read as a fallback and the new key wins per field", () => {
  const legacyOnly = validateConfig({ hc: { socketPath: "/tmp/old.sock", parentTerminal: "t1" } }, "global");
  assert.deepEqual(legacyOnly.value.herdrCore, { socketPath: "/tmp/old.sock", parentTerminal: "t1" });
  assert.deepEqual(legacyOnly.warnings, []);

  const both = validateConfig(
    {
      hc: { socketPath: "/tmp/old.sock", parentTerminal: "t1" },
      herdrCore: { socketPath: "/tmp/new.sock" },
    },
    "project",
  );
  assert.deepEqual(both.value.herdrCore, { socketPath: "/tmp/new.sock", parentTerminal: "t1" });
});

test("a canonical env value beats a legacy one", () => {
  const parsed = envOverrides({
    PI_INTERACTIVE_SUBAGENTS_MAX_CONCURRENCY: "3",
    PI_HC_SUBAGENTS_MAX_CONCURRENCY: "9",
    PI_HC_SUBAGENTS_SOCKET: "/tmp/old.sock",
    PI_HC_SUBAGENTS_WAKE_ON_SETTLE: "0",
  });
  assert.equal(parsed.value.maxConcurrency, 3);
  assert.equal(parsed.value.wakeOnSettle, false);
  assert.deepEqual(parsed.value.herdrCore, { socketPath: "/tmp/old.sock" });
});

test("hc connection env overrides are validated", () => {
  const valid = envOverrides({
    PI_INTERACTIVE_SUBAGENTS_SOCKET: "/tmp/core.sock",
    PI_INTERACTIVE_SUBAGENTS_PARENT_TERMINAL: "t9",
  });
  assert.deepEqual(valid.value.herdrCore, { socketPath: "/tmp/core.sock", parentTerminal: "t9" });
  assert.deepEqual(valid.warnings, []);

  const invalid = envOverrides({
    PI_INTERACTIVE_SUBAGENTS_SOCKET: "core.sock",
    PI_INTERACTIVE_SUBAGENTS_PARENT_TERMINAL: "two words",
  });
  assert.equal(invalid.value.herdrCore, undefined);
  assert.deepEqual(
    invalid.warnings.map((warning) => warning.field),
    ["PI_INTERACTIVE_SUBAGENTS_SOCKET", "PI_INTERACTIVE_SUBAGENTS_PARENT_TERMINAL"],
  );
});

test("wakeOnSettle rejects only non-booleans and defaults to true", () => {
  assert.deepEqual(validateConfig({ wakeOnSettle: false }, "global").value, { wakeOnSettle: false });
  assert.deepEqual(validateConfig({ wakeOnSettle: true }, "project").value, { wakeOnSettle: true });

  const invalid = validateConfig({ wakeOnSettle: "yes" }, "global");
  assert.deepEqual(invalid.value, {});
  assert.deepEqual(invalid.warnings.map((warning) => warning.field), ["wakeOnSettle"]);
});

test("wakeOnSettle env override accepts 1/true/0/false and warns otherwise", () => {
  for (const [raw, expected] of [
    ["1", true],
    ["true", true],
    ["0", false],
    ["false", false],
  ] as const) {
    const parsed = envOverrides({ PI_INTERACTIVE_SUBAGENTS_WAKE_ON_SETTLE: raw });
    assert.deepEqual(parsed.warnings, [], `no warning for ${raw}`);
    assert.equal(parsed.value.wakeOnSettle, expected);
  }

  const invalid = envOverrides({ PI_INTERACTIVE_SUBAGENTS_WAKE_ON_SETTLE: "maybe" });
  assert.equal(invalid.value.wakeOnSettle, undefined);
  assert.equal(invalid.warnings.length, 1);
  assert.equal(invalid.warnings[0]?.source, "env");
  assert.equal(invalid.warnings[0]?.field, "PI_INTERACTIVE_SUBAGENTS_WAKE_ON_SETTLE");

  // An empty value is not an override at all.
  assert.equal(envOverrides({ PI_INTERACTIVE_SUBAGENTS_WAKE_ON_SETTLE: "" }).value.wakeOnSettle, undefined);
});

test("sweepFinishedTerminals defaults to true and takes file and env overrides", () => {
  assert.equal(DEFAULT_CONFIG.sweepFinishedTerminals, true);
  assert.deepEqual(validateConfig({ sweepFinishedTerminals: false }, "global").value, {
    sweepFinishedTerminals: false,
  });

  const invalid = validateConfig({ sweepFinishedTerminals: "off" }, "project");
  assert.deepEqual(invalid.value, {});
  assert.deepEqual(invalid.warnings.map((warning) => warning.field), ["sweepFinishedTerminals"]);

  for (const [raw, expected] of [
    ["1", true],
    ["true", true],
    ["0", false],
    ["false", false],
  ] as const) {
    const parsed = envOverrides({ PI_INTERACTIVE_SUBAGENTS_SWEEP_FINISHED_TERMINALS: raw });
    assert.deepEqual(parsed.warnings, [], `no warning for ${raw}`);
    assert.equal(parsed.value.sweepFinishedTerminals, expected);
  }

  const invalidEnv = envOverrides({ PI_INTERACTIVE_SUBAGENTS_SWEEP_FINISHED_TERMINALS: "maybe" });
  assert.equal(invalidEnv.value.sweepFinishedTerminals, undefined);
  assert.equal(invalidEnv.warnings[0]?.field, "PI_INTERACTIVE_SUBAGENTS_SWEEP_FINISHED_TERMINALS");

  // Both boolean env overrides are independent.
  const both = envOverrides({
    PI_INTERACTIVE_SUBAGENTS_WAKE_ON_SETTLE: "0",
    PI_INTERACTIVE_SUBAGENTS_SWEEP_FINISHED_TERMINALS: "0",
  });
  assert.deepEqual(both.value, { wakeOnSettle: false, sweepFinishedTerminals: false });
});

test("wakeOnSettle loads from a project config layer", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(agentDir, "interactive-subagents.json"), { wakeOnSettle: true });
    await writeJson(path.join(cwd, ".pi", "interactive-subagents.json"), { wakeOnSettle: false });

    const loaded = await loadConfig({ cwd, trusted: true, agentDir, env: {} });
    assert.equal(loaded.config.wakeOnSettle, false);
    assert.deepEqual(loaded.warnings, []);

    const enabled = await loadConfig({
      cwd,
      trusted: true,
      agentDir,
      env: { PI_INTERACTIVE_SUBAGENTS_WAKE_ON_SETTLE: "1" },
    });
    assert.equal(enabled.config.wakeOnSettle, true);

    const badEnv = await loadConfig({
      cwd,
      trusted: true,
      agentDir,
      env: { PI_INTERACTIVE_SUBAGENTS_WAKE_ON_SETTLE: "on" },
    });
    assert.equal(badEnv.config.wakeOnSettle, false, "an invalid env value keeps the project value");
    assert.equal(badEnv.warnings[0]?.source, "env");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resultSummarizer defaults to off", () => {
  assert.equal(DEFAULT_CONFIG.resultSummarizer, "off");
  assert.equal(cloneDefaultConfig().resultSummarizer, "off");
  assert.deepEqual(validateConfig({}, "global").value, {});
});

test("resultSummarizer accepts off/model from a config file", async () => {
  for (const mode of ["off", "model"] as const) {
    const result = validateConfig({ resultSummarizer: mode }, "project");
    assert.deepEqual(result.value, { resultSummarizer: mode });
    assert.deepEqual(result.warnings, []);
  }

  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(agentDir, "interactive-subagents.json"), { resultSummarizer: "off" });
    await writeJson(path.join(cwd, ".pi", "interactive-subagents.json"), { resultSummarizer: "model" });

    const loaded = await loadConfig({ cwd, trusted: true, agentDir, env: {} });
    assert.equal(loaded.config.resultSummarizer, "model");
    assert.deepEqual(loaded.warnings, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PI_INTERACTIVE_SUBAGENTS_RESULT_SUMMARIZER overrides the config file", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(cwd, ".pi", "interactive-subagents.json"), { resultSummarizer: "off" });

    const loaded = await loadConfig({
      cwd,
      trusted: true,
      agentDir,
      env: { PI_INTERACTIVE_SUBAGENTS_RESULT_SUMMARIZER: "model" },
    });
    assert.equal(loaded.config.resultSummarizer, "model");
    assert.deepEqual(loaded.warnings, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an invalid resultSummarizer warns once and keeps the lower-precedence value", async () => {
  const invalid = validateConfig({ resultSummarizer: "yes" }, "global");
  assert.deepEqual(invalid.value, {});
  assert.deepEqual(invalid.warnings.map((warning) => warning.field), ["resultSummarizer"]);
  assert.match(invalid.warnings[0]?.message ?? "", /off, model/);

  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(cwd, ".pi", "interactive-subagents.json"), { resultSummarizer: "model" });

    const loaded = await loadConfig({
      cwd,
      trusted: true,
      agentDir,
      env: { PI_INTERACTIVE_SUBAGENTS_RESULT_SUMMARIZER: "yes" },
    });
    assert.equal(loaded.config.resultSummarizer, "model");
    assert.equal(loaded.warnings.length, 1);
    assert.equal(loaded.warnings[0]?.source, "env");
    assert.equal(loaded.warnings[0]?.field, "PI_INTERACTIVE_SUBAGENTS_RESULT_SUMMARIZER");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("config diagnostics include paths, warnings, and flags", async () => {
  const root = await scratch();
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "repo");
    await writeJson(path.join(agentDir, "interactive-subagents.json"), { maxConcurrency: 99 });
    const loaded = await loadConfig({ cwd, trusted: false, agentDir, env: {} });
    const text = formatConfigDiagnostics(loaded, { "agents.user": "/x" });
    assert.match(text, /global: .*interactive-subagents\.json/);
    assert.match(text, /project: .*\(absent\)/);
    assert.match(text, /agents\.user: \/x/);
    assert.match(text, /maxConcurrency/);
    assert.match(text, /warnings:/);
    assert.match(text, /global\.maxConcurrency/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
