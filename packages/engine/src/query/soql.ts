/** Helpers for building SOQL safely from describe data (identifiers only — never user free text). */

const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/;

export function assertIdentifier(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Invalid SOQL identifier "${name}"`);
  return name;
}

/** Quote a string literal for SOQL. */
export function soqlString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function buildSoql(object: string, fields: string[], opts: { where?: string; orderBy?: string; limit?: number } = {}): string {
  const cols = fields.map(assertIdentifier).join(', ');
  let q = `SELECT ${cols} FROM ${assertIdentifier(object)}`;
  if (opts.where) q += ` WHERE ${opts.where}`;
  if (opts.orderBy) q += ` ORDER BY ${opts.orderBy}`;
  if (opts.limit !== undefined) q += ` LIMIT ${Math.trunc(opts.limit)}`;
  return q;
}
