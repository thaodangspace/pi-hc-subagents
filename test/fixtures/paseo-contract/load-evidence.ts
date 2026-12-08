/**
 * Loads the source-backed Paseo contract evidence recorded from the installed
 * desktop bundle (see evidence.json's `note`, `bundle`, and `upstream`).
 *
 * Read-only: this module never launches Paseo, connects to a daemon, or calls a
 * model. It only exposes facts extracted from upstream source.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTRACT_ROOT = path.dirname(fileURLToPath(import.meta.url));

export interface CapabilityEvidence {
  id: string;
  requirement: string;
  status: "proven" | "partial" | "incomplete" | "blocked";
  reason: string;
  evidence: string[];
}

export interface PaseoEvidence {
  note: string;
  inspectedAt: string;
  bundle: {
    application: string;
    version: string;
    cli: string;
    asar: string;
    asarSha256: string;
    asarBytes: number;
  };
  upstream: {
    repository: string;
    scope: string;
    packages: Record<string, { version: string; directory: string }>;
    piProviderPath: string;
    unrelatedPlugin: { path: string; role: string };
  };
  liveModules: Array<{ path: string; source: string; sha256: string; bytes: number }>;
  relocation: { note: string; mapping: Array<{ source: string; fixture: string }> };
  licenses: Array<{ package: string; path: string; sha256: string; bytes: number }>;
  notice: {
    upstreamLicense: string;
    copyright: string;
    upstreamLicensePath: string;
    noticeFileDisposition: string;
    noticeFileEvidence: { asarPathsMatchingNotice: number; matchedPaths: string[]; explanation: string };
    modifications: string;
    shippedToUsers: boolean;
    shippedBecause: string;
  };
  /** Per-excerpt expected values, so a test can compare contents rather than lengths. */
  excerpts: Record<
    string,
    { path: string; sourceSha256: string; lines: number[]; bodySha256: string }
  >;
  schemas: {
    agentSessionConfig: { line: number; fields: string[] };
    createAgentRequest: { line: number; fields: string[] };
    piProviderOptions: { line: number; strict: boolean; keys: string[] };
    thinkingOptions: string[];
    piCapabilities: string[];
  };
  launchFacts: {
    modeFlag: string;
    extensionFlag: string;
    modelFlag: string;
    thinkingFlag: string;
    approveFlag: string;
    toolAllowlistFlags: string[];
    absentFlags: string[];
    sessionDirPerAgent: boolean;
    envOverlay: string;
    promptStreamingBehavior: string;
  };
  injectedTools: Record<string, string[]>;
  injectedToolMetadataSha256: string;
  delegationToolNames: {
    paseoMcp: string[];
    piExtensionAdapters: string[];
    repoCurrent: string[];
    repoLegacy: string[];
  };
  lifecycle: {
    events: string[];
    interrupt: string;
    terminate: string;
    archive: string;
    delete: string;
    messageSemantics: { topLevelDefault: string; agentScopedDefault: string; union: string[] };
  };
  creationSemantics: { receipts: string; unknownOutcome: string; subscribe: string; clientDedupe: string };
  sessionFacts: {
    nativeHandle: string;
    header: string;
    transcript: string;
    missingFile: string;
    modelMapping: string;
  };
  capabilities: CapabilityEvidence[];
}

export async function loadEvidence(): Promise<PaseoEvidence> {
  const file = path.join(CONTRACT_ROOT, "evidence.json");
  return JSON.parse(await readFile(file, "utf8")) as PaseoEvidence;
}

/** Resolve a fixture-relative path recorded in the manifest. */
export function fixturePath(relative: string): string {
  return path.join(CONTRACT_ROOT, relative);
}

/** Every excerpt file is verbatim upstream text; its header records the source digest. */
export interface ExcerptHeader {
  source: string;
  sourceSha256: string;
  sourceBytes: number;
  lines: number[];
  note: string;
  body: string;
}

export function parseExcerpt(text: string): ExcerptHeader {
  const lines = text.split("\n");
  const header = new Map<string, string>();
  let index = 0;
  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line === "#") {
      index += 1;
      break;
    }
    if (!line.startsWith("# ")) break;
    const match = /^# ([a-z0-9-]+): (.+)$/u.exec(line);
    if (match?.[1] && match[2] !== undefined) header.set(match[1], match[2]);
  }
  const linesValue = header.get("lines") ?? "";
  return {
    source: header.get("source") ?? "",
    sourceSha256: header.get("source-sha256") ?? "",
    sourceBytes: Number(header.get("source-bytes") ?? "0"),
    lines: linesValue === "" ? [] : linesValue.split(",").map((value) => Number(value)),
    note: header.get("note") ?? "",
    body: lines.slice(index).join("\n"),
  };
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
