import { useEffect, useState } from 'react';
import type { Api } from '../api.js';
import type { PlanSummary, Profile } from '../types.js';
import { Alert, Button, errorText, fmt, Loading } from './ui.js';

export function ReviewStep(props: {
  api: Api;
  org: string;
  profile: Profile;
  starting: boolean;
  startError: string | null;
  onBack: () => void;
  onEditOptions: () => void;
  onStart: (fresh: boolean) => void;
}) {
  const { api, org, profile } = props;
  const [plan, setPlan] = useState<PlanSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState(false);
  const profileKey = JSON.stringify(profile);

  useEffect(() => {
    let live = true;
    setPlan(null);
    setError(null);
    api.plan(org, JSON.parse(profileKey) as Profile).then(
      (p) => live && setPlan(p),
      (e: unknown) => live && setError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [api, org, profileKey]);

  const records = plan?.objects.reduce((s, o) => s + (o.estimatedRecords ?? 0), 0) ?? 0;
  const bulk = plan?.objects.filter((o) => o.api === 'bulk').length ?? 0;
  const pct = plan?.budget.pctOfRemaining;
  const nav = (
    <div className="actions">
      <Button kind="ghost" onClick={props.onBack} disabled={props.starting}>
        Back
      </Button>
      <span className="actions-right">
        <label className="check-inline" title="Ignore an interrupted export in this folder and start over">
          <input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> start over (don't resume)
        </label>
        <Button kind="primary" disabled={!plan || plan.budgetProblem !== null || plan.objects.length === 0} busy={props.starting} onClick={() => props.onStart(fresh)}>
          Start export
        </Button>
      </span>
    </div>
  );

  return (
    <section className="panel" aria-labelledby="rev-h">
      <h1 id="rev-h">Review</h1>
      {nav}
      {error ? <Alert kind="error" title="Could not plan the export">{error}</Alert> : null}
      {!plan && !error ? <Loading>Planning: reading object definitions and counting records…</Loading> : null}

      {plan ? (
        <>
          <div className="stats">
            <Stat label="Objects" value={fmt(plan.objects.length)} sub={bulk ? `${bulk} via Bulk API` : 'all via REST'} />
            <Stat label="Records (approx.)" value={fmt(records)} />
            <Stat
              label="API calls (est.)"
              value={fmt(plan.budget.apiCalls)}
              sub={pct !== undefined ? `${pct < 1 ? '<1' : Math.round(pct)}% of today's remaining` : undefined}
            />
            <Stat label="Files" value={profile.files?.enabled ? 'yes' : 'no'} sub={profile.files?.enabled ? 'counted when listed' : undefined} />
          </div>

          <div className="card">
            <dl className="facts">
              <div>
                <dt>Format</dt>
                <dd>{plan.config.writer}</dd>
              </div>
              <div>
                <dt>Saved to</dt>
                <dd className="mono">{plan.config.outDir}</dd>
              </div>
              <div>
                <dt>File name</dt>
                <dd className="mono">{plan.config.baseName}</dd>
              </div>
              <div>
                <dt>Encrypted</dt>
                <dd>{plan.config.encrypt ? 'yes' : 'no'}</dd>
              </div>
            </dl>
          </div>

          {plan.budgetProblem ? (
            <Alert kind="error" title="This export can't start right now">
              <p className="alert-p">{plan.budgetProblem}</p>
              <p className="alert-p">
                Select fewer objects, try again later (the allowance is a rolling 24 hours), or lower the API safety floor.{' '}
                <button type="button" className="link" onClick={props.onEditOptions}>
                  Change the safety floor
                </button>
              </p>
            </Alert>
          ) : null}
          {plan.warnings.map((w) => (
            <Alert key={w} kind="warning">
              {w}
            </Alert>
          ))}
          {plan.notExported.length > 0 ? (
            <details className="card">
              <summary>
                {plan.notExported.length} selected object{plan.notExported.length === 1 ? '' : 's'} can't be exported
              </summary>
              <ul className="plain">
                {plan.notExported.map((n) => (
                  <li key={n.name}>
                    <span className="mono">{n.name}</span>: <span className="muted">{n.reason}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}

          <SaveProfile api={api} profile={profile} />
        </>
      ) : null}

      {props.startError ? <Alert kind="error" title="The export did not start">{props.startError}</Alert> : null}
      {nav}
    </section>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string | undefined }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub ? <div className="stat-sub">{sub}</div> : null}
    </div>
  );
}

function SaveProfile({ api, profile }: { api: Api; profile: Profile }) {
  const [name, setName] = useState('');
  const [state, setState] = useState<{ kind: 'idle' | 'busy' | 'saved' | 'error'; msg?: string }>({ kind: 'idle' });
  return (
    <div className="card save-profile">
      <h2>Save as profile</h2>
      <p className="muted">
        Re-run this export later from here, or headless: <code>sf exfil run --profile ~/.sf-exfil/profiles/{name || '<name>'}.json</code>. Passwords are never saved.
      </p>
      <div className="input-row">
        <input aria-label="Profile name" placeholder="Weekly backup" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
        <Button
          busy={state.kind === 'busy'}
          disabled={!name.trim()}
          onClick={() => {
            setState({ kind: 'busy' });
            api.saveProfile(name.trim(), profile).then(
              () => setState({ kind: 'saved', msg: `Saved "${name.trim()}".` }),
              (e: unknown) => setState({ kind: 'error', msg: errorText(e) }),
            );
          }}
        >
          Save profile
        </Button>
      </div>
      {state.kind === 'saved' ? <Alert kind="success">{state.msg}</Alert> : null}
      {state.kind === 'error' ? <Alert kind="error">{state.msg}</Alert> : null}
    </div>
  );
}
