/**
 * pi-interactive-subagents — delegate tasks to interactive pi subagents in herdr-core terminals.
 *
 * `index.ts` is wiring only. Business logic lives in `src/`.
 */
import {
  generateSummaryWithUsage,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { legacyRunsRootFor, runsRootFor } from "./src/child/paths.ts";
import { Registry } from "./src/runtime/registry.ts";
import { Scheduler } from "./src/runtime/scheduler.ts";
import { type ExtensionRuntime, createRuntime, modelRef } from "./src/runtime/runtime.ts";
import { setupNotification } from "./src/runtime/setup-mode.ts";
import { shutdownOwnedChildren } from "./src/runtime/lifecycle.ts";
import { MonitorManager } from "./src/runtime/async-monitor.ts";
import { SettleHintHub } from "./src/runtime/settle-hints.ts";
import { Notifier } from "./src/runtime/notifier.ts";
import { RunPersistence, mergeSummaries, type PersistenceEntry } from "./src/runtime/persistence.ts";
import { loadSummariesFromRunDirs, reconcileRuns } from "./src/runtime/reconcile.ts";
import { cleanupExpiredRuns } from "./src/runtime/retention.ts";
import { sweepFinishedTerminals } from "./src/runtime/terminal-sweep.ts";
import { type Plan, selectLastPlan } from "./src/runtime/plan-store.ts";
import {
  IntertoolServiceV1,
  READY_EVENT,
  SHUTDOWN_EVENT,
  installService,
  removeService,
} from "./src/intertool/service.ts";
import { InteractiveSubagentsWidget } from "./src/ui/widget.ts";
import { registerAgentCatalogPrompt, refreshAgentCatalog } from "./src/runtime/agent-catalog.ts";
import {
  createSummarizerGateway,
  type SummarizerGatewayWarning,
} from "./src/runtime/summarizer-gateway.ts";
import { registerInteractiveSubagentsCommand } from "./src/ui/command.ts";
import { registerInteractiveSubagentsRenderers } from "./src/ui/renderers.ts";
import { PiSessionResultAdapter } from "./src/child/pi-result-adapter.ts";
import { ProviderRegistry, ResultAdapterRegistry } from "./src/intertool/adapters.ts";
import { HerdrCoreProvider } from "./src/intertool/herdr-core-provider.ts";
import { registerControlTool } from "./src/tools/control-tool.ts";
import { registerPlanTool, type PlanToolHost } from "./src/tools/plan-tool.ts";
import { registerSpawnTool } from "./src/tools/spawn-tool.ts";
import type { ToolSession } from "./src/tools/session.ts";

export default function interactiveSubagentsExtension(pi: ExtensionAPI): void {
  let runtime: ExtensionRuntime | null = null;
  let toolSession: ToolSession | null = null;
  let widget: InteractiveSubagentsWidget | null = null;
  let plan: Plan | null = null;
  let toolsRegistered = false;
  let setupNotified = false;
  let compacting = false;
  // The summarizer degradation notice is worth one line per session, not one
  // per turn.
  let summarizerWarned = false;

  registerInteractiveSubagentsRenderers(pi);
  registerAgentCatalogPrompt(pi, () => toolSession);

  registerInteractiveSubagentsCommand(pi, {
    getSession: () => toolSession,
    getRuntime: () => runtime,
    getPlan: () => plan,
  });

  function refreshWidget(): void {
    if (!widget || !toolSession) return;
    widget.refresh(
      toolSession.registry.listForParent(toolSession.runtime.parentSessionId, { includeFinished: false }),
    );
  }

  /**
   * Push the current plan into the widget.
   *
   * `ui.plan: off` hides the block only; `planing` keeps recording state so the
   * plan is intact when the setting is turned back on.
   */
  function renderPlan(): void {
    if (!widget) return;
    widget.setPlan(runtime !== null && runtime.config.ui.plan === "off" ? null : plan);
  }

  /** The plan tool only exists while a session does; otherwise it fails closed. */
  function planHost(): PlanToolHost | null {
    if (!toolSession) return null;
    return {
      getPlan: () => plan,
      setPlan: (next: Plan) => {
        plan = next;
        renderPlan();
      },
    };
  }

  /** Restore from the branch, so `/reload`, `-r`, and `/tree` keep the block. */
  function restorePlan(ctx: ExtensionContext): void {
    plan = selectLastPlan(ctx.sessionManager.getBranch());
    renderPlan();
  }

  /**
   * pi's request auth may carry `null` header-deletion markers; a fresh summary
   * request has no prior headers to delete, so only strings are forwarded.
   */
  function summaryHeaders(
    headers: Record<string, string | null> | undefined,
  ): Record<string, string> | undefined {
    if (!headers) return undefined;
    const kept: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === "string") kept[key] = value;
    }
    return kept;
  }

  /**
   * Build (or rebuild) the summarizer gateway from the current parent context.
   *
   * Fail open: with config `off` the gateway is never constructed, and any
   * problem while building leaves `session.summarizer` `null`, which is the
   * `off` path. One warning is surfaced per session when the UI exists.
   */
  async function refreshSummarizer(session: ToolSession, ctx: ExtensionContext): Promise<void> {
    if (session.runtime.config.resultSummarizer !== "model") {
      session.summarizer = undefined;
      return;
    }
    let summarizer: ToolSession["summarizer"] = null;
    let warning: SummarizerGatewayWarning | undefined;
    try {
      const gateway = await createSummarizerGateway({
        model: ctx.model,
        getAuth: async (model) => {
          const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
          if (!auth.ok) return { ok: false };
          return { ok: true, apiKey: auth.apiKey, headers: summaryHeaders(auth.headers) };
        },
        generate: (request) =>
          generateSummaryWithUsage(
            [{ role: "user", content: request.text, timestamp: Date.now() }],
            request.model,
            undefined,
            request.apiKey,
            request.headers,
            request.signal,
            request.instructions,
            undefined,
            request.thinkingLevel,
            request.streamFn,
          ),
        thinkingLevel: ctx.thinkingLevel,
      });
      summarizer = gateway.summarizer;
      warning = gateway.warnings[0];
    } catch {
      // Never let the feature fail a session or a turn.
      summarizer = null;
    }
    if (warning && !summarizerWarned) {
      summarizerWarned = true;
      try {
        if (ctx.hasUI) ctx.ui.notify(`interactive-subagents: ${warning.message}`, "warning");
      } catch {
        // A UI hiccup must not degrade the gateway that was just built.
      }
    }
    session.summarizer = summarizer;
  }

  async function teardownSession(): Promise<void> {
    const current = toolSession;
    summarizerWarned = false;
    widget?.dispose();
    widget = null;
    plan = null;
    toolSession = null;
    runtime = null;
    if (!current) return;
    current.monitors?.stopAll();
    if (current.service) {
      if (current.runtime.config.intertool.exposeService) {
        try {
          pi.events?.emit?.(SHUTDOWN_EVENT, { version: 1 });
        } catch {
          // Bus is best effort.
        }
        removeService();
      }
      current.service.dispose();
    }
    current.notifier?.dispose();
    current.settleHints?.closeAll();
    await shutdownOwnedChildren(current).catch(() => {});
    for (const record of current.registry.listForParent(current.runtime.parentSessionId)) {
      current.persistence?.append(record);
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    await teardownSession();
    runtime = await createRuntime({
      cwd: ctx.cwd,
      trusted: ctx.isProjectTrusted(),
      parentSessionId: ctx.sessionManager.getSessionId(),
      parentModel: modelRef(ctx.model),
      parentThinking: ctx.thinkingLevel ?? null,
    });

    if (runtime.mode === "child") return;

    if (runtime.configWarnings.length > 0 && ctx.hasUI) {
      const summary = runtime.configWarnings
        .slice(0, 3)
        .map((warning) => `${warning.source}.${warning.field}: ${warning.message}`)
        .join("; ");
      ctx.ui.notify(`interactive-subagents config warnings: ${summary}`, "warning");
    }

    if (!runtime.available) {
      if (!setupNotified) {
        setupNotified = true;
        if (ctx.hasUI) ctx.ui.notify(setupNotification(runtime.prerequisites), "warning");
      }
      return;
    }

    const persistence = new RunPersistence({
      appendEntry: (customType, data) => pi.appendEntry(customType, data),
      getEntries: () =>
        (ctx.sessionManager.getEntries?.() ?? []) as PersistenceEntry[],
    });

    const session: ToolSession = {
      runtime,
      registry: new Registry(),
      scheduler: new Scheduler({
        maxConcurrency: runtime.config.maxConcurrency,
        parallelWrites: runtime.config.parallelWrites,
      }),
      persistence,
      monitors: new MonitorManager(),
      // No hub at all when the feature is off: an ignored socket is dead weight.
      ...(runtime.config.wakeOnSettle ? { settleHints: new SettleHintHub() } : {}),
      isIdle: () => (typeof ctx.isIdle === "function" ? ctx.isIdle() : true),
    };
    session.providers = new ProviderRegistry([new HerdrCoreProvider(session)]);
    session.resultAdapters = new ResultAdapterRegistry(new PiSessionResultAdapter());
    await refreshSummarizer(session, ctx);

    const fromEntries = persistence.restore(runtime.parentSessionId);
    const runsRoot = runsRootFor({ agentDir: runtime.agentDir, env: runtime.env });
    // Pre-rebrand runs stay where they are: listing their root for resume is
    // read-only, and nothing is moved or deleted.
    const legacyRunsRoot = legacyRunsRootFor({ agentDir: runtime.agentDir, env: runtime.env });
    const [fromDisk, fromLegacyDisk] = await Promise.all([
      loadSummariesFromRunDirs({
        runsRoot,
        parentSessionId: runtime.parentSessionId,
      }).catch(() => []),
      legacyRunsRoot === runsRoot
        ? Promise.resolve([])
        : loadSummariesFromRunDirs({
            runsRoot: legacyRunsRoot,
            parentSessionId: runtime.parentSessionId,
          }).catch(() => []),
    ]);
    const reconciled = await reconcileRuns({
      registry: session.registry,
      summaries: mergeSummaries(fromEntries, fromDisk, fromLegacyDisk),
      backend: runtime.backend,
    }).catch(() => ({ restored: [], stale: [] }));
    // Stale runs never got a hub, so this is a best-effort no-op that keeps the
    // "every end-of-life path closes" rule uniform.
    for (const stale of reconciled.stale) session.settleHints?.close(stale.childId);

    session.notifier = new Notifier({
      sendMessage: (message, options) => pi.sendMessage(message, options),
      isIdle: () => (typeof ctx.isIdle === "function" ? ctx.isIdle() : true),
      isCompacting: () => compacting,
    });

    if (runtime.config.intertool.exposeService || runtime.config.intertool.emitEvents) {
      const service = new IntertoolServiceV1({
        session,
        exposeService: runtime.config.intertool.exposeService,
        emitEvents: runtime.config.intertool.emitEvents,
        includeTaskPreview: runtime.config.intertool.includeTaskPreview,
        ...(pi.events === undefined
          ? {}
          : { emitEvent: (channel: string, payload: unknown) => pi.events.emit(channel, payload) }),
      });
      session.service = service;
      if (runtime.config.intertool.exposeService) {
        installService(service);
        try {
          pi.events?.emit?.(READY_EVENT, {
            version: 1,
            service,
            capabilities: service.capabilities,
          });
        } catch {
          // Consumers can also find the symbol.
        }
      }
    }

    if (ctx.hasUI) {
      widget = new InteractiveSubagentsWidget(ctx.ui, {
        width: () => process.stdout.columns ?? 100,
        statusMode: runtime.config.ui.status,
      });
      widget.start();
    }
    restorePlan(ctx);
    session.onRecordChange = () => refreshWidget();

    toolSession = session;
    // Prewarm the agent catalog so the first turn does not pay discovery cost.
    await refreshAgentCatalog(session).catch(() => null);
    if (!toolsRegistered) {
      registerSpawnTool(pi, () => toolSession, { exposure: runtime.config.exposure });
      registerControlTool(pi, () => toolSession, { exposure: runtime.config.exposure });
      registerPlanTool(pi, planHost, { exposure: runtime.config.exposure });
      toolsRegistered = true;
    }
    refreshWidget();

    // Retention is best effort and never blocks tool use.
    // Start-up housekeeping, both best effort and never blocking tool use:
    // drop this parent's own finished terminals so a resumed session does not
    // accumulate them, then expire old run directories.
    if (runtime.config.sweepFinishedTerminals) {
      await sweepFinishedTerminals({
        backend: runtime.backend,
        parentSessionId: runtime.parentSessionId,
        // Only an unfinished record still owns its terminal; a settled one is
        // restored from `result.json`/session JSONL, never from the screen.
        protectedTerminals: session.registry
          .listForParent(runtime.parentSessionId, { includeFinished: false })
          .map((record) => record.terminal)
          .filter((terminal) => terminal.length > 0),
      }).catch(() => null);
    }

    const retained = await cleanupExpiredRuns({
      runsRoot,
      retentionDays: runtime.config.retentionDays,
      isTerminalLive: async (terminal) => {
        const record = await runtime?.backend.tryGet(terminal).catch(() => null);
        return record?.state === "live";
      },
    }).catch(() => null);
    if (retained && retained.removed.length > 0) {
      const removed = new Set(retained.removed);
      for (const record of session.registry.listForParent(runtime.parentSessionId)) {
        if (record.runDir && removed.has(record.runDir)) session.settleHints?.close(record.childId);
      }
    }
    // Tools are registered only after prerequisite checks. Never expose a tool
    // when the runtime is not ready.
  });

  // A tree navigation changes the branch, so the plan follows the branch that
  // is now active instead of the one the block was rendered from.
  pi.on("session_tree", async (_event, ctx) => {
    if (!toolSession) return;
    restorePlan(ctx);
  });

  // Fires every turn: a model switch or a lost credential is picked up before
  // the next settle, and a stale model ref is never used.
  pi.on("before_agent_start", async (_event, ctx) => {
    const session = toolSession;
    if (!session) return;
    await refreshSummarizer(session, ctx);
  });

  pi.on("agent_settled", () => {
    // A settled agent has no compaction in flight; this also clears a cancelled
    // compaction that never emitted session_compact_failed.
    compacting = false;
    toolSession?.notifier?.flush();
    refreshWidget();
  });

  pi.on("session_before_compact", () => {
    compacting = true;
  });

  pi.on("session_compact", () => {
    compacting = false;
    toolSession?.notifier?.flush();
  });

  pi.on("session_compact_failed", () => {
    compacting = false;
    toolSession?.notifier?.flush();
  });

  pi.on("session_shutdown", async () => {
    await teardownSession();
  });
}
