import type {
  AccessResult,
  DirListing,
  OrgObject,
  OrgSummary,
  Overview,
  PlanSummary,
  Profile,
  RunSnapshot,
  Session,
  StreamEvent,
} from './types.js';

export class ApiError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly kind?: string,
  ) {
    super(message);
  }
}

/**
 * Typed client for the local server. The session token is sent as a Bearer header on every call,
 * including the event stream (read with fetch rather than EventSource, which can't set headers).
 */
export function createApi(token: string, fetchImpl: typeof fetch = (...a) => fetch(...a)) {
  const headers = (json: boolean): HeadersInit => ({ Authorization: `Bearer ${token}`, ...(json ? { 'Content-Type': 'application/json' } : {}) });

  async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await fetchImpl(`/api${url}`, {
      method,
      headers: headers(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; kind?: string };
    if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status}).`, res.status, data.kind);
    return data as T;
  }
  const enc = encodeURIComponent;

  return {
    session: () => req<Session>('GET', '/session'),
    orgs: () => req<{ orgs: OrgSummary[] }>('GET', '/orgs'),
    login: (alias: string, instanceUrl?: string) =>
      req<{ orgs: OrgSummary[] }>('POST', '/orgs/login', { alias, ...(instanceUrl ? { instanceUrl } : {}) }),
    overview: (org: string) => req<Overview>('GET', `/orgs/${enc(org)}/overview`),
    objects: (org: string) => req<{ objects: OrgObject[] }>('GET', `/orgs/${enc(org)}/objects`),
    /** Exact record counts, 25 objects per API call. */
    counts: (org: string, objects: string[], includeDeleted: boolean) =>
      req<{ counts: Record<string, number | null>; apiCalls: number }>('POST', `/orgs/${enc(org)}/counts`, { objects, includeDeleted }),
    defaults: (org: string, writer: string) =>
      req<{ outDir: string; baseName: string; writer: string }>('GET', `/defaults?org=${enc(org)}&writer=${enc(writer)}`),
    plan: (org: string, profile: Profile) => req<PlanSummary>('POST', '/plan', { org, profile }),
    access: (org: string, profile: Profile) => req<AccessResult>('POST', `/orgs/${enc(org)}/access`, { profile }),
    startRun: (org: string, profile: Profile, password?: string, fresh?: boolean) =>
      req<{ run: RunSnapshot }>('POST', '/runs', { org, profile, ...(password ? { password } : {}), ...(fresh ? { fresh } : {}) }),
    /** Continue the export in a folder with the settings it started with. */
    resumeFolder: (org: string, outDir: string, password?: string) =>
      req<{ run: RunSnapshot }>('POST', '/runs/resume-folder', { org, outDir, ...(password ? { password } : {}) }),
    currentRun: () => req<{ run: RunSnapshot | null }>('GET', '/runs/current'),
    pause: () => req<{ run: RunSnapshot }>('POST', '/runs/current/pause'),
    resume: () => req<{ run: RunSnapshot }>('POST', '/runs/current/resume'),
    profiles: () => req<{ profiles: string[] }>('GET', '/profiles'),
    loadProfile: (name: string) => req<{ profile: Profile }>('GET', `/profiles/${enc(name)}`),
    saveProfile: (name: string, profile: Profile) => req<{ profile: Profile }>('PUT', `/profiles/${enc(name)}`, { profile }),
    deleteProfile: (name: string) => req<{ ok: true }>('DELETE', `/profiles/${enc(name)}`),
    listDirs: (path?: string) => req<DirListing>('GET', `/fs/list${path ? `?path=${enc(path)}` : ''}`),
    mkdir: (parent: string, name: string) => req<{ path: string }>('POST', '/fs/mkdir', { parent, name }),
    /** Opens the current run's output folder (the server decides which folder). */
    openFolder: () => req<{ ok: true }>('POST', '/runs/current/open-folder'),
    diag: () => req<{ text: string }>('GET', '/diag'),

    /** Stream run events after `after`, calling `onEvent` for each, until the server ends the stream. */
    async events(after: number, onEvent: (seq: number, e: StreamEvent) => void, signal?: AbortSignal): Promise<void> {
      const res = await fetchImpl(`/api/runs/current/events?after=${after}`, { headers: headers(false), ...(signal ? { signal } : {}) });
      if (!res.ok || !res.body) throw new ApiError(`Could not follow the export (${res.status}).`, res.status);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          parseBlock(block, onEvent);
        }
      }
    },
  };
}

export type Api = ReturnType<typeof createApi>;

export function parseBlock(block: string, onEvent: (seq: number, e: StreamEvent) => void): void {
  let seq = 0;
  let data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('id: ')) seq = Number(line.slice(4));
    else if (line.startsWith('data: ')) data += line.slice(6);
  }
  if (data) onEvent(seq, JSON.parse(data) as StreamEvent);
}
