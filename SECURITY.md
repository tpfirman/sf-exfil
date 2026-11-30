# Security policy

sf-exfil handles access to Salesforce orgs and exports of business data. Please report vulnerabilities privately using GitHub's **Report a vulnerability** (Security Advisories) on this repository, not in a public issue.

## Design guarantees

- **Read-only.** Every Salesforce request passes through an allowlist (`SafeConnection`). Anything that could create, update or delete org data is rejected before it is sent, and unit tests cover this.
- **Tokens stay in memory.** Access tokens come from the sf CLI at run start and are never written to journals, manifests, logs or profiles.
- **The local UI server** binds to `127.0.0.1` only and requires a one-time URL token.
- **No telemetry.** Nothing is sent anywhere except to your Salesforce org.
- **Encryption passwords** are never stored.

## Known limitation: plaintext while a run is in progress

With encryption enabled, the *final* outputs are encrypted. While a run is in progress, however, CSV staging parts (CSV output) and downloaded files are written unencrypted under the output folder (`.sf-exfil/` and `files/`). They are removed when the run completes. Use a private output folder on an encrypted disk if this matters to you.
