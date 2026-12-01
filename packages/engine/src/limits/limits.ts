import type { SafeConnection } from '../safe/safe-connection.js';

export type Limit = { Max: number; Remaining: number };
export type OrgLimits = Record<string, Limit | undefined> & {
  DailyApiRequests?: Limit;
  DailyBulkV2QueryJobs?: Limit;
  DailyBulkV2QueryFileStorageMB?: Limit;
};

export async function readLimits(conn: SafeConnection, signal?: AbortSignal): Promise<OrgLimits> {
  return conn.getData<OrgLimits>('limits', signal);
}

export function remainingPct(l: Limit | undefined): number | undefined {
  if (!l || l.Max <= 0) return undefined;
  return (l.Remaining / l.Max) * 100;
}

export type ApiUsage = { used: number; max: number };

/** Parse `Sforce-Limit-Info: api-usage=18/15000`. */
export function parseLimitInfo(header: string | null | undefined): ApiUsage | undefined {
  if (!header) return undefined;
  const m = /(?:^|[\s,;])api-usage=(\d+)\/(\d+)/.exec(header);
  if (!m) return undefined;
  return { used: Number(m[1]), max: Number(m[2]) };
}

/**
 * Tracks API usage passively from response headers and decides when the safety floor is hit.
 * The floor is the minimum percentage of the daily API allowance that must remain for the org's
 * other integrations.
 */
export class SafetyFloor {
  #usage: ApiUsage | undefined;

  public constructor(public readonly floorPct = 20) {
    if (floorPct < 0 || floorPct > 100) throw new Error('Safety floor must be 0-100');
  }

  public update(u: ApiUsage | undefined): void {
    if (u) this.#usage = u;
  }

  public updateFromLimits(l: OrgLimits): void {
    const d = l.DailyApiRequests;
    if (d) this.#usage = { used: d.Max - d.Remaining, max: d.Max };
  }

  public get usage(): ApiUsage | undefined {
    return this.#usage;
  }

  public get remainingPct(): number | undefined {
    if (!this.#usage || this.#usage.max <= 0) return undefined;
    return ((this.#usage.max - this.#usage.used) / this.#usage.max) * 100;
  }

  /**
   * API calls that can still be spent before the floor is reached, or undefined when the org's
   * allowance has not been read. Always measured, never inferred from the org's edition.
   */
  public get headroom(): number | undefined {
    const u = this.#usage;
    if (!u || u.max <= 0) return undefined;
    return Math.max(0, u.max - u.used - Math.ceil((u.max * this.floorPct) / 100));
  }

  /** True when remaining API calls are below the floor and the run should pause. */
  public get breached(): boolean {
    const r = this.remainingPct;
    return r !== undefined && r < this.floorPct;
  }
}
