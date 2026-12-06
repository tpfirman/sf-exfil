# sf-exfil — Design & Implementation Plan

## Context
Admins need to export all or some business data from a Salesforce org without paid tools, without dev-only libraries, and without registering a Connected App or External Client App (ECA). Nothing on the market combines **admin UI + SF CLI auth + automatic discovery + DB output**. This plan covers a greenfield, MIT-licensed tool.

I couldn't open the repo (`tpfirman/sf-exfil`): it's private and not linked to this session, or it's empty. So this plan assumes we're starting from scratch.

**Decisions made with you:**
- Delivered as an **sf CLI plugin** with a **local web UI**
- Engine in **Node/TypeScript**
- MVP outputs: **zipped CSV + DuckDB + SQLite**
- Target scale: **1M–50M records** per object
- **Files and attachments are in the MVP**
- Column typing is **user-selectable** (typed or text)
- Discovery uses **smart defaults**
- Licence: **MIT**

---

## 1. Feasibility: reusing SF CLI auth

**Prerequisite (documented, not our problem):** the user must already have the **Salesforce CLI installed, working, and authenticated to the target org** (`sf org login web`). If `sf org display -o <alias>` fails, sf-exfil doesn't support that setup. Problems with the CLI's own connected app or org policies are fixed in Salesforce or the CLI, not in this tool.

**Verdict: feasible.** In a plugin, `Org.create({ aliasOrUsername })` followed by `org.getConnection()` from `@salesforce/core` returns a jsforce `Connection`. It reads the CLI's existing auth (`~/.sfdx`) and **refreshes the access token itself**. No new app and no token copying. (`sf org display --json` also works, but it gives a raw token with no refresh, so it's the fallback only.)

**Risks and limits:**
| # | Risk | Mitigation |
|---|---|---|
| 1 | **Visibility = the logged-in user.** Sharing and field-level security apply, so a non-admin gets a partial export with no error. | Pre-flight check for `View All Data` and `API Enabled`. Warn clearly if missing. |
| 2 | Auth breaks mid-run (session timeout, revoked token). | Show the auth error in plain English and say "re-run `sf org login web`". The run can resume afterwards. |
| 3 | Native modules (DuckDB, SQLite) must match the sf CLI's bundled Node ABI. | Use libraries that ship prebuilt binaries. Install-test on Windows, macOS and Linux in Phase 0. |

**Tokens:** pulled from the CLI at run start, held in memory only, and dropped when the run ends. Never written to profiles, journals, logs or the manifest.

**Read-only guard (hard requirement):** every Salesforce HTTP call goes through one `SafeConnection` wrapper with an **allowlist**:
- `GET` anything
- `POST /jobs/query`: creating a Bulk *query* job only
- `POST /composite/batch`: only if every sub-request is a `GET`
- `PATCH` / `DELETE` on `/jobs/query/{id}`: only for jobs this run created (abort or cleanup)

Anything else throws `WriteBlockedError` before a request is sent. The raw jsforce connection is never exposed to the rest of the code, so `sobject().create/update/delete` and similar calls can't be reached. Unit tests try every write path and must see it blocked.

---

## 2. Architecture & stack

```
sf CLI ──► sf-exfil plugin (oclif)
            ├─ commands: ui | run | objects | profile
            ├─ local server (Fastify, 127.0.0.1, SSE progress) ──► React UI (Vite build, bundled)
            └─ engine (pure TS library, no UI deps)
                 ├─ auth (wraps @salesforce/core)
                 ├─ discovery
                 ├─ planner (REST vs Bulk, limits budget)
                 ├─ runner (queue, retry, resume journal)
                 └─ writers (csv-zip | duckdb | sqlite | …)
```

**Repo layout:** a pnpm monorepo
- `packages/engine`: the core library, usable on its own
- `packages/plugin`: oclif commands and the local server
- `packages/ui`: the React single-page app

**Key libraries:**
- `@salesforce/core` and `@salesforce/sf-plugins-core` for auth and the plugin
- jsforce connection (from core) for REST
- Our own thin Bulk 2.0 client (streamed CSV pages)
- `@duckdb/node-api` for DuckDB
- `better-sqlite3` for SQLite
- `csv-parse` / `csv-stringify` for CSV
- `yazl` or `archiver` for zip, with zip64 for files over 4 GB

**Local server:** binds to 127.0.0.1 only and needs a one-time URL token. This stops other machines, or other websites open in the browser, from starting exports.

**"Browse" for the output folder:** the browser can't show a native folder dialog for a local path. Because our server runs locally, it can list folders for us: a **Browse** button opens a folder-picker modal (home dir, drives on Windows, "new folder"). The path is still editable as text.

**Signed plugin: yes, it can be signed.** The sf CLI checks plugin signatures, and Salesforce's `plugin-trust` provides the signing command. The process:
1. Generate a key pair once. Keep the private key as a GitHub Actions secret.
2. In the release workflow, run `npm pack`, then `sf plugins trust sign` with the tarball, the private key, and two public HTTPS URLs (public key + signature). The command writes `sfdxPublicKeyUrl` / `sfdxSignatureUrl` into the package and produces a `.sig` file.
3. Host the public key and the `.sig` file at those URLs (e.g. GitHub Releases or GitHub Pages), then `npm publish`.
4. `sf plugins install sf-exfil` then verifies the signature and installs without the "unsigned" warning.

I'm confident in the approach. I'll check the exact flag names against the current `plugin-trust` docs in Phase 0. Fallback: users add the plugin to `unsignedPluginAllowList.json`.

---

## 3. Export engine

### 3.1 Discovery
1. `describeGlobal` → keep objects that are `queryable`, not `deprecatedAndHidden`, and not in an exclusion registry.
2. Run `describeSObject` in batches (composite batch, 25 per call) and cache it per org with a timestamp. Offer a "Refresh" button.
3. Get record counts from `/limits/recordCount` (approximate but fast). Run an exact `COUNT()` only for the manifest.
4. Classify each object:
   - Standard
   - Custom (`__c`)
   - Managed (grouped by namespace)
   - History (`*History`, field history): **included in "All business data"**
   - System/noise: `*Share`, `*Feed`, `*ChangeEvent`, setup/metadata-ish objects. Hidden behind a toggle and unticked by default.
5. **Special-case registry**, a data file rather than code:
   - Objects that need a filter to query (e.g. `ContentDocumentLink`, `KnowledgeArticleVersion`)
   - Objects not supported by Bulk
   - Big Objects (`__b`) and External Objects (`__x`): excluded by default

### 3.2 Field filtering
- **Compound fields** (address, location): skip the compound field and keep its components. Bulk rejects compound fields.
- **base64** fields (e.g. `VersionData`, `Body`): never in record queries. They go through the files pipeline.
- **Formula and roll-up fields** (`calculated`): included by default, with a toggle to exclude them.
- Fields hidden by field-level security are already missing from describe. Record them in the manifest as "not visible".
- **SOQL length limit (~100k chars):** if a very wide object goes over it, split the fields into groups that each include `Id`. Re-join them in the writer, or warn in the MVP.

### 3.3 REST vs Bulk 2.0
| Condition | API |
|---|---|
| Estimated records < 50k (configurable), or object not supported by Bulk | REST query, keyset pagination (`ORDER BY Id`, `WHERE Id > :last`) so it can resume |
| Otherwise | Bulk 2.0 `query` job. Stream result pages with `Sforce-Locator` and `maxRecords`. |
| "Include deleted/archived" option | `queryAll` (both APIs support it) |
| Incremental (later phase) | `WHERE SystemModstamp > :watermark` |

Bulk 2.0 chunks large objects on the server side, which covers 1M–50M records without our own primary-key chunking.

### 3.4 Parallelism & rate limits
- Job queue: **N objects at once (default 4)**, plus a separate pool for file downloads (default 6).
- **Pre-flight budget:** read `/limits` (`DailyApiRequests`, `DailyBulkV2QueryJobs`, `DailyBulkV2QueryFileStorageMB`). Estimate the calls the run needs and show "uses ~X% of today's limit".
- **Safety floor:** pause the run if remaining API calls drop below 20% (configurable), so the org's integrations don't break.
- **Retry:** exponential backoff with jitter on 5xx, `REQUEST_LIMIT_EXCEEDED`, timeouts and concurrency errors. Re-authenticate once on 401.

### 3.5 Files & attachments (MVP)
- **ContentVersion:**
  - Download metadata rows like any other object.
  - Fetch binaries via `/sobjects/ContentVersion/{Id}/VersionData`. That's **one API call per file**, and the budget estimate counts it.
  - Options: latest version only (`IsLatest = true`, the default), a maximum file size, and include/exclude by file type.
  - **Checksum:** compare against Salesforce's `Checksum` field (MD5) and also record a local SHA-256.
- **Attachment:** fetch `Body` via REST and record a local SHA-256. Salesforce provides no checksum to compare against.
- **Notes:**
  - **ContentNote (Notes in Lightning):** these are ContentVersions with `FileType = 'SNOTE'`, so the ContentVersion pipeline picks them up. Save them as `.html` (the note body), and also record the `ContentNote` rows (title, etc.).
  - **Legacy `Note`:** the body is plain text, not a binary, so it exports as a normal object.
- **Links:** `ContentDocumentLink` needs a filter to query, so query it per parent object or in `LinkedEntityId` batches. This tells you which record each file or note belongs to.
- **Storage:** `files/<ContentDocumentId>/<VersionId>_<safe-filename>`. The DB/CSV keeps a `local_path` column and does **not** store blobs inside the DB.

### 3.6 Resume
- **Run journal:** a separate SQLite file in the output folder (`.sf-exfil/run.db`). It tracks:
  - The run config
  - Per-object status, Bulk job ID, last locator or last Id, and rows written
  - Per-file download status and checksum
- **On restart:**
  - Bulk jobs whose results are still available continue from the last locator.
  - Expired jobs re-run that object.
  - REST objects resume from the last Id.
- Writers make each object safe to re-run: write to a staging table or part files, then commit and swap.
- I'm **not certain** how long Bulk 2.0 keeps query results (I believe about 7 days). Phase 0 confirms this.

---

## 4. Writer abstraction

```ts
interface Writer {
  id: string;                         // 'csv-zip' | 'duckdb' | 'sqlite' | 'postgres' …
  optionsSchema: JSONSchema;          // UI auto-renders the settings form from this
  capabilities: { typed: boolean; transactional: boolean; files: boolean };
  open(ctx: RunContext): Promise<void>;
  beginObject(schema: ObjectSchema): Promise<ObjectSink>;
  writeFile?(meta: FileMeta, stream: Readable): Promise<FileResult>;
  close(manifest: Manifest): Promise<void>;
}
interface ObjectSink {
  writeBatch(rows: Row[]): Promise<void>;  // rows normalised by the engine
  commit(): Promise<void>;                 // atomic swap / finalise part
  abort(): Promise<void>;
}
```

- **TypeMapper:** maps one Salesforce type to each SQL dialect (e.g. `currency` → `DECIMAL(18,2)`, `datetime` → `TIMESTAMP`). **Text mode** turns all columns into `TEXT` and loses nothing.
- **Registry:** writers register themselves. Adding a destination means writing one file and one mapping, with **no UI code**, because the settings form comes from `optionsSchema`.
- **CSV fast path:** stream Bulk CSV pages straight through without parsing them into objects.
- **Encryption (MVP, optional):** an "Encrypt output" checkbox with a password prompt (asked twice). The password is never saved to profiles; headless mode reads it from an env var or an interactive prompt.
  - CSV zip (including files): AES-256 zip.
  - SQLite: SQLCipher-compatible build (`better-sqlite3-multiple-ciphers`).
  - DuckDB: built-in database encryption (`ATTACH … ENCRYPTION_KEY`). I believe this arrived in DuckDB 1.4; I'll confirm in Phase 0.
  - DuckDB/SQLite + files: the files folder goes into an AES zip alongside the DB.
- **Re-runs / deltas:** one output file per profile. A re-run **updates the same DuckDB/SQLite file in place**: upsert by `Id`, and remove or mark records Salesforce reports as deleted (`queryAll`, `IsDeleted = true`). Every run adds a row to a `_runs` table. No multi-file incremental chains. CSV zip is always a full snapshot.
- **Relationships:** keep every `Id` and lookup column as-is. Write a `_relationships` table (child.field → parent object) from describe data, so the data can be re-linked later.

---

## 5. Admin UI flows
1. **Choose org:** list CLI aliases with org type and last used. "Log in to new org" button. Shows the permission check result and API limits remaining.
2. **Choose data:**
   - Searchable object list, grouped Standard / Custom / Managed (by namespace)
   - Record counts and estimated size
   - "Show system objects" toggle
   - Quick-select buttons: "All business data" and "Everything"
3. **Options:**
   - Include deleted records
   - Include formula fields
   - Files on or off, with size and type filters
   - Column typing: typed or text
4. **Destination:** CSV zip, DuckDB or SQLite. Default path `~/sf-exfil/<alias>-<date>/`.
5. **Review:**
   - Summary: N objects, ~X records, ~Y files, about Z% of today's API limit
   - Warnings, e.g. "no View All Data"
   - **Save as profile**
6. **Progress:** a row per object showing status, rows, API used and retries. Pause, resume and cancel controls.
7. **Report:** the manifest (expected vs exported counts, failures and reasons, file checksum results) with an "Open folder" button.

**Headless mode uses the same engine:**
- `sf exfil run --profile prod.json`
- `sf exfil objects list -o myOrg`
- `sf exfil ui -o myOrg`

---

## 6. Manifest (`manifest.json` + a table in the DB outputs)
- **Org details:** org ID, instance, API version, user, start and finish times, tool version, the profile used
- **Per object:** API used, SOQL used, fields exported/skipped (with reason), expected count (at start), exported count, delta, errors
- **Files:** count, total bytes, checksum matches/mismatches
- **Note:** a live org changes during the export, so small differences between expected and exported counts are normal. The report says this in plain English.

---

## 7. Roadmap

**Phase 0 — Spikes (de-risk, ~days)**
- Plugin auth reuse in a normal org and a **restricted** org (risk #2)
- Install native modules via `sf plugins install` on Windows, macOS and Linux (risk #6)
- Bulk 2.0 streaming: Account → CSV and → DuckDB
- Confirm how long Bulk results are kept

**MVP — smallest useful slice**
- *M1, engine + CLI:*
  - Discovery with smart defaults and the special-case registry
  - Field filtering
  - REST/Bulk selection, queue, retry, limits budget
  - Resume journal
  - Writers: CSV-zip, DuckDB, SQLite, with typed/text option
  - `SafeConnection` read-only guard, with tests
  - Files pipeline with checksums: ContentVersion (including ContentNote), Attachment, links
  - Optional encryption with a password prompt
  - Manifest
  - `run` and `objects` commands with JSON profile input
- *M2, UI:*
  - Flows 1–7 above, including the **Browse** folder picker
  - Profiles saved to `~/.sf-exfil/profiles`
  - Signed release pipeline (GitHub Actions)

**v0.2**
- PostgreSQL writer (schema per org, re-run as replace or append)
- JSON-zip writer
- Include deleted records exposed in the UI
- Deltas: re-run updates the same file in place by `SystemModstamp` watermark and handles deletes (see section 4)

**v1.0**
- Relationship views/helpers
- Verification report in the UI with re-run of failed objects
- Scheduling guide (cron / Task Scheduler + headless)
- Wide-object field splitting
- Signed plugin releases and docs

---

## 8. Verification
- **Unit tests:** discovery filters, field filtering, planner choices, TypeMapper, writer contract tests (every writer must pass the same suite), resume journal. Use recorded API fixtures.
- **Integration test:** a free Developer Edition org seeded with data (custom objects, a managed package, compound fields, files):
  - Run a full export to each writer
  - Check that the manifest counts match `COUNT()`
  - Open the DuckDB/SQLite file and spot-check types
  - Check file checksums
- **Resume test:** kill the process mid-run, run it again, and confirm no duplicates and complete counts.
- **Limits test:** set the safety floor high and confirm the run pauses.
- **Cross-platform:** a CI matrix (Windows, macOS, Linux) for install and unit tests.

---

## 9. Decisions log
- Repo is private for now and goes public later. The name `sf-exfil` stays.
- Strictly read-only, enforced by `SafeConnection` (section 1).
- API safety floor: 20%.
- Optional encryption with a password prompt is in the MVP.
- Re-runs update one file in place. No multi-file incremental chains.
- History objects are included by default.
- **No telemetry.** Nothing is sent anywhere. Instead, a "Copy diagnostics" button in the report screen (and `sf exfil diag` in headless mode) produces a sanitised error report: tool and OS versions, error types and stack traces, with no org data, object names, tokens or paths. Users paste it into a GitHub issue.