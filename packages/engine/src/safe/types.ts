export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export type HttpRequest = {
  method: HttpMethod;
  /** Instance-relative path including query string, e.g. `/services/data/v62.0/limits`. */
  path: string;
  headers?: Record<string, string>;
  /** Only string bodies are supported so requests can be replayed after a token refresh. */
  body?: string;
  signal?: AbortSignal;
};

/**
 * Raw, unchecked HTTP. Implementations attach auth and talk to the org.
 *
 * Only `SafeConnection` may hold a Transport; nothing else in the engine should call one directly.
 */
export interface Transport {
  request(req: HttpRequest): Promise<Response>;
}
