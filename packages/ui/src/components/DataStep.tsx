import { useMemo, useState } from 'react';
import { presetNames } from '../selection.js';
import type { OrgObject } from '../types.js';
import { Alert, Button, Check, fmt, Loading } from './ui.js';

type Group = { key: string; title: string; objects: OrgObject[]; selectable: boolean; defaultOpen: boolean };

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

export function DataStep(props: {
  objects: OrgObject[] | null;
  error: string | null;
  selected: Set<string>;
  onChange: (s: Set<string>) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const { objects, selected } = props;
  const [query, setQuery] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const q = query.trim().toLowerCase();
  const groups = useMemo(() => {
    if (!objects) return [];
    const match = (o: OrgObject) => !q || o.name.toLowerCase().includes(q) || o.label.toLowerCase().includes(q);
    return groupsOf(objects, showSystem)
      .map((g) => ({ ...g, objects: g.objects.filter(match) }))
      .filter((g) => g.objects.length > 0);
  }, [objects, showSystem, q]);

  if (props.error) return <Alert kind="error" title="Could not list the org's objects">{props.error}</Alert>;
  if (!objects) return <Loading>Discovering objects and record counts…</Loading>;

  const set = (names: Iterable<string>, on: boolean) => {
    const next = new Set(selected);
    for (const n of names) {
      if (on) next.add(n);
      else next.delete(n);
    }
    props.onChange(next);
  };
  const selectedRecords = objects.reduce((s, o) => s + (selected.has(o.name) ? (o.approxCount ?? 0) : 0), 0);
  const setAllOpen = (value: boolean) => setOpen(Object.fromEntries(groupsOf(objects, showSystem).map((g) => [g.key, value])));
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
          </p>
        </div>
        <div className="quick">
          <Button onClick={() => props.onChange(presetNames(objects, 'business'))}>All business data</Button>
          <Button onClick={() => props.onChange(presetNames(objects, 'everything'))}>Everything</Button>
          <Button kind="ghost" onClick={() => props.onChange(new Set())}>
            Clear
          </Button>
        </div>
      </div>

      {nav}

      <div className="toolbar">
        <input type="search" placeholder="Search objects by name or label" aria-label="Search objects" value={query} onChange={(e) => setQuery(e.target.value)} />
        <span className="toolbar-right">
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

      {groups.length === 0 ? <p className="muted">No objects match “{query}”.</p> : null}
      <div className="groups">
        {groups.map((g) => {
          const isOpen = q ? true : (open[g.key] ?? g.defaultOpen);
          const names = g.objects.map((o) => o.name);
          const on = names.filter((n) => selected.has(n)).length;
          return (
            <div className="group" key={g.key}>
              <div className="group-head">
                {g.selectable ? (
                  <input
                    type="checkbox"
                    aria-label={`Select all ${g.title}`}
                    checked={on === names.length}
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
                  </span>
                </button>
              </div>
              {isOpen ? (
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
                    {g.objects.map((o) => (
                      <tr key={o.name} className={g.selectable ? '' : 'disabled'}>
                        <td className="col-check">
                          <input
                            type="checkbox"
                            aria-label={`Export ${o.name}`}
                            disabled={!g.selectable}
                            checked={selected.has(o.name)}
                            onChange={(e) => set([o.name], e.target.checked)}
                          />
                        </td>
                        <td className="mono">{o.name}</td>
                        <td>{o.label}</td>
                        <td className="num">{fmt(o.approxCount)}</td>
                        <td className="muted">{o.note ?? (o.filesPipeline ? 'Files downloaded separately' : '')}</td>
                      </tr>
                    ))}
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
