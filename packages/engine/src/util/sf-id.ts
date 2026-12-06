/** A Salesforce record or job ID: 15 or 18 letters and digits. */
const SF_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;

/**
 * True if `s` has the shape of a Salesforce ID. Values from the org are checked with this before
 * they are used in file paths, so a hostile server can't steer writes outside the output folder.
 */
export function isSalesforceId(s: unknown): s is string {
  return typeof s === 'string' && SF_ID.test(s);
}
