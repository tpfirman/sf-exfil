import type { RunEvent } from '@sf-exfil/engine';

export type Logger = { log: (s: string) => void; warn: (s: string) => void };

const fmt = (n: number) => n.toLocaleString('en-US');

/** Render engine events as concise log lines (works in any terminal and in CI logs). */
export function createProgressRenderer(out: Logger, opts: { verbose?: boolean } = {}): (e: RunEvent) => void {
  const lastLogged = new Map<string, number>();
  return (e) => {
    switch (e.type) {
      case 'phase':
        out.log(`» ${e.phase}`);
        break;
      case 'warning':
        out.warn(e.message);
        break;
      case 'plan': {
        const pct = e.budget.pctOfRemaining;
        if (e.logFile) out.log(`Log: ${e.logFile}`);
        out.log(
          `${e.resumed ? 'Resuming' : 'Exporting'} ${fmt(e.objects)} objects (~${fmt(e.estimatedRecords)} records). ` +
            `Estimated API calls: ~${fmt(e.budget.apiCalls)}${pct !== undefined ? ` (${pct < 1 ? '<1' : Math.round(pct)}% of today's remaining)` : ''}, ` +
            `Bulk jobs: ${fmt(e.budget.bulkJobs)}.`,
        );
        break;
      }
      case 'object':
        if (e.status === 'started' && !opts.verbose) break;
        out.log(
          `  ${e.status.padEnd(7)} ${e.object}${e.api ? ` [${e.api}]` : ''}${e.rows !== undefined ? ` ${fmt(e.rows)} rows` : ''}${e.error ? ` — ${e.error}` : ''}`,
        );
        break;
      case 'progress': {
        // Log at most every 100k rows per object to keep output readable for large exports.
        const prev = lastLogged.get(e.object) ?? 0;
        if (opts.verbose || e.rows - prev >= 100_000) {
          lastLogged.set(e.object, e.rows);
          out.log(`          ${e.object}: ${fmt(e.rows)}${e.expected ? ` / ${fmt(e.expected)}` : ''} rows`);
        }
        break;
      }
      case 'files':
        out.log(`  files   ${fmt(e.done)} / ${fmt(e.total)}${e.failed ? ` (${fmt(e.failed)} failed)` : ''}`);
        break;
      case 'paused':
        out.warn(`Paused: ${e.reason}. Re-run the same command to resume.`);
        break;
      case 'log': {
        // Lines that restate a warning or an object event are already printed above.
        if (e.restates) break;
        const line = `${e.object ? `[${e.object}] ` : ''}${e.msg}`;
        if (e.level === 'warn' || e.level === 'error') out.warn(line);
        else out.log(`  · ${line}`);
        break;
      }
    }
  };
}
