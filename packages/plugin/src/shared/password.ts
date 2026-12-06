import { passwordProblem } from '@sf-exfil/engine';

export const PASSWORD_ENV = 'SF_EXFIL_PASSWORD';

type Prompt = (message: string) => Promise<string>;

/**
 * Get the encryption password: from SF_EXFIL_PASSWORD (headless), otherwise prompt twice.
 * The password is never written anywhere.
 */
export async function obtainPassword(prompt: Prompt, env: NodeJS.ProcessEnv = process.env, interactive = Boolean(process.stdin.isTTY)): Promise<string> {
  const fromEnv = env[PASSWORD_ENV];
  if (fromEnv !== undefined && fromEnv !== '') return validate(fromEnv);
  if (!interactive) {
    throw new Error(`Encryption needs a password: set ${PASSWORD_ENV} or run interactively.`);
  }
  const first = validate(await prompt('Encryption password:'));
  const second = await prompt('Repeat password:');
  if (first !== second) throw new Error('The passwords did not match.');
  return first;
}

function validate(p: string): string {
  const problem = passwordProblem(p);
  if (problem) throw new Error(problem);
  return p;
}
