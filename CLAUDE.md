# CLAUDE.md — sf-exfil

Read-only Salesforce data export tool, delivered as an **sf CLI plugin** with a TypeScript engine (and, later, a local web UI). MIT. The repo is private now and **will be published**, so treat everything committed as public.

Design source of truth: [docs/initial-Plan.md](docs/initial-Plan.md). Spike findings: [docs/spikes.md](docs/spikes.md).

## Toolchain
- Node 22 LTS and pnpm 10, pinned in `.mise.toml`. mise is installed user-local at `~/.local/bin/mise`.
- Non-interactive shells don't activate mise. Prefix commands with
  `export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$PATH";`
- Dependencies are pinned exactly (`.npmrc` has `save-exact=true`). When adding a dependency, pick a version **at least two weeks old**.
- TypeScript is held at 6.0.x because typescript-eslint 8.x does not support TS 7 yet.

## Commands
| Command | Purpose |
|---|---|
| `pnpm check` | Typecheck, lint and unit tests. **Run it before every commit and regularly while working.** |
| `pnpm test` | vitest `unit` project (`packages/*/src/**/*.test.ts`, node) and `ui` project (`packages/ui/src/**/*.test.tsx`, jsdom) |
| `pnpm test:it` | vitest `integration` project: `packages/*/test/integration/**`. Needs `SFX_IT_ORG=<alias>`. |
| (all tests) | `vitest.global-setup.ts` points `SF_EXFIL_STATE_DIR` at a temp folder, so tests never write to the real `~/.sf-exfil`. `diag/state-dir.test.ts` fails if that stops working. |
| `pnpm build` | Builds engine (`tsc`), then ui (`vite build`), then plugin (`tsc`, then copies `ui/dist` to `plugin/dist/ui`). The plugin's devDependency on `@sf-exfil/ui` sets that order. |
| `sf exfil ui --no-open --port 4317` | Local UI server for manual testing. UI dev mode: `pnpm --filter @sf-exfil/ui dev` (Vite proxies `/api` to port 4317), then open `http://localhost:5173/#t=<token>`. |

## Layout
- `packages/engine` (`@sf-exfil/engine`): pure TS library with no UI or oclif dependencies. All export logic lives here.
- `packages/plugin` (`sf-exfil`, the npm package that gets published): oclif commands under the `exfil` topic. Commands are kept thin; they call into the engine.
- `packages/ui` (`@sf-exfil/ui`, private): React 19 + Vite 8 wizard with plain CSS.
  - It imports engine **types only** (`import type`). The built bundle must contain no engine code (check with grep after `pnpm build`).
  - Its pure logic (`selection.ts`, `wizard.ts`, `progress.ts`, `api.ts`) is tested in the unit project; `App.test.tsx` drives the wizard with a mocked API.
- `@sf-exfil/engine/testing` is a source-only export (`FakeOrg`, `FakeTransport`, `NO_WAIT`) for other packages' tests. It never resolves in a build.
- **Cross-package imports use the `source` export condition.** `tsconfig.base.json` sets `customConditions: ["source"]` and vitest resolves `source`, so typecheck and tests read the engine's `src/` directly without building it. `tsconfig.build.json` clears the condition, so builds use `dist/`. Every package `exports` entry must list `source` **first**, then `types` and `default`. Conditions are matched in order, so `types` first would make the typecheck read stale `dist`.
- ESM everywhere (`"type": "module"`, NodeNext). Relative imports need a `.js` suffix.

## Hard invariants (do not break)
1. **Read-only.** Every Salesforce HTTP request goes through `SafeConnection` and its allowlist. Raw jsforce and `Connection` may only be imported in `packages/engine/src/auth/`, and ESLint enforces this (`no-restricted-imports`, plus `no-restricted-syntax` against calling an `Org`'s `getConnection()`). Any change to the allowlist needs a test that tries the write path and sees it blocked.
2. **Tokens stay in memory.** They never go into the journal, manifest, logs, profiles, error messages or diag output.
3. **No telemetry.** `sf exfil diag` output contains tool, Node and OS versions and error types only: no org data, object names, tokens or paths.
4. **No org data in the repo.** Fixtures are synthetic or scrubbed. Org IDs, usernames and instance URLs are replaced with obvious fakes (`00D000000000000AAA`, `user@example.com`, `https://example.my.salesforce.com`).
5. **Encryption passwords are never stored.**

## Read-only guard (engine/src/safe/allowlist.ts)
- GET is allowed only on an explicit list of resources (`sobjects`, `query`, `queryAll`, `limits`, `jobs/query`, and the version roots). That is deliberate: `GET tooling/executeAnonymous` runs Apex. Add a resource only with tests.
- POST is allowed only for creating `jobs/query` (SELECT, query or queryAll) and for a `composite/batch` whose sub-requests are all allowed GETs. PATCH (`{"state":"Aborted"}` only) and DELETE are allowed only on query jobs this run created or adopted from the journal.
- Rejected outright: `_HttpMethod` overrides, override headers, absolute URLs, traversal and encoded separators.
- SOQL in `q=` parameters (composite sub-requests too) and query-job bodies may not use `UPDATE VIEWSTAT`, `UPDATE TRACKING`, `FOR VIEW`, `FOR REFERENCE` or `FOR UPDATE`; string literals are ignored when matching.
- Tests: `allowlist.test.ts` holds the catalogue of write paths. When you add an endpoint, add its write variants there. Disabling the guard makes about 70 tests fail, which is a quick mutation check.
- `FetchTransport` never follows redirects (the bearer token could leak). On a 401 it refreshes once (single-flight) via `org.refreshAuth()`.
- Tests use `FakeTransport` with `NO_WAIT` retry options (`engine/src/test/fake-transport.ts`).

## Discovery notes
- `discovery/registry.json` is the special-case registry (required filters, Bulk-unsupported objects, system objects and suffixes, files-pipeline objects). It's best-effort: refine it from real-org integration runs rather than adding code branches.
- Real-org findings so far (2026-12-03, a Developer Edition org):
  - The "business" preset selected about 700 objects; a full export uses about 2,060 API calls.
  - Event Monitoring logs (`*Event`, `*EventStore`), `FormulaFunction*` and `EmbeddedService*` are `system`.
  - Objects that need a specific filter, and Data.com objects, are `unsupported`.
  - `countUnreliable` lists objects whose `COUNT()` disagrees with `SELECT` (`DeleteEvent`, `RecordType`). The manifest records the note as `countNote`.
- The planner's `COUNT()` is advisory. Any `ApiError` (including a 500 from `COUNT()` on `RecordActionHistory`) leaves the count unknown instead of stopping the run.
- Categories are standard, custom, managed (namespace from `ns__X__c`), history (included in "business"), system (hidden), and bigObject, external and unsupported (never exported).
- `ContentDocumentLink` can only be queried filtered on `ContentDocumentId`. The registry's `drivenBy` marks it, the planner gives it `api: 'driven'`, and `query/driven.ts` pages ContentDocument IDs (keyset) and queries 200 at a time (checkpoint `{kind: 'driven', lastKeyId}`). No `COUNT()` is possible, so `expected` is null with a `countNote`. The files pipeline uses the same reader for `_file_links`.
- History parents: `classifyAll` sets `historyOf` on `history` objects from their name (`XFieldHistory`/`XHistory` → `X`, `X__History` → `X__c`), only when that object exists. The registry's `historyParents` covers exceptions (`ActivityFieldHistory` → Task, Event). `applyHistoryRule` (`cfg.history`: `preset`/`selected`/`none`) runs in `planExport` after preset/objects/exclude; the UI's `selection.ts` keeps a copy that `logic.test.ts` checks against the engine.
- `exactCounts` (discovery/describe.ts) counts 25 objects per `composite/batch` call; a failed sub-request gives `null`. The planner's uncounted pass and the UI's `POST /api/orgs/:org/counts` (names checked against the org's exportable objects, at most 2,000) use it.
- `SafeConnection` reads the `Sforce-Limit-Info: api-usage=N/M` header on every response, so `SafetyFloor` tracks usage without spending calls on `/limits`. The parser must not match `per-app-api-usage`.
- REST GET URLs are limited to about 16k, so a REST SOQL query must stay under `REST_SOQL_MAX` (12k). Bulk allows 100k. `splitFieldGroups` splits wide objects into groups that each start with Id.

## Query layer
- Both sources yield `SourceItem { batch: { columns, rows: (string|null)[][] }, checkpoint, done }`. REST values are normalised to Bulk's CSV form (`toCell`): empty means null, booleans become `true`/`false`, and `+0000` datetimes become `Z`.
- REST uses keyset pages (`WHERE Id > :last ORDER BY Id LIMIT 2000`, then follows nextRecordsUrl inside the page), so it can resume from `lastId`. It always yields a final item with `done: true`, even an empty one.
- Some objects reject `ORDER BY Id` (Event Monitoring logs, `FormulaFunction`, `ActivityFieldHistory`). For those, the reader falls back to one plain query that follows nextRecordsUrl. Its checkpoints are marked `unordered`, and `canResume` restarts such an object instead of resuming it.
- Setup objects with a `DurableId` field (`ApexPageInfo`, `AppDefinition`) give every row the placeholder Id `000000000000000AAA`. The planner sets `idIsKey: false`, so they are read unordered and written with `key: null` (no dedupe).
- Bulk 2.0 pages (`maxRecords`, default 25k) are buffered and yielded whole with `nextLocator`. A body-stream failure refetches the same page. Use `stream.pipeline`, not `.pipe()`, or source errors hang the parser.
- The planner uses REST below 50k approximate records, when the count is unknown, or when Bulk is unsupported. It switches to Bulk when the REST URL would be too long. It reports a `PlanProblem` (field `problem`) when an object is too wide for one query.
- `cfg.modifiedSince` (`util/cutoff.ts`): a date or a `Nd/Nm/Ny` period, resolved in `planExport` (relative to the resumed run's `startedAt` on resume, so the window doesn't slide). `planObject` adds `<LastModifiedDate|SystemModstamp|CreatedDate> >= <literal>` to `where` (parenthesised with any `requiredFilter`), so the count, REST and Bulk all filter. The literal comes from a `Date`, never user text. Plans record `cutoffField` or `cutoffNote`; the manifest gets `cutoff`. Only fields the describe doesn't mark `filterable: false` count (ActivityFieldHistory and RecordActionHistory have none); the registry's `cutoffUnsupported` lists objects that refuse the filter anyway (DataEncryptionKey). Driven objects are read in full. Linked-scope files follow the records and get no date filter of their own. The describe cache keeps `filterable`; bump `cache.ts`'s `VERSION` whenever `trimDescribe` gains a property.
- Deferred: the CSV fast path (piping Bulk CSV straight into the zip writer). Today everything is parsed and re-stringified.

## Writers
- Interface: `open`, then `beginObject(schema, {afterPage, rowsSoFar})` returning a sink with `writePage(batch)`, which returns a page sequence number. Write that number to the journal. Then `commit()` (an atomic swap that replaces the previous table), `abort()` (drop the staging) or `release()` (keep it for a later `afterPage` begin), then `writeMetaTable`, `writeObjectStatus`, then `close({manifest, run, filesDir, resumable, keepStages})`. `close` drops leftover `_stage_*`/`_new_*` except `keepStages` of a resumable run. `hasTable`/`hasStage` tell the runner what the output still holds. `dispose()` closes without finalising and leaves the state resumable.
- Resume model: pages are durable once `writePage` returns. On resume, `afterPage` drops staged pages after the last journalled page.
  - CSV uses page files under `.sf-exfil/csv-parts`.
  - SQLite and DuckDB use a `_stage_<Object>` table with a `_page` column.
  - DuckDB dedupes by the schema's row key at commit (QUALIFY row_number), and SQLite's stage uses that key as its primary key.
  - The row key is `rowKey(schema)`: `Id` by default, or `null` for no dedupe.
  - SQLite switches back to `journal_mode = DELETE` on close, so the finished file stays self-contained.
- Every writer must pass `writers/contract.test.ts` (`describe.each` over `WRITERS`). Adding a writer means adding a factory to `writers/registry.ts`, and the suite then runs it.
- Typed mode: SF type, then `logicalType`, then a dialect type. The cast runs in SQL at commit, because staging is all text. SQLite has no date types (ISO text); decimals are NUMERIC (float). DuckDB uses DECIMAL(p,s) and TIMESTAMP (UTC, naive).
- Encryption:
  - Zip: `archiver` 7 with `archiver-zip-encrypted` (AES-256, WinZip AE-2). Keep archiver on 7.x, because the plugin depends on it.
  - SQLite: SQLCipher v4 (`applySqliteKey`).
  - DuckDB: `ATTACH … (ENCRYPTION_KEY …)`.
  - For an encrypted DB with files, the files are zipped with AES into `<base>-files.zip` and the plaintext `files/` is removed.
  - Caveat: CSV parts and downloaded files are plaintext in the output folder *during* a run. The CLI and UI warn about it.
- Permissions: `runExport` runs under `withPrivateUmask` (umask 077, `util/private-fs.ts`), which also covers files native code creates (DB WAL/SHM). Explicit modes back it up: `PRIVATE_DIR` (0700) for folders we create, `writePrivateFile` (0600) for the manifest, and `makePrivate` for a DB updated in place. Never chmod a folder the user already had. `run.test.ts` and `pipeline.test.ts` check the modes.
- CSV: `escapeFormula` prefixes `'` to cells starting with `=`, `+`, `-`, `@`, tab or CR, except plain numbers (so don't switch to csv-stringify's `escape_formulas`, which would change `-5`). The manifest records `csvFormulasEscaped`.
- DuckDB: each sink has its own connection. DDL (stage create and commit swap) is serialised with a `Mutex` to avoid catalog conflicts.
- DuckDB instances come from `createLockedInstance()` (`writers/duckdb-instance.ts`): no automatic extension install or load, no community extensions, and `lock_configuration` after ATTACH. Encrypted output needs `httpfs` (DuckDB 2.0's built-in crypto is read-only); `loadCrypto` loads it, installing it once from extensions.duckdb.org, before ATTACH. That is the one non-Salesforce download, and SECURITY.md says so. `enable_external_access = false` was left off: spilling to disk couldn't be shown to still work with it.
- Tests read outputs back with `test/read-output.ts`, using yauzl for zips and 7z for AES zips. The encrypted csv-zip check is skipped if `7z` isn't installed.

## Runner (engine/src/runner/run.ts)
- `runExport(cfg, deps)` runs these phases: preflight (permissions, `/limits`), discovery (classify and approximate counts), selection (preset, plus `objects`, minus `exclude`), describes (cached in `~/.sf-exfil/cache`), planning and budget, journal and writer, an object pool (N=4), files, then finalise.
- Journal `<outDir>/.sf-exfil/run.db` (`runner/journal.ts`, helpers in `runner/resume.ts`). Every run is a full pull; resume only finishes an unfinished run.
  - `journal.assess()` decides, `journal.begin()` applies. A run resumes when the hash of `resumeKey(cfg)` (the config minus `concurrency` and `prune`) and the org match, and the last run was `running` or `paused`, or `partial` less than 7 days (`PARTIAL_RESUME_WINDOW_MS`) after it started. Otherwise it starts fresh and reports the reason (`resumeNote` in the plan event and manifest, plus a warning).
  - The journal stores the full config and the resolved object list. `runExport` peeks at the journal read-only first, so a resumed run plans the stored list (`planExport(cfg, deps, { objects })`); objects new since are reported, gone ones are `notExported`.
  - A complete run deletes `.sf-exfil/`. A partial run with failed objects or files keeps it (`retryUntil` in the manifest). One where only `notExported` made it partial doesn't.
  - `.sf-exfil/lock` (`util/lock.ts`) stops two exports sharing a folder; a lock from a dead process on this host is taken over.
  - `sf exfil run --resume <dir>` and the UI's `POST /api/runs/resume-folder` run with the journal's stored config (cold resume). `sf exfil status -d <dir>` and `/plan`'s `resume` read it via `inspectResume`/`checkResume`.
- **Staging invariant: staged pages and the journal's checkpoint are only ever dropped together** (`sink.abort()` + `journal.resetObject()`). A failed object keeps both (`sink.release()`) so its retry, in the same run (one extra pass over failed objects) or a re-run, continues after the last good page. Only a failed/expired Bulk job or the Bulk→REST fallback restarts an object. Before continuing, the runner checks `writer.hasStage()` and restarts if the staging is gone; a `done` object is skipped only if `writer.hasTable()` (an encrypted CSV export keeps no plaintext between runs, so its done objects are re-exported). Losing this invariant once silently dropped pages on resume; `run.test.ts` "keeps every page of an object that failed midway" guards it.
- Error policy:
  - Per-object errors fail that object only, and the run becomes `partial`. So do failed file downloads.
  - Auth, daily-limit, write-blocked and retry-exhausted network errors, the safety floor and cancel all set the run to `paused`. The writer is disposed (not closed), so the output stays resumable.
  - An expired Bulk job (404, or older than 6.5 days) restarts the object.
  - Bulk "not supported" falls back to REST.
- **API budget gate (never infer limits from org edition or licence; always measure):**
  - `checkBudget` runs before any export work: the estimate × `BUDGET_OVERHEAD` (1.25) must fit in `SafetyFloor.headroom`, which is the measured calls left above the floor. The same margin applies to `DailyBulkV2QueryJobs`.
  - It fails closed: if the allowance can't be read, the run pauses. On a resume, finished objects don't count against the estimate.
  - The files stage repeats the check after listing (`ctx.apiHeadroom`).
  - In `run.test.ts`, the fake org has a 10M allowance because its fake million-record counts with 3-record Bulk pages produce honestly huge estimates.
- Never `break` out of a source loop on the final page. Let the generator finish so it deletes its Bulk job.
- The manifest (`manifest/manifest.ts`) records expected (exact `COUNT()`), exported, delta, API and reason, SOQL, skipped fields, `notExported`, warnings, budget and `apiCallsUsed`, plus `run.resumeNote`/`run.retryUntil` and `pruned`/`prunedFiles`. Unencrypted runs also write `<base>.manifest.json`.
- `_objects` (`writer.writeObjectStatus`): each object's status in the last run, its last full success, rows and error. A failed object's old table is kept. With `cfg.prune`, DB writers drop tables listed in `_objects` that aren't in this run (never tables sf-exfil didn't create), and `files/prune.ts` deletes files not in this run's `_files`. CSV writes a per-run `_objects.csv` and never prunes.
- Tests: `test/fake-org.ts` is an in-memory org (describes, counts, keyset SOQL, Bulk jobs, and the `Sforce-Limit-Info` header). `runner/run.test.ts` covers resume, expiry, safety floor, failure isolation and the fallback.

## Logging (engine/src/log, runner/activity.ts)
- `runExport` wraps the run in `withRunLog`. It opens a per-run file log (`openRunLog`) at `stateDir()/logs/<logName>/run-<startISO>.log`: 0700 folder, 0600 file, sync writes, `.N.log` parts after `maxFileMB`, and the oldest runs beyond `retain` pruned.
- **Log lines as events.** Lines at or above `deps.logEvents` (default info) are also sent as `{ type: 'log' }` events. The CLI passes `warn`, or `info` with `--verbose`. RunManager passes `info`, or `debug` when the file is at debug, and keeps log events in their own 2,000-entry ring buffer.
- **Events as log lines.** The wrapper writes the existing events (phase, warning, object, paused) to the log marked `restates: true`, so consoles that already print those events skip them.
- `cfg.logging` (`level`, `retain`, `maxFileMB`) is part of `RunConfig` but left out of `resumeKey`, like `concurrency` and `prune`.
- Every line goes through `redact()` (session IDs, Bearer/OAuth, token parameters) before any sink sees it. That is a backstop: never log tokens, headers, request bodies or record values in the first place.
- **Where the lines come from:**
  - `SafeConnection.onRequest` reports each attempt and scheduled retry (method, resource without query, status or error code, ms). The object comes from `withLogObject` (AsyncLocalStorage), so concurrent objects are told apart without threading a logger through.
  - Bulk `onPoll` and `onPageRetry` report job polls and page refetches.
  - The `api` event is sent on every 1% change of the `Sforce-Limit-Info` usage; the log gets a line every 5%, plus a warning within 10 points of the floor.
  - `Activity` and the heartbeat write "Still working: …" after 30 s with nothing at info or above (`tuning.heartbeat` in tests).
- A sink that throws is ignored. A log that can't be opened becomes a warning, and the run carries on without it.

## Files pipeline (engine/src/files/pipeline.ts)
- `createFilesStage()` is passed to `runExport` as `deps.files`, and runs when `cfg.files.enabled` is set.
- Listing:
  - ContentVersion uses `IsLatest = true` by default, plus size and type filters on `FileType`.
  - Attachment filters on `BodyLength` and the file extension.
  - Both use keyset paging.
- Storage:
  - `files/<ContentDocumentId>/<VersionId>_<safe name>`
  - Attachments go to `files/Attachment/<ParentId>/<Id>_<safe name>`
  - ContentNote (`SNOTE`) is saved as `.html`.
- Downloads stream to `.part` and are renamed on success, with SHA-256 and MD5 computed. The MD5 is compared with `ContentVersion.Checksum`.
- Per-file state lives in the journal, so a resume skips finished files that are still on disk (an encrypted output moves them into its zip, so they're downloaded again). A 4xx error fails that file only; auth, limit and network errors pause the run.
- Metadata tables: `_files` (with `local_path`, `sha256`, `checksum_ok`) and `_file_links` (ContentDocumentLink queried as `ContentDocumentId IN (…)` in batches of 200). The SQLite and DuckDB writers create the view `_file_records` (record → file, `writers/file-views.ts`) at close when `_files` exists, and drop it before replacing a meta table. CSV zips get `README-files.txt` instead. The manifest's `files.layout`/`files.tables` describe them.
- `files.scope: 'linked'`: while objects export, the runner writes each page's IDs to the journal's `exported_id` table in the same transaction as the checkpoint (so they survive pause and resume; not for file objects or driven reads). The files stage reads all ContentDocumentLinks once (`selectLinkedDocuments`), keeps documents linked to an exported ID whose prefix isn't in `linkedIgnore` (default User, Group, ContentWorkspace, CollaborationGroup), and lists only their versions. Attachments are kept when `ParentId` was exported.
- It warns if the user lacks "Query All Files". Stage warnings must go through the context `emit`, which routes them to the manifest.

## CLI (packages/plugin)
- Commands:
  - `exfil run`: a profile and/or flags (flags win). Ctrl+C pauses once, and a second press exits with 130. `SfCommand` installs its own SIGINT handler that exits at once, so `run` holds it back while the export runs. Exit codes: 0 complete, 2 partial, 3 paused.
  - `exfil objects list`
  - `exfil profile init`
  - `exfil status -d <dir>`: what the folder's journal holds (no Salesforce calls).
  - `exfil run --log-level`/`--log-retain`: the run log, prints its path at the start and the end.
  - `exfil diag`
- Commands stay thin: profile parsing and validation (ajv) and `resolveProfile` defaults live in the engine, so the UI can reuse them.
  - Default output folder: `~/sf-exfil/{alias}`
  - DB file name: `{alias}` (updated in place)
  - CSV zip name: `{alias}-{date}`
- The encryption password comes from `SF_EXFIL_PASSWORD`, or is prompted twice with `secretPrompt`. It must be at least 12 characters (`MIN_PASSWORD_LENGTH` and `passwordProblem` in `engine/src/util/password.ts`; the UI keeps a copy that a test checks).
- Failures save a sanitised `~/.sf-exfil/last-error.json` (type and file-name-only stack, no message). `diag` prints it.
- Local try-out: run `pnpm build` from the repo root, because the mise shims only work inside the repo. Then `sf exfil …` uses the linked plugin.

## Git workflow
- One feature branch per feature set (for example `feat/logging`), branched from `dev` and merged into `dev` with `--no-ff` (PRs into `dev` run no CI, so run `pnpm check` locally). `dev` goes to `main` in one PR, which runs CI. **Never rebase. Never push unless asked.**
- `pnpm check` must pass before each commit.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`

## Status
Plan: Phase 0 + M1 (engine and CLI) are done. M2 (local web UI) is done: all 7 screens, checked against `sfx-dev` in headless Chromium.
- [x] M1.1 scaffold: monorepo, toolchain, CI matrix (Linux, macOS, Windows) on pushes to main and on PRs into main, stub `exfil diag`
- [~] Phase 0 spikes ([docs/spikes.md](docs/spikes.md)): native modules, encryption, Bulk retention and signing are done. Org-dependent spikes are waiting for the user to log in to a Developer Edition org (`sf org login web -a sfx-dev`).
- [x] SafeConnection, transport, retry (`engine/src/safe`, `engine/src/auth`, `engine/src/http`)
- [x] Discovery, field filter, limits (`engine/src/discovery`, `fields`, `limits`)
- [x] Planner, REST and Bulk 2.0 query (`engine/src/planner`, `engine/src/query`)
- [x] Writers (csv-zip, sqlite, duckdb), TypeMapper, encryption (`engine/src/writers`)
- [x] Runner, journal and resume, manifest (`engine/src/runner`, `engine/src/manifest`)
- [x] Files pipeline (`engine/src/files`)
- [x] CLI commands and profile schema (`plugin/src/commands/exfil/*`, `engine/src/profile`, `engine/src/diag`)
- [x] Integration tests pass against `sfx-dev`, a Trailhead playground (Developer Edition). Run them with `SFX_IT_ORG=sfx-dev pnpm test:it`.
- [x] Full `sf exfil run` against the real org: complete, about 670 objects, files checksummed, in SQLite and DuckDB.
- [x] Seed script in `tools/seed-org` (Apex `SfxSeedData` / `SfxSeedCleanup`): refuses production and checks storage. A Developer Edition org's 5 MB caps it at about 70 accounts. `sfx-dev` is seeded with 50.
  - Leftover Trailhead validation rules in an org can block cleanup.
  - Notes need Setup > Notes Settings.
- [x] M2 UI: `sf exfil ui`, the server, and the React wizard (org, data, options, destination, review, progress, report).
- [x] Security review fixes (2026-12-06): route-scoped token check, launch/session tokens, scoped open-folder, CSV formula escaping, private output permissions, SOQL clause guard, `getConnection` lint rule, SHA-pinned actions.
- [x] Second security pass (2026-12-06): server-supplied IDs validated before use in file paths (`util/sf-id.ts`, `insideDir`), browser opened via a 0600 redirect file with an alarm on a reused opener link, DuckDB locked down (explicit `httpfs` for encryption, private temp folder), 12-character passwords, from-source install only, tests isolated from `~/.sf-exfil`. Fork PRs need approval before CI runs.
- [ ] Open, low: the printed launch link is reusable until the server stops; downloaded files carry no Mark-of-the-Web/quarantine flag.
- [ ] Still to do:
  - A custom object with compound, currency and time fields in the seed
  - Phase 0 auth and refresh spikes
  - `pnpm.overrides` for `minimatch` 11.0.10 (from 2026-12-14) and `websocket-driver` 0.8.3 (from 2026-12-15), after `npm diff` review, a publisher check and a lockfile check. Then remove them from SECURITY.md's pending note.

## Local UI server (packages/plugin/src/server)
- `createApp(deps)` is a Fastify app with injectable dependencies (tokens, connect, listOrgs, login, openFolder, runExport), so tests use `FakeOrg` through `app.inject`. The test `setup()` claims a session with the printed launch token, like the browser does. `sf exfil ui` wires in the real ones.
- Security rules (do not weaken; `app.test.ts` covers each, and switching any off fails the tests):
  - Listen on `127.0.0.1` only.
  - The Host header must be `127.0.0.1:<port>` or `localhost:<port>`, for static files too.
  - A foreign `Origin` is rejected.
  - Deny by default: every request needs a session token except GET/HEAD of a non-`/api` path (the static UI), judged on the percent-decoded path. All API routes are registered inside one Fastify plugin (`prefix: '/api'`) whose own `onRequest` hook checks the token for every matched route, so `/%61pi/…` can't skip it. Never check `req.url` as a string.
  - Tokens: `sf exfil ui` makes two launch tokens (`SessionTokens`, `server/sessions.ts`). The browser is opened through a 0600 redirect file (`server/launch-file.ts`, `~/.sf-exfil/run/`), never a URL in a command line. The opener's link is single-use, and a second claim of it is treated as an attack (`link-stolen`: every session revoked, open event streams closed, the run paused). The printed link is reusable. `POST /api/session/claim` (identified by `req.routeOptions.url`) exchanges a launch token for a session token, and only session tokens may call anything else. All compared in constant time.
  - Tokens arrive in the URL fragment, never a query string. The UI's `session.ts` claims and keeps the session token in sessionStorage, and the SSE stream also uses the header (`fetch`, not `EventSource`).
  - `POST /api/runs/current/open-folder` opens only the current run's output folder. Never accept a path to open (on macOS `open X.app` launches it).
  - Strict CSP, so no inline scripts or `<style>` tags in the UI. React `style` props are fine.
- `RunManager`: one run per session, a numbered event buffer for replay (`?after=` / `Last-Event-ID`), pause (aborts the run, leaving it paused) and resume (re-runs the same config, `forceFresh: false`). The password stays in memory only while the run could resume.
- `planExport(cfg, deps)` (engine) is the Review screen's data, and `runExport` calls it. `checkBudget`'s verdict comes back as `budgetProblem`.
- `listOrgs()` (engine/auth) maps `AuthInfo.listAllAuthorizations()` field by field. That call returns access tokens, and the test checks none leak.
- Static files: `@fastify/static` registers the files that exist at startup. Client routes (no file extension) get `index.html`, and a missing asset is a 404. Rebuilding the UI means restarting the server.
- `POST /api/orgs/:org/access` (Review's access check, blocks Start): plans the profile, then `checkAccess` (`discovery/access.ts`) probes each plan's own SOQL with `LIMIT 1` in composite batches of 25 (`COUNT()` when the query is too long for a URL; a driven object gets `<field> = '000000000000000AAA'`, which Salesforce requires and which matches nothing). Failures and missing API Enabled give `ok: false`.
- The objects endpoint adds `exportable` (the engine's `isExportable`), because the browser can't import engine runtime code.
- Visual check: `flatpak run org.chromium.Chromium --headless=new --remote-debugging-port=…`, driven over the DevTools protocol (Node 22 has `WebSocket`). Don't `pkill -f` a pattern that also appears in your own command line.

## Key facts learned (details in docs/spikes.md)
- Native deps are ABI-independent (N-API prebuilds). Keep `onlyBuiltDependencies: []` in `pnpm-workspace.yaml`, because listing better-sqlite3 forces a failing node-gyp build.
- SQLite encryption uses `PRAGMA cipher='sqlcipher'; PRAGMA legacy=4; PRAGMA key=...`. DuckDB uses `ATTACH ... (ENCRYPTION_KEY ...)`.
- Bulk 2.0 results are kept for 7 days. On resume, re-run a job that is older than about 6.5 days or returns 404.
- **Third-party plugin signing is impossible.** plugin-trust only accepts keys hosted on developer.salesforce.com or cli-assets.heroku.com. If it is ever published to npm: release unsigned with npm provenance and document `sf plugins trust allowlist add --name sf-exfil`. For now it is installed from source (`sf plugins link`), which needs no signature.
- The plugin is linked into the local sf CLI (`sf plugins link packages/plugin`). Run `pnpm build` first, because the linked ESM plugin runs from `dist/`.

## Performance (benchmarked 2026-11-30, 200k rows × 20 cols)
- SQLite writes about 210k rows/s, DuckDB about 150k rows/s and CSV zip about 195k rows/s; commits take well under a second. Salesforce download speed will be the bottleneck, not the writers.

## Open questions / notes
- Distribution: for now sf-exfil is installed from source only (clone, `pnpm build`, `sf plugins link packages/plugin`), as the README says. Both packages stay `"private": true` so nothing is published by accident. Publishing to npm (bundling the engine into the plugin or publishing it under a scope, a release workflow with trusted publishing, claiming the npm name) is deferred.

## Repository (public)
- `main` has two rulesets. **Protect main** blocks force pushes and deletion for everyone, with no bypass. **Main via PR** requires a PR whose three `check (<os>)` CI jobs pass, and repo admins can bypass it, so the local merge-and-push workflow still works.
- Only merge commits are allowed on GitHub (squash and rebase merging are off).
- Commits use the GitHub noreply email (set in this repo's git config). History was rewritten once, before going public, to remove a personal email. Don't commit with a personal address.
- CI actions are pinned to commit SHAs (with a `# vX.Y.Z` comment), and checkout doesn't persist credentials. `.github/dependabot.yml` proposes action updates only, after a 14-day cooldown. npm updates stay manual: at least two weeks old, with the published diff reviewed (`npm diff`), the same publisher, and only the intended package moved in the lockfile.
- Accepted audit advisories (unreachable `glob`/`minimatch` under archiver-utils) are listed in SECURITY.md.
