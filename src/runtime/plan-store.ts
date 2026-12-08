/**
 * Plan state for the TUI progress block (`planing`).
 *
 * Pure: no pi import, no filesystem, no network, no clock. The parent model is
 * the only source of truth for item status — `planing` replaces the whole list
 * — so this module only validates, counts, and selects the visible window.
 * Nothing here decides that an item finished; a settled child never advances a
 * phase (SPEC §17.2).
 */

export type PlanItemStatus = "todo" | "working" | "done";

export interface PlanItem {
  title: string;
  status: PlanItemStatus;
}

export interface Plan {
  items: readonly PlanItem[];
}

export const PLAN_TOOL_NAME = "planing";
const LEGACY_PLAN_TOOL_NAME = "hc_plan";
export const MAX_PLAN_ITEMS = 50;
export const MAX_PLAN_TITLE_CHARS = 120;
export const MAX_PLAN_PAYLOAD_BYTES = 8 * 1024;
export const MAX_PLAN_ACK_CHARS = 120;
/** Item lines plus header plus overflow marker, before the widget budget. */
export const MAX_PLAN_LINES = 5;
/** Entries scanned backwards while restoring a plan from the session branch. */
export const MAX_PLAN_SCAN_ENTRIES = 500;

const PLAN_STATUSES: readonly PlanItemStatus[] = ["todo", "working", "done"];
const GLYPHS: Readonly<Record<PlanItemStatus, string>> = {
  done: "✓",
  working: "▸",
  todo: "○",
};
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

export interface PlanCounts {
  total: number;
  done: number;
  working: number;
  todo: number;
}

export interface PlanWindow {
  /** Items to render, in plan order; never longer than the requested slots. */
  visible: PlanItem[];
  /** Index of `visible[0]` in the full list. */
  from: number;
  /** Items not rendered, both above and below the window. */
  hidden: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Single-line title: control characters removed, whitespace collapsed, trimmed. */
function normalizeTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const flat = value.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  return flat.length > 0 ? flat : null;
}

export type NormalizedPlan = { plan: Plan } | { error: string };

/**
 * Validate and normalize a raw `items` payload.
 *
 * Fail closed: an out-of-bounds payload is an error the model must fix, never a
 * silent truncation. Error text never echoes titles back.
 */
export function normalizePlan(raw: unknown): NormalizedPlan {
  if (!Array.isArray(raw)) return { error: "items must be an array" };
  if (raw.length > MAX_PLAN_ITEMS) {
    return { error: `plan may have at most ${MAX_PLAN_ITEMS} items` };
  }

  const items: PlanItem[] = [];
  let working = 0;
  for (const [index, entry] of raw.entries()) {
    const record = asRecord(entry);
    if (!record) return { error: `item ${index + 1}: expected an object with title and status` };
    const title = normalizeTitle(record.title);
    if (title === null) return { error: `item ${index + 1}: title must be a non-empty string` };
    if (title.length > MAX_PLAN_TITLE_CHARS) {
      return { error: `item ${index + 1}: title must be at most ${MAX_PLAN_TITLE_CHARS} characters` };
    }
    const status = record.status;
    if (typeof status !== "string" || !(PLAN_STATUSES as readonly string[]).includes(status)) {
      return { error: `item ${index + 1}: status must be one of ${PLAN_STATUSES.join(", ")}` };
    }
    if (status === "working") working += 1;
    items.push({ title, status: status as PlanItemStatus });
  }

  if (working > 1) return { error: `${working} items are "working"; exactly one is allowed` };
  if (byteLength(JSON.stringify(items)) > MAX_PLAN_PAYLOAD_BYTES) {
    return { error: `plan payload exceeds ${MAX_PLAN_PAYLOAD_BYTES} bytes` };
  }
  return { plan: { items } };
}

export function planCounts(plan: Plan): PlanCounts {
  let done = 0;
  let working = 0;
  let todo = 0;
  for (const item of plan.items) {
    if (item.status === "done") done += 1;
    else if (item.status === "working") working += 1;
    else todo += 1;
  }
  return { total: plan.items.length, done, working, todo };
}

function anchorIndex(plan: Plan): number {
  const working = plan.items.findIndex((item) => item.status === "working");
  if (working >= 0) return working;
  for (let index = plan.items.length - 1; index >= 0; index -= 1) {
    if (plan.items[index]?.status === "done") return index;
  }
  return 0;
}

/**
 * Visible slice for the widget.
 *
 * The window starts at the anchor (the working item, else the last done item,
 * else the first item) and runs forward; nothing is inserted above the anchor.
 * A list that fits entirely is shown entirely.
 */
export function selectPlanWindow(plan: Plan, itemSlots: number): PlanWindow {
  const slots = Math.max(0, Math.trunc(itemSlots));
  const total = plan.items.length;
  if (total === 0 || slots === 0) return { visible: [], from: 0, hidden: total };
  if (total <= slots) return { visible: [...plan.items], from: 0, hidden: 0 };
  const from = Math.min(anchorIndex(plan), total - 1);
  const visible = plan.items.slice(from, from + slots);
  return { visible: [...visible], from, hidden: total - visible.length };
}

export function formatPlanHeader(plan: Plan): string {
  const counts = planCounts(plan);
  if (counts.total === 0) return "plan empty";
  const marker = counts.working > 0 ? "▸ working" : counts.done === counts.total ? "done" : "idle";
  return `plan ${counts.done}/${counts.total} · ${marker}`;
}

/** `${index + 1}` is the 1-based plan position, not an array index. */
export function formatPlanItemLine(item: PlanItem, index: number): string {
  return `${GLYPHS[item.status]} ${index + 1} ${item.title}`;
}

export interface PlanLinesOptions {
  /** Header plus items plus overflow marker; defaults to MAX_PLAN_LINES. */
  maxLines?: number;
}

/**
 * Bounded render of the plan block: one header line, then as many item lines as
 * fit, then `+N more` where `N` counts every hidden item.
 */
export function formatPlanLines(plan: Plan, options: PlanLinesOptions = {}): string[] {
  const budget = Math.max(1, Math.trunc(options.maxLines ?? MAX_PLAN_LINES));
  if (plan.items.length === 0) return [];
  const header = formatPlanHeader(plan);
  const itemSlots = budget - 1;
  if (itemSlots <= 0) return [header];

  let window = selectPlanWindow(plan, itemSlots);
  // Reserve one line for the overflow marker when items are hidden.
  if (window.hidden > 0 && itemSlots >= 2) window = selectPlanWindow(plan, itemSlots - 1);

  const lines = [header];
  for (const [offset, item] of window.visible.entries()) {
    if (lines.length >= budget) break;
    lines.push(formatPlanItemLine(item, window.from + offset));
  }
  // The budget is hard: a one-line plan shows the item and no overflow marker.
  if (window.hidden > 0 && lines.length < budget) lines.push(`+${window.hidden} more`);
  return lines;
}

/** Every item, for `/interactive-subagents plan`; the widget is the bounded view. */
export function formatPlanAll(plan: Plan): string[] {
  if (plan.items.length === 0) return [];
  return [formatPlanHeader(plan), ...plan.items.map((item, index) => formatPlanItemLine(item, index))];
}

/** One-line tool acknowledgement: bounded, never echoes the list. */
export function planAck(plan: Plan): string {
  if (plan.items.length === 0) return "plan cleared";
  const counts = planCounts(plan);
  const working = plan.items.findIndex((item) => item.status === "working");
  const head =
    working >= 0
      ? `plan ${counts.done}/${counts.total} · ▸ ${working + 1} ${plan.items[working]?.title ?? ""}`
      : formatPlanHeader(plan);
  const flat = head.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_PLAN_ACK_CHARS ? flat : `${flat.slice(0, MAX_PLAN_ACK_CHARS - 1).trimEnd()}…`;
}

export interface PlanScanOptions {
  /** Entries to inspect, counted from the end; defaults to MAX_PLAN_SCAN_ENTRIES. */
  maxEntries?: number;
}

/**
 * Last `planing` or legacy `hc_plan` result on the branch, used to restore
 * the block after `/reload`, `-r`, or a tree navigation.
 *
 * Reads `message.details` only: `message.content` is the model-facing text and
 * may have been rewritten by compaction.
 */
export function selectLastPlan(entries: readonly unknown[], options: PlanScanOptions = {}): Plan | null {
  const maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? MAX_PLAN_SCAN_ENTRIES));
  const start = Math.max(0, entries.length - maxEntries);
  for (let index = entries.length - 1; index >= start; index -= 1) {
    const entry = asRecord(entries[index]);
    const message = asRecord(entry?.message);
    if (!message || message.role !== "toolResult") continue;
    if (message.toolName !== PLAN_TOOL_NAME && message.toolName !== LEGACY_PLAN_TOOL_NAME) continue;
    const details = asRecord(message.details);
    if (!details) continue;
    const normalized = normalizePlan(details.items);
    if ("plan" in normalized) return normalized.plan;
  }
  return null;
}
