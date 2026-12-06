import { newToken, sameToken } from './security.js';

export type LaunchTokens = {
  /** In the link handed to the browser opener. Single-use: that link sits in process command lines. */
  opener?: string;
  /** In the link printed to the terminal. Reusable, so a closed tab can be reopened. */
  printed: string;
};

/**
 * Launch tokens travel in links. The browser exchanges one (POST /api/session/claim) for a session
 * token that only ever lives in the tab, and only session tokens may use the rest of the API.
 */
export class SessionTokens {
  #opener: string | undefined;
  readonly #printed: string;
  readonly #sessions: string[] = [];

  public constructor(launch: LaunchTokens) {
    this.#opener = launch.opener;
    this.#printed = launch.printed;
  }

  public isLaunch(token: string): boolean {
    // Compare against both so the time taken doesn't reveal which one matched.
    const opener = this.#opener !== undefined && sameToken(token, this.#opener);
    const printed = sameToken(token, this.#printed);
    return opener || printed;
  }

  public isSession(token: string): boolean {
    let found = false;
    for (const s of this.#sessions) found = sameToken(token, s) || found;
    return found;
  }

  /** Exchange a launch token for a new session token; null if the token isn't (or is no longer) valid. */
  public claim(launch: string): string | null {
    if (this.#opener !== undefined && sameToken(launch, this.#opener)) this.#opener = undefined;
    else if (!sameToken(launch, this.#printed)) return null;
    const session = newToken();
    this.#sessions.push(session);
    return session;
  }
}
