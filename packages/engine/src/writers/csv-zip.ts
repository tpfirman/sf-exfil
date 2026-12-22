import { FILES_README } from './file-views.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import { stringify } from 'csv-stringify/sync';
import type { Cell, RecordBatch } from '../query/source.js';
import {
  type BeginOptions,
  columnMapper,
  type FinalizeInput,
  type MetaTable,
  type ObjectSchema,
  type ObjectSink,
  type ObjectStatusInput,
  type Writer,
  type WriterContext,
  type WriterFactory,
} from './types.js';
import { writeZip, type ZipEntry } from './zip.js';

const PAGE_RE = /^(\d{8})\.csv$/;

/** Characters that make a spreadsheet treat a cell as a formula (CSV/formula injection). */
const FORMULA_START = /^[=+\-@\t\r]/;
/** A plain number such as `-5`, `+1.5` or `-2e3`: safe, and must keep its sign. */
const PLAIN_NUMBER = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * Org data can come from outsiders (Web-to-Lead, email-to-case, community users). A cell like
 * `=HYPERLINK(...)` would run as a formula when the CSV is opened in a spreadsheet, so such cells get
 * a leading `'`, which spreadsheets hide. Plain numbers are left alone. The database writers keep
 * exact values.
 */
export function escapeFormula(cell: Cell): Cell {
  return typeof cell === 'string' && FORMULA_START.test(cell) && !PLAIN_NUMBER.test(cell) ? `'${cell}` : cell;
}

function csv(rows: Cell[][]): string {
  return stringify(
    rows.map((r) => r.map(escapeFormula)),
    { cast: { boolean: (b) => (b ? 'true' : 'false') }, record_delimiter: '\n' },
  );
}

class CsvSink implements ObjectSink {
  #seq: number;
  #rows = 0;
  public constructor(
    private readonly schema: ObjectSchema,
    private readonly partsDir: string,
    private readonly finalFile: string,
    startSeq: number,
    rowsSoFar: number,
  ) {
    this.#seq = startSeq;
    this.#rows = rowsSoFar;
  }

  public async writePage(batch: RecordBatch): Promise<number> {
    const map = columnMapper(this.schema, batch.columns);
    const seq = ++this.#seq;
    const file = path.join(this.partsDir, `${String(seq).padStart(8, '0')}.csv`);
    await writeFile(`${file}.tmp`, csv(batch.rows.map(map)), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    this.#rows += batch.rows.length;
    return seq;
  }

  public async commit(): Promise<{ rows: number }> {
    const pages = (await readdir(this.partsDir)).filter((f) => PAGE_RE.test(f)).sort();
    const tmp = `${this.finalFile}.tmp`;
    const out = createWriteStream(tmp, { mode: 0o600 });
    out.write(csv([this.schema.fields.map((f) => f.name)]));
    // Manual copy with backpressure: one listener set for the whole object, however many pages.
    for (const p of pages) {
      for await (const chunk of createReadStream(path.join(this.partsDir, p))) {
        if (!out.write(chunk)) await once(out, 'drain');
      }
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
    await rename(tmp, this.finalFile);
    await rm(this.partsDir, { recursive: true, force: true });
    return { rows: this.#rows };
  }

  public async abort(): Promise<void> {
    await rm(this.partsDir, { recursive: true, force: true });
  }

  public async release(): Promise<void> {}
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export class CsvZipWriter implements Writer {
  public readonly id = 'csv-zip' as const;
  public readonly outputPath: string;
  readonly #partsRoot: string;
  readonly #tablesDir: string;

  public constructor(private readonly ctx: WriterContext) {
    this.outputPath = path.join(ctx.outDir, `${ctx.baseName}.zip`);
    this.#partsRoot = path.join(ctx.workDir, 'csv-parts');
    this.#tablesDir = path.join(ctx.workDir, 'csv');
  }

  public async open(): Promise<void> {
    await mkdir(this.#partsRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.#tablesDir, { recursive: true, mode: 0o700 });
  }

  public async beginObject(schema: ObjectSchema, opts: BeginOptions = {}): Promise<ObjectSink> {
    const dir = path.join(this.#partsRoot, schema.object);
    const keep = opts.afterPage;
    if (keep === undefined) {
      await rm(dir, { recursive: true, force: true });
    } else {
      for (const f of await readdir(dir).catch(() => [] as string[])) {
        const m = PAGE_RE.exec(f);
        if (!m || Number(m[1]) > keep) await unlink(path.join(dir, f));
      }
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return new CsvSink(schema, dir, path.join(this.#tablesDir, `${schema.object}.csv`), keep ?? 0, keep === undefined ? 0 : (opts.rowsSoFar ?? 0));
  }

  public async writeMetaTable(name: MetaTable, columns: string[], rows: Cell[][]): Promise<void> {
    await writeFile(path.join(this.#tablesDir, `${name}.csv`), csv([columns, ...rows]), { mode: 0o600 });
  }

  public async hasTable(object: string): Promise<boolean> {
    return exists(path.join(this.#tablesDir, `${object}.csv`));
  }

  public async hasStage(object: string): Promise<boolean> {
    return exists(path.join(this.#partsRoot, object));
  }

  /** Each zip is a snapshot, so `_objects` only describes this run, and nothing is pruned. */
  public async writeObjectStatus(input: ObjectStatusInput): Promise<string[]> {
    await this.writeMetaTable(
      '_objects',
      ['object', 'status_last_run', 'last_run_id', 'last_success_run_id', 'last_success_at', 'rows', 'error'],
      input.entries.map((e) => [
        e.object,
        e.status,
        input.runId,
        e.status === 'done' ? input.runId : null,
        e.status === 'done' ? input.finishedAt : null,
        e.rows === null ? null : String(e.rows),
        e.error,
      ]),
    );
    return [];
  }

  public async close(input: FinalizeInput): Promise<string[]> {
    const entries: ZipEntry[] = [];
    for (const f of (await readdir(this.#tablesDir)).sort()) {
      if (f.endsWith('.csv')) entries.push({ name: f, file: path.join(this.#tablesDir, f) });
    }
    entries.push({ name: 'manifest.json', content: JSON.stringify(input.manifest, null, 2) });
    if (input.filesDir) {
      entries.push({ name: 'files', dir: input.filesDir });
      entries.push({ name: 'README-files.txt', content: FILES_README });
    }
    await writeZip(this.outputPath, entries, this.ctx.password);
    // The zip is the deliverable; remove plaintext intermediates. An unencrypted partial run keeps
    // them (as private as the zip itself) so a retry only re-exports what failed. An encrypted one
    // never leaves plaintext behind: its retry exports everything again.
    if (input.resumable && !this.ctx.password) {
      const keep = new Set(input.keepStages ?? []);
      for (const d of await readdir(this.#partsRoot).catch(() => [] as string[])) {
        if (!keep.has(d)) await rm(path.join(this.#partsRoot, d), { recursive: true, force: true });
      }
    } else {
      await rm(this.#tablesDir, { recursive: true, force: true });
      await rm(this.#partsRoot, { recursive: true, force: true });
    }
    return [this.outputPath];
  }

  public async dispose(): Promise<void> {}
}

export const csvZipFactory: WriterFactory = {
  id: 'csv-zip',
  label: 'CSV (zip)',
  description: 'One CSV per object in a single zip (zip64), optional AES-256 encryption. Always a full snapshot.',
  capabilities: { typed: false, inPlace: false, encryption: true },
  optionsSchema: { type: 'object', properties: {} },
  create: (ctx) => new CsvZipWriter(ctx),
};
