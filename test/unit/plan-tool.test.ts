import assert from "node:assert/strict";
import test from "node:test";

import { registerPlanTool, type PlanToolHost } from "../../src/tools/plan-tool.ts";
import type { Plan } from "../../src/runtime/plan-store.ts";

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  details?: { items?: Plan["items"]; counts: unknown; error?: string };
  isError?: boolean;
}

interface ToolDefinition {
  name: string;
  exposure?: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  execute: (id: string, params: unknown) => Promise<ToolResult>;
}

function setup(host: PlanToolHost | null = null, options: { exposure?: "direct" | "model-only" } = {}) {
  let definition: ToolDefinition | undefined;
  const pi = {
    registerTool(candidate: ToolDefinition) {
      definition = candidate;
    },
  };
  registerPlanTool(pi as never, () => host, options);
  assert.ok(definition, "hc_plan is registered");
  return definition;
}

function fakeHost(): PlanToolHost & { calls: Plan[] } {
  const calls: Plan[] = [];
  return {
    calls,
    getPlan: () => calls.at(-1) ?? null,
    setPlan: (plan: Plan) => {
      calls.push(plan);
    },
  };
}

function text(result: ToolResult): string {
  return result.content.map((part) => part.text).join("\n");
}

test("hc_plan records the plan and answers with a bounded one-liner", async () => {
  const host = fakeHost();
  const definition = setup(host);
  const result = await definition.execute("t1", {
    items: [
      { title: "Read plan", status: "done" },
      { title: "Add widget", status: "working" },
      { title: "Tests", status: "todo" },
    ],
  });

  assert.equal(result.isError ?? false, false);
  assert.equal(host.calls.length, 1);
  assert.deepEqual(host.calls[0]?.items, [
    { title: "Read plan", status: "done" },
    { title: "Add widget", status: "working" },
    { title: "Tests", status: "todo" },
  ]);
  assert.equal(text(result), "plan 1/3 · ▸ 2 Add widget");
  assert.deepEqual(result.details?.counts, { total: 3, done: 1, working: 1, todo: 1 });
  assert.equal(result.details?.items?.length, 3);
});

test("hc_plan never echoes the list back to the model", async () => {
  const definition = setup(fakeHost());
  const result = await definition.execute("t1", {
    items: Array.from({ length: 20 }, (_, index) => ({ title: `phase ${index + 1} with a fairly long title`, status: "todo" })),
  });
  assert.ok(text(result).length <= 120, text(result));
  assert.equal(text(result).includes("phase 20"), false);
});

test("hc_plan rejects a second working item without touching the plan", async () => {
  const host = fakeHost();
  const definition = setup(host);
  const result = await definition.execute("t1", {
    items: [
      { title: "a", status: "working" },
      { title: "b", status: "working" },
    ],
  });
  assert.equal(result.isError, true);
  assert.equal(host.calls.length, 0);
  assert.match(text(result), /^\[hc_plan failed\]\n2 items are "working"; exactly one is allowed$/);
  // No items in details: a failed call must not rewrite restored state.
  assert.equal(result.details?.items, undefined);
  assert.deepEqual(result.details?.counts, { total: 0, done: 0, working: 0, todo: 0 });
});

test("hc_plan fails closed when the session is not ready", async () => {
  const definition = setup(null);
  const result = await definition.execute("t1", { items: [] });
  assert.equal(result.isError, true);
  assert.match(text(result), /not ready/);
});

test("hc_plan reports schema violations verbatim and bounded", async () => {
  const host = fakeHost();
  const definition = setup(host);
  const invalid = [
    { params: { items: "nope" }, message: "items must be an array" },
    { params: { items: [{ title: "x", status: "blocked" }] }, message: 'item 1: status must be one of todo, working, done' },
    { params: {}, message: "items must be an array" },
  ];
  for (const { params, message } of invalid) {
    const result = await definition.execute("t1", params);
    assert.equal(result.isError, true);
    assert.match(text(result), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.equal(host.calls.length, 0);
});

test("hc_plan clears the plan with an empty array", async () => {
  const host = fakeHost();
  const definition = setup(host);
  const result = await definition.execute("t1", { items: [] });
  assert.equal(result.isError ?? false, false);
  assert.equal(text(result), "plan cleared");
  assert.deepEqual(host.calls, [{ items: [] }]);
});

test("hc_plan forwards model-only exposure and documents itself", () => {
  const definition = setup(fakeHost(), { exposure: "model-only" });
  assert.equal(definition.exposure, "model-only");
  assert.match(definition.promptSnippet ?? "", /TUI/);
  assert.ok((definition.promptGuidelines ?? []).some((line) => line.includes("replace, not patch")));
  assert.equal(setup(fakeHost()).exposure, undefined);
});

test("hc_plan executes nothing: no argv, cwd, or env parameters", () => {
  const definition = setup(fakeHost());
  const parameters = (definition as unknown as { parameters: { properties: Record<string, unknown> } }).parameters;
  assert.deepEqual(Object.keys(parameters.properties), ["items"]);
});
