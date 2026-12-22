# sf-exfil

**Read-only export of Salesforce org data**, delivered as a Salesforce CLI (`sf`) plugin.

- Uses your **existing `sf` CLI login**. No Connected App, no External Client App, no token copying.
- **Strictly read-only.** Every request passes through an allowlist that blocks anything that could write to your org.
- Discovers objects automatically, chooses REST or Bulk API 2.0 per object, checks your org's API limits before and during a run, and can resume after an interruption.
- Run it from a **local web UI** (`sf exfil ui`) or the **command line** (`sf exfil run`).
- Writes to **zipped CSV**, **DuckDB** or **SQLite**, with optional encryption.
- Exports Files (ContentVersion), Attachments and Notes, with checksums: every file, or only those attached to the records you export.
- Can limit an export to records modified since a date or within a recent period.
- Checks that you can read everything selected before an export starts.

> **Status: pre-release.** Install it from source (below); it is not published to npm.
> - It has been run end to end against one Developer Edition org, not yet against large or production orgs. **Try it on a sandbox first.**
> - Builds and unit tests run on Linux, macOS and Windows; a full install and export has so far been done on Linux only.
> - Very long exports may stop if your sf CLI session needs refreshing mid-run. The run pauses cleanly; re-run the same command to resume.
>
> Bug reports and feedback are welcome as GitHub issues. Report security problems privately: see [SECURITY.md](SECURITY.md).

## Prerequisites

- Salesforce CLI installed and authenticated to the target org: `sf org login web -a myOrg`.
  If `sf org display -o myOrg` fails, fix that first. sf-exfil relies on it.
- For a complete export, the running user needs **View All Data** and **API Enabled**.
  Without them, sharing rules and field-level security silently limit what you get. sf-exfil warns you, and the web UI's access check shows objects and fields you can't read.

## Install

sf-exfil is installed from source. It is **not on npm**: a package named `sf-exfil` there is not from this project.

You need Node.js 22 or later, pnpm 10 (`corepack enable` provides it), git and the Salesforce CLI.

```sh
git clone https://github.com/tpfirman/sf-exfil.git
cd sf-exfil
pnpm install --frozen-lockfile
pnpm build
sf plugins link packages/plugin
sf exfil diag        # checks that the plugin and its native modules load
```

`sf plugins link` runs the plugin from your clone, so there is no signature prompt. To update, run `git pull`, `pnpm install --frozen-lockfile` and `pnpm build` again. To remove it, run `sf plugins unlink sf-exfil`.

## Usage

### Web UI

```sh
sf exfil ui              # opens the UI in your browser
sf exfil ui -o myOrg     # with an org preselected
```

The UI walks through choosing an org (or logging in to a new one), choosing objects, options, where to save, a review, live progress with pause/resume, and a report.
- On Choose data:
  - **Select all business data**, **Select everything** and **Clear all selections** change the selection in every section at once.
  - **Hide empty objects** hides objects whose count is 0. Objects you selected stay selected while hidden.
  - **Count unknown objects** gets exact counts for objects Salesforce gives no count for, or only an approximate 0. It costs one API call per 25 objects.
  - The Field history section can export only the history of the objects you selected.
- On Options, **Which records** limits the export to records modified since a date or within the last days, months or years, and **Which files** chooses between every file in the org and only those attached to exported records.
- The Review screen shows the estimated API calls before anything runs, and refuses to start if the export wouldn't fit your org's remaining allowance.
- Choices can be saved as profiles (`~/.sf-exfil/profiles`), which `sf exfil run --profile` also accepts.
- The server listens on `127.0.0.1` only. Keep the link it prints to yourself: it opens a session.
- The link that opens your browser works only once. If you close the tab, open the link printed in the terminal.
- Press Ctrl+C to stop. A running export pauses first and can be resumed later.

Before an export starts, the Review step checks that you can read everything selected. It runs each object's export query once with `LIMIT 1` (25 objects per API call), so missing object or field permissions show up there, not halfway through a run. **Start export** stays blocked until every object passes. Grant access in Salesforce and press **Re-check**, or leave the failing objects out.

### Command line

```sh
# What can be exported?
sf exfil objects list -o myOrg

# Quick export of all business data to DuckDB in ~/sf-exfil/<alias>/
sf exfil run -o myOrg

# Repeatable export from a profile
sf exfil profile init -o myOrg -f prod.json      # edit prod.json
sf exfil run --profile prod.json

# Specific objects to a CSV zip, encrypted
SF_EXFIL_PASSWORD=... sf exfil run -o myOrg --objects Account,Contact,Opportunity --writer csv-zip --encrypt

# Only the objects you list (no preset), into a chosen folder
sf exfil run -o myOrg --preset none --objects Account,Contact -d ~/Backups/salesforce

# Continue an interrupted export in a folder, with the settings it started with
sf exfil status -d ~/sf-exfil/myOrg
sf exfil run --resume ~/sf-exfil/myOrg

# Diagnostics to paste into a GitHub issue (sanitised; nothing is sent anywhere)
sf exfil diag
```

Other `sf exfil run` options:
- `--include-deleted`: include deleted and archived records.
- `--text-columns`: store every column as text instead of typed columns.
- `--no-files`: skip Files, Notes and Attachments.
- `--modified-since <date|period>`: only records modified on or after a date (`2024-01-01`, UTC) or within a period back from the start of the run (`365d`, `24m`, `2y`). sf-exfil filters on `LastModifiedDate`, or `SystemModstamp`, or `CreatedDate` (history objects), whichever an object has first. Objects that can't be filtered by date are exported in full, and the summary and manifest (`cutoffNote`) say which and why: those with no filterable date field (such as `ActivityFieldHistory`), a few that refuse the filter (such as `DataEncryptionKey`), and `ContentDocumentLink`, which is read by document. Expected counts are filtered the same way. Files are filtered by their own `LastModifiedDate`, except with `--files-scope linked`, where they follow the filtered records. A resumed run keeps the cut-off it started with.
- `--files-scope linked`: download only files attached to records this export includes (see below). The default, `all`, downloads every file in the org.
- `--base-name <name>`: output file name without its extension (default: the org alias; a CSV zip adds the date).
- `--fresh`: start over instead of continuing an interrupted or partial run in the output folder.
- `--resume <folder>`: continue the export in that folder with the settings it started with (see below).
- `--prune`: drop tables and downloaded files left from earlier runs for objects you no longer select (DuckDB and SQLite).
- `--exclude`: leave objects out of a preset.
- `--history selected|none`: export field history (`AccountHistory`, `Invoice__History` and so on) only for the objects you selected, or not at all. The default, `preset`, treats history objects like any other object. A history object is matched to its parent by name, so one whose parent can't be told from its name is left out under `selected`.

`sf exfil run --help` lists them all. With `--encrypt`, the password comes from `SF_EXFIL_PASSWORD`, or you're asked for it twice.

sf-exfil keeps profiles, a cache of object descriptions and the last error (for `sf exfil diag`) in `~/.sf-exfil`. Set `SF_EXFIL_STATE_DIR` to use another folder.

| Exit code | Meaning |
|---|---|
| 0 | Complete |
| 2 | Partial: some objects or files failed (see the summary and manifest). **Re-run the same command within 7 days to retry only what failed.** |
| 3 | Paused or not started: not enough API allowance, the safety floor was reached, Ctrl+C, or an auth or network problem. **Re-run the same command to resume.** |

### Resuming and re-running

Every run pulls all of the selected data again; there is no incremental export. (`--modified-since` narrows a run to a time window, but each run still pulls its whole window.) Resuming only finishes a run that didn't finish.

While a run is going, its progress is saved in `<output folder>/.sf-exfil/` (a journal, staged pages and a lock). Re-running the **same export** (same settings, same output folder, same org) continues it:

| How the run ended | Re-running it |
|---|---|
| Paused (Ctrl+C, the Pause button, the API safety floor, an expired session, a network failure, not enough allowance) | Continues: finished objects are skipped, the others continue after their last saved page. |
| Crashed, killed or the computer lost power | Continues the same way. |
| **Partial**: some objects or files failed | Within 7 days of the run's start, retries **only what failed**; a failed object continues after its last good page. After 7 days, or with `--fresh`, it pulls everything again. |
| Complete | Pulls everything again (the journal was removed when it finished). |

- Each failed object also gets one more attempt at the end of the run before it counts as failed.
- A resumed run keeps the object list it started with. Objects added to the org since (with a preset) are exported by the next run that starts from scratch, and the run says so.
- What decides "the same export" is every setting except concurrency and `prune`. When something differs, the run starts over and says why (for example "The export settings changed (columnMode)").
- `sf exfil run --resume <folder>` continues the export in a folder with the settings stored in its journal, so you don't need the profile or flags. `sf exfil status -d <folder>` shows what a folder holds. In the web UI, the Review step shows an earlier export in the chosen folder, and can resume it with its own settings. After a partial run, the Report has a **Retry what failed** button.
- Encrypted outputs need the same password to continue; a wrong one is refused before any data is fetched. The password is never stored.
- Only one export can use an output folder at a time. A lock left by a process that no longer runs is taken over.
- Scheduled runs (cron and similar) that should always pull everything: add `--fresh`, otherwise a run after a partial one retries only what failed.
- After a partial run, an unencrypted CSV export keeps its finished CSV tables in `.sf-exfil/` (as private as the zip) so the retry only re-exports what failed. An encrypted one keeps no plaintext copies, so its retry exports everything again.

### Outputs

Outputs go to `~/sf-exfil/<alias>/` unless you choose another folder (`-d`, or Destination in the UI). Everything an export writes is readable only by you.

- **DuckDB / SQLite**: one database file (`<alias>.duckdb` or `<alias>.sqlite`). Each run replaces the tables in place. A table whose object fails in a run keeps the data of the last run that exported it. Tables of objects you no longer select are kept unless you prune (`--prune`, or the option on the Destination step). The file also contains:
  - `_runs`: run history
  - `_objects`: each object's status in the last run (`done`, `failed`, `not_selected`, `not_exported`), when it was last exported in full, its row count and its last error
  - `_manifest`: each run's manifest
  - `_relationships`: lookup field → parent object
  - `_fields`: the fields that were exported or skipped, and why
  - `_files`, `_file_links` and the view `_file_records`: when files are included (see below)
- **CSV zip**: a dated snapshot (`<alias>-<date>.zip`) with one CSV per object plus the same metadata tables, `manifest.json` and `files/`.
  - Cells that a spreadsheet would run as a formula (text starting with `=`, `+`, `-`, `@`, a tab or a carriage return, but not plain numbers) get a leading `'`, so opening the CSV in Excel, LibreOffice or Google Sheets can't run data from the org. Use DuckDB or SQLite if you need the exact values.
- **Files**: saved as files beside the database, never as blobs inside it (see "Files and how they link to records").
- **Manifest**: `<alias>.manifest.json` beside the output (unencrypted runs) lists expected and exported counts per object, the queries used, skipped fields, any modified-since cut-off, warnings and the API calls used.
- **Encryption** (`--encrypt`): the password must be at least 12 characters; a passphrase of several words is best. It is never stored.
  - CSV zip: AES-256 zip (WinZip AE-2). The names inside the zip (object names, file names) stay readable without the password, and the format derives its key with only 1,000 rounds of PBKDF2-SHA1, so short passwords are quick to guess. For sensitive data, prefer SQLite.
  - SQLite: SQLCipher v4 (PBKDF2-HMAC-SHA512, 256,000 rounds)
  - DuckDB: native encryption. It needs DuckDB's `httpfs` extension, which is downloaded once from `extensions.duckdb.org` on first use; offline, choose SQLite instead. This is the only download sf-exfil makes from anywhere other than Salesforce. `sf exfil diag` shows whether it is installed.
  - Downloaded files: an AES-256 `<name>-files.zip` alongside the database (the same zip limits apply: file names are readable)
  - Pre-release note: outputs encrypted earlier with a password shorter than 12 characters can't be updated in place; write to a new file name or folder.
  - **While a run is in progress**, CSV parts and downloaded files are unencrypted in the output folder. They are private to you and deleted when the run finishes, but deleted files can be recovered from the disk. For sensitive data, use an output folder on an encrypted disk.

### Files and how they link to records

Files, Notes and classic Attachments are saved as ordinary files under `files/` in the output folder. For an encrypted export they are inside `<name>-files.zip` instead (and inside the zip for a CSV export).

```
files/<ContentDocumentId>/<ContentVersionId>_<name>    Salesforce Files and Notes (Notes as .html)
files/Attachment/<ParentId>/<AttachmentId>_<name>      classic Attachments
```

| Table | One row per | Main columns |
|---|---|---|
| `_files` | downloaded file | `record_id` (ContentVersion or Attachment Id), `object`, `content_document_id`, `parent_id` (Attachments), `title`, `file_type`, `size`, `local_path` (relative to the output folder), `sha256`, `sf_md5`, `checksum_ok`, `status`, `error` |
| `_file_links` | ContentDocumentLink | `content_document_id`, `linked_entity_id`, `share_type`, `visibility` |
| `_file_records` (view, DuckDB and SQLite) | record and file pair | `record_id`, `file_id`, `object`, `title`, `file_type`, `size`, `local_path`, `sha256`, `checksum_ok`, `status` |

`_file_records` combines both kinds: a File shared with three records gives three rows, and an Attachment gives one row for its parent. The files of one Account:

```sql
SELECT title, local_path FROM _file_records WHERE record_id = '001000000000000AAA';
```

A CSV export has no views. `README-files.txt` in the zip describes the same join: `_file_links.content_document_id` to `_files.content_document_id`, plus the `_files` rows whose `parent_id` is the record.

- Every download's MD5 is checked against Salesforce's checksum (`checksum_ok`), and a SHA-256 is recorded too.
- Loading into a data warehouse: copy the `files/` tree to object storage and turn `local_path` into a URL by adding your storage prefix.
- `ContentDocumentLink` can also be exported as an object (it is in "business" data). Salesforce only allows it to be queried by document, so sf-exfil reads it in batches of 200 ContentDocument IDs, and its row count can't be checked against a `COUNT()`.
- **Only files attached to exported records** (`--files-scope linked`, or "Which files" in the UI's Options): sf-exfil remembers the IDs of the records it exported, reads every ContentDocumentLink once, and downloads only documents linked to one of those records. A link to a user (every file's owner), a group or a library doesn't count, so a file only in someone's private library is skipped (`files.ignoredOwnerOnly` in the manifest). Attachments are kept when their parent record was exported. Remembering the IDs takes about 40 bytes per record in `.sf-exfil/` while the run lasts. The profile setting `files.linkedIgnore` changes which objects' links don't count.

### Logs

Every run writes a log to `~/.sf-exfil/logs/<alias>/run-<start time>.log`, readable only by you. It records what the run is doing and why it might be slow:
- phases, describes and the plan
- each object's start, page progress, fallbacks and result
- every retry, with the error and how long it waits
- Bulk job polls
- API usage as it rises
- a "Still working: …" line when nothing else happened for 30 seconds

It never contains record data, passwords or tokens. Anything shaped like a Salesforce session ID or bearer token is scrubbed from every line anyway.

- **Levels:** `debug`, `info` (default), `warn`, `error`, or `off`. Set them with `--log-level`, a profile's `logging.level`, or the Run log option in the UI. `debug` adds every API request (method, resource, status, time), without query strings.
- **Retention:** the newest 10 runs are kept per org (`--log-retain`, `logging.retain`). A log rolls over to a `.2.log` part after 50 MB (`logging.maxFileMB`).
- **Resuming:** changing the log settings never stops an export from resuming.
- **Console:** the CLI shows warnings, such as retries and the API usage nearing the floor. Add `--verbose` to see the info lines as well. The web UI's progress screen has an **Activity** panel with the live log, a daily API usage tile, and the time since the run last reported anything.
- **Encrypted exports:** the log is not encrypted. It names objects and records errors, but holds no record data; use `off` if even that is too much.

### Safety

- **Read-only.** A request allowlist blocks anything that could change org data, before it is sent.
- **API limits.** Before any export work, the run reads your org's actual daily API allowance. It doesn't start unless its estimate, plus a 25% margin, fits in what's left above a safety floor (20% by default, `safetyFloorPct`). If the allowance can't be read, it doesn't start. During the run it pauses if the remaining allowance drops below the floor, so your other integrations keep working.
- **Live data.** Expected and exported counts can differ slightly, because the org is live while the export runs.
- **Your machine.** The files an export writes are readable only by you, the local UI is reachable only from this computer, and downloaded files never land outside the output folder. [SECURITY.md](SECURITY.md) has the details and how to report a problem.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE).
