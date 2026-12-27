import pg from 'pg';

export type Row = Record<string, any>;
export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Varias sentencias juntas, sin parámetros. Solo para migraciones. */
  script(sql: string): Promise<void>;
}
export interface Db extends Queryable { transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> }

// BIGINT llega como texto por defecto. Los IDs de este servicio entran de sobra en un número.
pg.types.setTypeParser(20, Number);

let shared: Db | null = null;

export function postgres(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 3, connectionTimeoutMillis: 8_000, idleTimeoutMillis: 10_000 });
  // Neon corta las conexiones inactivas. Sin este manejador, ese corte termina el proceso.
  pool.on('error', error => console.error('[db] conexión inactiva cerrada', error.message));
  const wrap = (client: pg.Pool | pg.PoolClient): Queryable => ({
    query: async (sql, params) => (await client.query(sql, params as any[])).rows,
    script: async sql => { await client.query(sql); },
  });
  return {
    ...wrap(pool),
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await work(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
    },
  };
}

export function database(): Db {
  if (!shared) {
    if (!process.env.DATABASE_URL) throw new Error('Falta DATABASE_URL');
    shared = postgres(process.env.DATABASE_URL);
  }
  return shared;
}
