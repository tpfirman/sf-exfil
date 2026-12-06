import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { SfExfilError } from '../errors.js';
import { createLockedInstance, loadCrypto, lockConfiguration, setTempDirectory } from './duckdb-instance.js';

const setting = async (conn: DuckDBConnection, name: string) =>
  (await conn.runAndReadAll(`SELECT current_setting('${name}')`)).getRows()[0]?.[0];

describe('locked DuckDB instance', () => {
  it('never installs or loads extensions on its own, and its settings can be frozen', async () => {
    const instance = await createLockedInstance();
    const conn = await instance.connect();
    try {
      expect(await setting(conn, 'autoinstall_known_extensions')).toBe(false);
      expect(await setting(conn, 'autoload_known_extensions')).toBe(false);
      expect(await setting(conn, 'allow_community_extensions')).toBe(false);
      await setTempDirectory(conn, "/out/it's/.sf-exfil/duckdb-tmp");
      expect(await setting(conn, 'temp_directory')).toBe("/out/it's/.sf-exfil/duckdb-tmp");
      await lockConfiguration(conn);
      await expect(conn.run("SET temp_directory = '/tmp/elsewhere'")).rejects.toThrow(/locked/);
      await expect(conn.run('SET autoinstall_known_extensions = true')).rejects.toThrow(/locked/);
      await expect(conn.run('SET allow_community_extensions = true')).rejects.toThrow(/locked/);
    } finally {
      conn.closeSync();
      instance.closeSync();
    }
  });
});

describe('loadCrypto', () => {
  const fake = (fail: (sql: string) => boolean) => {
    const ran: string[] = [];
    const conn = {
      run: async (sql: string) => {
        ran.push(sql);
        if (fail(sql)) throw new Error('nope');
      },
    } as unknown as DuckDBConnection;
    return { conn, ran };
  };

  it('loads httpfs when it is already installed, without downloading', async () => {
    const { conn, ran } = fake(() => false);
    await loadCrypto(conn);
    expect(ran).toEqual(['LOAD httpfs']);
  });

  it('installs only httpfs when it is missing', async () => {
    let installed = false;
    const { conn, ran } = fake((sql) => {
      if (sql === 'INSTALL httpfs') installed = true;
      return sql === 'LOAD httpfs' && !installed;
    });
    await loadCrypto(conn);
    expect(ran).toEqual(['LOAD httpfs', 'INSTALL httpfs', 'LOAD httpfs']);
  });

  it('explains what to do when it cannot be installed (offline)', async () => {
    const { conn } = fake(() => true);
    const e = await loadCrypto(conn).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SfExfilError);
    expect((e as Error).message).toMatch(/extensions\.duckdb\.org.*SQLite writer/s);
  });
});
