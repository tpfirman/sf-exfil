/**
 * Error types used across the engine.
 *
 * Messages must never contain access tokens. Request paths are allowed in messages for local logs
 * but `diag` output only ever uses `error.name`.
 */

export class SfExfilError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A request was refused by the read-only allowlist before being sent. */
export class WriteBlockedError extends SfExfilError {
  public constructor(
    public readonly method: string,
    public readonly path: string,
    public readonly reason: string,
  ) {
    super(`Blocked ${method} ${path}: ${reason}. sf-exfil is strictly read-only.`);
  }
}

/** The CLI auth could not be used or refreshed. */
export class AuthError extends SfExfilError {
  public constructor(message: string, options?: ErrorOptions) {
    super(
      `${message} Re-authenticate with \`sf org login web -o <alias>\` and re-run; the export can resume.`,
      options,
    );
  }
}

export type SalesforceErrorBody = { errorCode?: string; message?: string };

/** Salesforce returned a non-success HTTP status. */
export class ApiError extends SfExfilError {
  public constructor(
    public readonly status: number,
    public readonly errorCode: string | undefined,
    message: string,
    public readonly path: string,
  ) {
    super(`Salesforce API ${status}${errorCode ? ` ${errorCode}` : ''} on ${path}: ${message}`);
  }
}

/** The org's daily API allowance is exhausted, or the configured safety floor was reached. */
export class ApiLimitError extends SfExfilError {}

/** Raised when an operation is cancelled by the user. */
export class CancelledError extends SfExfilError {
  public constructor() {
    super('Cancelled');
  }
}
