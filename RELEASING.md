<!-- SPDX-License-Identifier: Apache-2.0 -->
# Releasing OliviaDB for JavaScript

A release is a tag `vX.Y.Z` on `main`, the same version as the core release it goes with.

It is tagged after the core release has published its GitHub Release (its native libraries come from there), without waiting for the core's images. The workflow first waits for the `ci` run of that commit on `main` (job `ci-green`) and publishes nothing if it did not succeed.

1. `./check.sh` green on `main` against the core release it goes with (`OLIVIADB_CORE`).
2. Set the version to X.Y.Z (`version` in `oliviadb-client/package.json`, `adapters/ai-sdk/package.json`, `adapters/langgraph/package.json`, `adapters/mastra/package.json`) and move the `[Unreleased]` section of `CHANGELOG.md`
   to `[X.Y.Z] - YYYY-MM-DD`: the release notes are taken from it. Commit (`git commit -s`).
3. `git tag -s vX.Y.Z -m "OliviaDB for JavaScript X.Y.Z"` and `git push origin vX.Y.Z`.
4. The tag runs `.github/workflows/release.yml`: the packages (`npm pack`), `SHA256SUMS` and an SPDX SBOM on a GitHub Release; then `@olivia-db/client`, `@olivia-db/embedded`, `@olivia-db/ai-sdk`, `@olivia-db/langgraph` and `@olivia-db/mastra` on npm with provenance by trusted publishing (no token, environment `npm`) when the repository variable `OLIVIADB_NPM_PUBLISH` is `true`.
5. Check the GitHub Release (archives, `SHA256SUMS`, SBOM) and the registry.

## npm, the first time (0.1.0)

npm's trusted publishing is configured on a package that exists, so the owner publishes
0.1.0 of each package by hand, under their own login (the `@olivia-db` scope must be theirs):

```sh
git checkout v0.1.0
npm ci && npm run -s build --workspaces
npm login                   # the owner's npm account
for w in oliviadb-client adapters/ai-sdk adapters/langgraph adapters/mastra; do
  npm publish --workspace "$w" --access public
done
```

Then, on npmjs.com, for each of the five packages, Settings, Trusted publishing: GitHub
Actions, organization or user `OliviaDB`, repository `oliviadb-js`, workflow `release.yml`,
environment `npm`. Create the environment `npm` on the repository. Set the repository variable
`OLIVIADB_NPM_PUBLISH=true`; from 0.1.1 on the tag publishes (with provenance). For 0.1.0 leave
it unset when pushing the tag.

A package added later (`@olivia-db/embedded` in 0.6.0) goes the same way: its first version by hand
from the tarball the release built (`gh run download`, then `npm publish ./olivia-db-NAME-X.Y.Z.tgz
--access public`), then its trusted publisher, and the package goes into the publish loop of
`release.yml` (`tools/check_publish_list.py` fails when it is missing).
