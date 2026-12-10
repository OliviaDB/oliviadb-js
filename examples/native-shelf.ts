// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { NativeClient } from "@olivia-db/client/native";

const address = process.env.OLIVIADB_NATIVE_ADDR;
const key = process.env.OLIVIADB_API_KEY;
if (!address || !key) throw new Error("set OLIVIADB_NATIVE_ADDR and OLIVIADB_API_KEY");
const [host, port] = address.split(":");
const db =
  process.env.OLIVIADB_NATIVE_TLS === "1"
    ? await NativeClient.connectTls(host, Number(port), "token", key, { caFile: process.env.OLIVIADB_CA_FILE })
    : await NativeClient.connectTcp(host, Number(port), "token", key);

try {
  const path = `Shelf/ex${process.pid}`;
  const [status] = await db.write("POST", path, { fields: { label: "Workshop", count: 2 } });
  assert.equal(status, 201);
  try {
    const shelf = (await db.get(path)).toJson(false);
    assert.deepEqual(shelf.fields, { label: "Workshop", count: 2 });
    console.log(shelf.path);
  } finally {
    await db.write("DELETE", path, {});
  }
} finally {
  db.close();
}
