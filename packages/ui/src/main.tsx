import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApi } from './api.js';
import { App } from './App.js';
import { bootSession } from './session.js';
import './styles.css';

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

const root = createRoot(document.getElementById('root') as HTMLElement);

void bootSession({
  hash: window.location.hash,
  storage: storage(),
  fetchImpl: (...a) => fetch(...a),
  clearHash: () => window.history.replaceState(null, '', window.location.pathname + window.location.search),
}).then(({ token, org, problem }) => {
  root.render(
    <StrictMode>
      {token ? (
        <App api={createApi(token)} initialOrg={org} />
      ) : (
        <div className="app">
          <main>
            <section className="panel">
              {problem === 'link-stolen' ? (
                <>
                  <h1>Someone else used your link</h1>
                  <p>
                    The link that opened your browser works only once, and it was used twice: someone else on this computer had it. sf-exfil closed
                    every session and paused any running export. Stop <code>sf exfil ui</code> in the terminal (Ctrl+C), check who else is logged in to
                    this computer, then start it again.
                  </p>
                </>
              ) : problem === 'link-used' ? (
                <>
                  <h1>This link has already been used</h1>
                  <p>
                    For safety, the link that opened your browser works only once. Open the link printed in the terminal where{' '}
                    <code>sf exfil ui</code> is running.
                  </p>
                </>
              ) : (
                <>
                  <h1>Open sf-exfil from the terminal</h1>
                  <p>
                    This page needs the private link that <code>sf exfil ui</code> prints. Run it again and use the link it prints.
                  </p>
                </>
              )}
            </section>
          </main>
        </div>
      )}
    </StrictMode>,
  );
});
