// SPDX-License-Identifier: Apache-2.0
/** A small server that fails on purpose, one way per instance: the faults of the spec's
 *  `transport-errors.md`, over HTTP and the native protocol. */
import { execFileSync } from "node:child_process";
import * as net from "node:net";
import * as tls from "node:tls";
import { readFileSync } from "node:fs";

export const DETAIL = "fault server says no";

/** A throwaway self-signed certificate and its key, for one test run. */
export function certificate(dir: string, name: string, san: string): { pem: string; key: string } {
  const key = `${dir}/${name}.key`;
  const pem = `${dir}/${name}.pem`;
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key].concat([
      "-out",
      pem,
      "-subj",
      `/CN=${san}`,
      "-days",
      "1",
      "-addext",
      `subjectAltName=DNS:${san}`,
    ]),
    { stdio: "ignore" },
  );
  return { pem, key };
}

export async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

const problem = (status: number, retryable: boolean, kind: string) => ({
  type: `https://olivia-db.com/problems/${kind}`,
  status,
  detail: DETAIL,
  retryable,
});

/** fault -> status, retryable, problem kind, Retry-After */
const ANSWERS: Record<string, [number, boolean, string, string?]> = {
  "refused-credential": [401, false, "unauthorized"],
  "503-retry-after": [503, true, "unavailable", "1"],
  "503-bare": [503, true, "unavailable"],
  "503-final": [503, false, "unavailable"],
  // the first copy of a request gets no answer, the next one this
  "lost-then-503-final": [503, false, "unavailable"],
  "lost-then-503": [503, true, "unavailable"],
  "504-then-503": [503, true, "unavailable"],
  ok: [404, false, "not-found"],
};

const str = (s: string): Buffer => Buffer.concat([Buffer.from([Buffer.byteLength(s)]), Buffer.from(s)]);

function frame(op: number, stream: number, body: Buffer): Buffer {
  const h = Buffer.alloc(10);
  h.writeUInt32BE(6 + body.length, 0);
  h[4] = op;
  h.writeUInt32BE(stream, 6);
  return Buffer.concat([h, body]);
}

function errorFrame(stream: number, status: number, retryable: boolean, kind: string): Buffer {
  const p = Buffer.from(JSON.stringify(problem(status, retryable, kind)));
  const head = Buffer.alloc(2);
  head.writeUInt16BE(status);
  const n = p.length;
  const size = n >= 128 ? Buffer.from([(n & 0x7f) | 0x80, n >> 7]) : Buffer.from([n]);
  return frame(0x14, stream, Buffer.concat([head, size, p]));
}

/** `fault` is a row id of the fixture, `ok`, or `stream-error-retryable|final`. */
export class FaultServer {
  connections = 0;
  requests = 0;
  port = 0;
  private readonly held = new Set<net.Socket>();
  private readonly server: net.Server;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  readonly fault: string;
  readonly protocol: "http" | "native";

  private constructor(fault: string, protocol: "http" | "native", cert?: { pem: string; key: string }) {
    this.fault = fault;
    this.protocol = protocol;
    const raw =
      fault === "closed-in-setup" || fault === "setup-timeout" || fault === "tls-to-plain" || fault === "plain-to-tls";
    const take = (c: net.Socket) => {
      this.held.add(c);
      c.on("error", () => {});
      this.serve(c);
    };
    if (cert && !raw) {
      this.server = tls.createServer(
        {
          cert: readFileSync(cert.pem),
          key: readFileSync(cert.key),
          ALPNProtocols: protocol === "native" ? ["oliviadb/1"] : ["http/1.1"],
        },
        take,
      );
      this.server.on("connection", (c: net.Socket) => {
        this.connections++;
        this.held.add(c);
        c.on("error", () => {});
      });
      this.server.on("tlsClientError", () => {});
    } else {
      this.server = net.createServer((c) => {
        this.connections++;
        take(c);
      });
    }
  }

  static async start(
    fault: string,
    protocol: "http" | "native",
    cert?: { pem: string; key: string },
    port = 0,
  ): Promise<FaultServer> {
    const s = new FaultServer(fault, protocol, cert);
    await new Promise<void>((r) => s.server.listen(port, "127.0.0.1", r));
    s.port = (s.server.address() as net.AddressInfo).port;
    return s;
  }

  close(): void {
    for (const t of this.timers) clearTimeout(t);
    for (const c of this.held) c.destroy();
    this.server.close();
  }

  private later(ms: number, f: () => void): void {
    this.timers.push(setTimeout(f, ms));
  }

  private serve(c: net.Socket): void {
    if (this.fault === "setup-timeout") return;
    if (this.fault === "closed-in-setup") c.once("data", () => c.resetAndDestroy());
    else if (this.fault === "tls-to-plain")
      c.once("data", () => c.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
    else if (this.fault === "plain-to-tls") {
      c.once("data", () => c.end(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x32])));
    } else if (this.protocol === "http") this.http(c);
    else this.native(c);
  }

  private http(c: net.Socket): void {
    let buf = Buffer.alloc(0);
    c.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buf.subarray(0, end).toString();
        const length = Number(/content-length: *(\d+)/i.exec(head)?.[1] ?? 0);
        if (buf.length < end + 4 + length) return;
        buf = buf.subarray(end + 4 + length);
        const path = head.split(" ")[1];
        if (path === "/v1/capabilities") {
          this.answer(c, 200, { features: [] });
          continue;
        }
        if (path === "/healthz") {
          this.answer(c, 200, {});
          continue;
        }
        this.requests++;
        this.request(c);
      }
    });
  }

  private request(c: net.Socket): void {
    if (
      this.fault === "reset-after-send" ||
      ((this.fault === "lost-then-503-final" || this.fault === "lost-then-503") && this.requests === 1)
    )
      c.destroy();
    else if (this.fault === "504-then-503" && this.requests === 1)
      this.answer(
        c,
        504,
        {
          type: "https://olivia-db.com/problems/outcome-unknown",
          status: 504,
          detail: "committed on this node, not confirmed by the standby",
          retryable: true,
        },
        undefined,
        "10",
      );
    else if (this.fault === "504-then-503" || this.fault === "lost-then-503")
      this.answer(
        c,
        503,
        {
          type: "https://olivia-db.com/problems/unavailable",
          status: 503,
          detail: "standby behind: durable writes blocked",
          retryable: true,
        },
        undefined,
        "10",
      );
    else if (this.fault === "timeout-after-send") this.later(4000, () => c.destroy());
    else if (this.fault.startsWith("stream-error")) {
      const retry = this.fault.endsWith("retryable");
      const p = retry ? problem(503, true, "shutting-down") : problem(401, false, "unauthorized");
      c.end(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n" +
          `event: started\ndata: {"position":"1"}\n\nevent: error\ndata: ${JSON.stringify(p)}\n\n`,
      );
    } else {
      const [status, retryable, kind, after] = ANSWERS[this.fault];
      this.answer(c, status, problem(status, retryable, kind), after);
    }
  }

  private answer(c: net.Socket, status: number, body: object, after?: string, afterMs?: string): void {
    const b = JSON.stringify(body);
    c.write(
      `HTTP/1.1 ${status} X\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(b)}\r\n` +
        `${after ? `Retry-After: ${after}\r\n` : ""}${afterMs ? `Retry-After-Ms: ${afterMs}\r\n` : ""}\r\n${b}`,
    );
  }

  private native(c: net.Socket): void {
    let buf = Buffer.alloc(0);
    let seen = 0;
    c.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const n = buf.readUInt32BE(0);
        const op = buf[4];
        const stream = buf.readUInt32BE(6);
        buf = buf.subarray(4 + n);
        seen++;
        if (seen === 1) continue; // HELLO
        if (seen === 2) {
          if (this.fault === "refused-credential") {
            c.end(errorFrame(1, 401, false, "unauthorized"));
            return;
          }
          const head = Buffer.from([0, 1]);
          const max = Buffer.alloc(4);
          max.writeUInt32BE(1 << 20);
          c.write(frame(0x02, 1, Buffer.concat([head, str("fault"), max, Buffer.from([0])])));
          c.write(frame(0x04, 1, Buffer.concat([str("t"), str("p")])));
          continue;
        }
        if (op !== 0x10) continue;
        this.requests++;
        if (
          this.fault === "reset-after-send" ||
          ((this.fault === "lost-then-503-final" || this.fault === "lost-then-503") && this.requests === 1)
        )
          c.resetAndDestroy();
        else if (this.fault === "504-then-503" && this.requests === 1) {
          const p = Buffer.from(
            JSON.stringify({
              type: "https://olivia-db.com/problems/outcome-unknown",
              status: 504,
              detail: "committed on this node, not confirmed by the standby",
              retryable: true,
            }),
          );
          const head = Buffer.alloc(2);
          head.writeUInt16BE(504);
          const sz = p.length >= 128 ? Buffer.from([(p.length & 0x7f) | 0x80, p.length >> 7]) : Buffer.from([p.length]);
          c.write(frame(0x14, stream, Buffer.concat([head, sz, p])));
        } else if (this.fault === "504-then-503" || this.fault === "lost-then-503") {
          const p = Buffer.from(
            JSON.stringify({
              type: "https://olivia-db.com/problems/unavailable",
              status: 503,
              detail: "standby behind: durable writes blocked",
              retryable: true,
            }),
          );
          const head = Buffer.alloc(2);
          head.writeUInt16BE(503);
          const sz = p.length >= 128 ? Buffer.from([(p.length & 0x7f) | 0x80, p.length >> 7]) : Buffer.from([p.length]);
          c.write(frame(0x14, stream, Buffer.concat([head, sz, p])));
        } else if (this.fault === "timeout-after-send") this.later(4000, () => c.destroy());
        else {
          const [status, retryable, kind] = ANSWERS[this.fault];
          c.write(errorFrame(stream, status, retryable, kind));
        }
      }
    });
  }
}
