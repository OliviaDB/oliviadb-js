// SPDX-License-Identifier: Apache-2.0
// Proposals through the native protocol client (core docs/proposals.md; tools/test-server.sh:
// OLIVIADB_NATIVE_ADDR, OLIVIADB_PROPOSER_KEY, a key of the agent profile sdk-proposer, and
// OLIVIADB_APPROVER_KEY, a key of the service profile sdk-approver, which approves its
// proposals; schema tools/sdk.olv). Expected values follow from the profiles and the requests
// made: a proposal changes nothing until approved, approval applies it, a record changed since
// makes it stale (409), a rejection needs a reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NativeClient } from "../src/native.ts";
import { OliviaDbError } from "../src/index.ts";

const addr = process.env.OLIVIADB_NATIVE_ADDR;
const keys = [process.env.OLIVIADB_PROPOSER_KEY, process.env.OLIVIADB_APPROVER_KEY, process.env.OLIVIADB_API_KEY];
const skip = addr && keys.every((k) => k) ? false : "OLIVIADB_NATIVE_ADDR and the proposal keys are not set: NOT run";

function connect(key: string): Promise<NativeClient> {
  const [host, port] = addr!.split(":");
  return process.env.OLIVIADB_NATIVE_TLS === "1"
    ? NativeClient.connectTls(host, Number(port), "token", key, { caFile: process.env.OLIVIADB_CA_FILE })
    : NativeClient.connectTcp(host, Number(port), "token", key);
}

const status = (code: number) => (e: unknown) => e instanceof OliviaDbError && e.status === code;

test("submit, inspect, approve, reject, stale, withdraw", { skip }, async () => {
  const [agent, approver, app] = await Promise.all(keys.map((k) => connect(k!)));
  try {
    const shelf = `Shelf/pr${process.pid}`;
    assert.equal((await app.write("POST", shelf, { fields: { label: "old", count: 1 } }))[0], 201);
    const label = async () => ((await app.get(shelf)).toJson(false) as { fields: { label: string } }).fields.label;
    const update = (v: string) => ({ op: "update", path: shelf, fields: { label: v } });
    const p = (await agent.proposalSubmit("relabel", [update("new")])) as {
      id: string;
      status: string;
      author: string;
    };
    assert.deepEqual([p.status, p.author], ["pending", "sdk-proposer"]);
    assert.equal(await label(), "old");
    const g = (await approver.getProposal(p.id)) as {
      ops: { changes: { label: { from: string; to: string } } }[];
      applies: unknown;
    };
    assert.deepEqual([g.ops[0].changes.label.from, g.ops[0].changes.label.to, g.applies], ["old", "new", { ok: true }]);
    const listed = (await approver.proposals({ limit: 1000 })) as { proposals: { id: string }[] };
    assert.ok(listed.proposals.some((x) => x.id === p.id));
    await assert.rejects(agent.approveProposal(p.id), status(403)); // the proposer does not approve
    await assert.rejects(app.getProposal(p.id), status(404)); // the application's profile does not see it
    assert.equal(((await approver.approveProposal(p.id, "ok")) as { status: string }).status, "approved");
    assert.equal(await label(), "new");
    // A rejection says why.
    const q = (await agent.proposalSubmit("again", [update("rejected")], "1d")) as { id: string };
    await assert.rejects(approver.rejectProposal(q.id, ""), status(422));
    assert.equal(((await approver.rejectProposal(q.id, "no")) as { status: string }).status, "rejected");
    assert.equal(await label(), "new");
    // Stale: the record changed after the proposal read it.
    const s = (await agent.proposalSubmit("stale", [update("late")])) as { id: string };
    assert.equal((await app.write("PATCH", shelf, { fields: { label: "meanwhile" } }))[0], 200);
    await assert.rejects(approver.approveProposal(s.id), status(409));
    assert.equal(await label(), "meanwhile");
    assert.equal(((await agent.getProposal(s.id)) as { status: string }).status, "stale");
    const w = (await agent.proposalSubmit("oops", [update("x")])) as { id: string };
    assert.equal(((await agent.withdrawProposal(w.id, "mistake")) as { status: string }).status, "withdrawn");
  } finally {
    agent.close();
    approver.close();
    app.close();
  }
});
