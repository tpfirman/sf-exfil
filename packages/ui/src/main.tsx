import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApi } from './api.js';
import { App } from './App.js';
import './styles.css';

const KEY = 'sf-exfil-token';

/** The token arrives in the URL fragment (never sent to the server); keep it for this tab and clear the address bar. */
function takeToken(): { token: string | null; org: string | null } {
  const params = new URLSearchParams(window.location.hash.slice(1));
  let token = params.get('t');
  try {
    if (token) sessionStorage.setItem(KEY, token);
    else token = sessionStorage.getItem(KEY);
  } catch {
    // Storage can be unavailable (privacy settings); the token then lives only in memory.
  }
  if (window.location.hash) window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return { token, org: params.get('org') };
}

const { token, org } = takeToken();
const root = createRoot(document.getElementById('root') as HTMLElement);
root.render(
  <StrictMode>
    {token ? (
      <App api={createApi(token)} initialOrg={org} />
    ) : (
      <div className="app">
        <main>
          <section className="panel">
            <h1>Open sf-exfil from the terminal</h1>
            <p>
              This page needs the private link that <code>sf exfil ui</code> prints. Run it again and use the link it opens.
            </p>
          </section>
        </main>
      </div>
    )}
  </StrictMode>,
);
