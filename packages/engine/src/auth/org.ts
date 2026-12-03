import { AuthInfo, Org, type OrgAuthorization } from '@salesforce/core';
import { AuthError } from '../errors.js';
import { SafeConnection, type SafeConnectionOptions } from '../safe/safe-connection.js';
import { FetchTransport, type FetchTransportOptions } from './transport.js';

export type OrgInfo = {
  orgId: string;
  username: string;
  instanceUrl: string;
  apiVersion: string;
  isSandbox: boolean;
};

export type ConnectOptions = {
  /** Pin an API version; defaults to the version the sf CLI picks for this org. */
  apiVersion?: string;
  retry?: SafeConnectionOptions['retry'];
  transport?: FetchTransportOptions;
};

/**
 * Open an org using the sf CLI's existing authentication.
 *
 * This is the only place that touches `@salesforce/core` connections. The jsforce Connection never
 * leaves this function: callers receive a SafeConnection whose transport reads the access token
 * from it in memory and refreshes via the CLI's refresh flow.
 */
export async function connectToOrg(
  aliasOrUsername: string,
  opts: ConnectOptions = {},
): Promise<{ conn: SafeConnection; info: OrgInfo }> {
  let org: Org;
  try {
    org = await Org.create({ aliasOrUsername });
  } catch (e) {
    throw new AuthError(`No usable sf CLI login found for "${aliasOrUsername}" (${(e as Error).name}).`);
  }
  return connectWithOrg(org, opts);
}

/** Same as connectToOrg, for callers that already resolved an Org (e.g. the `--target-org` flag). */
export async function connectWithOrg(org: Org, opts: ConnectOptions = {}): Promise<{ conn: SafeConnection; info: OrgInfo }> {
  const jsforce = org.getConnection(opts.apiVersion);

  const transport = new FetchTransport(
    {
      current: () => {
        const accessToken = jsforce.accessToken;
        if (!accessToken) throw new AuthError('The sf CLI login has no access token.');
        return { accessToken, instanceUrl: jsforce.instanceUrl };
      },
      refresh: async () => {
        await org.refreshAuth();
      },
    },
    opts.transport,
  );

  const apiVersion = jsforce.getApiVersion();
  const conn = new SafeConnection(transport, { apiVersion, retry: opts.retry });

  return {
    conn,
    info: {
      orgId: org.getOrgId(),
      username: org.getUsername() ?? 'unknown',
      instanceUrl: jsforce.instanceUrl,
      apiVersion,
      isSandbox: await org.isSandbox().catch(() => false),
    },
  };
}

/** An sf CLI login, as shown in the org picker. Never carries a token. */
export type OrgSummary = {
  /** First alias, else the username: what other commands accept as `-o`. */
  label: string;
  aliases: string[];
  username: string;
  orgId: string;
  instanceUrl?: string;
  kind: 'sandbox' | 'scratch' | 'devhub' | 'org';
  /** The sf CLI's default target org. */
  isDefault: boolean;
  expired: boolean | 'unknown';
  /** Why the CLI couldn't read this login, if it couldn't. */
  error?: string;
};

/** Every org the sf CLI is logged in to. The CLI's stored tokens are dropped here, field by field. */
export async function listOrgs(
  list: () => Promise<OrgAuthorization[]> = () => AuthInfo.listAllAuthorizations(),
): Promise<OrgSummary[]> {
  const auths = await list();
  return auths
    .map((a): OrgSummary => {
      const aliases = a.aliases ?? [];
      return {
        label: aliases[0] ?? a.username,
        aliases,
        username: a.username,
        orgId: a.orgId,
        ...(a.instanceUrl ? { instanceUrl: a.instanceUrl } : {}),
        kind: a.isScratchOrg ? 'scratch' : a.isSandbox ? 'sandbox' : a.isDevHub ? 'devhub' : 'org',
        isDefault: (a.configs ?? []).includes('target-org'),
        expired: a.isExpired,
        ...(a.error ? { error: a.error } : {}),
      };
    })
    .sort((x, y) => Number(y.isDefault) - Number(x.isDefault) || x.label.localeCompare(y.label));
}
