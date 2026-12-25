# SPDX-License-Identifier: Apache-2.0
"""release.yml asks npm for every package before anything is published
(tools/npm_publisher_check.mjs), with GitHub and the registry played by a local server."""

import json
import os
import subprocess
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REFUSE: set[str] = set()
ASKED: list[str] = []


class Fake(BaseHTTPRequestHandler):
    def reply(self, status: int, body: dict) -> None:
        self.send_response(status)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self) -> None:
        self.reply(200, {"value": "id-token"})

    def do_POST(self) -> None:
        name = self.path.rsplit("/", 1)[1].replace("%2f", "/")
        ASKED.append(name)
        self.reply(404, {"message": "not found"}) if name in REFUSE else self.reply(201, {"token": "npm-secret"})

    def log_message(self, *args: object) -> None:
        pass


def published() -> list[str]:
    names = []
    for w in json.loads((ROOT / "package.json").read_text())["workspaces"]:
        p = json.loads((ROOT / w / "package.json").read_text())
        if not p.get("private"):
            names.append(p["name"])
    return names


class Publishers(unittest.TestCase):
    def check(self, refuse: set[str]) -> subprocess.CompletedProcess:
        REFUSE.clear()
        REFUSE.update(refuse)
        ASKED.clear()
        server = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}"
        env = {**os.environ, "OLIVIADB_NPM_REGISTRY": url, "ACTIONS_ID_TOKEN_REQUEST_URL": f"{url}/id?x=1",
               "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "t"}
        try:
            return subprocess.run(["node", "tools/npm_publisher_check.mjs"], cwd=ROOT, env=env,
                                  capture_output=True, text=True, timeout=60)
        finally:
            server.shutdown()
            server.server_close()

    def test_every_published_package_is_asked(self):
        r = self.check(set())
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(ASKED, published())
        self.assertNotIn("npm-secret", r.stdout + r.stderr)
        for name in ("@olivia-db/dli", "@olivia-db/letta-code", "n8n-nodes-oliviadb"):
            self.assertIn(name, ASKED)

    def test_one_refusal_fails_and_the_rest_are_still_asked(self):
        r = self.check({"@olivia-db/dli"})
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("::error::@olivia-db/dli", r.stdout)
        self.assertEqual(ASKED, published())

    def test_it_runs_before_the_build(self):
        workflow = (ROOT / ".github/workflows/release.yml").read_text()
        self.assertIn("node tools/npm_publisher_check.mjs", workflow)
        self.assertRegex(workflow, r"(?m)^  build:\n    needs: publishers$")


if __name__ == "__main__":
    unittest.main()
