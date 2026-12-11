import assert from "node:assert/strict";
import test from "node:test";

import { registerControlTool } from "../../src/tools/control-tool.ts";
import { registerPlanTool } from "../../src/tools/plan-tool.ts";
import { registerSpawnTool } from "../../src/tools/spawn-tool.ts";

interface VerbositySchema {
  type?: string;
  enum?: string[];
  description?: string;
}

interface ToolDefinition {
  name: string;
  promptGuidelines?: string[];
  parameters: {
    properties: Record<string, VerbositySchema>;
    required?: string[];
  };
}

/** Register the tools against a stub pi and keep their definitions. */
function toolDefinitions(): Map<string, ToolDefinition> {
  const definitions = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(definition: ToolDefinition) {
      definitions.set(definition.name, definition);
    },
  } as never;
  registerSpawnTool(pi, () => null);
  registerControlTool(pi, () => null);
  registerPlanTool(pi, () => null);
  return definitions;
}

const definitions = toolDefinitions();

test("interactive_subagent exposes verbosity as an optional summary|full enum", () => {
  const definition = definitions.get("interactive_subagent");
  assert.ok(definition, "interactive_subagent is registered");
  const verbosity = definition.parameters.properties.verbosity;
  assert.ok(verbosity, "verbosity is part of the schema");
  assert.equal(verbosity.type, "string");
  assert.deepEqual(verbosity.enum, ["summary", "full"]);
  assert.equal(definition.parameters.required?.includes("verbosity") ?? false, false);
  assert.match(verbosity.description ?? "", /summary \(default, ~8 KiB, handoff section only\)/);
  assert.match(verbosity.description ?? "", /full \(up to 50 KiB\)/);
});

test("interactive_subagent_control exposes the same verbosity enum and documents the ignored actions", () => {
  const definition = definitions.get("interactive_subagent_control");
  assert.ok(definition, "interactive_subagent_control is registered");
  const verbosity = definition.parameters.properties.verbosity;
  assert.ok(verbosity, "verbosity is part of the schema");
  assert.equal(verbosity.type, "string");
  assert.deepEqual(verbosity.enum, ["summary", "full"]);
  assert.equal(definition.parameters.required?.includes("verbosity") ?? false, false);
  const description = verbosity.description ?? "";
  assert.match(description, /Result detail for wait and result/);
  assert.match(description, /Ignored by list, output, attach, interrupt, kill, and send/);
});

test("planing exposes only items with a title and a three-value status", () => {
  const definition = definitions.get("planing");
  assert.ok(definition, "planing is registered");
  assert.deepEqual(Object.keys(definition.parameters.properties), ["items"]);
  assert.deepEqual(definition.parameters.required, ["items"]);
  const items = definition.parameters.properties.items as unknown as {
    type?: string;
    maxItems?: number;
    items?: { properties: Record<string, VerbositySchema>; required?: string[] };
  };
  assert.equal(items.type, "array");
  assert.equal(items.maxItems, 50);
  const item = items.items;
  assert.ok(item, "the item schema exists");
  assert.deepEqual(Object.keys(item.properties).sort(), ["status", "title"]);
  assert.deepEqual(item.required?.slice().sort(), ["status", "title"]);
  assert.deepEqual(item.properties.status?.enum, ["todo", "working", "done"]);
});

test("the extension registers exactly the documented tools", () => {
  assert.deepEqual([...definitions.keys()].sort(), ["interactive_subagent", "interactive_subagent_control", "planing"]);
});

test("subagent tool guidelines point to the registered names, not the legacy names", () => {
  const spawn = definitions.get("interactive_subagent")?.promptGuidelines?.join("\n") ?? "";
  const control = definitions.get("interactive_subagent_control")?.promptGuidelines?.join("\n") ?? "";
  assert.match(spawn, /\binteractive_subagent\b/);
  assert.match(spawn, /\binteractive_subagent_control\b/);
  assert.match(control, /\binteractive_subagent_control\b/);
  assert.doesNotMatch(spawn, /sleeping or polling/);
  assert.match(control, /wait or result instead of sleeping or polling/);
  assert.doesNotMatch(`${spawn}\n${control}`, /\bhc_subagent(?:_control)?\b/);
});
