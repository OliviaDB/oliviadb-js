#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Run the first example of each package README as written, after its own install line
(OliviaDB/oliviadb#1187).

    . tools/test-server.sh && python3 tools/readme_examples.py [directory ...] [--keep]

For each package a new npm project gets exactly what the README's first ``npm install`` line
names (the packages of this checkout, packed, instead of the registry's), then the README's
first TypeScript block runs as a module. The only change to the block is the server's address.
The model APIs are answered by tools/stand_in_model.py, and the example sees no file and no
variable of the person running it. The packages must be built (``npm run build``).
Exit status: the number of packages that failed.
"""

import argparse
import json
import os
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
PACKAGES = ["adapters/ai-sdk", "adapters/langgraph", "adapters/mastra", "oliviadb-dli"]


def first(pattern: str, text: str, what: str) -> str:
    found = re.search(pattern, text, re.M | re.S)
    if not found:
        raise SystemExit(f"no {what}")
    return found[1]


def name_of(directory: str) -> str:
    return str(json.loads((ROOT / directory / "package.json").read_text())["name"])


def pack(directory: str, into: pathlib.Path) -> str:
    out = subprocess.run(
        ["npm", "pack", "--json", "--pack-destination", str(into)],
        cwd=ROOT / directory,
        check=True,
        stdout=subprocess.PIPE,
        text=True,
    ).stdout
    return str(into / json.loads(out[out.index("[") :])[0]["filename"])


def run_one(directory: str, work: pathlib.Path, model: str, packed: dict[str, str]) -> bool:
    readme = (ROOT / directory / "README.md").read_text()
    args = shlex.split(first(r"^npm install (.+?)$", readme, "`npm install` line"), comments=True)
    args = [packed.get(a, a) for a in args]
    # The adapters depend on the client: take this checkout's, not the registry's.
    if directory.startswith("adapters/") and packed["@olivia-db/client"] not in args:
        args.append(packed["@olivia-db/client"])
    (work / "package.json").write_text('{"private": true, "type": "module"}\n')
    if subprocess.run(["npm", "install", "--no-audit", "--no-fund", *args], cwd=work).returncode:
        return False
    example = first(r"^```ts\n(.*?)^```", readme, "```ts block")
    server = os.environ["OLIVIADB_SERVER_URL"]
    (work / "example.ts").write_text(example.replace("https://localhost:8443", server))
    shutil.copytree(ROOT / "tools" / "readme-dli", work / "dli")
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(work),
        "TMPDIR": str(work),
        "OLIVIADB_API_KEY": os.environ["OLIVIADB_API_KEY"],
        "NODE_EXTRA_CA_CERTS": os.environ["OLIVIADB_CA_FILE"],
        "OPENAI_BASE_URL": f"{model}/v1",
        "OPENAI_API_KEY": "stand-in",
        "OPENAI_MODEL": "gpt-4o-mini",
    }
    # The package on the registry carries the DL/I library; a packed checkout is told where it is.
    if "OLIVIADB_DLI_NODE_LIB" in os.environ:
        env["OLIVIADB_DLI_NODE_LIB"] = os.environ["OLIVIADB_DLI_NODE_LIB"]
    try:
        return subprocess.run(["node", "example.ts"], cwd=work, env=env, timeout=300).returncode == 0
    except subprocess.TimeoutExpired:
        print(f"{directory}: the example did not end within 300 s")
        return False


def main() -> int:
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("directory", nargs="*")
    args.add_argument("--keep", action="store_true", help="keep the working directories")
    opts = args.parse_args()
    chosen = opts.directory or PACKAGES
    packs = pathlib.Path(tempfile.mkdtemp(prefix="readme-packs-"))
    stand_in = subprocess.Popen(
        [sys.executable, str(ROOT / "tools" / "stand_in_model.py")], stdout=subprocess.PIPE, text=True
    )
    failed = []
    try:
        assert stand_in.stdout
        model = stand_in.stdout.readline().strip()
        packed = {name_of(d): pack(d, packs) for d in dict.fromkeys(["oliviadb-client", *chosen])}
        for directory in chosen:
            print(f"== {directory}", flush=True)
            work = pathlib.Path(tempfile.mkdtemp(prefix="readme-"))
            ok = run_one(directory, work, model, packed)
            print(f"== {directory}: {'ran' if ok else 'FAILED'}", flush=True)
            if not ok:
                failed.append(directory)
            if opts.keep:
                print(work)
            else:
                shutil.rmtree(work, ignore_errors=True)
    finally:
        stand_in.terminate()
        stand_in.wait()
        shutil.rmtree(packs, ignore_errors=True)
    print(f"ran {len(chosen) - len(failed)}, failed {len(failed)}: {' '.join(failed)}")
    return len(failed)


if __name__ == "__main__":
    sys.exit(main())
