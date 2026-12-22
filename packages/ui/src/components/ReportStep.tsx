import { useMemo, useState } from 'react';
import type { Api } from '../api.js';
import type { RunSnapshot } from '../types.js';
import { Alert, Button, errorText, fmt } from './ui.js';

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

export function ReportStep({
  api,
  run,
  onNew,
  onRetry,
  busy = false,
  error = null,
}: {
  api: Api;
  run: RunSnapshot;
  onNew: () => void;
  /** Re-run a partial export, retrying only what failed. */
  onRetry?: () => void;
  busy?: boolean;
  error?: string | null;
}) {
  const m = run.result?.manifest;
  const [filter, setFilter] = useState<'all' | 'problems' | 'rows'>('problems');
  const [diag, setDiag] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const objects = useMemo(() => {
    const list = m?.objects ?? [];
    if (filter === 'problems') return list.filter((o) => o.status !== 'done' || (o.delta !== undefined && o.delta !== 0));
    if (filter === 'rows') return list.filter((o) => o.exported > 0);
    return list;
  }, [m, filter]);

  if (!m) {
    return (
      <section className="panel">
        <h1>Report</h1>
        {run.error ? <Alert kind="error" title="The export stopped with an error">{run.error}</Alert> : <Alert kind="info">The report appears when the export stops.</Alert>}
        <div className="actions">
          <span />
          <Button onClick={onNew}>New export</Button>
        </div>
      </section>
    );
  }

  const status = run.result?.status ?? run.state;
  const totalRows = m.objects.reduce((s, o) => s + o.exported, 0);
  const failed = m.objects.filter((o) => o.status === 'failed').length;
  const copyDiag = async () => {
    try {
      const r = await api.diag();
      setDiag(r.text);
      await navigator.clipboard?.writeText(r.text);
      setMessage({ kind: 'success', text: 'Diagnostics copied. They contain versions and error types only: no org data, names, tokens or paths.' });
    } catch (e) {
      setMessage({ kind: 'error', text: `Could not copy automatically (${errorText(e)}). Copy the text below instead.` });
    }
  };

  return (
    <section className="panel" aria-labelledby="rep-h">
      <div className="panel-head">
        <div>
          <h1 id="rep-h">Report</h1>
          <p className="lead">
            <span className={`badge badge-${status}`}>{status}</span> {fmt(m.objects.length)} objects, {fmt(totalRows)} records
            {m.apiCallsUsed !== undefined ? `, ${fmt(m.apiCallsUsed)} API calls` : ''}
          </p>
        </div>
        <div className="quick">
          <Button
            kind="primary"
            onClick={() =>
              api.openFolder().then(
                () => setMessage(null),
                (e: unknown) => setMessage({ kind: 'error', text: errorText(e) }),
              )
            }
          >
            Open folder
          </Button>
          <Button onClick={() => void copyDiag()}>Copy diagnostics</Button>
          <Button kind="ghost" onClick={onNew}>
            New export
          </Button>
        </div>
      </div>

      {message ? <Alert kind={message.kind}>{message.text}</Alert> : null}
      {diag ? <textarea className="diag" readOnly value={diag} aria-label="Diagnostics" rows={8} /> : null}
      {run.result?.stopReason ? (
        <Alert kind="warning" title="The export was paused">
          {run.result.stopReason}
        </Alert>
      ) : null}
      {m.run?.retryUntil && status === 'partial' ? (
        <Alert kind="error" title="Some objects or files failed">
          <p className="alert-p">
            {failed ? `${failed} object(s) failed; their errors are listed below. ` : ''}
            {m.files?.failed ? `${m.files.failed} file(s) failed. ` : ''}
            Retrying exports only what failed: objects continue after their last good page. Running the same export again before{' '}
            {new Date(m.run?.retryUntil ?? "").toLocaleString()} does the same; after that it pulls everything again.
          </p>
          {onRetry ? (
            <Button kind="primary" busy={busy} onClick={onRetry}>
              Retry what failed
            </Button>
          ) : null}
        </Alert>
      ) : failed ? (
        <Alert kind="error">{failed} object(s) failed. Their errors are listed below.</Alert>
      ) : null}
      {error ? <Alert kind="error">{error}</Alert> : null}
      {m.run?.resumeNote ? <Alert kind="info" title="Started from scratch">{m.run?.resumeNote}</Alert> : null}
      {m.pruned?.length || m.prunedFiles ? (
        <Alert kind="info" title="Removed data of objects no longer selected">
          {m.pruned?.length ? `Tables: ${m.pruned.join(', ')}. ` : ''}
          {m.prunedFiles ? `${fmt(m.prunedFiles)} old file(s).` : ''}
        </Alert>
      ) : null}

      <div className="card">
        <h2>Outputs</h2>
        <ul className="plain mono">
          {(run.result?.outputs.length ? run.result.outputs : [run.config.outDir]).map((o) => (
            <li key={o}>{o}</li>
          ))}
        </ul>
      </div>

      {m.files ? (
        <div className="card">
          <h2>Files</h2>
          <p>
            {fmt(m.files.downloaded)} of {fmt(m.files.count)} downloaded ({bytes(m.files.totalBytes)}), {fmt(m.files.failed)} failed, {fmt(m.files.checksumMatches)} checksums matched
            {m.files.checksumMismatches ? `, ${fmt(m.files.checksumMismatches)} mismatched` : ''}.
          </p>
        </div>
      ) : null}

      {m.warnings.map((w) => (
        <Alert key={w} kind="warning">
          {w}
        </Alert>
      ))}

      <div className="toolbar">
        <h2>Objects</h2>
        <div className="segmented" role="radiogroup" aria-label="Filter objects">
          {(
            [
              ['problems', 'Problems'],
              ['rows', 'With records'],
              ['all', 'All'],
            ] as const
          ).map(([k, label]) => (
            <button key={k} type="button" role="radio" aria-checked={filter === k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {objects.length === 0 ? <p className="muted">{filter === 'problems' ? 'No problems: every object exported with the expected count.' : 'Nothing to show.'}</p> : null}
      {objects.length > 0 ? (
        <table className="objects">
          <thead>
            <tr>
              <th scope="col">Object</th>
              <th scope="col">Status</th>
              <th scope="col">API</th>
              <th scope="col" className="num">
                Expected
              </th>
              <th scope="col" className="num">
                Exported
              </th>
              <th scope="col" className="num">
                Delta
              </th>
              <th scope="col">Notes</th>
            </tr>
          </thead>
          <tbody>
            {objects.map((o) => (
              <tr key={o.name}>
                <td className="mono">{o.name}</td>
                <td>
                  <span className={`badge badge-${o.status}`}>{o.status}</span>
                </td>
                <td>{o.api ?? ''}</td>
                <td className="num">{fmt(o.expected)}</td>
                <td className="num">{fmt(o.exported)}</td>
                <td className="num">{o.delta ? fmt(o.delta) : ''}</td>
                <td className="error-cell">{o.error ?? o.countNote ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {m.notExported.length > 0 ? (
        <details className="card">
          <summary>{m.notExported.length} object(s) not exported</summary>
          <ul className="plain">
            {m.notExported.map((n) => (
              <li key={n.name}>
                <span className="mono">{n.name}</span>: <span className="muted">{n.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
