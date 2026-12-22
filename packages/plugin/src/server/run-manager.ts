import { randomUUID } from 'node:crypto';
import {
  type FilesStage,
  type OrgInfo,
  type RunConfig,
  type RunDeps,
  type RunEvent,
  type RunResult,
  type SafeConnection,
  saveLastError,
} from '@sf-exfil/engine';

export type RunState = 'running' | 'pausing' | 'paused' | 'complete' | 'partial' | 'failed';

export type SequencedEvent = { seq: number; event: RunEvent | { type: 'state'; state: RunState } };

export type RunSnapshot = {
  id: string;
  org: string;
  state: RunState;
  config: RunConfig;
  startedAt: string;
  /** Present once the run has stopped (paused, complete or partial). */
  result?: Pick<RunResult, 'status' | 'manifest' | 'outputs' | 'stopReason'>;
  /** Present when the run crashed. */
  error?: string;
  lastSeq: number;
};

export type StartInput = {
  org: string;
  conn: SafeConnection;
  info: OrgInfo;
  config: RunConfig;
  password?: string;
  fresh?: boolean;
};

export type RunManagerDeps = {
  runExport: (cfg: RunConfig, deps: RunDeps) => Promise<RunResult>;
  files: () => FilesStage;
  toolVersion: string;
  cacheDir?: string;
  tuning?: RunDeps['tuning'];
};

const MAX_EVENTS = 5000;
/** Log lines have their own buffer, so a flood of debug lines can't push progress events out. */
const MAX_LOG_EVENTS = 2000;

type ActiveRun = Omit<RunSnapshot, 'lastSeq'> & { input: StartInput; controller: AbortController; done: Promise<void> };

/**
 * Owns the single active export of this UI session. The password lives only in this object, only
 * while a paused run may need it to resume, and is never returned or emitted.
 */
export class RunManager {
  #run: ActiveRun | undefined;
  #events: SequencedEvent[] = [];
  #logs: SequencedEvent[] = [];
  #seq = 0;
  readonly #listeners = new Set<(e: SequencedEvent) => void>();

  public constructor(private readonly deps: RunManagerDeps) {}

  public get active(): boolean {
    return this.#run?.state === 'running' || this.#run?.state === 'pausing';
  }

  public snapshot(): RunSnapshot | undefined {
    const r = this.#run;
    if (!r) return undefined;
    return {
      id: r.id,
      org: r.org,
      state: r.state,
      config: r.config,
      startedAt: r.startedAt,
      ...(r.result ? { result: r.result } : {}),
      ...(r.error ? { error: r.error } : {}),
      lastSeq: this.#seq,
    };
  }

  /** Events after `afterSeq`, for a browser that reconnects. */
  public eventsAfter(afterSeq: number): SequencedEvent[] {
    const a = this.#events.filter((e) => e.seq > afterSeq);
    const b = this.#logs.filter((e) => e.seq > afterSeq);
    const out: SequencedEvent[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (j >= b.length || (i < a.length && (a[i] as SequencedEvent).seq < (b[j] as SequencedEvent).seq)) out.push(a[i++] as SequencedEvent);
      else out.push(b[j++] as SequencedEvent);
    }
    return out;
  }

  public subscribe(fn: (e: SequencedEvent) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  public start(input: StartInput): RunSnapshot {
    if (this.active) throw new RunConflictError();
    this.#events = [];
    this.#logs = [];
    this.#seq = 0;
    this.#launch(input, randomUUID());
    return this.snapshot() as RunSnapshot;
  }

  /** Stop after the current pages; the output stays resumable. */
  public pause(): RunSnapshot {
    const r = this.#run;
    if (!r || r.state !== 'running') throw new RunStateError('No export is running.');
    this.#setState('pausing');
    r.controller.abort();
    return this.snapshot() as RunSnapshot;
  }

  /**
   * Re-run the paused export with the same settings; the journal picks up where it stopped. A
   * partial export is re-run the same way, retrying only the objects and files that failed.
   */
  public resume(): RunSnapshot {
    const r = this.#run;
    const retry = r?.state === 'partial' && r.result?.manifest.run?.retryUntil !== undefined;
    if (!r || (r.state !== 'paused' && !retry)) throw new RunStateError('There is no paused export to resume.');
    if (r.config.encrypt && !r.input.password) throw new RunStateError('Start the export again from the Review step to enter its password.');
    this.#launch({ ...r.input, fresh: false }, r.id);
    return this.snapshot() as RunSnapshot;
  }

  /** Resolves when the current run (if any) has stopped. */
  public async settled(): Promise<void> {
    await this.#run?.done;
  }

  #launch(input: StartInput, id: string): void {
    const controller = new AbortController();
    const run: ActiveRun = {
      id,
      org: input.org,
      state: 'running',
      config: input.config,
      startedAt: new Date().toISOString(),
      input,
      controller,
      done: Promise.resolve(),
    };
    this.#run = run;
    this.#push({ type: 'state', state: 'running' });
    run.done = this.deps
      .runExport(input.config, {
        conn: input.conn,
        org: input.info,
        toolVersion: this.deps.toolVersion,
        ...(input.password ? { password: input.password } : {}),
        signal: controller.signal,
        onEvent: (e) => this.#push(e),
        files: this.deps.files(),
        forceFresh: input.fresh ?? false,
        logName: input.org,
        // The live console shows info and up, and debug lines when the run log is at debug.
        logEvents: input.config.logging?.level === 'debug' ? 'debug' : 'info',
        ...(this.deps.cacheDir ? { cacheDir: this.deps.cacheDir } : {}),
        ...(this.deps.tuning ? { tuning: this.deps.tuning } : {}),
      })
      .then((result) => {
        if (this.#run !== run) return;
        run.result = { status: result.status, manifest: result.manifest, outputs: result.outputs, ...(result.stopReason ? { stopReason: result.stopReason } : {}) };
        // A finished run will never resume, so drop the password now. A partial one may be retried.
        if (result.status !== 'paused' && !result.manifest.run?.retryUntil) delete run.input.password;
        this.#setState(result.status);
      })
      .catch(async (e: unknown) => {
        await saveLastError(e).catch(() => {});
        if (this.#run !== run) return;
        run.error = e instanceof Error ? e.message : String(e);
        delete run.input.password;
        this.#setState('failed');
      });
  }

  #setState(state: RunState): void {
    if (!this.#run) return;
    this.#run.state = state;
    this.#push({ type: 'state', state });
  }

  #push(event: SequencedEvent['event']): void {
    const e = { seq: ++this.#seq, event };
    const [buf, max] = event.type === 'log' ? [this.#logs, MAX_LOG_EVENTS] : [this.#events, MAX_EVENTS];
    buf.push(e);
    if (buf.length > max) buf.splice(0, buf.length - max);
    for (const fn of this.#listeners) fn(e);
  }
}

export class RunConflictError extends Error {
  public constructor() {
    super('An export is already running in this session.');
  }
}

export class RunStateError extends Error {}
