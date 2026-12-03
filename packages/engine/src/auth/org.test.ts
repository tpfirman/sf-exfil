import type { OrgAuthorization } from '@salesforce/core';
import { describe, expect, it } from 'vitest';
import { listOrgs } from './org.js';

const auth = (over: Partial<OrgAuthorization>): OrgAuthorization => ({
  orgId: '00D000000000000AAA',
  username: 'user@example.com',
  oauthMethod: 'web',
  aliases: null,
  configs: null,
  isExpired: false,
  ...over,
});

describe('listOrgs', () => {
  it('maps CLI logins without ever passing a token on', async () => {
    const orgs = await listOrgs(async () => [
      auth({ username: 'b@example.com', aliases: ['zeta'], accessToken: 'SECRET-TOKEN', instanceUrl: 'https://example.my.salesforce.com' }),
      auth({ username: 'a@example.com', aliases: ['dev'], configs: ['target-org'], isSandbox: true }),
      auth({ username: 'c@example.com', isScratchOrg: true, isExpired: true, error: 'expired refresh token' }),
    ]);
    expect(JSON.stringify(orgs)).not.toContain('SECRET-TOKEN');
    expect(orgs.map((o) => o.label)).toEqual(['dev', 'c@example.com', 'zeta']);
    expect(orgs[0]).toMatchObject({ isDefault: true, kind: 'sandbox' });
    expect(orgs[1]).toMatchObject({ kind: 'scratch', expired: true, error: 'expired refresh token' });
    expect(orgs[2]).toMatchObject({ kind: 'org', instanceUrl: 'https://example.my.salesforce.com', aliases: ['zeta'] });
  });
});
