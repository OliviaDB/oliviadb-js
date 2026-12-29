// SPDX-License-Identifier: Apache-2.0
// model-twins.ts over HTTP.
import { after, before } from "node:test";

import { OliviaDbClient } from "../src/index.ts";
import { ModelServer, skip } from "./model-server.ts";
import { DOC, twinCases } from "./model-twins-cases.ts";
import { SHOP, twinTests } from "./model-twins.ts";

let server: ModelServer;
before(async () => {
  if (!skip) server = await ModelServer.start(SHOP.olv());
});
after(async () => server?.close());

let cases: ModelServer;
before(async () => {
  if (!skip) cases = await ModelServer.start(DOC.schema);
});
after(async () => cases?.close());

twinTests(() => new OliviaDbClient({ baseUrl: server.url, apiKey: "k-rw" }), skip);
twinCases(() => new OliviaDbClient({ baseUrl: cases.url, apiKey: "k-rw" }), skip);
