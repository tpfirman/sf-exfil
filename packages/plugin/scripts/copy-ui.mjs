// Copies the built UI (packages/ui/dist) into dist/ui so the published plugin can serve it.
import { cp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const from = path.resolve(here, '..', '..', 'ui', 'dist');
const to = path.resolve(here, '..', 'dist', 'ui');

const ok = await stat(path.join(from, 'index.html')).then(() => true, () => false);
if (!ok) {
  console.error(`UI build not found at ${from}. Run "pnpm build" from the repo root (it builds the UI first).`);
  process.exit(1);
}
await rm(to, { recursive: true, force: true });
await cp(from, to, { recursive: true });
console.warn(`Copied UI into ${path.relative(process.cwd(), to)}`);
