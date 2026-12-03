# @sf-exfil/ui

The React app behind `sf exfil ui`. It's built with Vite and bundled into the plugin (`packages/plugin/dist/ui`). The local server in `packages/plugin/src/server` serves it.

- `pnpm --filter @sf-exfil/ui build` produces `dist/`.
- For development, run `sf exfil ui --no-open --port 4317` in one terminal and `pnpm --filter @sf-exfil/ui dev` in another. Then open `http://localhost:5173/#t=<token from the first command>`.

The app imports engine **types** only (`import type`), so no engine code runs in the browser.
