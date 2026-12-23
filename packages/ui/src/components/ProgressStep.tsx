import { useEffect, useMemo, useState } from 'react';
import { type ProgressModel, sinceActivity, summarise } from '../progress.js';
import { ActivityLog } from './ActivityLog.js';
import type { RunSnapshot } from '../types.js';
import { Alert, Button, fmt, Meter } from './ui.js';

const PHASES: Record<string, string> = {
  preflight: 'Checking permissions and limits',
  discovery: 'Discovering objects',
  planning: 'Planning',
  export: 'Exporting records',
  files: 'Downloading files',
  finalise: 'Finishing up',
};

export function ProgressStep(props: {
  run: RunSnapshot;
  model: ProgressModel;
  busy: boolean;
  error: string | null;
  onPause: () => void;
  onResume: () => void;
  onReport: () => void;
}) {
  const { run, model } = props;
  const [onlyActive, setOnlyActive] = useState(false);
  const s = summarise(model);
  const state = model.state ?? run.state;
  const live = state === 'running' || state === 'pausing';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);
  const quiet = live ? sinceActivity(model, now) : null;
  const api = model.api;
  const apiPct = api && api.max > 0 ? (api.used / api.max) * 100 : null;
  const nearFloor = apiPct !== null && api ? 100 - apiPct - api.floorPct < 10 : false;
  const total = model.plan?.objects ?? 0;
  const rows = useMemo(() => {
    const order = { started: 0, failed: 1, paused: 2, done: 3, skipped: 4 } as const;
    const list = [...model.objects].sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
    return onlyActive ? list.filter((o) => o.status !== 'done') : list;
  }, [model.objects, onlyActive]);

  return (
    <section className="panel" aria-labelledby="prog-h">
      <div className="panel-head">
        <div>
          <h1 id="prog-h">
            {state === 'running' ? 'Exporting…' : state === 'pausing' ? 'Pausing…' : state === 'paused' ? 'Paused' : state === 'failed' ? 'Export failed' : 'Export finished'}
          </h1>
          <p className="lead">
            {run.org} → <span className="mono">{run.config.outDir}</span>
          </p>
        </div>
        <div className="quick">
          {state === 'running' ? (
            <Button onClick={props.onPause} busy={props.busy}>
              Pause
            </Button>
          ) : null}
          {state === 'paused' ? (
            <Button kind="primary" onClick={props.onResume} busy={props.busy}>
              Resume
            </Button>
          ) : null}
          {state === 'complete' || state === 'partial' || state === 'paused' || state === 'failed' ? <Button onClick={props.onReport}>View report</Button> : null}
        </div>
      </div>

      {props.error ? <Alert kind="error">{props.error}</Alert> : null}
      {state === 'failed' && run.error ? <Alert kind="error" title="The export stopped with an error">{run.error}</Alert> : null}
      {state === 'paused' && model.pausedReason ? (
        <Alert kind="warning" title="Paused">
          {model.pausedReason === 'Cancelled' ? 'You paused the export.' : model.pausedReason} Resume to continue where it stopped; finished objects are not exported again.
        </Alert>
      ) : null}

      <div className="stats">
        <div className="stat">
          <div className="stat-label">{model.phase ? PHASES[model.phase] : 'Starting'}</div>
          <div className="stat-value">{total || model.objects.length ? `${fmt(s.done)} / ${fmt(total || model.objects.length)}` : '…'}</div>
          <div className="stat-sub">{total || model.objects.length ? `objects done${s.failed ? `, ${s.failed} failed` : ''}` : 'planning the export'}</div>
          <Meter value={s.done + s.failed} max={total || 1} label="Objects finished" />
        </div>
        <div className="stat">
          <div className="stat-label">Records</div>
          <div className="stat-value">{fmt(s.rows)}</div>
          <div className="stat-sub">{model.plan ? `of about ${fmt(model.plan.estimatedRecords)}` : ''}</div>
        </div>
        {model.files ? (
          <div className="stat">
            <div className="stat-label">Files</div>
            <div className="stat-value">
              {fmt(model.files.done)} / {fmt(model.files.total)}
            </div>
            <div className="stat-sub">{model.files.failed ? `${model.files.failed} failed` : 'checksummed'}</div>
            <Meter value={model.files.done} max={model.files.total || 1} label="Files downloaded" />
          </div>
        ) : null}
        {api && apiPct !== null ? (
          <div className="stat">
            <div className="stat-label">API calls today (whole org)</div>
            <div className="stat-value">{Math.round(apiPct)}%</div>
            <div className="stat-sub">
              {fmt(api.used)} of {fmt(api.max)} · pauses below {api.floorPct}% left
            </div>
            <Meter value={api.used} max={api.max} label="Daily API calls used" warn={nearFloor} />
          </div>
        ) : null}
        {quiet ? (
          <div className={`stat${quiet.stale ? ' stat-stale' : ''}`}>
            <div className="stat-label">Last activity</div>
            <div className="stat-value">{quiet.text}</div>
            <div className="stat-sub">{quiet.stale ? 'quiet for a while: see Activity below' : 'the export is working'}</div>
          </div>
        ) : null}
      </div>

      {model.warnings.map((w) => (
        <Alert key={w} kind="warning">
          {w}
        </Alert>
      ))}

      <ActivityLog logs={model.logs} logFile={model.logFile} />

      <div className="toolbar">
        <span className="muted">
          {s.running ? `${s.running} in progress` : ''}
          {model.plan?.resumed ? ' · resumed run' : ''}
        </span>
        <label className="check-inline">
          <input type="checkbox" checked={onlyActive} onChange={(e) => setOnlyActive(e.target.checked)} /> hide finished objects
        </label>
      </div>
      <table className="objects progress-table">
        <thead>
          <tr>
            <th scope="col">Object</th>
            <th scope="col">Status</th>
            <th scope="col">API</th>
            <th scope="col" className="num">
              Rows
            </th>
            <th scope="col" className="num">
              Expected
            </th>
            <th scope="col">Error</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.name}>
              <td className="mono">{o.name}</td>
              <td>
                <span className={`badge badge-${o.status}`}>{o.status === 'started' ? 'running' : o.status}</span>
              </td>
              <td>{o.api ?? ''}</td>
              <td className="num">{fmt(o.rows)}</td>
              <td className="num">{fmt(o.expected)}</td>
              <td className="error-cell">{o.error ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
