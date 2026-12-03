import { useCallback, useEffect, useState } from 'react';
import type { Api } from '../api.js';
import type { DirListing } from '../types.js';
import { Alert, Button, errorText, Loading, Modal } from './ui.js';

/** Browses folders through the local server (a browser can't open a native folder dialog for a path). */
export function FolderPicker({ api, start, onPick, onCancel }: { api: Api; start: string; onPick: (path: string) => void; onCancel: () => void }) {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [showHidden, setShowHidden] = useState(false);

  const go = useCallback(
    (p?: string) => {
      setError(null);
      api.listDirs(p).then(setListing, (e: unknown) => {
        setError(errorText(e));
        // Fall back to the home folder when the starting folder doesn't exist yet.
        if (p !== undefined) api.listDirs().then(setListing, () => {});
      });
    },
    [api],
  );
  useEffect(() => go(start || undefined), [go, start]);

  const create = async () => {
    if (!listing || !newName.trim()) return;
    try {
      const r = await api.mkdir(listing.path, newName.trim());
      setNewName('');
      go(r.path);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const dirs = listing?.dirs.filter((d) => showHidden || !d.startsWith('.')) ?? [];

  return (
    <Modal
      title="Choose output folder"
      onClose={onCancel}
      footer={
        <>
          <Button kind="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button kind="primary" disabled={!listing} onClick={() => listing && onPick(listing.path)}>
            Use this folder
          </Button>
        </>
      }
    >
      {listing ? (
        <>
          <div className="picker-path mono" title={listing.path}>
            {listing.path}
          </div>
          <div className="picker-roots">
            {listing.roots.map((r) => (
              <Button key={r} kind="ghost" onClick={() => go(r)}>
                {r}
              </Button>
            ))}
            <label className="check-inline">
              <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> hidden folders
            </label>
          </div>
          <ul className="picker-list">
            {listing.parent ? (
              <li>
                <button type="button" onClick={() => go(listing.parent ?? undefined)}>
                  ↑ ..
                </button>
              </li>
            ) : null}
            {dirs.map((d) => (
              <li key={d}>
                <button type="button" onClick={() => go(`${listing.path}${listing.path.endsWith('/') || listing.path.endsWith('\\') ? '' : listing.path.includes('\\') ? '\\' : '/'}${d}`)}>
                  📁 {d}
                </button>
              </li>
            ))}
            {dirs.length === 0 ? <li className="muted">No sub-folders</li> : null}
          </ul>
          <div className="input-row">
            <input aria-label="New folder name" placeholder="New folder name" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <Button disabled={!newName.trim()} onClick={() => void create()}>
              Create folder
            </Button>
          </div>
        </>
      ) : !error ? (
        <Loading>Reading folders…</Loading>
      ) : null}
      {error ? <Alert kind="error">{error}</Alert> : null}
    </Modal>
  );
}
