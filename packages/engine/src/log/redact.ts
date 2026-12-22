/**
 * A last line of defence for log text: strips anything shaped like a Salesforce credential before a
 * line reaches a file, the console or the UI. Callers should never log tokens in the first place.
 */
const PATTERNS: Array<[RegExp, string]> = [
  // Authorization header values.
  [/\b(Bearer|OAuth)\s+[A-Za-z0-9._~+/=!-]{8,}/gi, '$1 [redacted]'],
  // Session IDs / access tokens: org ID prefix, "!", then the secret part.
  [/\b00D[A-Za-z0-9]{12,15}![A-Za-z0-9._-]{8,}/g, '[redacted-session]'],
  // Token-ish parameters in URLs, form bodies and JSON.
  [/\b(access_token|refresh_token|client_secret|sid|password)(["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, '$1$2[redacted]'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, by] of PATTERNS) out = out.replace(re, by);
  return out;
}
