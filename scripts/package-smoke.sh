#!/usr/bin/env bash
#
# Packs this package, installs the tarball into a throwaway fixture, and loads the extension from
# inside it. The metadata checks in `check-version.mjs` cannot catch the one failure that matters
# after a publish: a tarball that packs but does not load. Run by CI on every PR and by the release
# workflow before `npm publish`.
#
# Node refuses to strip TypeScript under `node_modules`, while pi loads extensions with its own
# TypeScript-aware loader, so the installed files are copied one level up to exercise them with
# Node's type stripping.

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
scratch="$(mktemp -d)"
tarball=""

cleanup() {
  rm -rf "$scratch"
  if [ -n "$tarball" ]; then rm -f "$root/$tarball"; fi
}
trap cleanup EXIT

cd "$root"
tarball="$(npm pack --silent)"
name="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).name)' "$root/package.json")"
version="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version)' "$root/package.json")"
echo "test:package: packed ${tarball} for ${name}@${version}"

cd "$scratch"
npm init -y >/dev/null
npm install "$root/$tarball" --ignore-scripts >/dev/null
test -d "node_modules/${name}" || { echo "test:package: ${name} missing from node_modules"; exit 1; }
cp -R "node_modules/${name}" ./packed-extension

cat > ./load-extension.mjs <<'EOF'
const { default: extension } = await import("./packed-extension/index.ts");
const registrations = [];
const pi = {
  on: (name) => {
    registrations.push(name);
    return () => {};
  },
  registerTool: (definition) => registrations.push(definition.name),
  registerCommand: (name) => registrations.push(name),
  registerMessageRenderer: () => {},
  appendEntry: () => {},
  sendMessage: () => {},
};
extension(pi);
for (const expected of ["interactive-subagents", "session_start"]) {
  if (!registrations.includes(expected)) {
    throw new Error(`packed extension did not register ${expected}`);
  }
}
console.log("test:package: packed extension loaded");
EOF

node --experimental-strip-types ./load-extension.mjs
