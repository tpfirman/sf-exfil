import { modifiedSinceValue, type Options } from '../wizard.js';
import { Button, Check, Field } from './ui.js';

export function OptionsStep({ value, onChange, onBack, onNext }: { value: Options; onChange: (o: Options) => void; onBack: () => void; onNext: () => void }) {
  const set = <K extends keyof Options>(k: K, v: Options[K]) => onChange({ ...value, [k]: v });
  const setFiles = <K extends keyof Options['files']>(k: K, v: Options['files'][K]) => onChange({ ...value, files: { ...value.files, [k]: v } });
  const f = value.files;
  const m = value.modified;
  const setModified = (patch: Partial<Options['modified']>) => set('modified', { ...m, ...patch });
  const modifiedIncomplete = modifiedSinceValue(m) === undefined;
  const nav = (
    <div className="actions">
      <Button kind="ghost" onClick={onBack}>
        Back
      </Button>
      <Button kind="primary" onClick={onNext} disabled={modifiedIncomplete}>
        Next: destination
      </Button>
    </div>
  );
  return (
    <section className="panel" aria-labelledby="opt-h">
      <h1 id="opt-h">Options</h1>
      {nav}

      <div className="card">
        <h2>Records</h2>
        <Check label="Include deleted and archived records" hint="Uses queryAll, so records in the recycle bin are exported too." checked={value.includeDeleted} onChange={(v) => set('includeDeleted', v)} />
        <Check label="Include formula and roll-up fields" hint="Values as calculated at export time." checked={value.includeFormula} onChange={(v) => set('includeFormula', v)} />
        <fieldset className="radios">
          <legend>Which records</legend>
          <label>
            <input type="radio" name="modified" checked={m.mode === 'off'} onChange={() => setModified({ mode: 'off' })} /> All records
          </label>
          <label>
            <input type="radio" name="modified" checked={m.mode === 'date'} onChange={() => setModified({ mode: 'date' })} /> Modified since{' '}
            <input type="date" aria-label="Modified since date" value={m.date} disabled={m.mode !== 'date'} onChange={(e) => setModified({ mode: 'date', date: e.target.value })} />
          </label>
          <label>
            <input type="radio" name="modified" checked={m.mode === 'relative'} onChange={() => setModified({ mode: 'relative' })} /> Modified in the last{' '}
            <input
              className="narrow"
              inputMode="numeric"
              aria-label="Number of days, months or years"
              value={m.amount}
              disabled={m.mode !== 'relative'}
              onChange={(e) => setModified({ mode: 'relative', amount: e.target.value })}
            />{' '}
            <select aria-label="Unit" value={m.unit} disabled={m.mode !== 'relative'} onChange={(e) => setModified({ mode: 'relative', unit: e.target.value as Options['modified']['unit'] })}>
              <option value="d">days</option>
              <option value="m">months</option>
              <option value="y">years</option>
            </select>
          </label>
          <span className="field-hint">
            {modifiedIncomplete
              ? m.mode === 'date'
                ? 'Pick a date.'
                : 'Enter a whole number.'
              : m.mode === 'off'
                ? 'Every record of the selected objects.'
                : 'Filters on the last modified date (or the created date when that is all an object has). Objects that cannot be filtered by date are exported in full. Files are filtered by their own last modified date, unless only files attached to exported records are chosen. A period is counted back from when the export starts.'}
          </span>
        </fieldset>
        <fieldset className="radios">
          <legend>Columns</legend>
          <label>
            <input type="radio" name="cols" checked={value.columnMode === 'typed'} onChange={() => set('columnMode', 'typed')} /> Typed{' '}
            <span className="field-hint">numbers, dates and booleans as real column types</span>
          </label>
          <label>
            <input type="radio" name="cols" checked={value.columnMode === 'text'} onChange={() => set('columnMode', 'text')} /> Text{' '}
            <span className="field-hint">every column as text, exactly as Salesforce returned it</span>
          </label>
        </fieldset>
      </div>

      <div className="card">
        <h2>Files</h2>
        <Check label="Download Files, Notes and Attachments" hint="Each file costs one API call. Checksums are verified against Salesforce." checked={f.enabled} onChange={(v) => setFiles('enabled', v)} />
        {f.enabled ? (
          <div className="indent">
            <fieldset className="radios">
              <legend>Which files</legend>
              <label>
                <input type="radio" name="files-scope" checked={f.scope === 'all'} onChange={() => setFiles('scope', 'all')} /> All files in the org
              </label>
              <label>
                <input type="radio" name="files-scope" checked={f.scope === 'linked'} onChange={() => setFiles('scope', 'linked')} /> Only files attached to exported records{' '}
                <span className="field-hint">a file linked only to its owner, a group or a library is skipped</span>
              </label>
            </fieldset>
            <Check label="Latest version only" checked={f.latestOnly} onChange={(v) => setFiles('latestOnly', v)} />
            <Check label="Include classic Attachments" checked={f.attachments} onChange={(v) => setFiles('attachments', v)} />
            <div className="grid-3">
              <Field label="Max file size (MB)" hint="Empty = no limit">
                {(id) => <input id={id} inputMode="decimal" value={f.maxSizeMb} onChange={(e) => setFiles('maxSizeMb', e.target.value)} placeholder="no limit" />}
              </Field>
              <Field label="Only these types" hint="e.g. PDF, PNG">
                {(id) => <input id={id} value={f.includeTypes} onChange={(e) => setFiles('includeTypes', e.target.value)} placeholder="all types" />}
              </Field>
              <Field label="Skip these types" hint="e.g. ZIP, MP4">
                {(id) => <input id={id} value={f.excludeTypes} onChange={(e) => setFiles('excludeTypes', e.target.value)} placeholder="none" />}
              </Field>
            </div>
          </div>
        ) : null}
      </div>

      <div className="card">
        <h2>API safety</h2>
        <Field label="Keep this much of the daily API allowance free (%)" hint="The export won't start, and pauses, if it would dip below this. Other integrations need API calls too.">
          {(id) => (
            <input
              id={id}
              type="number"
              min={0}
              max={90}
              value={value.safetyFloorPct}
              onChange={(e) => set('safetyFloorPct', Math.max(0, Math.min(90, Number(e.target.value) || 0)))}
              className="narrow"
            />
          )}
        </Field>
      </div>

      <div className="card">
        <h2>Run log</h2>
        <Field
          label="Log level"
          hint={
            <>
              Written to <span className="mono">~/.sf-exfil/logs/&lt;org&gt;/</span> and shown live while the export runs. It never holds record data or
              tokens. Debug adds every API request.
            </>
          }
        >
          {(id) => (
            <select id={id} value={value.logLevel} onChange={(e) => set('logLevel', e.target.value as Options['logLevel'])} className="narrow">
              <option value="debug">Debug</option>
              <option value="info">Info (default)</option>
              <option value="warn">Warnings and errors</option>
              <option value="error">Errors only</option>
              <option value="off">Off (no log file)</option>
            </select>
          )}
        </Field>
      </div>

      {nav}
    </section>
  );
}
