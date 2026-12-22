# Security policy

sf-exfil handles access to Salesforce orgs and exports of business data. Please report vulnerabilities privately using GitHub's **Report a vulnerability** (Security Advisories) on this repository, not in a public issue.

## Design guarantees

- **Read-only.** Every Salesforce request passes through an allowlist (`SafeConnection`). Anything that could create, update or delete org data is rejected before it is sent, as are SOQL clauses that write metadata (`UPDATE VIEWSTAT`, `FOR VIEW` and the like). Unit tests cover this.
- **Tokens stay in memory.** Access tokens come from the sf CLI at run start and are never written to journals, manifests, logs or profiles.
- **The local UI server** (`sf exfil ui`) is reachable only from this computer. See below.
- **No telemetry.** Nothing is sent anywhere except to your Salesforce org, with one exception: encrypted DuckDB output needs DuckDB's signed `httpfs` extension, which DuckDB downloads once from `extensions.duckdb.org` the first time you use it (no org data is sent). Otherwise sf-exfil stops DuckDB from installing or loading extensions on its own, and locks its settings once the database is open.
- **Encryption passwords** are never stored.

## The local UI server

`sf exfil ui` starts a web server so the browser UI can drive exports. The threats are other machines on the network, other websites open in your browser, and other users on the same computer.

- **Binding:** the server listens on `127.0.0.1` only, so other machines can't connect.
- **Launch and session tokens:**
  - Each `sf exfil ui` run creates two random 32-byte **launch tokens**. One is in the link it opens in your browser; the other is in the link it prints in the terminal.
  - A link carries its token in the URL fragment (`#t=…`), which browsers never send to servers or put in logs.
  - The page exchanges the launch token for a fresh **session token** (`POST /api/session/claim`), keeps it in the tab (sessionStorage) and clears the address bar. A launch token can do nothing else.
  - The browser is opened through a **private redirect file** (`~/.sf-exfil/run/ui-<port>-open.html`, mode 0600 in a 0700 folder), the way Jupyter does it. Only the file's path is passed to `xdg-open`, `open` or `explorer.exe`, so the token never appears in a process command line. The file is deleted once the page has loaded, and when the server stops. Sandboxed browsers (Snap, Flatpak) may not be able to read it; the terminal then points you to the printed link.
  - The browser-opened link works **once**. If its token is ever presented a second time, two parties had it, so sf-exfil treats this as an attack: it closes every session, pauses any running export, and warns in the terminal and the browser.
  - Each new session is announced in the terminal, so an unexpected one stands out.
  - The printed link stays in your terminal and can be reused to reopen a closed tab, so treat it like a password.
  - Tokens are compared in constant time.
- **Deny by default:** every request needs a session token except fetching the UI's own static files. All API routes sit behind a check that runs on the route the server matched, so spelling a path differently (for example percent-encoding it) can't skip it.
- **Host and Origin checks:** a request must name `127.0.0.1:<port>` or `localhost:<port>` as its Host, which blocks DNS-rebinding attacks. A request with any other `Origin` is rejected, so other websites can't drive the API. There is no CORS.
- **Headers:** a strict Content-Security-Policy (same origin only, no inline script), `X-Frame-Options: DENY` and `no-referrer`.
- **What the API can do locally:** list folder names (never files) for the folder picker, create a folder, open the current export's output folder in your file manager (no other path), and read and write profiles in `~/.sf-exfil/profiles`. Everything it does in Salesforce goes through the same read-only allowlist as the CLI.
- **Encryption passwords** are sent to the local server once, held in memory only while an export might still need them (a paused run), and never returned, logged or saved.

## Outputs

- **Private to you:** an export runs with a umask of `077`. The output folder (when sf-exfil creates it), databases and their journal files, CSV parts, downloaded files and the manifest can't be read by other users on the same computer. A database updated in place is made private again even if an older version left it readable. Folders you already had keep their permissions.
- **CSV and spreadsheets:** org data can come from outsiders (web forms, email-to-case, community users). CSV cells that would run as a spreadsheet formula get a leading `'`, so opening an export in Excel, LibreOffice or Google Sheets can't run them. The manifest records this (`csvFormulasEscaped`). The database writers keep exact values.

- **Run logs** (`~/.sf-exfil/logs/<alias>/`) are private to you (folder `0700`, files `0600`) and are not encrypted, even for an encrypted export.
  - **What they contain:** object names, the SOQL used (field names and filters), file record IDs, request paths without query strings, status codes and Salesforce error messages. Never record values, passwords or tokens.
  - **Scrubbing:** every line passes through a scrubber that removes anything shaped like a session ID, bearer token or token parameter.
  - **Turning them off:** set the log level to `off` (`--log-level off`, `logging.level`, or the UI's Run log option) to write none.

## Encryption strength

- **Passwords** must be at least 12 characters, checked by the CLI, the UI and the engine itself. A passphrase of several words is best.
- **SQLite** (SQLCipher v4) derives its key with PBKDF2-HMAC-SHA512 and 256,000 rounds, and encrypts everything in the file. Choose it for sensitive data.
- **CSV zips** (and the `-files.zip` beside an encrypted database) use WinZip AES-256 (AE-2), the format most zip tools can open. Two limits come with it:
  - The key is derived with only 1,000 rounds of PBKDF2-SHA1, so offline guessing is fast. Password length is the main defence.
  - Entry names are not encrypted. Anyone with the file can see object names and downloaded file names (for example `files/<id>/<id>_Termination letter.pdf`) without the password.
- **DuckDB** uses its native AES encryption with OpenSSL from the `httpfs` extension (see "No telemetry" above).

## Known limitation: plaintext while a run is in progress

With encryption enabled, the *final* outputs are encrypted. While a run is in progress, however, CSV staging parts (CSV output) and downloaded files are written unencrypted under the output folder (`.sf-exfil/` and `files/`).

- They are readable only by you (see Outputs), and the CLI and UI warn about this when an encrypted run starts.
- They are deleted when the run completes, but deleting doesn't overwrite them, so they can be recovered from the disk until that space is reused.
- **For sensitive data, use an output folder on an encrypted disk.**

## Dependency audit exceptions

`pnpm audit --prod` reports these advisories. Neither code path is reachable from sf-exfil, and the fixes need a major-version jump in a package we don't control, so they are accepted for now:

| Package | Via | Why it isn't reachable |
|---|---|---|
| `glob` 10, `minimatch` 9 | `archiver` → `archiver-utils` | archiver's globbing is only used with fixed paths that sf-exfil builds itself, never user-supplied patterns. |

Two more advisories have patch-level fixes that are still inside the two-week waiting period: `minimatch` 11 (via `@fastify/static` → `glob`, fixed in 11.0.10) and `websocket-driver` (via `@salesforce/core`'s streaming client, fixed in 0.8.3; the advisories affect websocket servers, and sf-exfil only uses it as a client). They will be overridden once eligible.

Patch-level fixes are applied with `pnpm.overrides` once the fixed release is at least two weeks old and its published diff has been reviewed.
