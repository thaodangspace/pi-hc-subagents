#!/usr/bin/env node
/**
 * Release guard: a `vX.Y.Z` tag must match `package.json`, the manifest must be publishable, and
 * every path it promises to ship must exist.
 *
 * The release workflow runs this before `npm publish`; it is also runnable by hand:
 *   node scripts/check-version.mjs v0.4.0
 *   npm run version:check -- v0.4.0
 *
 * The tag falls back to `GITHUB_REF_NAME`, but only when Actions is building a tag ref
 * (`GITHUB_REF` under `refs/tags/`). A branch push or a `pull_request` event also sets
 * `GITHUB_REF_NAME` (`main`, `2/merge`), and treating those as tags fails every CI run.
 *
 * The `files`/`pi.extensions` existence checks are the point: the published tarball silently drops
 * missing entries, so a stale entry (`PLAN.md`) is a metadata lie that only surfaces as a 404 for a
 * file the README links to.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** The one name this repository publishes under. A rename must fail here, not on npm with a 403. */
const EXPECTED_NAME = "@thaodangspace/pi-interactive-subagents";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const readManifest = () => JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

/**
 * Actions sets `GITHUB_REF_NAME` for every ref (`v0.4.0`, `main`, `2/merge`), so only a real tag ref
 * may supply the fallback. Outside Actions neither variable is set and an explicit argument is the
 * only way to check a tag.
 */
const refTag = () => {
  const ref = process.env["GITHUB_REF"];
  if (ref !== undefined && !ref.startsWith("refs/tags/")) return undefined;
  return process.env["GITHUB_REF_NAME"] || undefined;
};

const problems = [];
const manifest = readManifest();
const version = manifest.version;

if (manifest.name !== EXPECTED_NAME) {
  problems.push(`name is ${JSON.stringify(manifest.name)}, expected ${EXPECTED_NAME}`);
}
if (typeof version !== "string" || !SEMVER.test(version)) {
  problems.push(`version ${JSON.stringify(version)} is not X.Y.Z`);
}
if (version === "0.0.0") problems.push("version 0.0.0 is not publishable");
if (manifest.private === true) problems.push(`still "private": true, npm would refuse ${manifest.name}`);
if (manifest.publishConfig?.access !== "public") {
  problems.push('publishConfig.access must be "public" (a scoped package defaults to private)');
}
if (!manifest.engines?.node) problems.push("no engines.node");
if (!manifest.repository?.url) {
  problems.push("no repository.url (npm provenance and trusted publishing read it)");
}

const files = manifest.files;
if (!Array.isArray(files) || files.length === 0) {
  problems.push('"files" must be a non-empty array');
} else {
  for (const entry of files) {
    // `files` entries are globs, so only a plain path can be proven to exist here.
    if (/[*?]/.test(entry)) continue;
    if (!existsSync(join(root, entry))) problems.push(`files entry ${entry} does not exist`);
  }
  if (!files.includes("index.ts")) problems.push('"files" must include index.ts (the pi entry)');
}

const extensions = manifest.pi?.extensions;
if (!Array.isArray(extensions) || extensions.length === 0) {
  problems.push("pi.extensions must be a non-empty array");
} else {
  for (const entry of extensions) {
    const relative = entry.replace(/^\.\//, "");
    if (!existsSync(join(root, relative))) problems.push(`pi.extensions entry ${entry} does not exist`);
    if (Array.isArray(files) && !files.some((shipped) => relative === shipped || relative.startsWith(`${shipped}/`))) {
      problems.push(`pi.extensions entry ${entry} is not covered by "files"`);
    }
  }
}

const tag = process.argv[2] ?? refTag() ?? "";
if (tag && tag !== `v${version}`) problems.push(`tag ${tag} does not match package.json version v${version}`);

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`version:check: ${problem}\n`);
  process.exit(1);
}

process.stdout.write(`version:check: ${manifest.name}@${version}${tag ? ` (${tag})` : ""} ok\n`);
