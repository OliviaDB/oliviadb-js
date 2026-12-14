// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#109: error names, one `catch` for every error the client throws, no Node.js
// built-in imported when the module loads (the HTTP client runs where `fetch` is), `unref()`, an
// AbortSignal that ends a change stream, `Symbol.asyncDispose` (a clean close, what `await using` calls). Against an in-process
// native server that speaks the handshake of spec native-protocol.md section 3.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { ConflictError, NotFoundError, OliviaDbError, OutcomeUnknownError, UnavailableError } from "../src/index.ts";
import { DecodeError, SchemaMismatchError } from "../src/dsl.ts";
import { NativeClient, NativeProtocolError } from "../src/native.ts";

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const b = Buffer.alloc(10 + body.length);
  b.writeUInt32BE(6 + body.length, 0);
  b[4] = op;
  b.writeUInt32BE(stream, 6);
  Buffer.from(body).copy(b, 10);
  return b;
}

/** A native server that completes the handshake and counts what the client sends. */
async function server() {
  const seen: number[] = [];
  const sockets: net.Socket[] = [];
  const srv = net.createServer((s) => {
    sockets.push(s);
    let buf = Buffer.alloc(0);
    let hello = 0;
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
        const f = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + f.length);
        if (hello < 2) {
          if (++hello === 2) {
            const ready = Buffer.concat([Buffer.from([0, 1, 4]), Buffer.from("test"), Buffer.from([0, 0x10, 0, 0, 0])]);
            s.write(frame(0x02, 1, ready));
            s.write(frame(0x04, 1, Buffer.from([1, 0x74, 1, 0x70])));
          }
          continue;
        }
        seen.push(f[0]);
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    port: (srv.address() as net.AddressInfo).port,
    seen,
    close: () => {
      sockets.forEach((s) => s.destroy());
      srv.close();
    },
  };
}

test("errors print with their own name and are all OliviaDbErrors", () => {
  const errors: [Error, string][] = [
    [new NotFoundError(404, { type: "not-found", detail: "x" }), "NotFoundError"],
    [new ConflictError(409, { type: "conflict", detail: "x" }), "ConflictError"],
    [new OutcomeUnknownError(504, { type: "outcome-unknown", detail: "x" }), "OutcomeUnknownError"],
    [new UnavailableError(503, { type: "unavailable", detail: "x" }), "UnavailableError"],
    [new OliviaDbError(500, { detail: "x" }), "OliviaDbError"],
    [new NativeProtocolError("bad frame"), "NativeProtocolError"],
    [new DecodeError("a.b: missing"), "DecodeError"],
    [new SchemaMismatchError("layout"), "SchemaMismatchError"],
  ];
  for (const [e, name] of errors) {
    assert.equal(e.name, name);
    assert.ok(e instanceof OliviaDbError, `${name} is an OliviaDbError`);
    assert.ok(inspect(e).startsWith(name), inspect(e).split("\n")[0]);
  }
  assert.equal(new DecodeError("a.b: missing").message, "a.b: missing");
});

test("the modules of the HTTP client import no Node.js built-in when they load", () => {
  // The native client is Node.js only; the HTTP client and the typed layer must bundle for a
  // browser or an edge runtime. `node:https` and `node:fs` are reached through
  // `process.getBuiltinModule`, when `ca` or `caFile` asks for them.
  for (const f of ["index.ts", "dsl.ts", "text.ts", "pem.ts", "builtin.ts"]) {
    const src = readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), "utf8");
    const bad = src.split("\n").filter((l) => /^\s*(import|export)\b(?!\s+type\b).*from\s+["']node:/.test(l));
    assert.deepEqual(bad, [], `${f} imports a Node.js built-in at load time`);
  }
});

test("unref() lets the process end while the connection is open", async () => {
  // A child process connects and never closes: with unref() it exits by itself, without it
  // it would run for ever (the connection keeps Node.js alive).
  const s = await server();
  const native = fileURLToPath(new URL("../src/native.ts", import.meta.url));
  const run = (unref: boolean) =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [
        "--input-type=module",
        "-e",
        `import { NativeClient } from ${JSON.stringify(native)};
         const c = (await NativeClient.connectTcp("127.0.0.1", ${s.port}, "token", "k")).keepalive(null);
         ${unref ? "c.unref();" : ""}`,
      ]);
      const t = setTimeout(() => {
        child.kill();
        resolve("still running");
      }, 3000);
      child.on("exit", (code) => {
        clearTimeout(t);
        resolve(code === 0 ? "exited" : `exit ${code}`);
      });
    });
  assert.equal(await run(true), "exited");
  assert.equal(await run(false), "still running", "without unref() the open connection keeps the process");
  s.close();
});

test("an AbortSignal ends a change stream, also one that waits", async () => {
  const s = await server();
  const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null);
  const ac = new AbortController();
  const got: unknown[] = [];
  const done = (async () => {
    for await (const ch of c.changes(["Shelf"], "now", { signal: ac.signal })) got.push(ch);
    return "ended";
  })();
  await new Promise((r) => setTimeout(r, 100));
  ac.abort();
  const r = await Promise.race([done, new Promise((r) => setTimeout(() => r("hung"), 3000))]);
  assert.equal(r, "ended", "abort() must end the waiting iteration");
  assert.ok(s.seen.includes(0x06) || s.seen.length > 0);
  c.close();
  s.close();
});

test("await using: a clean close that ends change streams and the socket", async () => {
  const s = await server();
  let iteration: Promise<string> | undefined;
  {
    // What `await using c = ...` does, spelled out: the syntax is not in Node 22's parser, the
    // oldest supported Node (engines), though Symbol.asyncDispose is.
    const c = (await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k")).keepalive(null);
    try {
      iteration = (async () => {
        for await (const _ of c.changes(["Shelf"], "now")) void _;
        return "ended";
      })();
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      await c[Symbol.asyncDispose]();
    }
  }
  assert.equal(await Promise.race([iteration, new Promise((r) => setTimeout(() => r("hung"), 3000))]), "ended");
  const c2 = await NativeClient.connectTcp("127.0.0.1", s.port, "token", "k");
  await c2[Symbol.asyncDispose]();
  assert.ok(c2.closed);
  const e = await c2.get("Shelf/x").catch((x: unknown) => x);
  assert.ok(e instanceof UnavailableError, String(e));
  s.close();
});
