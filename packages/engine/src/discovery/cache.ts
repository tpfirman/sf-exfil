import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SObjectDescribe } from './types.js';

/** Bumped when the trimmed describe gains a property, so older caches are fetched again. */
const VERSION = 2;

type CacheFile = { version: typeof VERSION; fetchedAt: Record<string, string>; objects: Record<string, SObjectDescribe> };

/**
 * Per-org describe cache stored as one JSON file: `<dir>/<orgId>-v<apiVersion>.json`.
 * Contains schema only (object/field metadata), never record data or tokens.
 */
export class DescribeCache {
  readonly #file: string;
  #data: CacheFile = { version: VERSION, fetchedAt: {}, objects: {} };
  #dirty = false;

  public constructor(
    dir: string,
    orgId: string,
    apiVersion: string,
    private readonly maxAgeMs = 24 * 3600_000,
    private readonly now: () => number = Date.now,
  ) {
    if (!/^[A-Za-z0-9]{15,18}$/.test(orgId)) throw new Error('Invalid org id');
    this.#file = path.join(dir, `${orgId}-v${apiVersion}.json`);
  }

  public get file(): string {
    return this.#file;
  }

  public async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8')) as CacheFile;
      if (parsed.version === VERSION) this.#data = parsed;
    } catch {
      // missing or corrupt cache: start empty
    }
  }

  public get(name: string): SObjectDescribe | undefined {
    const at = this.#data.fetchedAt[name];
    if (!at || this.now() - Date.parse(at) > this.maxAgeMs) return undefined;
    return this.#data.objects[name];
  }

  public set(name: string, d: SObjectDescribe): void {
    this.#data.objects[name] = d;
    this.#data.fetchedAt[name] = new Date(this.now()).toISOString();
    this.#dirty = true;
  }

  public clear(): void {
    this.#data = { version: VERSION, fetchedAt: {}, objects: {} };
    this.#dirty = true;
  }

  public async save(): Promise<void> {
    if (!this.#dirty) return;
    await mkdir(path.dirname(this.#file), { recursive: true });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(this.#data), { mode: 0o600 });
    await rename(tmp, this.#file);
    this.#dirty = false;
  }
}
