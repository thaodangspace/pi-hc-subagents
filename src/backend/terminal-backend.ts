/** Internal terminal port. Agent trust, scheduling, and session results live above it. */
export interface TerminalSnapshot {
  address: string;
  name: string | null;
  parent: string | null;
  cwd: string;
  notify: boolean;
  state: "live" | "finished";
  status: { state: string; kind: string | null; message: string } | null;
  turn: number;
  exitCode: number | null;
  signal: number | null;
  labels: Record<string, string>;
  createdMs: number;
  finishedMs: number | null;
}

/** A validated Pi invocation, not a shell line or an arbitrary tool parameter. */
export interface TerminalLaunch {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  name: string;
  labels: Record<string, string>;
  parent: string | null;
}

export interface TerminalBackend {
  /** Optional terminal UI metadata, merged under the shared ownership labels. */
  launchLabels(env: NodeJS.ProcessEnv, runId: string): Record<string, string>;
  launch(request: TerminalLaunch, signal?: AbortSignal): Promise<TerminalSnapshot>;
  get(terminal: string): Promise<TerminalSnapshot>;
  /** Null means absent, not a transport error. */
  tryGet(terminal: string): Promise<TerminalSnapshot | null>;
  list(options: { all: boolean; labels: Record<string, string> }): Promise<{ terminals: TerminalSnapshot[] }>;
  read(terminal: string, lines?: number): Promise<{ text: string; how: string; complete: boolean }>;
  label(terminal: string, labels: Record<string, string | null>): Promise<void>;
  interrupt(terminal: string): Promise<{ outcome: string; key: string }>;
  kill(terminal: string): Promise<void>;
  remove(terminal: string): Promise<unknown>;
}
