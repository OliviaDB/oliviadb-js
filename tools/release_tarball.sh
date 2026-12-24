#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# The tarball `npm pack` made of the workspace $1 in dist/ (the release workflow's build job):
# dist/olivia-db-embedded-0.6.12.tgz for oliviadb-embedded. Prints its path as ./dist/..., because npm reads dist/x.tgz as a GitHub
# shorthand and fails on a git fetch (tools/check_release_tarball.sh).
set -eu
w=$1
base=$(node -p "require('./$w/package.json').name.replace('@', '').replace('/', '-')")
v=$(node -p "require('./$w/package.json').version")
f="dist/$base-$v.tgz"
[ -f "$f" ] || { echo "release_tarball: $f is not there" >&2; exit 1; }
echo "./$f"
