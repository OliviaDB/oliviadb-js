# SPDX-License-Identifier: Apache-2.0
"""The release publishes only what a release tag names, and only what the core's release built."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = (ROOT / ".github/workflows/release.yml").read_text()


class ReleaseWorkflowTest(unittest.TestCase):
    def test_no_ref_typed_at_dispatch_is_checked_out_or_published(self):
        self.assertNotIn("inputs.tag", WORKFLOW)

    def test_every_run_is_of_a_tag_on_main(self):
        gate = WORKFLOW[WORKFLOW.index("\n  ci-green:"):WORKFLOW.index("The ci run of this commit on main succeeded")]
        self.assertIn("refs/tags/v[0-9]*", gate)
        self.assertIn("compare/main...$GITHUB_SHA", gate)
        self.assertNotIn("if:", gate, "the guard is for a run by hand too")


@unittest.skipUnless((ROOT / "tools/natives.sh").exists(), "no natives.sh")
class NativesTest(unittest.TestCase):
    def test_an_archive_without_the_cores_attestation_is_not_unpacked(self):
        with tempfile.TemporaryDirectory() as t:
            t = Path(t)
            (t / "tools").mkdir()
            shutil.copy(ROOT / "tools/natives.sh", t / "tools/natives.sh")
            (t / "bin").mkdir()
            # A gh that downloads an archive with a matching SHA256SUMS, and knows no attestation.
            (t / "bin/gh").write_text('''#!/bin/sh
echo "$*" >> "$LOG"
[ "$1" = attestation ] && exit 1
while [ $# -gt 0 ]; do case $1 in --dir) d=$2 ;; --pattern) p=$2 ;; esac; shift; done
case $p in
SHA256SUMS) : ;;
*) echo not-a-tar > "$d/$p"; (cd "$d" && shasum -a 256 "./$p" >> SHA256SUMS) ;;
esac
''')
            (t / "bin/gh").chmod(0o700)
            (t / "bin/tar").write_text('#!/bin/sh\ntouch "$LOG.unpacked"\n')
            (t / "bin/tar").chmod(0o700)
            env = {**os.environ, "PATH": f"{t / 'bin'}:{os.environ['PATH']}", "LOG": str(t / "log")}
            r = subprocess.run(["sh", str(t / "tools/natives.sh"), "9.9.9"], env=env, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(r.returncode, 0)
            self.assertFalse((t / "log.unpacked").exists(), "the archive was unpacked")
            self.assertIn("attestation verify", (t / "log").read_text())
            self.assertIn("--source-ref refs/tags/v9.9.9", (t / "log").read_text())
