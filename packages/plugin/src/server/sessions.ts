import { newToken, sameToken } from './security.js';

export type LaunchTokens = {
  /** In the link handed to the browser opener. Single-use. */
  opener?: string;
  /** In the link printed to the terminal. Reusable, so a closed tab can be reopened. */
  printed: string;
};

export type ClaimResult =
  | { ok: true; token: string; via: 'opener' | 'printed' }
  /** `stolen`: the opener token was presented again after it had been used. */
  | { ok: false; reason: 'invalid' | 'stolen' };

/**
 * Launch tokens travel in links. The browser exchanges one (POST /api/session/claim) for a session
 * token that only ever lives in the tab, and only session tokens may use the rest of the API.
 *
 * The opener token works once. Seeing it a second time means two parties had it: the browser and
 * someone else on this computer, and whichever came first may be the intruder. The caller treats
 * that as an attack and revokes every session.
 */
export class SessionTokens {
  #opener: string | undefined;
  #usedOpener: string | undefined;
  readonly #printed: string;
  #sessions: string[] = [];

  public constructor(launch: LaunchTokens) {
    this.#opener = launch.opener;
    this.#printed = launch.printed;
  }

  /** True for any launch token, including a used opener (so the claim route can see the reuse). */
  public isLaunch(token: string): boolean {
    // Compare against all of them so the time taken doesn't reveal which one matched.
    const opener = this.#opener !== undefined && sameToken(token, this.#opener);
    const used = this.#usedOpener !== undefined && sameToken(token, this.#usedOpener);
    const printed = sameToken(token, this.#printed);
    return opener || used || printed;
  }

  public isSession(token: string): boolean {
    let found = false;
    for (const s of this.#sessions) found = sameToken(token, s) || found;
    return found;
  }

  /** Exchange a launch token for a new session token. */
  public claim(launch: string): ClaimResult {
    let via: 'opener' | 'printed';
    if (this.#opener !== undefined && sameToken(launch, this.#opener)) {
      this.#usedOpener = this.#opener;
      this.#opener = undefined;
      via = 'opener';
    } else if (this.#usedOpener !== undefined && sameToken(launch, this.#usedOpener)) {
      return { ok: false, reason: 'stolen' };
    } else if (sameToken(launch, this.#printed)) {
      via = 'printed';
    } else {
      return { ok: false, reason: 'invalid' };
    }
    const token = newToken();
    this.#sessions.push(token);
    return { ok: true, token, via };
  }

  /** Invalidate every session token. Launch tokens are unchanged: the printed link still works. */
  public revokeAll(): void {
    this.#sessions = [];
  }
}
