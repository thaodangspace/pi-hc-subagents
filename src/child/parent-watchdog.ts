/**
 * Child-side parent watchdog.
 *
 * A child runs in its own hc terminal, so it is not an OS child of the pi
 * session that spawned it. A graceful parent exit kills its children
 * (`shutdownOwnedChildren`), but `SIGKILL`, a crash, or a force-quit leaves the
 * child — and its browser MCP server — running with nobody to talk to.
 *
 * The spawn plan passes the parent's pid as
 * `PI_INTERACTIVE_SUBAGENT_PARENT_PID` (pre-rebrand: `PI_HC_PARENT_PID`). This watchdog
 * checks that pid and asks the child to shut down once the parent is gone.
 * Nothing here kills anything else: the callback decides how to exit.
 */

export const DEFAULT_WATCHDOG_POLL_MS = 5_000;
/** Consecutive dead checks before acting, so one odd result cannot kill a run. */
export const DEFAULT_WATCHDOG_STRIKES = 2;

export interface ParentWatchdogOptions {
  parentPid: number;
  /** Called once, after `strikes` consecutive "parent is gone" checks. */
  onDead: () => void;
  pollMs?: number;
  strikes?: number;
  /** Injected for tests. Defaults to a `kill(pid, 0)` probe. */
  isAlive?: (pid: number) => boolean;
}

export interface ParentWatchdog {
  stop(): void;
}

/** Read the parent pid marker (canonical first, then pre-rebrand); null when unusable. */
export function parseParentPid(raw: string | undefined, selfPid: number = process.pid): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]{0,9}$/.test(trimmed)) return null;
  const pid = Number(trimmed);
  if (!Number.isSafeInteger(pid) || pid === selfPid) return null;
  return pid;
}

/** True while the pid exists. `EPERM` means it exists but belongs to someone else. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function startParentWatchdog(options: ParentWatchdogOptions): ParentWatchdog {
  const isAlive = options.isAlive ?? processAlive;
  const pollMs = Math.max(10, options.pollMs ?? DEFAULT_WATCHDOG_POLL_MS);
  const strikes = Math.max(1, options.strikes ?? DEFAULT_WATCHDOG_STRIKES);
  let misses = 0;
  let fired = false;

  const timer = setInterval(() => {
    if (fired) return;
    if (isAlive(options.parentPid)) {
      misses = 0;
      return;
    }
    misses += 1;
    if (misses < strikes) return;
    fired = true;
    clearInterval(timer);
    try {
      options.onDead();
    } catch {
      // A throwing callback must not keep a dead parent's child alive.
      process.exit(0);
    }
  }, pollMs);

  // The watchdog observes; it must never be the reason a child stays alive.
  timer.unref?.();

  return {
    stop() {
      fired = true;
      clearInterval(timer);
    },
  };
}

export interface WatchdogInstallOptions {
  env?: NodeJS.ProcessEnv;
  selfPid?: number;
  pollMs?: number;
  strikes?: number;
  isAlive?: (pid: number) => boolean;
  /** Defaults to asking this child to shut down. */
  onDead?: (parentPid: number) => void;
}

/**
 * Start the watchdog when the child was spawned by a parent that knows its pid.
 * A missing/invalid marker returns null so a manually started pi session is
 * never affected.
 */
export function installParentWatchdog(options: WatchdogInstallOptions = {}): ParentWatchdog | null {
  const env = options.env ?? process.env;
  const selfPid = options.selfPid ?? process.pid;
  const marker = env.PI_INTERACTIVE_SUBAGENT_PARENT_PID ?? env.PI_HC_PARENT_PID;
  const parentPid = parseParentPid(marker, selfPid);
  if (parentPid === null) return null;

  const onDead =
    options.onDead ??
    ((pid: number) => {
      process.stderr.write(`\n[hc] parent pi (pid ${pid}) is gone; shutting this child down\n`);
      // Graceful first: pi then runs `session_shutdown`, which is where a
      // browser agent closes its tabs and the MCP server exits with the run.
      try {
        process.kill(selfPid, "SIGTERM");
      } catch {
        process.exit(0);
      }
      const force = setTimeout(() => process.exit(0), 5_000);
      force.unref?.();
    });

  return startParentWatchdog({
    parentPid,
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.strikes === undefined ? {} : { strikes: options.strikes }),
    ...(options.isAlive === undefined ? {} : { isAlive: options.isAlive }),
    onDead: () => onDead(parentPid),
  });
}
