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
out=$(npm publish --dry-run --access public "$f" 2>&1) || { echo "$out"; rm -f "$f"; [ $made = 1 ] && rmdir dist 2>/dev/null; echo "npm publish --dry-run $f failed"; exit 1; }
rm -f "$f"; [ $made = 1 ] && rmdir dist 2>/dev/null || true
echo "release tarball path: npm publish --dry-run accepts $f"
