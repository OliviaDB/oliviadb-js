# Contributing to OliviaDB for JavaScript and TypeScript

## Build and test

```sh
./check.sh     # npm ci, build, tsc, ESLint, Prettier, the client's and the adapters' tests against a live server, package contents
```

Before a push and before a release the checks run with `OLIVIADB_REQUIRE_LIVE=1 OLIVIADB_IMAGE=<image of the core under test>`: a test that is skipped then makes the run red, unless `tools/allowed-skips.txt` names it with its reason. OLIVIADB_PYTHON names an interpreter with `oliviadb-langgraph` installed, for the tests across the two languages.

The packages are npm workspaces (`oliviadb-client`, `adapters/*`); Node 22.18 or later
(the tests run `.ts` files directly). Single steps:

```sh
npm ci
npm run build --workspaces          # dist/ (the adapters type-check against the client's declarations)
npm run typecheck --workspaces
npx eslint . && npx prettier --check .
npm test --workspaces               # needs a server, below
```

The tests need an OliviaDB server: `tools/test-server.sh` starts one from a Docker image
(`OLIVIADB_IMAGE`), a core checkout (`OLIVIADB_CORE`), or uses yours
(`OLIVIADB_SERVER_URL` with `OLIVIADB_API_KEY` and `OLIVIADB_ADMIN_KEY`). CI adds the tests
on Node 22, typos, the workflow linters and the sign-off check.

## Framework pins

Every framework a package builds or tests against (`ai`, `@langchain/*`, `@mastra/*`, and the
rest of the dev tools) is an exact version in `package.json`, resolved in `package-lock.json`;
CI installs with `npm ci`, so a framework release cannot break a build by itself. The
`adapters-latest` workflow (daily, and on demand) installs the newest release of each adapter's
frameworks in one job (`npm install --no-save <package>@latest`, nothing is committed) and runs
the adapters' tests. It only reports: it is not a required check. When it fails, read the
failure, fix the adapter or narrow its peer range, and when it is green move the exact versions
(`npm install --save-exact <package>@<version> -w adapters/<name>`), commit the lock file with it.

## What a change needs

* A test that fails before it and passes after it; tests wait for observable state, never
  for a fixed time.
* Expected behaviour from the network API's specification (`oliviadb-spec`,
  `oliviadb-api.openapi.json`), the live server, and the framework's own documentation and
  test utilities, never from what the adapter printed.
* `CHANGELOG.md` updated under "Unreleased" for a user-visible change.
* Signed-off commits (`git commit -s`); pull request titles follow Conventional Commits.
  Contributions are under Apache-2.0 (`LICENSE`).

Report security issues as [`SECURITY.md`](SECURITY.md) says. Everyone taking part follows
the [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
