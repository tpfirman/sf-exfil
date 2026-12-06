# Contributing

Bug fixes, features and documentation improvements are welcome. This guide covers setting up, making a change and opening a pull request.

## Before you start

- **Bugs:** open an issue with the **Bug report** form if one doesn't exist. It asks for what you ran, what you expected, what happened, and the output of `sf exfil diag`. That output is sanitised and contains no org data, but check anything else you paste: issues are public.
- **Features or larger changes:** open an issue with the **Feature request** form before writing much code, so we can agree on the approach. Features must keep sf-exfil read-only.
- **Security problems:** don't open a public issue. Report them privately as described in [SECURITY.md](SECURITY.md).

## Set up

1. Fork the repository on GitHub, then clone your fork:

   ```sh
   git clone https://github.com/<you>/sf-exfil.git
   cd sf-exfil
   git remote add upstream https://github.com/tpfirman/sf-exfil.git
   ```

2. Install the toolchain. The repo pins Node and pnpm in `.mise.toml`. With [mise](https://mise.jdx.dev):

   ```sh
   mise install
   pnpm install
   ```

   Without mise, use Node 22 LTS and pnpm 10.

3. Check that everything passes before you change anything:

   ```sh
   pnpm check
   ```

## Commands

| Command | What it does |
|---|---|
| `pnpm check` | Typecheck, lint and unit tests. Must pass before every commit. |
| `pnpm test` | Unit and UI tests (no network, no org) |
| `pnpm test:it` | Integration tests against a real org. Needs `SFX_IT_ORG=<alias>`; skipped otherwise. |
| `pnpm build` | Build the engine, then the UI, then the plugin (which bundles the UI) |

Try the plugin locally:

```sh
pnpm build
sf plugins link packages/plugin
sf exfil diag
```

Work on the web UI with hot reload:

```sh
sf exfil ui --no-open --port 4317     # terminal 1: prints a link with a token
pnpm --filter @sf-exfil/ui dev        # terminal 2
```

Then open `http://localhost:5173/#t=<token>`, using the token from terminal 1.

For integration tests, use a free Developer Edition org or a sandbox, never production. `tools/seed-org` fills a non-production org with synthetic test data (see its README).

## Where things live

| Package | What it holds |
|---|---|
| `packages/engine` | All export logic: auth, the read-only guard, discovery, planning, queries, writers, the runner and the files pipeline. No UI or CLI code. |
| `packages/plugin` | The `sf exfil` commands (kept thin; they call the engine) and the local server behind `sf exfil ui`. |
| `packages/ui` | The React app for `sf exfil ui`. It imports engine types only, never engine code. |

Tests sit next to the code (`*.test.ts`, `*.test.tsx`). The engine's test helpers include an in-memory fake org (`packages/engine/src/test/fake-org.ts`), so most changes can be tested without a real org.

## Making a change

1. Update your fork and create a branch from `main`:

   ```sh
   git fetch upstream
   git switch -c fix/short-description upstream/main
   ```

   Name it `fix/…`, `feat/…` or `docs/…`.

2. Make the change, with tests:
   - A bug fix needs a test that fails without the fix.
   - A feature needs tests for its behaviour, including failure cases.
   - UI changes need tests too: pure logic in `packages/ui/src/*.test.ts`, screen behaviour in `App.test.tsx`.

3. Run `pnpm check` until it passes. If you changed querying or writing, also run `pnpm test:it` against a test org if you have one, and mention the result in your pull request.

4. Commit with a short message in the form `type(scope): what changed`, for example `fix(engine): retry Bulk result pages after a timeout` or `feat(ui): remember the last output folder`.

5. To bring in newer changes from `main`, merge it into your branch (`git merge upstream/main`). Please don't rebase a branch that's already in a pull request.

6. Push your branch and open a pull request against `main`. Describe what changed and why, how you tested it, and link the issue.

## Rules for every change

- **Read-only is non-negotiable.** Every Salesforce request goes through `SafeConnection` and its allowlist (`packages/engine/src/safe/allowlist.ts`). Never import jsforce or `Connection`, or call `getConnection()`, outside `packages/engine/src/auth`; ESLint enforces this. If you add an endpoint to the allowlist, add tests to `allowlist.test.ts` that try its write variants and see them blocked.
- **Tokens and passwords stay in memory.** Never write access tokens or encryption passwords to files, logs, profiles, manifests or error messages.
- **No org data in the repo.** Fixtures must be synthetic or scrubbed. Use obvious fakes such as `00D000000000000AAA`, `user@example.com` and `https://example.my.salesforce.com`.
- **No telemetry.** Nothing may be sent anywhere except to the user's own org.
- **New writers** (output formats) must pass the shared contract suite in `packages/engine/src/writers/contract.test.ts`. Adding a factory to `writers/registry.ts` runs it automatically.
- **Output files stay private.** Exports run with a umask of `077`. Folders the tool creates are `0700` and files `0600`; never loosen a mode or chmod a folder the user already had.
- **Local UI server:** don't weaken its security checks: localhost only, Host and Origin checks, deny by default, and launch tokens that can only be exchanged for a session token. Register new API routes inside the `/api` plugin in `app.ts` so its token check covers them, and never check `req.url` as a string. The tests in `packages/plugin/src/server/app.test.ts` cover each check.
- **Dependencies:** avoid new ones where you can. Pin exact versions (the repo's `.npmrc` does this) and choose a release that is at least two weeks old. Before adding or bumping a package:
  - review its published diff (`npm diff --diff=<pkg>@<old> --diff=<pkg>@<new>`)
  - check that the publisher hasn't changed and that no install scripts or new dependencies appeared
  - check that only the intended package moved in `pnpm-lock.yaml`

  Explain in the pull request why a new dependency is needed. Install scripts stay disabled (`onlyBuiltDependencies: []`). GitHub Actions are pinned to commit SHAs.

## Licence

By contributing, you agree that your contributions are licensed under the [MIT Licence](LICENSE).
