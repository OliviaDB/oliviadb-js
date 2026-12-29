#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Everything this repository checks: npm ci (the workspaces: the client and the adapters),
# the packages built (dist/, declarations), tsc --strict type checks, ESLint and Prettier,
# the client's and the adapters' tests against a live OliviaDB server (tools/test-server.sh:
# OLIVIADB_SERVER_URL, OLIVIADB_IMAGE or OLIVIADB_CORE, default a server built from the core
# at ../oliviadb), and the npm packages' contents.
set -eu
cd "$(dirname "$0")"
# OLIVIADB_REQUIRE_LIVE=1 (the runs before a push and before a release): a test that is skipped for
# want of a server, an image or a library makes the run red. tools/allowed-skips.txt names the skips
# that stay, each with its reason; tools/check_skips.py compares the output of this script with it.
if [ "${OLIVIADB_REQUIRE_LIVE:-}" = 1 ]; then
  : "${OLIVIADB_IMAGE:?OLIVIADB_REQUIRE_LIVE=1 needs OLIVIADB_IMAGE, an image of OliviaDB built from the core under test}"
  if [ -z "${OLIVIADB_SKIP_LOG:-}" ]; then
    python3 -m unittest tools/test_check_skips.py
    _log=$(mktemp)
    _rc=$(mktemp)
    { rc=0; OLIVIADB_SKIP_LOG=$_log sh ./check.sh 2>&1 || rc=$?; echo "$rc" >"$_rc"; } | tee "$_log"
    rc=$(cat "$_rc")
    [ "$rc" != 0 ] || python3 tools/check_skips.py "$_log" . || rc=1
    rm -f "$_log" "$_rc"
    exit "$rc"
  fi
else
  echo "check.sh: without OLIVIADB_REQUIRE_LIVE=1 a test without its server, image or library is skipped"
fi
step() { printf '\n== %s\n' "$*"; }
step "REUSE compliance"
# At release preparation (a release-* branch): no CHANGELOG entry of the next trunk was carried into the
# section being released without its change (tools/check_carried_entries.py).
python3 -m unittest tools/test_check_carried_entries.py
# The release SBOM describes the built packages (tools/release-sbom.py, OliviaDB/oliviadb#1123).
python3 -B tools/test_release_sbom.py
case "$(git rev-parse --abbrev-ref HEAD)" in release-*) git fetch -q origin && python3 tools/check_carried_entries.py ;; esac
if command -v reuse >/dev/null 2>&1; then reuse lint
elif command -v uvx >/dev/null 2>&1; then uvx --from 'reuse[charset-normalizer]' reuse lint
else echo "reuse not installed: skipped here (CI runs it)"; fi
step "npm ci"
npm ci --no-audit --no-fund
step build
npm run -s build --workspaces
# The build writes src/version.ts from package.json: the committed file must be what it writes.
git diff --exit-code -- oliviadb-client/src/version.ts ||
  { echo "oliviadb-client/src/version.ts was stale: commit the file the build wrote"; exit 1; }
step typecheck
npm run -s typecheck --workspaces
npx tsc -p examples
step lint
python3 -m unittest tools/test_check_large_files.py
python3 tools/check_large_files.py
python3 tools/check_publish_list.py  # every package is published by the release
node --test tools/test_check_api_docs.mjs
node tools/check_api_docs.mjs --stats
npx eslint .
npx prettier --check .
step "live server"
python3 -m unittest tools/test_free_port.py tools/test_spawn_server.py tools/test_npm_publisher_check.py tools/test_release_guard.py  # the test server's port (tools/free_port.py)
. tools/test-server.sh
. tools/embedded-lib.sh
. tools/dli-node-lib.sh
step tests
npm test --workspaces
step "native example"
node examples/native-shelf.ts
step packages
# Each package ships its built code, declarations and sources, nothing else.
for w in oliviadb-client oliviadb-embedded oliviadb-dli adapters/ai-sdk adapters/langgraph adapters/mastra; do
  files=$(cd "$w" && npm pack --dry-run --json 2>/dev/null | python3 -c 'import json,sys; print(" ".join(sorted(f["path"] for f in json.load(sys.stdin)[0]["files"])))')
  for f in $files; do
    case "$f" in dist/*|src/*|native/*|package.json|README.md|LICENSE|NOTICE|THIRD_PARTY.md) ;; *) echo "package $w ships $f"; exit 1 ;; esac
  done
  # Apache-2.0 4(a) and 4(d): the licence text and the NOTICE go with the package (OliviaDB/oliviadb#953).
  for f in LICENSE NOTICE; do
    case " $files " in *" $f "*) ;; *) echo "package $w lacks $f"; exit 1 ;; esac
    cmp "$f" "$w/$f" || { echo "package $w: $f differs from the repository's"; exit 1; }
  done
  # An addon built here has no list of its crates; the release's (tools/natives.sh) has.
  if [ -f "$w/THIRD_PARTY.md" ]; then
    case " $files " in *" THIRD_PARTY.md "*) ;; *) echo "package $w lacks THIRD_PARTY.md"; exit 1 ;; esac
  fi
  case " $files " in *" dist/index.js "*) ;; *) echo "package $w lacks dist/index.js"; exit 1 ;; esac
  echo "$w: $files"
done
step "release tarball path"
sh tools/check_release_tarball.sh
echo
echo "check.sh: all checks passed"
