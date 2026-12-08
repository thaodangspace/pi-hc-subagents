import { CHILD_MARKER_ENV, LEGACY_CHILD_MARKER_ENV } from "../config/env.ts";
import { createCoreClient, type CoreClient } from "../core/core-client.ts";
import { InteractiveSubagentError, toInteractiveSubagentError } from "../core/error.ts";
import type { TerminalBackend, TerminalLaunch, TerminalSnapshot } from "./terminal-backend.ts";
import { detectPrerequisites } from "./herdr-prerequisites.ts";

/** The terminal adapter for the built-in `herdr-core` provider. */
export class HerdrCoreBackend implements TerminalBackend {
  readonly #core: CoreClient;

  constructor(core: CoreClient) {
    this.#core = core;
  }

  get socketPath() {
    return this.#core.socketPath;
  }

  /** Herdr app pane adoption is opt-in; children in the same run share a tab by default. */
  launchLabels(env: NodeJS.ProcessEnv, runId: string): Record<string, string> {
    const read = (name: string, legacy: string): string =>
      (env[name] ?? env[legacy] ?? "").trim();
    const flag = read("PI_INTERACTIVE_SUBAGENTS_HERDR", "PI_HC_HERDR").toLowerCase();
    if (flag === "0" || flag === "false" || flag === "off") return {};
    const space = read("PI_INTERACTIVE_SUBAGENTS_HERDR_SPACE", "PI_HC_HERDR_SPACE");
    if (flag !== "1" && flag !== "true" && flag !== "on" && !space) return {};
    const tab = read("PI_INTERACTIVE_SUBAGENTS_HERDR_TAB", "PI_HC_HERDR_TAB");
    return { "herdr.space": space || "interactive-subagents", "herdr.tab": tab || runId };
  }

  async launch(request: TerminalLaunch, signal?: AbortSignal) {
    const { parent } = request;
    try {
      return await this.#core.run({
        argv: request.argv,
        cwd: request.cwd,
        env: request.env,
        name: request.name,
        labels: request.labels,
        caller: parent,
        parent: parent ?? undefined,
        noParent: parent === null,
        noNotify: true,
        rm: false,
        wait: false,
      }, signal === undefined ? {} : { signal });
    } catch (error) {
      const normalized = toInteractiveSubagentError(error, "spawn_failed");
      if (normalized.code === "not_found" && parent !== null) {
        throw new InteractiveSubagentError("not_found", `parent terminal ${parent} does not exist`, {
          hint: "herdrCore.parentTerminal / PI_INTERACTIVE_SUBAGENTS_PARENT_TERMINAL must name a live terminal; run hc ls, or unset it for parentless children",
          cause: normalized,
        });
      }
      throw normalized;
    }
  }

  get(terminal: string) { return this.#core.get(terminal); }
  tryGet(terminal: string) { return this.#core.tryGet(terminal); }
  list(options: Parameters<TerminalBackend["list"]>[0]) { return this.#core.list(options); }
  read(terminal: string, lines?: number) { return this.#core.read(terminal, lines); }
  label(terminal: string, labels: Record<string, string | null>) { return this.#core.label(terminal, labels); }
  interrupt(terminal: string) { return this.#core.interrupt(terminal); }
  kill(terminal: string) { return this.#core.kill(terminal); }
  remove(terminal: string) { return this.#core.remove(terminal); }
}

export async function prepareHerdrCore(options: {
  env: NodeJS.ProcessEnv;
  socketPath: string | null;
  parentTerminal: string | null;
  parentSessionId: string;
}) {
  const core = createCoreClient(options.env, options.socketPath);
  const prerequisites = await detectPrerequisites({ ...options, core });
  return { backend: new HerdrCoreBackend(core), prerequisites };
}

/** Local child-side observations for the private pipe. Never sends PTY input. */
export function herdrChildTerminal(env: NodeJS.ProcessEnv) {
  const core = createCoreClient(env);
  const terminal = core.caller;
  const legacyParent = env[CHILD_MARKER_ENV] === undefined && env[LEGACY_CHILD_MARKER_ENV] === "1";
  return {
    labelSession(file: string) {
      if (!terminal) return;
      const labels: Record<string, string> = { "interactive-subagent-session": file };
      if (legacyParent) labels["pi-hc-session"] = file;
      void core.label(terminal, labels).catch(() => {});
    },
    observe(): Promise<TerminalSnapshot | null> {
      return terminal ? core.tryGet(terminal).catch(() => null) : Promise.resolve(null);
    },
  };
}
