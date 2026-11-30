# Contributing

## Toolchain

The repo pins Node and pnpm in `.mise.toml`. With [mise](https://mise.jdx.dev):

```sh
mise install
pnpm install
```

Without mise, use Node 22 LTS and pnpm 10.

## Commands

| Command | What it does |
|---|---|
| `pnpm check` | Typecheck, lint and unit tests. Must pass before every commit. |
| `pnpm test` | Unit tests only (no network, no org) |
| `pnpm test:it` | Integration tests against a real org. Needs `SFX_IT_ORG=<alias>`; skipped otherwise. |
| `pnpm build` | Compile all packages to `dist/` |

Try the plugin locally:

```sh
pnpm build
sf plugins link packages/plugin
sf exfil diag
```

## Rules

- **Read-only is non-negotiable.** All Salesforce HTTP goes through `SafeConnection`. Never import jsforce or `Connection` outside `packages/engine/src/auth`. ESLint enforces this.
- **No org data in the repo.** Fixtures must be synthetic or scrubbed.
- **No telemetry.**
- Git: feature branches merged with merge commits. No rebasing.
