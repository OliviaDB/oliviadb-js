// SPDX-License-Identifier: Apache-2.0
/** A fake `fetch` of a server without transaction handles: `GET /v1/capabilities`, asked once before
 *  the first write (txnid.test.ts), is answered here and is not one of the requests a test counts. */
export function noTxnIds(f: typeof fetch): typeof fetch {
  return (url, init) =>
    (url as string).endsWith("/v1/capabilities")
      ? Promise.resolve(new Response('{"features":[],"limits":{}}', { status: 200 }))
      : f(url, init);
}
