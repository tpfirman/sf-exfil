import { useEffect, useState } from 'react';
import type { Api } from '../api.js';
import type { AccessResult, PlanSummary, Profile } from '../types.js';
import { Alert, Button, errorText, fmt, Loading } from './ui.js';

export function ReviewStep(props: {
  api: Api;
  org: string;
  profile: Profile;
  starting: boolean;
  startError: string | null;
  onBack: () => void;
  onEditOptions: () => void;
  /** Leave these objects out of the selection (the plan is then made again). */
  onExclude: (objects: string[]) => void;
  onStart: (fresh: boolean) => void;
  /** Continue the export in the folder with its own settings. */
  onResumeFolder: (outDir: string, password?: string) => void;
}) {
  const { api, org, profile } = props;
  const [plan, setPlan] = useState<PlanSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState(false);
  const [access, setAccess] = useState<AccessResult | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [accessRun, setAccessRun] = useState(0);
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

  // Once the plan is there, check read access to everything it selects; Re-check runs it again.
  const planned = plan !== null;
  useEffect(() => {
    if (!planned) return;
    let live = true;
    setAccess(null);
    setAccessError(null);
    api.access(org, JSON.parse(profileKey) as Profile).then(
      (r) => live && setAccess(r),
      (e: unknown) => live && setAccessError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [api, org, profileKey, planned, accessRun]);
  const accessBlocked = !access?.ok;

  const records = plan?.objects.reduce((s, o) => s + (o.estimatedRecords ?? 0), 0) ?? 0;
  const bulk = plan?.objects.filter((o) => o.api === 'bulk').length ?? 0;
  const pct = plan?.budget.pctOfRemaining;
  const fullCount = plan?.cutoff ? plan.objects.filter((o) => o.cutoffNote).length : 0;
  const nav = (
    <div className="actions">
      <Button kind="ghost" onClick={props.onBack} disabled={props.starting}>
        Back
      </Button>
      <span className="actions-right">
        {plan && accessBlocked ? <span className="field-hint">{access || accessError ? 'Fix access first' : 'Checking access…'}</span> : null}
        <label className="check-inline" title="Ignore an interrupted export in this folder and start over">
          <input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> start over (don't resume)
        </label>
        <Button kind="primary" disabled={!plan || plan.budgetProblem !== null || plan.objects.length === 0 || accessBlocked} busy={props.starting} onClick={() => props.onStart(fresh)}>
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
            <Stat label="Files" value={profile.files?.enabled ? 'yes' : 'no'} sub={profile.files?.enabled ? (profile.files.scope === 'linked' ? 'attached to exported records; counted when listed' : 'all in the org; counted when listed') : undefined} />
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
              <div>
                <dt>Records</dt>
                <dd>
                  {plan.cutoff
                    ? `Modified since ${plan.cutoff.at.slice(0, 10)}${plan.cutoff.source === 'relative' ? ` (the last ${describePeriod(plan.cutoff.value)})` : ''}`
                    : 'All records'}
                  {fullCount > 0 ? <span className="field-hint"> · {fullCount} object(s) that can't be filtered by date are exported in full</span> : null}
                </dd>
              </div>
              {plan.config.history && plan.config.history !== 'preset' ? (
                <div>
                  <dt>Field history</dt>
                  <dd>
                    {plan.config.history === 'none'
                      ? 'none'
                      : `only for the selected objects (${fmt(plan.objects.filter((o) => /History$/.test(o.name)).length)} history objects)`}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>

          <AccessCard
            access={access}
            error={accessError}
            objects={plan.objects.length}
            onRecheck={() => setAccessRun((n) => n + 1)}
            onExclude={(names) => props.onExclude(names)}
          />

          <ResumeBanner plan={plan} fresh={fresh} starting={props.starting} onResumeFolder={props.onResumeFolder} />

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

function ResumeBanner(props: { plan: PlanSummary; fresh: boolean; starting: boolean; onResumeFolder: (outDir: string, password?: string) => void }) {
  const r = props.plan.resume;
  const [pw, setPw] = useState('');
  if (!r.found) return null;
  const when = new Date(r.startedAt).toLocaleString();
  const o = r.objects;
  const progress = `${fmt(o.done)} of ${fmt(o.total)} objects done${o.failed ? `, ${fmt(o.failed)} failed` : ''}`;
  const what = r.status === 'partial' ? 'An export that finished with errors' : 'An interrupted export';
  if (r.resumable && !props.fresh) {
    return (
      <Alert kind="info" title="This continues an earlier export">
        {what} from {when} is in this folder ({progress}). Starting continues it: finished objects are skipped and the rest continue where they
        stopped. Tick “start over” to pull everything again instead.
      </Alert>
    );
  }
  if (r.resumable) {
    return <Alert kind="warning" title="Starting over">{what} from {when} in this folder will be discarded, and all data pulled again.</Alert>;
  }
  return (
    <Alert kind="warning" title="An earlier export in this folder will be replaced">
      <p className="alert-p">
        {what} from {when} is in this folder ({progress}). {r.reason ?? ''} Starting this export discards it.
      </p>
      {r.resumableAsIs ? (
        <div className="input-row">
          {r.encrypted ? <input type="password" aria-label="Password of the earlier export" placeholder="Its password" value={pw} onChange={(e) => setPw(e.target.value)} /> : null}
          <Button busy={props.starting} disabled={r.encrypted && !pw} onClick={() => props.onResumeFolder(props.plan.config.outDir, r.encrypted ? pw : undefined)}>
            Resume that export with its own settings
          </Button>
        </div>
      ) : null}
    </Alert>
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

function AccessCard(props: { access: AccessResult | null; error: string | null; objects: number; onRecheck: () => void; onExclude: (objects: string[]) => void }) {
  const { access, error } = props;
  const recheck = (
    <Button kind="ghost" onClick={props.onRecheck} disabled={!access && !error}>
      Re-check
    </Button>
  );
  if (error) {
    return (
      <Alert kind="error" title="Could not check access">
        <p>{error}</p>
        <p>The export can start once a check succeeds.</p>
        {recheck}
      </Alert>
    );
  }
  if (!access) return <Loading>Checking read access to {fmt(props.objects)} objects (about {fmt(Math.ceil(props.objects / 25))} API calls)…</Loading>;
  if (access.ok) {
    return (
      <div className="card access-ok">
        <p>
          All {fmt(access.checked)} objects can be read ({fmt(access.apiCalls)} API calls).
          {access.viewAllData === false ? ' Without "View All Data", sharing rules still decide which records you get.' : ''}
        </p>
        {recheck}
      </div>
    );
  }
  const names = access.failures.map((f) => f.object);
  return (
    <Alert kind="error" title="Fix access before exporting">
      {access.apiEnabled === false ? <p>Your user lacks "API Enabled", so no data can be read. Ask an admin to grant it, then re-check.</p> : null}
      {access.failures.length > 0 ? (
        <>
          <p>
            {fmt(access.failures.length)} of {fmt(access.checked)} objects can't be read with your permissions. Grant access in Salesforce and re-check, or leave them out.
          </p>
          <table className="access-failures">
            <thead>
              <tr>
                <th>Object</th>
                <th>Error</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {access.failures.map((f) => (
                <tr key={f.object}>
                  <td className="mono">{f.object}</td>
                  <td className="mono">{f.errorCode}</td>
                  <td>{f.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
      <div className="actions">
        {recheck}
        {names.length > 0 ? (
          <Button kind="ghost" onClick={() => props.onExclude(names)}>
            Leave out {names.length === 1 ? names[0] : `these ${fmt(names.length)} objects`}
          </Button>
        ) : null}
      </div>
    </Alert>
  );
}

/** "365d" → "365 days". */
function describePeriod(v: string): string {
  const m = /^(\d+)([dmy])$/.exec(v);
  if (!m) return v;
  const n = Number(m[1]);
  const unit = m[2] === 'd' ? 'day' : m[2] === 'm' ? 'month' : 'year';
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
