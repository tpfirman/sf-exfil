/**
 * Shortest encryption password accepted. The CSV zip's AES encryption derives its key with only
 * 1,000 rounds of PBKDF2-SHA1, so offline guessing is fast; length is the main defence.
 * The UI keeps its own copy of this number (it can't import engine code); a test keeps them equal.
 */
export const MIN_PASSWORD_LENGTH = 12;

/** Why a password can't be used, or null if it can. */
export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use an encryption password of at least ${MIN_PASSWORD_LENGTH} characters.`;
  return null;
}
