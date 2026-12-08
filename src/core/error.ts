/**
 * Stable error model for the extension.
 *
 * Callers branch on `code`, never on message text. Codes mirror `hc`
 * `error.data.kind` values plus extension-local codes.
 */
export type InteractiveSubagentErrorCode =
  | "not_found"
  | "blocked"
  | "status_mismatch"
  | "finished"
  | "unavailable"
  | "spawn_failed"
  | "name_taken"
  | "invalid_params"
  | "protocol"
  | "timeout"
  | "aborted"
  | "validation"
  | "unsupported"
  | "unsupported_backend"
  | "provider_failed"
  | "adapter_failed"
  | "ambiguous"
  | "not_settled"
  | "project_agent_not_trusted"
  | "unknown";

export interface InteractiveSubagentErrorOptions {
  hint?: string;
  rpcCode?: number;
  data?: unknown;
  cause?: unknown;
}

export class InteractiveSubagentError extends Error {
  readonly code: InteractiveSubagentErrorCode;
  readonly hint: string | undefined;
  readonly rpcCode: number | undefined;
  readonly data: unknown;

  constructor(code: InteractiveSubagentErrorCode, message: string, options: InteractiveSubagentErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = code === "aborted" ? "AbortError" : "InteractiveSubagentError";
    this.code = code;
    this.hint = options.hint;
    this.rpcCode = options.rpcCode;
    this.data = options.data;
  }

  /** Retryable errors may succeed on a subsequent attempt without duplicating work. */
  get retryable(): boolean {
    return this.code === "unavailable" || this.code === "status_mismatch";
  }

  /** Expected failures that should be returned as structured results, not thrown. */
  get expected(): boolean {
    return (
      this.code === "not_found" ||
      this.code === "blocked" ||
      this.code === "finished" ||
      this.code === "timeout" ||
      this.code === "aborted" ||
      this.code === "not_settled" ||
      this.code === "ambiguous" ||
      this.code === "validation" ||
      this.code === "unsupported" ||
      this.code === "unsupported_backend" ||
      this.code === "project_agent_not_trusted"
    );
  }
}

const KNOWN_KINDS = new Set<InteractiveSubagentErrorCode>([
  "not_found",
  "blocked",
  "status_mismatch",
  "finished",
  "unavailable",
  "spawn_failed",
  "name_taken",
  "invalid_params",
  "protocol",
  "timeout",
  "aborted",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Map a JSON-RPC error object (`{code,message,data}`) to an InteractiveSubagentError. */
export function rpcErrorToInteractiveSubagentError(error: unknown): InteractiveSubagentError {
  const record = asRecord(error);
  if (!record) {
    return new InteractiveSubagentError("protocol", "hc returned a malformed error object", { data: error });
  }
  const data = asRecord(record.data);
  const kind = typeof data?.kind === "string" ? data.kind : undefined;
  const hint = typeof data?.hint === "string" ? data.hint : undefined;
  const rpcCode = typeof record.code === "number" ? record.code : undefined;
  const message = typeof record.message === "string" ? record.message : "hc request failed";
  const code: InteractiveSubagentErrorCode =
    kind && KNOWN_KINDS.has(kind as InteractiveSubagentErrorCode) ? (kind as InteractiveSubagentErrorCode) : "unknown";
  return new InteractiveSubagentError(code, message, {
    ...(hint === undefined ? {} : { hint }),
    ...(rpcCode === undefined ? {} : { rpcCode }),
    data: record.data,
  });
}

export function isInteractiveSubagentError(error: unknown): error is InteractiveSubagentError {
  return error instanceof InteractiveSubagentError;
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof InteractiveSubagentError) return error.code === "aborted";
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

/** Normalize any thrown value, preserving InteractiveSubagentError codes. */
export function toInteractiveSubagentError(error: unknown, fallbackCode: InteractiveSubagentErrorCode = "unknown"): InteractiveSubagentError {
  if (error instanceof InteractiveSubagentError) return error;
  if (isAbortError(error)) {
    return new InteractiveSubagentError("aborted", "operation aborted", { cause: error });
  }
  if (error instanceof Error) {
    const nodeCode = (error as NodeJS.ErrnoException).code;
    if (nodeCode === "ECONNREFUSED" || nodeCode === "ENOENT" || nodeCode === "ECONNRESET" || nodeCode === "EPIPE") {
      return new InteractiveSubagentError("unavailable", error.message, { cause: error });
    }
    return new InteractiveSubagentError(fallbackCode, error.message, { cause: error });
  }
  return new InteractiveSubagentError(fallbackCode, String(error), { cause: error });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One-line diagnostic with code and hint, for tool details and logs. */
export function describeCoreError(error: unknown): string {
  const normalized = toInteractiveSubagentError(error);
  const hint = normalized.hint ? ` (${normalized.hint})` : "";
  return `${normalized.code}: ${normalized.message}${hint}`;
}
