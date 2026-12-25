#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# The release workflow runs `npm publish "$(sh tools/release_tarball.sh WORKSPACE)"`. A path that
# does not start with ./ is read by npm as a GitHub shorthand (dist/x.tgz = user dist, repo x.tgz)
# and the publish dies on a git fetch (0.6.4, first run). This check packs the client the way the
# build job does and publishes the printed path with --dry-run, which parses the argument the same
# way and sends nothing.
set -eu
cd "$(dirname "$0")/.."
made=0
[ -d dist ] || { mkdir dist; made=1; }
w=oliviadb-client
npm pack --workspace "$w" --pack-destination dist >/dev/null
f=$(sh tools/release_tarball.sh "$w")
case "$f" in ./*) ;; *) echo "release_tarball prints $f: npm needs a path that starts with ./"; rm -f "$f"; exit 1 ;; esac
v=$(node -p "require('./$w/package.json').version")
note="accepts $f"
if ! out=$(npm publish --dry-run --access public "$f" 2>&1); then
  # On a trunk the version is the one already released until the next release bumps it: npm then read the
  # tarball (the path is right) and refuses only the number. Not on a release tag, and nothing else.
  if ! git describe --exact-match --tags HEAD >/dev/null 2>&1 && [ "${GITHUB_REF_TYPE:-}" != tag ] \
    && printf '%s\n' "$out" | grep -qF "You cannot publish over the previously published versions: $v."; then
    note="read $f; $v is already published (not a release tag)"
  else
    echo "$out"; rm -f "$f"; [ $made = 1 ] && rmdir dist 2>/dev/null; echo "npm publish --dry-run $f failed"; exit 1
  fi
fi
rm -f "$f"; [ $made = 1 ] && rmdir dist 2>/dev/null || true
echo "release tarball path: npm publish --dry-run $note"
