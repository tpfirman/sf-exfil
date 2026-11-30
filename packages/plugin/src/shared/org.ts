import { type Org, StateAggregator } from '@salesforce/core';

/** A readable name for the org for folder names: its first alias, else the username. */
export async function orgLabel(org: Org): Promise<string> {
  const username = org.getUsername() ?? org.getOrgId();
  try {
    const state = await StateAggregator.getInstance();
    return state.aliases.getAll(username)[0] ?? username;
  } catch {
    return username;
  }
}
