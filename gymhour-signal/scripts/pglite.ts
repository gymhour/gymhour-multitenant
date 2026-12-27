import { PGlite, types } from '@electric-sql/pglite';
import type { Db, Queryable } from '../src/db.js';

/** Postgres embebido para desarrollo y tests: no hay que instalar nada. En producción se usa Neon. */
export async function pglite(folder?: string): Promise<Db> {
  const client = await PGlite.create({ dataDir: folder, parsers: { [types.INT8]: Number } });
  const wrap = (target: Pick<PGlite, 'query' | 'exec'>): Queryable => ({
    query: async (sql, params) => (await target.query(sql, params as any[])).rows as any[],
    script: async sql => { await target.exec(sql); },
  });
  return { ...wrap(client), transaction: work => client.transaction(tx => work(wrap(tx as any))) as Promise<any> };
}
