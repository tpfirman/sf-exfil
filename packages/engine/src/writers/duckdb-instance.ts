import { type DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { SfExfilError } from '../errors.js';

/**
 * DuckDB settings for every instance sf-exfil opens. By default DuckDB installs and loads
 * extensions on its own, from the internet, whenever a query needs one, and allows community
 * extensions. sf-exfil turns all of that off: the only extension it ever loads is httpfs, explicitly,
 * for encrypted output (see loadCrypto).
 */
const LOCKED: Record<string, string> = {
  autoinstall_known_extensions: 'false',
  autoload_known_extensions: 'false',
  allow_community_extensions: 'false',
};

export function createLockedInstance(): Promise<DuckDBInstance> {
  return DuckDBInstance.create(':memory:', LOCKED);
}

/**
 * DuckDB writes encrypted databases only with the OpenSSL crypto in its httpfs extension (its
 * built-in fallback is read-only, because it isn't secure). Load it, installing it first if needed:
 * that is a one-time, signed download from extensions.duckdb.org, the only request sf-exfil makes
 * anywhere other than Salesforce. Fails with a clear message when it can't be had (e.g. offline).
 */
export async function loadCrypto(conn: DuckDBConnection): Promise<void> {
  try {
    await conn.run('LOAD httpfs');
    return;
  } catch {
    // not installed yet
  }
  try {
    await conn.run('INSTALL httpfs');
    await conn.run('LOAD httpfs');
  } catch (e) {
    throw new SfExfilError(
      `Encrypted DuckDB output needs DuckDB's httpfs extension, which is downloaded once from extensions.duckdb.org, and it could not be installed (${(e as Error).name}; are you offline?). Use the SQLite writer for encrypted output instead.`,
    );
  }
}

/**
 * Spill to the run's private work folder. DuckDB's default for an in-memory main database is `.tmp`
 * in the current directory, wherever `sf` was started, which would put org data outside the
 * output folder.
 */
export async function setTempDirectory(conn: DuckDBConnection, dir: string): Promise<void> {
  await conn.run(`SET temp_directory = '${dir.replace(/'/g, "''")}'`);
}

/** Freeze the instance's settings so nothing later can change them. */
export async function lockConfiguration(conn: DuckDBConnection): Promise<void> {
  await conn.run('SET lock_configuration = true');
}

/** Whether httpfs is installed locally (for `sf exfil diag`; no paths). */
export async function httpfsInstalled(conn: DuckDBConnection): Promise<boolean> {
  const r = await conn.runAndReadAll("SELECT installed FROM duckdb_extensions() WHERE extension_name = 'httpfs'");
  return r.getRows()[0]?.[0] === true;
}
