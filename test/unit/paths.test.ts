import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  LEGACY_RUNS_DIR_NAME,
  RUNS_DIR_NAME,
  legacyRunsRootFor,
  runsRootFor,
} from "../../src/child/paths.ts";

test("the canonical run root lives under interactive-subagents/runs", () => {
  const agentDir = "/home/me/.pi/agent";
  assert.equal(runsRootFor({ agentDir, env: {} }), path.join(agentDir, RUNS_DIR_NAME, "runs"));
  assert.ok(runsRootFor({ agentDir, env: {} }).endsWith("interactive-subagents/runs"));
});

test("the canonical runs-root env override wins over the legacy one", () => {
  assert.equal(
    runsRootFor({ env: { PI_INTERACTIVE_SUBAGENTS_RUNS_ROOT: "/tmp/new-runs" } }),
    "/tmp/new-runs",
  );
  assert.equal(runsRootFor({ env: { PI_HC_SUBAGENTS_RUNS_ROOT: "/tmp/old-runs" } }), "/tmp/old-runs");
  assert.equal(
    runsRootFor({
      env: { PI_INTERACTIVE_SUBAGENTS_RUNS_ROOT: "/tmp/new-runs", PI_HC_SUBAGENTS_RUNS_ROOT: "/tmp/old-runs" },
    }),
    "/tmp/new-runs",
  );
});

test("the legacy run root is resolved for resume only and differs from the canonical one", () => {
  const agentDir = "/home/me/.pi/agent";
  assert.equal(legacyRunsRootFor({ agentDir, env: {} }), path.join(agentDir, LEGACY_RUNS_DIR_NAME, "runs"));
  assert.notEqual(legacyRunsRootFor({ agentDir, env: {} }), runsRootFor({ agentDir, env: {} }));
});
