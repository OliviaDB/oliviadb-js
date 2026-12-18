// SPDX-License-Identifier: Apache-2.0
// LangGraph.js's own checkpointer validation suite (@langchain/langgraph-checkpoint-validation) against
// OliviaDBSaver on a real oliviadb-server (OLIVIADB_SERVER_URL, OLIVIADB_API_KEY; skipped without).
// Run with vitest: `npm run test:validation`. Each checkpointer gets its own root, so the instances are isolated.
import { randomUUID } from "node:crypto";
import { describe } from "vitest";
import { validate } from "@langchain/langgraph-checkpoint-validation";
import { OliviaDbClient } from "@olivia-db/client";
import { OliviaDBSaver } from "../src/index.ts";

const url = process.env.OLIVIADB_SERVER_URL;

if (!url) {
  describe.skip("OliviaDBSaver validation (OLIVIADB_SERVER_URL not set)", () => {});
} else {
  validate({
    checkpointerName: "OliviaDBSaver",
    createCheckpointer: () =>
      new OliviaDBSaver(new OliviaDbClient({ baseUrl: url, apiKey: process.env.OLIVIADB_API_KEY }), {
        root: ["lgjs-validation", randomUUID()],
      }),
  });
}
