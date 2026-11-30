# sf-exfil

**Read-only export of Salesforce org data**, delivered as a Salesforce CLI (`sf`) plugin.

- Uses your **existing `sf` CLI login**. No Connected App, no External Client App, no token copying.
- **Strictly read-only.** Every request passes through an allowlist that blocks anything that could write to your org.
- Discovers objects automatically, chooses REST or Bulk API 2.0 per object, respects your API limits, and can resume after an interruption.
- Writes to **zipped CSV**, **DuckDB** or **SQLite**, with optional encryption.
- Exports Files (ContentVersion), Attachments and Notes, with checksums.

> Status: early development (pre-release). Not yet published.

## Prerequisites

- Salesforce CLI installed and authenticated to the target org: `sf org login web -a myOrg`.
  If `sf org display -o myOrg` fails, fix that first. sf-exfil relies on it.
- For a complete export, the running user needs **View All Data** and **API Enabled**.
  Without them, sharing rules and field-level security silently limit what you get. sf-exfil warns you.

## Usage (planned)

```sh
sf exfil objects list -o myOrg
sf exfil run --profile prod.json
sf exfil diag
```

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE).
