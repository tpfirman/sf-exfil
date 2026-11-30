import { describe, expect, it } from 'vitest';
import { assertIdentifier, buildSoql, soqlString } from './soql.js';

describe('soql', () => {
  it('builds queries from identifiers', () => {
    expect(buildSoql('Account', ['Id', 'Name'], { where: 'Id > :x', orderBy: 'Id', limit: 10 })).toBe(
      'SELECT Id, Name FROM Account WHERE Id > :x ORDER BY Id LIMIT 10',
    );
  });
  it('rejects non-identifiers', () => {
    expect(() => assertIdentifier("Name FROM Account WHERE Name='x'")).toThrow();
    expect(() => buildSoql('Account; DELETE', ['Id'])).toThrow();
  });
  it('quotes strings', () => {
    expect(soqlString("O'Brien\\")).toBe("'O\\'Brien\\\\'");
  });
});
