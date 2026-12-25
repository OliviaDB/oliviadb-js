// SPDX-License-Identifier: Apache-2.0
// Does npm trust this job to publish every package of this repository? Exchanges the job's OIDC
// token for a publish token per package (what `npm publish` does) and throws the token away.
// release.yml runs it before anything is built, so that a name without a trusted publisher stops
// the release at its start and not between two uploads. Needs `permissions: id-token: write`.
import { readFileSync } from "node:fs";
import process from "node:process";

const registry = process.env.OLIVIADB_NPM_REGISTRY ?? "https://registry.npmjs.org";
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const names = read("package.json")
  .workspaces.map((w) => read(`${w}/package.json`))
  .filter((p) => !p.private)
  .map((p) => p.name);

async function json(url, init) {
  const res = await fetch(url, init);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function idToken() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  if (!url) throw new Error("no OIDC token in this job (id-token: write)");
  const u = new URL(url);
  u.searchParams.append("audience", "npm:registry.npmjs.org");
  const { body } = await json(u, {
    headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  if (!body.value) throw new Error("GitHub gave no OIDC token");
  return body.value;
}

let refused = 0;
for (const name of names) {
  const url = `${registry}/-/npm/v1/oidc/token/exchange/package/${name.replaceAll("/", "%2f")}`;
  const { status, body } = await json(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${await idToken()}` },
  });
  if (body.token) console.log(`${name}: npm accepts this job`);
  else {
    refused++;
    console.log(
      `::error::${name}: npm refused this job (HTTP ${status} ${body.message ?? ""}); ` +
        `it needs a trusted publisher (RELEASING.md, "A new npm name")`,
    );
  }
}
process.exit(refused ? 1 : 0);
