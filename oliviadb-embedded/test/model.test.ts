// SPDX-License-Identifier: Apache-2.0
// EntityDb on an embedded database: the model's own tests of children that share a key, and a write
// of one object under an idempotency key, which in process has no header to travel in.
import { DOC, twinCases } from "../../oliviadb-client/test/model-twins-cases.ts";
import { SHOP, twinTests } from "../../oliviadb-client/test/model-twins.ts";
import { Embedded, available } from "../src/index.ts";

const required = process.env.OLIVIADB_REQUIRE_EMBEDDED === "1";
const skip = !required && !available() ? "the embedded library is not found (OLIVIADB_EMBEDDED_LIB)" : false;
const store = skip ? undefined : Embedded.open(SHOP.olv());
process.on("exit", () => store?.close());

twinTests(() => store!.client("t", "app"), skip);

const cases = skip ? undefined : Embedded.open(DOC.schema);
process.on("exit", () => cases?.close());

twinCases(() => cases!.client("t", "app"), skip);
