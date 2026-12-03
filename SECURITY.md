# Security policy

sf-exfil handles access to Salesforce orgs and exports of business data. Please report vulnerabilities privately using GitHub's **Report a vulnerability** (Security Advisories) on this repository, not in a public issue.

## Design guarantees

- **Read-only.** Every Salesforce request passes through an allowlist (`SafeConnection`). Anything that could create, update or delete org data is rejected before it is sent, and unit tests cover this.
- **Tokens stay in memory.** Access tokens come from the sf CLI at run start and are never written to journals, manifests, logs or profiles.
- **The local UI server** (`sf exfil ui`) is reachable only from this computer. See below.
- **No telemetry.** Nothing is sent anywhere except to your Salesforce org.
- **Encryption passwords** are never stored.

## The local UI server

`sf exfil ui` starts a web server so the browser UI can drive exports. The threats are other machines on the network, other websites open in your browser, and other users on the same computer.

- **Binding:** the server listens on `127.0.0.1` only, so other machines can't connect.
- **Session token:**
  - A fresh 32-byte random token is generated for each `sf exfil ui` run.
  - It travels in the URL fragment (`#t=…`), which browsers never send to servers or put in logs. The app then sends it in an `Authorization` header and clears it from the address bar.
  - Every `/api` request without it is rejected, and the check takes the same time whatever the token.
  - Other local users would need this token, so treat the printed link like a password.
- **Host and Origin checks:** a request must name `127.0.0.1:<port>` or `localhost:<port>` as its Host, which blocks DNS-rebinding attacks. A request with any other `Origin` is rejected, so other websites can't drive the API. There is no CORS.
- **Headers:** a strict Content-Security-Policy (same origin only, no inline script), `X-Frame-Options: DENY` and `no-referrer`.
- **What the API can do locally:** list folder names (never files) for the folder picker, create a folder, open a folder in your file manager, and read and write profiles in `~/.sf-exfil/profiles`. Everything it does in Salesforce goes through the same read-only allowlist as the CLI.
- **Encryption passwords** are sent to the local server once, held in memory only while an export might still need them (a paused run), and never returned, logged or saved.

## Known limitation: plaintext while a run is in progress

With encryption enabled, the *final* outputs are encrypted. While a run is in progress, however, CSV staging parts (CSV output) and downloaded files are written unencrypted under the output folder (`.sf-exfil/` and `files/`). They are removed when the run completes. Use a private output folder on an encrypted disk if this matters to you.
