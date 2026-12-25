#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Every published workspace is in the release workflow's npm publish loop.

0.6.0 shipped @olivia-db/embedded on the GitHub Release but never on npm: the pack loop
named it, the publish loop did not. This check fails when a workspace that is not private
is missing from a `for w in ...; do` line that runs `npm publish`.
"""
import json
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".")
workspaces = json.loads((root / "package.json").read_text())["workspaces"]
published = [w for w in workspaces if not json.loads((root / w / "package.json").read_text()).get("private")]
wf = (root / ".github/workflows/release.yml").read_text()
loops = re.findall(r"for w in ([^;]+); do\n\s*npm publish", wf)
if not loops:
    sys.exit("release.yml: no npm publish loop found")
bad = 0
# 0.6.1 published @olivia-db/embedded from a new checkout, without the native addons the build job
# put into the tarball (OliviaDB/oliviadb#534): the publish job publishes the packed tarballs.
if re.search(r"npm publish\s+--workspace", wf):
    print("release.yml: npm publish --workspace packs a fresh checkout; publish the tarballs of dist/", file=sys.stderr)
    bad = 1
for loop in loops:
    missing = sorted(set(published) - set(loop.split()))
    if missing:
        print(f"release.yml: the npm publish loop misses {', '.join(missing)}", file=sys.stderr)
        bad = 1
# `npm pack` in the release workflow builds only what a `prepack` script builds: without one a package
# that ships dist/ is packed empty (n8n-nodes-oliviadb before 0.7.0 was released).
for w in published:
    manifest = json.loads((root / w / "package.json").read_text())
    if "dist" in manifest.get("files", []) and "prepack" not in manifest.get("scripts", {}):
        print(f"{w}/package.json: ships dist/ and has no prepack script", file=sys.stderr)
        bad = 1
sys.exit(bad)
