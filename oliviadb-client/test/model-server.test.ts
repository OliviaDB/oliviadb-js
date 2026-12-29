// SPDX-License-Identifier: Apache-2.0
// The model tests' server starts although its first port is taken before it binds.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ModelServer } from "./model-server.ts";

const skip = process.env.OLIVIADB_SERVER_BIN ? false : "OLIVIADB_SERVER_BIN not set";

test("a port taken before the server binds is not the end", { skip }, async () => {
  const taken = createServer();
  await new Promise<void>((done) => taken.listen(0, "127.0.0.1", done));
  const busy = (taken.address() as AddressInfo).port;
  const free = ModelServer.freePort;
  let first = true;
  ModelServer.freePort = async () => {
    if (!first) return free();
    first = false;
    return busy;
  };
  try {
    const server = await ModelServer.start("schema s version 1\n");
    assert.ok(!server.url.endsWith(`:${busy}`), server.url);
    await server.close();
  } finally {
    ModelServer.freePort = free;
    taken.close();
  }
});
