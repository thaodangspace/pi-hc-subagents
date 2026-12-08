import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_PLAN_ACK_CHARS,
  MAX_PLAN_ITEMS,
  MAX_PLAN_SCAN_ENTRIES,
  MAX_PLAN_TITLE_CHARS,
  formatPlanAll,
  formatPlanHeader,
  formatPlanLines,
  normalizePlan,
  planAck,
  planCounts,
  selectLastPlan,
  selectPlanWindow,
  type Plan,
  type PlanItem,
} from "../../src/runtime/plan-store.ts";

function plan(items: readonly Partial<PlanItem>[]): Plan {
  return {
    items: items.map((item) => ({ title: item.title ?? "task", status: item.status ?? "todo" })),
  };
}

function validPlan(raw: unknown): Plan {
  const normalized = normalizePlan(raw);
  assert.ok("plan" in normalized, `expected a valid plan, got ${JSON.stringify(normalized)}`);
  return normalized.plan;
}

function invalidPlan(raw: unknown): string {
  const normalized = normalizePlan(raw);
  assert.ok("error" in normalized, `expected an error, got ${JSON.stringify(normalized)}`);
  return normalized.error;
}

test("normalizePlan accepts a full list and preserves order and status", () => {
  const normalized = validPlan([
    { title: "Read plan", status: "done" },
    { title: "Implement", status: "working" },
    { title: "Test", status: "todo" },
  ]);
  assert.deepEqual(normalized.items, [
    { title: "Read plan", status: "done" },
    { title: "Implement", status: "working" },
    { title: "Test", status: "todo" },
  ]);
});

test("normalizePlan flattens titles to a single bounded line", () => {
  const normalized = validPlan([{ title: "  multi\nline\u0007\ttitle  ", status: "todo" }]);
  assert.equal(normalized.items[0]?.title, "multi line title");
});

test("normalizePlan rejects an empty or over-long title without echoing it", () => {
  assert.equal(invalidPlan([{ title: "   ", status: "todo" }]), "item 1: title must be a non-empty string");
  const long = "x".repeat(MAX_PLAN_TITLE_CHARS + 1);
  const error = invalidPlan([{ title: long, status: "todo" }]);
  assert.equal(error, `item 1: title must be at most ${MAX_PLAN_TITLE_CHARS} characters`);
  assert.ok(!error.includes(long));
});

test("normalizePlan rejects a non-array and an unknown status", () => {
  assert.equal(invalidPlan("nope"), "items must be an array");
  assert.equal(invalidPlan([{ title: "a", status: "blocked" }]), "item 1: status must be one of todo, working, done");
  assert.equal(invalidPlan([null]), "item 1: expected an object with title and status");
});

test("normalizePlan caps the item count", () => {
  const tooMany = Array.from({ length: MAX_PLAN_ITEMS + 1 }, (_, index) => ({ title: `p${index}`, status: "todo" }));
  assert.equal(invalidPlan(tooMany), `plan may have at most ${MAX_PLAN_ITEMS} items`);
  const atCap = Array.from({ length: MAX_PLAN_ITEMS }, (_, index) => ({ title: `p${index}`, status: "todo" }));
  assert.equal(validPlan(atCap).items.length, MAX_PLAN_ITEMS);
});

test("normalizePlan allows at most one working item", () => {
  const error = invalidPlan([
    { title: "a", status: "working" },
    { title: "b", status: "working" },
  ]);
  assert.equal(error, '2 items are "working"; exactly one is allowed');
  assert.equal(validPlan([{ title: "a", status: "todo" }]).items.length, 1);
});

test("normalizePlan bounds the whole payload", () => {
  // 50 ASCII titles of 120 chars stay under 8 KiB.
  const ascii = Array.from({ length: MAX_PLAN_ITEMS }, () => ({
    title: "y".repeat(MAX_PLAN_TITLE_CHARS),
    status: "todo",
  }));
  assert.equal(validPlan(ascii).items.length, MAX_PLAN_ITEMS);

  // The same titles in a 2-byte script cross the byte guard.
  const multibyte = Array.from({ length: MAX_PLAN_ITEMS }, () => ({
    title: "é".repeat(MAX_PLAN_TITLE_CHARS),
    status: "todo",
  }));
  assert.equal(invalidPlan(multibyte), "plan payload exceeds 8192 bytes");
});

test("planCounts totals per status", () => {
  const counts = planCounts(plan([{ status: "done" }, { status: "done" }, { status: "working" }, { status: "todo" }]));
  assert.deepEqual(counts, { total: 4, done: 2, working: 1, todo: 1 });
});

test("selectPlanWindow starts at the working item and runs forward", () => {
  const list = plan(Array.from({ length: 20 }, (_, index) => ({ status: index < 9 ? "done" : "todo" })));
  const withWorking: Plan = {
    items: list.items.map((item, index) => (index === 9 ? { ...item, status: "working" } : item)),
  };
  const window = selectPlanWindow(withWorking, 3);
  assert.equal(window.from, 9);
  assert.equal(window.visible.length, 3);
  assert.equal(window.hidden, 17);
});

test("selectPlanWindow anchors on the last done item when nothing is working", () => {
  const window = selectPlanWindow(plan([{ status: "done" }, { status: "done" }, { status: "todo" }, { status: "todo" }]), 2);
  assert.equal(window.from, 1);
  assert.equal(window.hidden, 2);
});

test("selectPlanWindow anchors on the first item when nothing is done", () => {
  const window = selectPlanWindow(plan([{ status: "todo" }, { status: "todo" }, { status: "todo" }]), 2);
  assert.equal(window.from, 0);
  assert.equal(window.hidden, 1);
});

test("selectPlanWindow shows the whole list when it fits", () => {
  const window = selectPlanWindow(plan([{ status: "done" }, { status: "working" }]), 4);
  assert.equal(window.from, 0);
  assert.equal(window.visible.length, 2);
  assert.equal(window.hidden, 0);
});

test("selectPlanWindow never pads above the anchor", () => {
  const items = Array.from({ length: 10 }, (_, index) => ({ status: "done" as const, title: `p${index}` }));
  const window = selectPlanWindow({ items }, 3);
  assert.equal(window.from, 9);
  assert.equal(window.visible.length, 1);
  assert.equal(window.hidden, 9);
});

test("selectPlanWindow handles empty plans and zero slots", () => {
  assert.deepEqual(selectPlanWindow(plan([]), 3), { visible: [], from: 0, hidden: 0 });
  assert.deepEqual(selectPlanWindow(plan([{ status: "todo" }]), 0), { visible: [], from: 0, hidden: 1 });
});

test("formatPlanHeader marks working, idle, and done", () => {
  assert.equal(formatPlanHeader(plan([{ status: "done" }, { status: "working" }])), "plan 1/2 · ▸ working");
  assert.equal(formatPlanHeader(plan([{ status: "done" }, { status: "todo" }])), "plan 1/2 · idle");
  assert.equal(formatPlanHeader(plan([{ status: "done" }, { status: "done" }])), "plan 2/2 · done");
  assert.equal(formatPlanHeader(plan([])), "plan empty");
});

test("formatPlanLines keeps a five-line block as header, three items, overflow", () => {
  const list = plan(Array.from({ length: 20 }, (_, index) => ({ status: index < 9 ? "done" : "todo" })));
  const withWorking: Plan = {
    items: list.items.map((item, index) => (index === 9 ? { ...item, status: "working" } : item)),
  };
  const lines = formatPlanLines(withWorking);
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "plan 9/20 · ▸ working");
  assert.equal(lines[1], "▸ 10 task");
  assert.equal(lines[2], "○ 11 task");
  assert.equal(lines[3], "○ 12 task");
  assert.equal(lines[4], "+17 more");
});

test("formatPlanLines shows a short list in full with no overflow marker", () => {
  const lines = formatPlanLines(plan([{ status: "done" }, { status: "done" }, { status: "working" }]));
  assert.deepEqual(lines, ["plan 2/3 · ▸ working", "✓ 1 task", "✓ 2 task", "▸ 3 task"]);
});

test("formatPlanLines drops the overflow marker before dropping items", () => {
  const four = formatPlanLines(plan([{ status: "working" }, { status: "todo" }, { status: "todo" }, { status: "todo" }]));
  assert.equal(four.length, 5);
  assert.deepEqual(four.slice(1), ["▸ 1 task", "○ 2 task", "○ 3 task", "○ 4 task"]);

  const five = formatPlanLines(
    plan([{ status: "working" }, { status: "todo" }, { status: "todo" }, { status: "todo" }, { status: "todo" }]),
  );
  assert.equal(five.length, 5);
  assert.equal(five.at(-1), "+2 more");
});

test("formatPlanLines honors a smaller budget and the empty plan", () => {
  const list = plan([{ status: "working" }, { status: "todo" }, { status: "todo" }, { status: "todo" }]);
  assert.deepEqual(formatPlanLines(list, { maxLines: 3 }), ["plan 0/4 · ▸ working", "▸ 1 task", "+3 more"]);
  assert.deepEqual(formatPlanLines(list, { maxLines: 1 }), ["plan 0/4 · ▸ working"]);
  assert.deepEqual(formatPlanLines(list, { maxLines: 2 }), ["plan 0/4 · ▸ working", "▸ 1 task"]);
  assert.deepEqual(formatPlanLines(plan([])), []);
});

test("formatPlanAll lists every item for the command", () => {
  const list = plan(Array.from({ length: 12 }, (_, index) => ({ status: "done" as const, title: `p${index}` })));
  const lines = formatPlanAll({ items: list.items.map((item, index) => (index === 11 ? { ...item, status: "working" as const } : item)) });
  assert.equal(lines.length, 13);
  assert.equal(lines[0], "plan 11/12 · ▸ working");
  assert.equal(lines.at(-1), "▸ 12 p11");
});

test("planAck names the working item and stays bounded", () => {
  assert.equal(planAck(plan([])), "plan cleared");
  assert.equal(planAck(plan([{ status: "done" }, { status: "working", title: "Add widget" }])), "plan 1/2 · ▸ 2 Add widget");
  assert.equal(planAck(plan([{ status: "done" }, { status: "todo" }])), "plan 1/2 · idle");
  const wide = plan([{ status: "working", title: "z".repeat(MAX_PLAN_TITLE_CHARS) }]);
  const ack = planAck(wide);
  assert.equal(ack.length, MAX_PLAN_ACK_CHARS);
  assert.ok(ack.endsWith("…"));
});

function toolResultEntry(details: unknown, toolName = "planing"): unknown {
  return { type: "message", message: { role: "toolResult", toolName, details, content: [{ type: "text", text: "ignore me" }] } };
}

test("selectLastPlan returns the newest planing details on the branch", () => {
  const entries = [
    toolResultEntry({ items: [{ title: "old", status: "todo" }] }),
    toolResultEntry({ items: [{ title: "new", status: "working" }] }),
    { type: "message", message: { role: "assistant" } },
  ];
  const restored = selectLastPlan(entries);
  assert.equal(restored?.items[0]?.title, "new");
});

test("selectLastPlan restores legacy hc_plan results until a newer planing result supersedes them", () => {
  const legacy = { items: [{ title: "previous plan", status: "working" }] };
  const entries = [toolResultEntry(legacy, "hc_plan")];
  assert.deepEqual(selectLastPlan(entries), legacy);
  assert.deepEqual(selectLastPlan([...entries, toolResultEntry({ items: [] })]), { items: [] });
});

test("selectLastPlan ignores other tools, missing details, and invalid payloads", () => {
  const entries = [
    toolResultEntry({ items: [{ title: "valid", status: "todo" }] }),
    toolResultEntry({ items: [{ title: "wrong tool", status: "todo" }] }, "interactive_subagent"),
    toolResultEntry(null),
    toolResultEntry({ items: [{ title: "two working", status: "working" }, { title: "b", status: "working" }] }),
    { type: "message" },
    null,
    "not an entry",
  ];
  assert.equal(selectLastPlan(entries)?.items[0]?.title, "valid");
});

test("selectLastPlan never reads model-facing content", () => {
  const entries = [
    { type: "message", message: { role: "toolResult", toolName: "planing", content: [{ type: "text", text: "x" }] } },
  ];
  assert.equal(selectLastPlan(entries), null);
});

test("selectLastPlan bounds the backward scan", () => {
  const entries = [
    toolResultEntry({ items: [{ title: "ancient", status: "todo" }] }),
    ...Array.from({ length: 10 }, () => ({ type: "message", message: { role: "assistant" } })),
  ];
  assert.equal(selectLastPlan(entries, { maxEntries: 5 }), null);
  assert.equal(selectLastPlan(entries, { maxEntries: 100 })?.items[0]?.title, "ancient");
  assert.equal(MAX_PLAN_SCAN_ENTRIES, 500);
});

test("selectLastPlan tolerates a cleared plan", () => {
  const entries = [toolResultEntry({ items: [{ title: "a", status: "todo" }] }), toolResultEntry({ items: [] })];
  assert.deepEqual(selectLastPlan(entries), { items: [] });
});
