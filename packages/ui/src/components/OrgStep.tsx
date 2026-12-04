import { useEffect, useState } from 'react';
import type { Api } from '../api.js';
import type { OrgSummary, Overview } from '../types.js';
import { Alert, Button, errorText, Field, fmt, Loading, Meter } from './ui.js';

export function OrgStep(props: {
  api: Api;
  org: string | null;
  onOrg: (org: string) => void;
  onLoadProfile: (name: string) => Promise<void>;
  onNext: () => void;
}) {
  const { api, org } = props;
  const [orgs, setOrgs] = useState<OrgSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<string[]>([]);
  const [showLogin, setShowLogin] = useState(false);

  useEffect(() => {
    api.orgs().then((r) => setOrgs(r.orgs), (e: unknown) => setError(errorText(e)));
    api.profiles().then((r) => setProfiles(r.profiles), () => {});
  }, [api]);

  useEffect(() => {
    if (!org) return;
    setOverview(null);
    setOverviewError(null);
    let live = true;
    api.overview(org).then(
      (o) => live && setOverview(o),
      (e: unknown) => live && setOverviewError(errorText(e)),
    );
    return () => {
      live = false;
    };
  }, [api, org]);

  const nav = (
    <div className="actions">
      <span />
      <Button kind="primary" disabled={!org || !overview} onClick={props.onNext}>
        Next: choose data
      </Button>
    </div>
  );

  return (
    <section className="panel" aria-labelledby="org-h">
      <div className="panel-head">
        <div>
          <h1 id="org-h">Choose an org</h1>
          <p className="lead">sf-exfil uses your existing sf CLI logins. It only ever reads from Salesforce.</p>
        </div>
        {profiles.length > 0 ? <ProfilePicker profiles={profiles} onLoad={props.onLoadProfile} /> : null}
      </div>
      {nav}

      {error ? <Alert kind="error" title="Could not list your sf CLI logins">{error}</Alert> : null}
      {!orgs && !error ? <Loading>Reading sf CLI logins…</Loading> : null}

      {orgs ? (
        <div className="org-list" role="radiogroup" aria-label="Orgs">
          {orgs.length === 0 ? <Alert kind="info">No sf CLI logins yet. Log in to an org to get started.</Alert> : null}
          {orgs.map((o) => (
            <button
              key={o.username}
              type="button"
              role="radio"
              aria-checked={org === o.label}
              className={`org-card${org === o.label ? ' selected' : ''}`}
              onClick={() => props.onOrg(o.label)}
            >
              <span className="org-name">{o.label}</span>
              <span className="org-user">{o.username}</span>
              <span className="org-tags">
                <span className={`tag tag-${o.kind}`}>{o.kind === 'org' ? 'org' : o.kind}</span>
                {o.isDefault ? <span className="tag">default</span> : null}
                {o.expired === true ? <span className="tag tag-bad">expired</span> : null}
                {o.error ? <span className="tag tag-bad" title={o.error}>login problem</span> : null}
              </span>
            </button>
          ))}
          <button type="button" className="org-card org-add" onClick={() => setShowLogin(true)}>
            <span className="org-name">+ Log in to an org</span>
            <span className="org-user">Opens the Salesforce login in your browser</span>
          </button>
        </div>
      ) : null}

      {showLogin ? (
        <LoginForm
          api={api}
          onCancel={() => setShowLogin(false)}
          onDone={(list, alias) => {
            setOrgs(list);
            setShowLogin(false);
            props.onOrg(alias);
          }}
        />
      ) : null}

      {org ? (
        <div className="org-overview">
          {overviewError ? <Alert kind="error" title={`Could not connect to ${org}`}>{overviewError}</Alert> : null}
          {!overview && !overviewError ? <Loading>Checking {org}…</Loading> : null}
          {overview ? <OverviewCard overview={overview} /> : null}
        </div>
      ) : null}

      {nav}
    </section>
  );
}

function OverviewCard({ overview }: { overview: Overview }) {
  const api = overview.limits.apiRequests;
  return (
    <div className="card">
      <dl className="facts">
        <div>
          <dt>Org ID</dt>
          <dd>{overview.org.orgId}</dd>
        </div>
        <div>
          <dt>User</dt>
          <dd>{overview.org.username}</dd>
        </div>
        <div>
          <dt>Instance</dt>
          <dd>{overview.org.instanceUrl}</dd>
        </div>
        <div>
          <dt>API calls left today</dt>
          <dd>
            {api ? (
              <>
                {fmt(api.Remaining)} of {fmt(api.Max)}
                <Meter value={api.Remaining} max={api.Max} label="API calls left today" warn={api.Remaining / api.Max < 0.2} />
                {api.Remaining / api.Max < 0.2 ? <span className="field-hint">Below the default 20% safety floor: exports will wait until the allowance recovers, unless you lower the floor in Options.</span> : null}
              </>
            ) : (
              'unknown'
            )}
          </dd>
        </div>
      </dl>
      {overview.permissions.warnings.map((w) => (
        <Alert key={w} kind="warning">
          {w}
        </Alert>
      ))}
    </div>
  );
}

function LoginForm({ api, onCancel, onDone }: { api: Api; onCancel: () => void; onDone: (orgs: OrgSummary[], alias: string) => void }) {
  const [alias, setAlias] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.login(alias.trim(), url.trim() || undefined);
      onDone(r.orgs, alias.trim());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="card login-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h2>Log in to an org</h2>
      <p className="muted">This runs <code>sf org login web</code>. Finish the login in the browser tab that opens, then come back here.</p>
      <div className="grid-2">
        <Field label="Alias" hint="A short name, e.g. prod or uat.">
          {(id) => <input id={id} value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="prod" required pattern="[A-Za-z0-9][A-Za-z0-9_.\-]*" autoFocus />}
        </Field>
        <Field label="My Domain URL (optional)" hint="Needed for sandboxes and Trailhead playgrounds, e.g. https://acme.my.salesforce.com">
          {(id) => <input id={id} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://login.salesforce.com" type="url" />}
        </Field>
      </div>
      {error ? <Alert kind="error">{error}</Alert> : null}
      {busy ? <Alert kind="info">Waiting for you to finish logging in in the browser…</Alert> : null}
      <div className="actions">
        <Button kind="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button kind="primary" type="submit" busy={busy} disabled={!alias.trim()}>
          Log in
        </Button>
      </div>
    </form>
  );
}

function ProfilePicker({ profiles, onLoad }: { profiles: string[]; onLoad: (name: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="profile-picker">
      <label>
        <span className="muted">Start from a saved profile</span>
        <select value={name} onChange={(e) => setName(e.target.value)} aria-label="Saved profile">
          <option value="">Choose…</option>
          {profiles.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      <Button
        disabled={!name}
        busy={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          onLoad(name).then(
            () => setBusy(false),
            (e: unknown) => {
              setBusy(false);
              setError(errorText(e));
            },
          );
        }}
      >
        Load
      </Button>
      {error ? <span className="field-message">{error}</span> : null}
    </div>
  );
}
