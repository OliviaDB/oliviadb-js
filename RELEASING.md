<!-- SPDX-License-Identifier: Apache-2.0 -->
# Releasing OliviaDB for JavaScript

A release is a tag `vX.Y.Z` on `main`, the same version as the core release it goes with.

It is tagged after the core release has published its GitHub Release (its native libraries come from there), without waiting for the core's images. The workflow first waits for the `ci` run of that commit on `main` (job `ci-green`) and publishes nothing if it did not succeed.

1. `./check.sh` green on `main` against the core release it goes with (`OLIVIADB_CORE`).
2. Set the version to X.Y.Z (`version` in the `package.json` of every workspace) and move the `[Unreleased]` section of `CHANGELOG.md`
   to `[X.Y.Z] - YYYY-MM-DD`: the release notes are taken from it. Run `npm run build -w @olivia-db/client`, which
   writes `oliviadb-client/src/version.ts` (`VERSION`) from `package.json`, and commit it with the rest (`git commit -s`).
   `check.sh` and the release fail when the committed file is stale.
3. `git tag -s vX.Y.Z -m "OliviaDB for JavaScript X.Y.Z"` and `git push origin vX.Y.Z`.
4. The tag runs `.github/workflows/release.yml`. First it asks npm whether it trusts the workflow for every package (`tools/npm_publisher_check.mjs`): a missing trusted publisher stops the run before anything is built. Then the packages (`npm pack`; `@olivia-db/embedded` and `@olivia-db/dli` with the libraries of the core's release), `SHA256SUMS` and an SPDX SBOM on a GitHub Release, and every workspace that is not private on npm with provenance by trusted publishing (no token, environment `npm`) when the repository variable `OLIVIADB_NPM_PUBLISH` is `true`. Running the workflow by hand only does the first step.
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

## A new npm name

npm configures a trusted publisher on a package that exists, so the owner first publishes a
placeholder of the new name by hand (version `0.0.0-stage`, `npm publish --access public --tag
stage`), then on npmjs.com, the package, Settings, Trusted publishing: GitHub Actions with the
values above, `npm publish` allowed. npm drops a new trusted publisher that does not publish
within 2 days (https://docs.npmjs.com/trusted-publishers), so this is done just before the tag.
The package goes into the loops of `release.yml` (`tools/check_publish_list.py` fails when it is
missing).

Before the release branch is pushed, run `python3 tools/check_carried_entries.py` (after `git fetch origin`):
it lists the entries of the section being released that are also under `Unreleased` of the newest
`next-*` branch. For each, either find its change in the release or remove the entry; confirmed
ones go into `tools/carried-entries-confirmed.txt`. `check.sh` runs it on a `release-*` branch.
