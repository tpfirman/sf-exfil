/** sessionStorage key for this tab's session token. */
export const SESSION_KEY = 'sf-exfil-session';

export type Boot = {
  /** The session token for API calls, or null if this tab has none. */
  token: string | null;
  org: string | null;
  /**
   * Why there is no token: no link at all, a link that was already used, or a single-use link that
   * someone else used too (the server then closed every session).
   */
  problem?: 'no-link' | 'link-used' | 'link-stolen';
};

export type BootEnv = {
  /** `location.hash`, e.g. `#t=…&org=…`. */
  hash: string;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  fetchImpl: typeof fetch;
  /** Removes the fragment from the address bar. */
  clearHash: () => void;
};

/**
 * The link carries a launch token in its fragment (never sent to the server). Exchange it for a
 * session token, which stays in this tab (sessionStorage, so a reload keeps working). The launch
 * token in the browser-opened link works only once, because it sits in process command lines.
 */
export async function bootSession(env: BootEnv): Promise<Boot> {
  const params = new URLSearchParams(env.hash.replace(/^#/, ''));
  const launch = params.get('t');
  const org = params.get('org');
  if (env.hash) env.clearHash();

  const read = () => {
    try {
      return env.storage?.getItem(SESSION_KEY) ?? null;
    } catch {
      return null; // storage can be unavailable (privacy settings)
    }
  };

  if (launch) {
    const session = await claim(launch, env.fetchImpl);
    if (session === STOLEN) {
      try {
        env.storage?.removeItem(SESSION_KEY); // revoked by the server anyway
      } catch {
        // storage unavailable
      }
      return { token: null, org, problem: 'link-stolen' };
    }
    if (session) {
      try {
        env.storage?.setItem(SESSION_KEY, session);
      } catch {
        // Without storage the token lives only in memory; a reload then needs the printed link.
      }
      return { token: session, org };
    }
  }
  const stored = read();
  if (stored) return { token: stored, org };
  return { token: null, org, problem: launch ? 'link-used' : 'no-link' };
}

const STOLEN = Symbol('stolen');

async function claim(launch: string, fetchImpl: typeof fetch): Promise<string | null | typeof STOLEN> {
  try {
    const res = await fetchImpl('/api/session/claim', { method: 'POST', headers: { Authorization: `Bearer ${launch}` } });
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as { kind?: unknown };
      if (body.kind === 'link-stolen') return STOLEN;
    }
    if (!res.ok) return null;
    const body = (await res.json()) as { token?: unknown };
    return typeof body.token === 'string' && body.token ? body.token : null;
  } catch {
    return null;
  }
}
