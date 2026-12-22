import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HistoryRule, OrgObject } from '../types.js';
import { DataStep } from './DataStep.js';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const obj = (name: string, over: Partial<OrgObject> = {}): OrgObject => ({ name, label: name, category: 'standard', businessDefault: true, bulkUnsupported: false, exportable: true, ...over });

const OBJECTS: OrgObject[] = [
  obj('Account', { approxCount: 10 }),
  obj('Contact', { approxCount: 0 }),
  obj('Lead'),
  obj('AccountHistory', { category: 'history', historyOf: ['Account'], approxCount: 4 }),
  obj('ContactHistory', { category: 'history', historyOf: ['Contact'], approxCount: 2 }),
];

function Harness(props: { onCount?: (names: string[]) => Promise<number>; counts?: Record<string, number | null> }) {
  const [selected, setSelected] = useState(new Set(['Account', 'Contact', 'Lead', 'AccountHistory', 'ContactHistory']));
  const [history, setHistory] = useState<HistoryRule>('preset');
  const [exact, setExact] = useState(new Map<string, number | null>());
  const onCount = async (names: string[]) => {
    const calls = (await props.onCount?.(names)) ?? 1;
    setExact(new Map(Object.entries(props.counts ?? {})));
    return calls;
  };
  return (
    <>
      <output data-testid="sel">{[...selected].sort().join(',')}</output>
      <DataStep objects={OBJECTS} error={null} selected={selected} onChange={setSelected} history={history} onHistory={setHistory} exact={exact} onCount={onCount} onBack={() => {}} onNext={() => {}} />
    </>
  );
}

const sel = () => screen.getByTestId('sel').textContent;

describe('Choose data', () => {
  it('names the select-all buttons for what they do', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear all selections' }));
    expect(sel()).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Select all business data' }));
    expect(sel()).toBe('Account,AccountHistory,Contact,ContactHistory,Lead');
    expect(screen.getByRole('button', { name: 'Select everything' }).getAttribute('title')).toMatch(/every section/);
  });

  it('hides empty objects without unticking them, and counts unknown ones on request', async () => {
    const onCount = vi.fn(async () => 2);
    render(<Harness onCount={onCount} counts={{ Lead: 0, Contact: 5 }} />);
    fireEvent.click(screen.getByLabelText('Hide empty objects'));
    // Contact's approximate 0 hides it; Lead has no count, so it stays.
    expect(screen.queryByRole('checkbox', { name: 'Export Contact' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Export Lead' })).toBeTruthy();
    expect(screen.getByText(/1 selected objects are hidden/)).toBeTruthy();
    expect(sel()).toContain('Contact');

    fireEvent.click(screen.getByRole('button', { name: /Count 2 unknown objects \(≈2 API calls\)/ }));
    await waitFor(() => expect(screen.getByText(/Counted 2 objects using 2 API calls/)).toBeTruthy());
    expect(onCount).toHaveBeenCalledWith(['Contact', 'Lead']);
    // Exact counts win: Contact (5) is back, Lead (0) is now hidden.
    expect(screen.getByRole('checkbox', { name: 'Export Contact' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Export Lead' })).toBeNull();
    expect(localStorage.getItem('sfx.hideEmpty')).toBe('1');
  });

  it('exports only the history of selected objects when asked, and can match it once', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /Field history/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export Contact' }));
    expect(sel()).toBe('Account,AccountHistory,ContactHistory,Lead');
    fireEvent.click(screen.getByRole('button', { name: 'Match selected objects' }));
    expect(sel()).toBe('Account,AccountHistory,Lead');

    fireEvent.change(screen.getByRole('combobox', { name: 'Which field history to export' }), { target: { value: 'selected' } });
    const contactHistory = screen.getByRole('checkbox', { name: 'Export ContactHistory' }) as HTMLInputElement;
    expect(contactHistory.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export Contact' }));
    expect(sel()).toBe('Account,AccountHistory,Contact,ContactHistory,Lead');
    expect(within(screen.getByRole('checkbox', { name: 'Export AccountHistory' }).closest('tr') as HTMLElement).getByText('History of Account')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: 'Which field history to export' }), { target: { value: 'none' } });
    expect(sel()).toBe('Account,Contact,Lead');
  });
});
