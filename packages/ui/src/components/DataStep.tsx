import { useMemo, useState } from 'react';
import { applyHistoryRule, presetNames } from '../selection.js';
import type { HistoryRule, OrgObject } from '../types.js';
import { Alert, Button, Check, fmt, Loading } from './ui.js';

type Group = { key: string; title: string; objects: OrgObject[]; selectable: boolean; defaultOpen: boolean };

const HIDE_EMPTY_KEY = 'sfx.hideEmpty';

function groupsOf(objects: OrgObject[], showSystem: boolean): Group[] {
  const by = (pred: (o: OrgObject) => boolean) => objects.filter(pred);
  const managed = new Map<string, OrgObject[]>();
  for (const o of objects) if (o.exportable && o.category === 'managed') managed.set(o.namespace ?? '?', [...(managed.get(o.namespace ?? '?') ?? []), o]);
  const groups: Group[] = [
    { key: 'standard', title: 'Standard', objects: by((o) => o.exportable && o.category === 'standard'), selectable: true, defaultOpen: true },
    { key: 'custom', title: 'Custom', objects: by((o) => o.exportable && o.category === 'custom'), selectable: true, defaultOpen: true },
    ...[...managed.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ns, list]) => ({ key: `managed:${ns}`, title: `Managed package: ${ns}`, objects: list, selectable: true, defaultOpen: true })),
    { key: 'history', title: 'Field history', objects: by((o) => o.exportable && o.category === 'history'), selectable: true, defaultOpen: false },
  ];
  if (showSystem) {
    groups.push({ key: 'system', title: 'System', objects: by((o) => o.exportable && o.category === 'system'), selectable: true, defaultOpen: false });
    groups.push({ key: 'no', title: "Can't be exported", objects: by((o) => !o.exportable), selectable: false, defaultOpen: false });
  }
  return groups.filter((g) => g.objects.length > 0);
}

/** The best count we have: an exact one fetched on request, else Salesforce's approximate one. */
export function countOf(o: OrgObject, exact: ReadonlyMap<string, number | null>): { n: number | undefined; exact: boolean } {
  const e = exact.get(o.name);
  if (typeof e === 'number') return { n: e, exact: true };
  return { n: o.approxCount, exact: false };
}

/** Empty means counted as 0. An unknown count (never counted, or Salesforce couldn't) is not empty. */
export function isEmpty(o: OrgObject, exact: ReadonlyMap<string, number | null>): boolean {
  return countOf(o, exact).n === 0;
}

/** Objects worth counting exactly: no count yet, or only an approximate 0 (which can be stale). */
export function needsCount(o: OrgObject, exact: ReadonlyMap<string, number | null>): boolean {
  if (!o.exportable || exact.has(o.name)) return false;
  return o.approxCount === undefined || o.approxCount === 0;
}

function readHideEmpty(): boolean {
  try {
    return localStorage.getItem(HIDE_EMPTY_KEY) === '1';
  } catch {
    return false;
  }
}

export function DataStep(props: {
  objects: OrgObject[] | null;
  error: string | null;
  selected: Set<string>;
  onChange: (s: Set<string>) => void;
  history: HistoryRule;
  onHistory: (rule: HistoryRule) => void;
  exact: ReadonlyMap<string, number | null>;
  /** Count these objects exactly; resolves with the API calls used. */
  onCount: (names: string[]) => Promise<number>;
  onBack: () => void;
  onNext: () => void;
}) {
  const { objects, selected, exact, history } = props;
  const [query, setQuery] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const [hideEmpty, setHideEmptyState] = useState(readHideEmpty);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [counting, setCounting] = useState(false);
  const [countNote, setCountNote] = useState<string | null>(null);
  const [countError, setCountError] = useState<string | null>(null);

  const setHideEmpty = (v: boolean) => {
    setHideEmptyState(v);
    try {
      localStorage.setItem(HIDE_EMPTY_KEY, v ? '1' : '0');
    } catch {
      // a preference only
    }
  };

  const q = query.trim().toLowerCase();
  const allGroups = useMemo(() => (objects ? groupsOf(objects, showSystem) : []), [objects, showSystem]);
  const groups = useMemo(() => {
    const match = (o: OrgObject) => !q || o.name.toLowerCase().includes(q) || o.label.toLowerCase().includes(q);
    return allGroups
      .map((g) => {
        const matching = g.objects.filter(match);
        const visible = hideEmpty ? matching.filter((o) => !isEmpty(o, exact)) : matching;
        return { ...g, objects: visible, hidden: matching.length - visible.length };
      })
      .filter((g) => g.objects.length > 0 || g.hidden > 0);
  }, [allGroups, q, hideEmpty, exact]);

  if (props.error) return <Alert kind="error" title="Could not list the org's objects">{props.error}</Alert>;
  if (!objects) return <Loading>Discovering objects and record counts…</Loading>;

  // Under a history rule the history objects follow the rest of the selection.
  const change = (next: Set<string>) => props.onChange(history === 'preset' ? next : applyHistoryRule(objects, next, history));
  const set = (names: Iterable<string>, on: boolean) => {
    const next = new Set(selected);
    for (const n of names) {
      if (on) next.add(n);
      else next.delete(n);
    }
    change(next);
  };
  const setRule = (rule: HistoryRule) => {
    props.onHistory(rule);
    if (rule !== 'preset') props.onChange(applyHistoryRule(objects, selected, rule));
  };

  const selectedRecords = objects.reduce((s, o) => s + (selected.has(o.name) ? (countOf(o, exact).n ?? 0) : 0), 0);
  const hiddenSelected = hideEmpty ? objects.filter((o) => selected.has(o.name) && isEmpty(o, exact)).length : 0;
  // Includes rows hidden as empty: an approximate 0 can be stale, so it is worth confirming.
  const matches = (o: OrgObject) => !q || o.name.toLowerCase().includes(q) || o.label.toLowerCase().includes(q);
  const toCount = allGroups.filter((g) => g.selectable).flatMap((g) => g.objects.filter((o) => matches(o) && needsCount(o, exact)).map((o) => o.name));
  const countCalls = Math.ceil(toCount.length / 25) + (toCount.length > 0 ? 1 : 0);
  const count = async () => {
    setCounting(true);
    setCountError(null);
    setCountNote(null);
    try {
      const calls = await props.onCount(toCount);
      setCountNote(`Counted ${fmt(toCount.length)} objects using ${fmt(calls)} API calls.`);
    } catch (e) {
      setCountError(e instanceof Error ? e.message : String(e));
    } finally {
      setCounting(false);
    }
  };

  const setAllOpen = (value: boolean) => setOpen(Object.fromEntries(allGroups.map((g) => [g.key, value])));
  const replaces = 'Replaces your current selection in every section';
  const nav = (
    <div className="actions">
      <Button kind="ghost" onClick={props.onBack}>
        Back
      </Button>
      <Button kind="primary" disabled={selected.size === 0} onClick={props.onNext}>
        Next: options
      </Button>
    </div>
  );

  return (
    <section className="panel" aria-labelledby="data-h">
      <div className="panel-head">
        <div>
          <h1 id="data-h">Choose data</h1>
          <p className="lead">
            <strong>{fmt(selected.size)}</strong> objects selected, about <strong>{fmt(selectedRecords)}</strong> records.
            {hiddenSelected > 0 ? <span className="muted"> {fmt(hiddenSelected)} selected objects are hidden because they are empty.</span> : null}
          </p>
        </div>
        <div className="quick">
          <Button title={replaces} onClick={() => change(presetNames(objects, 'business'))}>
            Select all business data
          </Button>
          <Button title={replaces} onClick={() => change(presetNames(objects, 'everything'))}>
            Select everything
          </Button>
          <Button kind="ghost" title="Unticks every object in every section" onClick={() => change(new Set())}>
            Clear all selections
          </Button>
        </div>
      </div>

      {nav}

      <div className="toolbar">
        <input type="search" placeholder="Search objects by name or label" aria-label="Search objects" value={query} onChange={(e) => setQuery(e.target.value)} />
        <span className="toolbar-right">
          <Check label="Hide empty objects" checked={hideEmpty} onChange={setHideEmpty} />
          <Check label="Show system objects" checked={showSystem} onChange={setShowSystem} />
          <span className="quick">
            <Button kind="ghost" disabled={q !== ''} title={q ? 'Clear the search to collapse groups' : undefined} onClick={() => setAllOpen(true)}>
              Expand all
            </Button>
            <Button kind="ghost" disabled={q !== ''} title={q ? 'Clear the search to collapse groups' : undefined} onClick={() => setAllOpen(false)}>
              Collapse all
            </Button>
          </span>
        </span>
      </div>
      <div className="toolbar">
        <span className="muted">
          Record counts are Salesforce&apos;s approximate ones; some objects have none (–).
          {countNote ? ` ${countNote}` : ''}
        </span>
        <Button
          kind="ghost"
          busy={counting}
          disabled={toCount.length === 0}
          title={toCount.length === 0 ? 'Every object shown has a count' : 'Runs an exact COUNT() for objects with no count or an approximate 0'}
          onClick={() => void count()}
        >
          {toCount.length === 0 ? 'All shown objects counted' : `Count ${fmt(toCount.length)} unknown objects (≈${fmt(countCalls)} API calls)`}
        </Button>
      </div>
      {countError ? <Alert kind="error" title="Could not count the objects">{countError}</Alert> : null}

      {groups.length === 0 ? <p className="muted">No objects match “{query}”.</p> : null}
      <div className="groups">
        {groups.map((g) => {
          const isOpen = q ? true : (open[g.key] ?? g.defaultOpen);
          const ruled = g.key === 'history' && history !== 'preset';
          const selectable = g.selectable && !ruled;
          const names = g.objects.map((o) => o.name);
          const on = names.filter((n) => selected.has(n)).length;
          return (
            <div className="group" key={g.key}>
              <div className="group-head">
                {g.selectable ? (
                  <input
                    type="checkbox"
                    aria-label={`Select all ${g.title}`}
                    disabled={!selectable}
                    checked={names.length > 0 && on === names.length}
                    ref={(el) => {
                      if (el) el.indeterminate = on > 0 && on < names.length;
                    }}
                    onChange={(e) => set(names, e.target.checked)}
                  />
                ) : null}
                <button type="button" className="group-toggle" aria-expanded={isOpen} onClick={() => setOpen({ ...open, [g.key]: !isOpen })}>
                  <span className="chev">{isOpen ? '▾' : '▸'}</span> {g.title}{' '}
                  <span className="muted">
                    {g.selectable ? `${on} of ${names.length}` : names.length}
                    {g.hidden > 0 ? `, ${g.hidden} empty hidden` : ''}
                  </span>
                </button>
                {g.key === 'history' ? (
                  <span className="group-extra">
                    <label className="check-inline">
                      Export{' '}
                      <select aria-label="Which field history to export" value={history} onChange={(e) => setRule(e.target.value as HistoryRule)}>
                        <option value="preset">the history ticked below</option>
                        <option value="selected">only history of selected objects</option>
                        <option value="none">no field history</option>
                      </select>
                    </label>
                    {history === 'preset' ? (
                      <Button kind="ghost" title="Ticks the history of the selected objects and unticks the rest, once" onClick={() => props.onChange(applyHistoryRule(objects, selected, 'selected'))}>
                        Match selected objects
                      </Button>
                    ) : null}
                  </span>
                ) : null}
              </div>
              {isOpen && g.objects.length > 0 ? (
                <table className="objects">
                  <thead>
                    <tr>
                      <th scope="col" className="col-check">
                        <span className="sr-only">Selected</span>
                      </th>
                      <th scope="col">Object</th>
                      <th scope="col">Label</th>
                      <th scope="col" className="num">
                        Records
                      </th>
                      <th scope="col">Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.objects.map((o) => {
                      const c = countOf(o, exact);
                      return (
                        <tr key={o.name} className={g.selectable ? '' : 'disabled'}>
                          <td className="col-check">
                            <input
                              type="checkbox"
                              aria-label={`Export ${o.name}`}
                              disabled={!selectable}
                              checked={selected.has(o.name)}
                              onChange={(e) => set([o.name], e.target.checked)}
                            />
                          </td>
                          <td className="mono">{o.name}</td>
                          <td>{o.label}</td>
                          <td className={`num${c.exact ? ' count-exact' : ''}`} title={c.exact ? 'Exact count' : c.n === undefined ? 'No count from Salesforce' : 'Approximate count from Salesforce'}>
                            {fmt(c.n)}
                          </td>
                          <td className="muted">
                            {o.note ?? (o.filesPipeline ? 'Files downloaded separately' : ruled ? (o.historyOf ? `History of ${o.historyOf.join(', ')}` : 'Parent object unknown: not exported') : '')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : null}
            </div>
          );
        })}
      </div>

      {nav}
    </section>
  );
}
