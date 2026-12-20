# SPDX-License-Identifier: Apache-2.0
"""The Python half of test/cross.test.ts: `write ROOT` saves a thread and a store item with
oliviadb-langgraph; `read ROOT` checks what the JavaScript half saved. Needs OLIVIADB_SERVER_URL,
OLIVIADB_API_KEY and oliviadb-langgraph installed (OLIVIADB_PYTHON names the interpreter)."""

import os
import sys

from oliviadb import OliviaDbClient
from oliviadb_langgraph import JsonSerde, OliviaDBSaver, OliviaDBStore

mode, root = sys.argv[1], sys.argv[2]
c = OliviaDbClient(os.environ["OLIVIADB_SERVER_URL"], api_key=os.environ["OLIVIADB_API_KEY"])
saver = OliviaDBSaver(c, root=("xlang", root), serde=JsonSerde())
store = OliviaDBStore(c, root=("xlang-store", root))
cfg = {"configurable": {"thread_id": "t-é", "checkpoint_ns": ""}}
sub = {"configurable": {"thread_id": "t-é", "checkpoint_ns": "child:1"}}
META = {"source": "loop", "step": 1, "parents": {}}


def ck(i, values, versions):
    return {"v": 4, "id": f"00000000-0000-0000-0000-00000000000{i}", "ts": f"2026-01-0{i}T00:00:00+00:00",
            "channel_values": values, "channel_versions": versions, "versions_seen": {"node": {"a": "1"}}}


if mode == "write":
    r1 = saver.put(cfg, ck(1, {"a": "py-one", "big": "x" * 600_000}, {"a": "1", "big": "1"}), META, {"a": "1", "big": "1"})
    saver.put_writes(r1, [("a", "py-write"), ("__error__", {"e": 1})], "task-1", "p")
    saver.put(r1, ck(2, {"a": "py-two"}, {"a": "2", "big": "1"}), {**META, "step": 2, "run_id": "run-py"}, {"a": "2"})
    saver.put(sub, ck(3, {"z": 1}, {"z": "1"}), META, {"z": "1"})
    store.put(("users", "é"), "k1", {"text": "written by python", "n": 1})
elif mode == "read":
    t = saver.get_tuple(cfg)
    assert t.checkpoint["id"].endswith("2"), t.checkpoint["id"]
    assert t.checkpoint["channel_values"] == {"a": "js-two", "big": "y" * 600_000}, t.checkpoint["channel_values"].keys()
    assert t.metadata["step"] == 2 and t.metadata["run_id"] == "run-js", t.metadata
    assert t.parent_config["configurable"]["checkpoint_id"].endswith("1")
    first = saver.get_tuple(t.parent_config)
    assert sorted(first.pending_writes) == [("task-js", "a", "js-write"), ("task-js", "b", {"n": [1, 2]})], first.pending_writes
    assert [x.checkpoint["id"][-1] for x in saver.list(cfg)] == ["2", "1"]
    assert saver.get_tuple(sub).checkpoint["channel_values"] == {"z": 2}
    it = store.get(("users", "é"), "k2")
    assert it.value == {"text": "written by javascript", "n": 2}, it
    assert [r.key for r in store.search(("users",), filter={"n": 2})] == ["k2"]
    assert store.list_namespaces(prefix=("users",)) == [("users", "é")]
elif mode in ("interrupt", "fail"):
    # A real LangGraph graph run by Python: `interrupt` stops after asking, `fail` stops at a node that raises.
    # The JavaScript half builds the same graph and goes on (OliviaDB/oliviadb#546).
    import operator
    from typing import Annotated, TypedDict

    from langgraph.graph import END, START, StateGraph
    from langgraph.types import interrupt

    class S(TypedDict, total=False):
        said: Annotated[list[str], operator.add]

    def boom(s):
        raise ValueError("tail")

    g = StateGraph(S)
    g.add_node("ask", (lambda s: {"said": [interrupt("approve?")]}) if mode == "interrupt" else boom)
    g.add_edge(START, "ask")
    g.add_edge("ask", END)
    app = g.compile(checkpointer=OliviaDBSaver(c, root=("xlang", root), serde=JsonSerde()))
    run = {"configurable": {"thread_id": "t-graph"}}
    if mode == "interrupt":
        assert app.invoke({"said": ["q"]}, run)["__interrupt__"][0].value == "approve?"
    else:
        try:
            app.invoke({"said": ["q"]}, run)
        except ValueError:
            pass
        else:
            raise AssertionError("the node did not raise")
else:
    raise SystemExit(f"unknown mode {mode}")
print("ok", mode)
