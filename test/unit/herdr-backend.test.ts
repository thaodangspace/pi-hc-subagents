import assert from "node:assert/strict";
import test from "node:test";

import { HerdrCoreBackend } from "../../src/backend/herdr-core.ts";
import { CoreClient } from "../../src/core/core-client.ts";
import { FakeHcServer } from "../fixtures/fake-hc-server.ts";

const child = {
  argv: ["pi", "@task.md"],
  cwd: "/repo",
  env: { PI_INTERACTIVE_SUBAGENT: "1" },
  name: "hc-reviewer-a1b2",
  labels: { "interactive-subagents-parent": "session-1" },
};

test("herdr launch translates the anchor and argv into the existing hc wire contract", async () => {
  const server = new FakeHcServer(() => ({ result: { address: "t12", state: "live" } }));
  await server.start();
  try {
    const backend = new HerdrCoreBackend(new CoreClient({ socketPath: server.socketPath, caller: "t-other" }));
    assert.equal((await backend.launch({ ...child, parent: "t3" })).address, "t12");
    await backend.launch({ ...child, parent: null });
    await assert.rejects(backend.launch({ ...child, parent: null }, AbortSignal.abort()), { code: "aborted" });

    assert.deepEqual(server.requests.map((request) => request.method), ["terminal.run", "terminal.run"]);
    const flags = { no_notify: true, rm: false, wait: false };
    assert.deepEqual(server.requests[0]?.params, { ...child, ...flags, caller: "t3", parent: "t3", no_parent: false });
    assert.deepEqual(server.requests[1]?.params, { ...child, ...flags, caller: null, no_parent: true });
  } finally {
    await server.stop();
  }
});

test("Herdr app adoption labels are opt-in and default to one tab per run", () => {
  const backend = new HerdrCoreBackend(new CoreClient({ socketPath: null }));
  assert.deepEqual(backend.launchLabels({}, "run-a"), {});
  assert.deepEqual(backend.launchLabels({ PI_INTERACTIVE_SUBAGENTS_HERDR: "1" }, "run-a"), {
    "herdr.space": "interactive-subagents",
    "herdr.tab": "run-a",
  });
  assert.deepEqual(backend.launchLabels({ PI_INTERACTIVE_SUBAGENTS_HERDR_SPACE: "agents", PI_INTERACTIVE_SUBAGENTS_HERDR_TAB: "nightly" }, "run-a"), {
    "herdr.space": "agents",
    "herdr.tab": "nightly",
  });
  assert.deepEqual(backend.launchLabels({ PI_INTERACTIVE_SUBAGENTS_HERDR: "0", PI_INTERACTIVE_SUBAGENTS_HERDR_SPACE: "agents" }, "run-a"), {});
});
