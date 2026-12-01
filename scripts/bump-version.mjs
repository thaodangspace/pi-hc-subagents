#!/usr/bin/env node
/**
 * The release switch: one command moves the version, so "merge into main" can mean "publish"
 * (see .github/workflows/release.yml).
 *
 *   node scripts/bump-version.mjs 0.5.0
 *   node scripts/bump-version.mjs v0.5.0
 *   node scripts/bump-version.mjs minor          # patch | minor | major, from the current version
 *   npm run version:bump -- patch
 *
 * The lockfile embeds the same version, so the bump ends with `npm install --package-lock-only`
 * unless `--no-lock` is passed; skipping it leaves `npm ci` failing on a fresh checkout, which is
 * the first thing the release workflow runs.
 *
 * `--dry-run` prints the same lines and writes nothing.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const MANIFEST = "package.json";

const SEMVER = /^\d+\.\d+\.\d+$/;

const fail = (message) => {
  process.stderr.write(`version:bump: ${message}\n`);
  process.exit(1);
};

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write("usage: node scripts/bump-version.mjs <version|patch|minor|major> [--dry-run] [--no-lock]\n");
  process.exit(0);
}

const flags = new Set(args.filter((argument) => argument.startsWith("--")));
const unknown = [...flags].filter((flag) => !["--dry-run", "--no-lock"].includes(flag));
if (unknown.length > 0) fail(`unknown flag ${unknown.join(", ")}`);

const dryRun = flags.has("--dry-run");
const syncLockfile = !flags.has("--no-lock") && !dryRun;
const requested = args.find((argument) => !argument.startsWith("--"));
if (requested === undefined) fail("missing version (e.g. 0.5.0, v0.5.0, patch)");

const manifest = JSON.parse(readFileSync(join(root, MANIFEST), "utf8"));
const current = manifest.version;
if (typeof current !== "string" || !SEMVER.test(current)) {
  fail(`package.json version ${JSON.stringify(current)} is not X.Y.Z`);
}

const next = (() => {
  const keyword = requested.replace(/^v/, "");
  if (["patch", "minor", "major"].includes(keyword)) {
    const [major, minor, patch] = current.split(".").map(Number);
    if (keyword === "major") return `${major + 1}.0.0`;
    if (keyword === "minor") return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
  }
  if (!SEMVER.test(keyword)) fail(`${requested} is not a version (X.Y.Z) or patch|minor|major`);
  return keyword;
})();

if (next === current) {
  process.stdout.write(`version:bump: already at ${current}; nothing to do\n`);
  process.exit(0);
}

process.stdout.write(`version:bump: ${MANIFEST} ${current} -> ${next}\n`);

if (dryRun) {
  process.stdout.write("version:bump: dry run; nothing written\n");
  process.exit(0);
}

manifest.version = next;
writeFileSync(join(root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);

if (syncLockfile) {
  process.stdout.write("version:bump: npm install --package-lock-only\n");
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], { cwd: root, stdio: "inherit" });
} else {
  process.stdout.write(
    "version:bump: skipped the lockfile; run `npm install --package-lock-only` before committing\n",
  );
}

process.stdout.write(
  `version:bump: next: git commit -am "chore(release): v${next}" && git tag v${next}\n`,
);
