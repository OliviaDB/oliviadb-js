#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Everything this repository checks: npm ci (the workspaces: the client and the adapters),
# the packages built (dist/, declarations), tsc --strict type checks, ESLint and Prettier,
# the client's and the adapters' tests against a live OliviaDB server (tools/test-server.sh:
# OLIVIADB_SERVER_URL, OLIVIADB_IMAGE or OLIVIADB_CORE, default a server built from the core
# at ../oliviadb), and the npm packages' contents.
set -eu
cd "$(dirname "$0")"
step() { printf '\n== %s\n' "$*"; }
step "REUSE compliance"
if command -v reuse >/dev/null 2>&1; then reuse lint
elif command -v uvx >/dev/null 2>&1; then uvx --from 'reuse[charset-normalizer]' reuse lint
else echo "reuse not installed: skipped here (CI runs it)"; fi
step "npm ci"
npm ci --no-audit --no-fund
step build
npm run -s build --workspaces
step typecheck
npm run -s typecheck --workspaces
npx tsc -p examples
step lint
python3 tools/check_publish_list.py  # every package is published by the release
npx eslint .
npx prettier --check .
step "live server"
python3 -m unittest tools/test_free_port.py tools/test_spawn_server.py  # the test server's port (tools/free_port.py)
. tools/test-server.sh
. tools/embedded-lib.sh
step tests
npm test --workspaces
step "native example"
node examples/native-shelf.ts
step packages
# Each package ships its built code, declarations and sources, nothing else.
for w in oliviadb-client oliviadb-embedded adapters/ai-sdk adapters/langgraph adapters/mastra; do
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
