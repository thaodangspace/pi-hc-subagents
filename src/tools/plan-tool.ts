/**
 * `planing` — the parent model's plan, declared for the TUI progress block.
 *
 * Adapter only: validate through `plan-store`, hand the normalized plan to the
 * host, and answer with a bounded one-line acknowledgement. The tool executes
 * nothing and never advances an item on its own; the model is the only source of
 * item status (SPEC §17.2).
 */
import { StringEnum } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

import {
  MAX_PLAN_ITEMS,
  MAX_PLAN_TITLE_CHARS,
  PLAN_TOOL_NAME,
  type Plan,
  type PlanCounts,
  normalizePlan,
  planAck,
  planCounts,
} from "../runtime/plan-store.ts";

const PlanItemSchema = Type.Object({
  title: Type.String({
    description: `Short task title, one line, at most ${MAX_PLAN_TITLE_CHARS} characters.`,
  }),
  status: StringEnum(["todo", "working", "done"] as const, {
    description: "todo = not started, working = in progress, done = finished.",
  }),
});

const PlanParams = Type.Object({
  items: Type.Array(PlanItemSchema, {
    description:
      `The complete plan in order, at most ${MAX_PLAN_ITEMS} items. This replaces the previous plan; ` +
      "send an empty array to clear it. Exactly one item may be working.",
    maxItems: MAX_PLAN_ITEMS,
  }),
});

export type PlanParamsType = Static<typeof PlanParams>;

export const PLAN_PROMPT_SNIPPET =
  "Declare a multi-step plan so the TUI shows progress; this tool does not execute anything.";

export const PLAN_PROMPT_GUIDELINES = [
  `Call ${PLAN_TOOL_NAME} once when you start a multi-step plan, then again on every status change; it drives a TUI block and nothing else.`,
  'Send the full list every time (replace, not patch); exactly one item is "working".',
  `Keep titles short (at most ${MAX_PLAN_TITLE_CHARS} chars) and the list at most ${MAX_PLAN_ITEMS} items; a plan with no working item is shown as idle.`,
];

/** Omitted on a validation error, so a failed call never rewrites restored state. */
export interface PlanToolDetails {
  items?: Plan["items"];
  counts: PlanCounts;
  error?: string;
}

export interface PlanToolHost {
  getPlan(): Plan | null;
  setPlan(plan: Plan): void;
}

export interface PlanToolOptions {
  exposure?: "direct" | "model-only";
}

const EMPTY_COUNTS: PlanCounts = { total: 0, done: 0, working: 0, todo: 0 };

function failure(message: string): AgentToolResult<PlanToolDetails> {
  return {
    content: [{ type: "text", text: `[${PLAN_TOOL_NAME} failed]\n${message}` }],
    details: { counts: EMPTY_COUNTS, error: message },
    isError: true,
  };
}

export function registerPlanTool(
  pi: ExtensionAPI,
  getHost: () => PlanToolHost | null,
  options: PlanToolOptions = {},
): void {
  pi.registerTool({
    name: PLAN_TOOL_NAME,
    ...(options.exposure === "model-only" ? { exposure: "model-only" as const } : {}),
    label: "Plan",
    description:
      "Set or replace the plan shown above the editor: a bounded task list with a status per item. " +
      "It only records progress for the user; it spawns no subagent and changes no files.",
    promptSnippet: PLAN_PROMPT_SNIPPET,
    promptGuidelines: PLAN_PROMPT_GUIDELINES,
    parameters: PlanParams,
    async execute(_toolCallId: string, params: PlanParamsType): Promise<AgentToolResult<PlanToolDetails>> {
      const host = getHost();
      if (!host) {
        return failure("interactive-subagents is not ready. Retry after /reload.");
      }
      const normalized = normalizePlan(params.items);
      if ("error" in normalized) return failure(normalized.error);

      host.setPlan(normalized.plan);
      return {
        content: [{ type: "text", text: planAck(normalized.plan) }],
        details: { items: normalized.plan.items, counts: planCounts(normalized.plan) },
      };
    },
  } as never);
}
