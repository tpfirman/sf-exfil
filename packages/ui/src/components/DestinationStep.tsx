import { useEffect, useState } from 'react';
import type { Api } from '../api.js';
import type { Destination, Writer } from '../wizard.js';
import { FolderPicker } from './FolderPicker.js';
import { Alert, Button, Check, Field } from './ui.js';

const WRITERS: Array<{ id: Writer; title: string; text: string }> = [
  { id: 'duckdb', title: 'DuckDB', text: 'One database file, updated in place on each run. Fast for analysis.' },
  { id: 'sqlite', title: 'SQLite', text: 'One database file, updated in place. Opens in almost any tool.' },
  { id: 'csv-zip', title: 'CSV zip', text: 'A dated zip of CSV files per run, a snapshot you can open anywhere.' },
];

/** The engine's MIN_PASSWORD_LENGTH; the UI can't import engine code, and a test keeps them equal. */
export const MIN_PASSWORD_LENGTH = 12;

export function passwordProblem(encrypt: boolean, pw: string, pw2: string): string | null {
  if (!encrypt) return null;
  if (pw.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (pw !== pw2) return 'The passwords do not match.';
  return null;
}

export function DestinationStep(props: {
  api: Api;
  org: string;
  value: Destination;
  onChange: (d: Destination) => void;
  password: string;
  onPassword: (p: string) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const { api, org, value } = props;
  const [defaults, setDefaults] = useState<{ outDir: string; baseName: string } | null>(null);
  const [picking, setPicking] = useState(false);
  const [pw2, setPw2] = useState(props.password);
  const set = <K extends keyof Destination>(k: K, v: Destination[K]) => props.onChange({ ...value, [k]: v });

  useEffect(() => {
    let live = true;
    api.defaults(org, value.writer).then((d) => live && setDefaults(d), () => {});
    return () => {
      live = false;
    };
  }, [api, org, value.writer]);

  const pwProblem = passwordProblem(value.encrypt, props.password, pw2);
  const ext = value.writer === 'csv-zip' ? '.zip' : value.writer === 'duckdb' ? '.duckdb' : '.sqlite';

  const nav = (
    <div className="actions">
      <Button kind="ghost" onClick={props.onBack}>
        Back
      </Button>
      <Button kind="primary" disabled={pwProblem !== null} onClick={props.onNext}>
        Next: review
      </Button>
    </div>
  );

  return (
    <section className="panel" aria-labelledby="dest-h">
      <h1 id="dest-h">Destination</h1>
      {nav}

      <div className="writer-list" role="radiogroup" aria-label="Output format">
        {WRITERS.map((w) => (
          <button key={w.id} type="button" role="radio" aria-checked={value.writer === w.id} className={`writer-card${value.writer === w.id ? ' selected' : ''}`} onClick={() => set('writer', w.id)}>
            <span className="org-name">{w.title}</span>
            <span className="muted">{w.text}</span>
          </button>
        ))}
      </div>

      <div className="card">
        <Field label="Output folder" hint={`Default: ${defaults?.outDir ?? '~/sf-exfil/<org>'}`}>
          {(id) => (
            <div className="input-row">
              <input id={id} value={value.outDir} placeholder={defaults?.outDir ?? ''} onChange={(e) => set('outDir', e.target.value)} />
              <Button onClick={() => setPicking(true)}>Browse…</Button>
            </div>
          )}
        </Field>
        <Field label="File name" hint={`Saved as ${(value.baseName.trim() || defaults?.baseName) ?? '…'}${ext}. {alias} and {date} are filled in for you.`}>
          {(id) => <input id={id} value={value.baseName} placeholder={defaults?.baseName ?? ''} onChange={(e) => set('baseName', e.target.value)} />}
        </Field>
      </div>

      {value.writer !== 'csv-zip' ? (
        <div className="card">
          <Check
            label="Remove data of objects no longer selected"
            hint="The database is updated in place. With this on, tables an earlier run created for objects you've since deselected are dropped, and downloaded files no longer in the export are deleted. Off: they're kept and marked as not selected in the _objects table."
            checked={value.prune}
            onChange={(v) => set('prune', v)}
          />
        </div>
      ) : null}

      <div className="card">
        <Check
          label="Encrypt the output"
          hint={value.writer === 'csv-zip' ? 'AES-256 zip (open it with 7-Zip or similar).' : 'Encrypted database; downloaded files go into an AES-256 zip next to it.'}
          checked={value.encrypt}
          onChange={(v) => set('encrypt', v)}
        />
        {value.encrypt ? (
          <div className="grid-2 indent">
            <Field label="Password" hint="At least 12 characters; a passphrase of several words is best. Never saved. You'll need it to open the output.">
              {(id) => <input id={id} type="password" autoComplete="new-password" value={props.password} onChange={(e) => props.onPassword(e.target.value)} />}
            </Field>
            <Field label="Repeat password" error={props.password && pw2 ? pwProblem : null}>
              {(id) => <input id={id} type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />}
            </Field>
          </div>
        ) : null}
        {value.encrypt && value.writer === 'csv-zip' ? (
          <Alert kind="warning" title="What a zip password protects">
            The file contents are encrypted, but the names inside the zip (object names and file names) can be read without the password, and the
            zip format makes passwords quick to guess. For sensitive data, choose SQLite with a long passphrase.
          </Alert>
        ) : null}
        {value.encrypt && value.writer === 'duckdb' ? (
          <Alert kind="info" title="One-time download">
            Encrypted DuckDB files need DuckDB&apos;s httpfs extension, downloaded once from extensions.duckdb.org the first time. Offline? Choose SQLite.
          </Alert>
        ) : null}
        {value.encrypt ? (
          <Alert kind="warning" title="Plaintext while the export runs">
            Until the export finishes, {value.writer === 'csv-zip' ? 'CSV parts and downloaded files' : 'downloaded files'} sit unencrypted in the output
            folder. They are only visible to you, and they are deleted at the end, but deleted files can be recovered from the disk. For sensitive
            data, choose a folder on an encrypted disk. The run log in <span className="mono">~/.sf-exfil/logs</span> is not encrypted either: it names
            objects and records errors, but holds no record data (Options → Run log → Off writes none).
          </Alert>
        ) : null}
      </div>

      {picking ? (
        <FolderPicker
          api={api}
          start={value.outDir || defaults?.outDir || ''}
          onCancel={() => setPicking(false)}
          onPick={(p) => {
            set('outDir', p);
            setPicking(false);
          }}
        />
      ) : null}

      {nav}
    </section>
  );
}
