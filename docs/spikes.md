# Phase 0 spike findings

Date: 2026-11-30. Environment: Linux x64, Node 22.23.5 (via mise), `@salesforce/cli` 2.159.7.

## 1. Native modules under the sf CLI: risk mitigated
- `sf plugins link packages/plugin` followed by `sf exfil diag` loads both native modules inside the sf CLI process:
  - `better-sqlite3-multiple-ciphers` 13.1.1, which reports SQLite 3.54.1 (default cipher `chacha20`)
  - `@duckdb/node-api` 2.0.0-r.1, which reports DuckDB v2.0.0
- **Why the ABI risk is low:**
  - `better-sqlite3-multiple-ciphers` is a Node-API (N-API) addon. It ships `prebuilds/` for linux (glibc and musl) x64/arm64, darwin x64/arm64 and win32 x64/arm64, and sets `"gypfile": false`. npm therefore never compiles it, and N-API is stable across Node versions.
  - DuckDB ships each platform as an optional package (`@duckdb/node-bindings-<platform>`) with no install script.
- **pnpm gotcha:** don't list `better-sqlite3-multiple-ciphers` in `onlyBuiltDependencies`. pnpm then runs `node-gyp rebuild` even though `gypfile` is false, and that fails without a toolchain. `onlyBuiltDependencies` is empty.
- **Still to verify:** a real `sf plugins install` from a packed tarball on macOS and Windows. The CI matrix covers unit tests there once the repo is pushed.

## 2. Encryption: both work as the plan assumed
- **DuckDB:** `ATTACH 'f.duckdb' AS e (ENCRYPTION_KEY '<passphrase>')` works in DuckDB 2.0.
  - Opening without a key gives `Catalog Error: Cannot open encrypted database`.
  - A wrong key gives `Wrong encryption key used to open the database file`.
  - The file header is unreadable.
- **SQLite:** with `better-sqlite3-multiple-ciphers`, run `PRAGMA cipher='sqlcipher'`, then `PRAGMA legacy=4`, then `PRAGMA key='<passphrase>'`.
  - This produces a SQLCipher v4-compatible file that DB Browser for SQLite and `sqlcipher` can open.
  - Without the key: `file is not a database`.
  - We use the SQLCipher scheme rather than the default chacha20, so users can open the file with common tools.

## 3. Bulk API 2.0 result retention: 7 days
- Query job results can be retrieved for **7 days after the job completes**. After that, the job and its results are deleted ([limits cheat sheet](https://developer.salesforce.com/docs/platform/salesforce-app-limits-cheatsheet/guide/salesforce-app-limits-platform-bulkapi.html)).
- **Resume rule:** if a journalled Bulk job is older than about 6.5 days, or `GET /jobs/query/{id}` returns 404, re-run the object.
- Other limits:
  - A single results request times out after 20 minutes.
  - The org can produce at most 1 TB of Bulk 2.0 query results per rolling 24 hours (`DailyBulkV2QueryFileStorageMB` in `/limits`).
  - `DELETE /jobs/query/{id}` works only in the `JobComplete`, `Aborted` or `Failed` states (API 47.0+).

## 4. Plugin signing: a third-party signed plugin is NOT possible (plan change)
- `@salesforce/plugin-trust` 4.1.4, bundled with the CLI, only provides `plugins trust verify` and `plugins trust allowlist add|list|remove`. **There is no `sign` command.** The old signing tool was the separate `@salesforce/sfdx-trust` package.
- Verification reads `sfdx.publicKeyUrl` and `sfdx.signatureUrl` from the package's npm metadata. It **only accepts those URLs on `developer.salesforce.com` or `cli-assets.heroku.com`** (`ALLOWED_SIGNING_HOSTNAMES` in `lib/shared/installationVerification.js`). The env var `SFDX_ALLOW_ALL_SALESFORCE_CERTSIG_HOSTING=true` widens that only to `*.salesforce.com`.
- So a plugin we sign and host on GitHub will always fail verification.
- **New release approach:**
  - Publish unsigned to npm with **npm provenance** (`npm publish --provenance` from GitHub Actions), which links each release to its source commit.
  - Document `sf plugins trust allowlist add --name sf-exfil` (or accepting the "not digitally signed" prompt once).
  - Optionally publish a SHA-256 of the tarball in the GitHub Release notes.

## 5. Bundled Node version in the sf installer
- The npm package metadata doesn't state which Node version the standalone installers bundle. Because both native modules are ABI-independent (see 1), this no longer blocks us. Record `node` and `abi` from `sf exfil diag` on the first installer-based test.

## Pending: needs a Developer Edition org (`sf org login web -a sfx-dev`)
- Auth reuse through `Org.create` and `getConnection()`, including token refresh after the access token expires.
- Behaviour with a restricted user (no View All Data).
- Bulk 2.0 streaming Account → CSV and → DuckDB, and recording scrubbed fixtures.
