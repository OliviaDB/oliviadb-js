// SPDX-License-Identifier: Apache-2.0
// OliviaDB/oliviadb#379: STARTED, the acknowledgement of a change stream (spec native-protocol.md 3:
// HELLO option `change_started=1`, opcode 0x18; 4, "Starting a change stream"; HTTP: the `started`
// event). The fake servers fix a stream's start 300 ms after they read the request, as a server that
// resolves `now` late does: a client that returned before the acknowledgement and wrote at once would
// write before the start and miss it. Against a server without the acknowledgement the start is
// reported as unconfirmed.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { OliviaDbClient } from "../src/index.ts";
import { NativeClient } from "../src/native.ts";

const LATE = 300;
const timers: ReturnType<typeof setTimeout>[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function frame(op: number, stream: number, body: Uint8Array): Buffer {
  const b = Buffer.alloc(10 + body.length);
  b.writeUInt32BE(6 + body.length, 0);
  b[4] = op;
  b.writeUInt32BE(stream, 6);
  Buffer.from(body).copy(b, 10);
  return b;
}

async function nativeServer(ack: boolean) {
  const log: number[] = [];
  const hellos: Buffer[] = [];
  const sockets: net.Socket[] = [];
  const srv = net.createServer((s) => {
    sockets.push(s);
    let buf = Buffer.alloc(0);
    let n = 0;
    s.on("error", () => {});
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
        const f = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + f.length);
        if (n < 2) {
          if (n++ === 0) hellos.push(Buffer.from(f));
          if (n === 2) {
            const opt = ack ? [1, 14, ...Buffer.from("change_started"), 1, 0x31] : [0];
            s.write(
              frame(
                0x02,
                1,
                Buffer.concat([
                  Buffer.from([0, 1, 4]),
                  Buffer.from("test"),
                  Buffer.from([0, 0x10, 0, 0]),
                  Buffer.from(opt),
                ]),
              ),
            );
            s.write(frame(0x04, 1, Buffer.from([1, 0x74, 1, 0x70])));
          }
          continue;
        }
        if (f[0] === 0x10) {
          const stream = f.readUInt32BE(2);
          timers.push(
            setTimeout(() => {
              if (s.destroyed) return;
              const start = log.length;
              if (ack) s.write(frame(0x18, stream, Buffer.from([String(start).length, ...Buffer.from(String(start))])));
              let sent = start;
              const t = setInterval(() => {
                while (sent < log.length) {
                  s.write(frame(0x15, stream, Buffer.from([0])));
                  sent++;
                }
              }, 20);
              timers.push(t);
              s.on("close", () => clearInterval(t));
            }, LATE),
          );
        }
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    port: (srv.address() as net.AddressInfo).port,
    log,
    hellos,
    close: () => {
      timers.splice(0).forEach((t) => clearInterval(t));
      sockets.forEach((s) => s.destroy());
      srv.close();
    },
  };
}

test("native: a write right after the watch returns is delivered, and HELLO offers change_started", async () => {
  const srv = await nativeServer(true);
  const c = await NativeClient.connectTcp("127.0.0.1", srv.port, "token", "k");
  try {
    const st = await c.changesStarted(["Shelf"], "now");
    assert.ok(srv.hellos[0].toString("latin1").includes("change_started"));
    assert.equal(st.start, "0");
    assert.equal(st.startConfirmed, true);
    srv.log.push(1);
    const r = await Promise.race([st.next(), sleep(5000).then(() => "timeout")]);
    assert.notEqual(r, "timeout", "the write made after the call returned is on the stream");
    assert.equal((r as IteratorResult<unknown>).done, false);
    await st.return();
  } finally {
    c.close();
    srv.close();
  }
});

test("native: a server without STARTED leaves the start unconfirmed, and the stream works as before", async () => {
  const srv = await nativeServer(false);
  const c = await NativeClient.connectTcp("127.0.0.1", srv.port, "token", "k");
  try {
    const t = Date.now();
    const st = await c.changesStarted(["Shelf"], "now");
    assert.ok(Date.now() - t < LATE, "no wait for an acknowledgement that will not come");
    assert.equal(st.start, null);
    assert.equal(st.startConfirmed, false);
    await sleep(LATE + 50);
    srv.log.push(1);
    assert.equal((await st.next()).done, false);
    await st.return();
  } finally {
    c.close();
    srv.close();
  }
});

function sseServer(ack: boolean) {
  const log: number[] = [];
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.flushHeaders();
    timers.push(
      setTimeout(() => {
        if (res.destroyed) return;
        const start = log.length;
        if (ack) res.write(`event: started\ndata: {"position": "${start}"}\n\n`);
        let sent = start;
        const t = setInterval(() => {
          while (sent < log.length) {
            sent++;
            res.write(`id: ${sent}\nevent: change\ndata: {"position": "${sent}"}\n\n`);
          }
        }, 20);
        timers.push(t);
        res.on("close", () => clearInterval(t));
      }, LATE),
    );
  });
  return new Promise<{ url: string; log: number[]; close: () => void }>((r) =>
    srv.listen(0, "127.0.0.1", () =>
      r({
        url: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`,
        log,
        close: () => {
          timers.splice(0).forEach((t) => clearTimeout(t));
          srv.closeAllConnections();
          srv.close();
        },
      }),
    ),
  );
}

test("http: the event stream waits for started; a write right after is delivered", async () => {
  const srv = await sseServer(true);
  try {
    const c = new OliviaDbClient({ baseUrl: srv.url, apiKey: "k" });
    const st = await c.changeStream(["Shelf"], "now");
    assert.equal(st.start, "0");
    assert.equal(st.startConfirmed, true);
    srv.log.push(1);
    const r = await st.events.next();
    assert.equal(r.done, false);
    assert.equal((r.value as { event: string }).event, "change", "started is not delivered as an event");
    await st.close();
  } finally {
    srv.close();
  }
});

test("http: a server that sends no started event is unconfirmed after the wait", async () => {
  const srv = await sseServer(false);
  try {
    const c = new OliviaDbClient({ baseUrl: srv.url, apiKey: "k" });
    const st = await c.changeStream(["Shelf"], "now", { startedWaitMs: 100 });
    assert.equal(st.start, null);
    assert.equal(st.startConfirmed, false);
    await st.close();
  } finally {
    srv.close();
  }
});
