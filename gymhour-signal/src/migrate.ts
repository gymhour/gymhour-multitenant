import { readdir, readFile } from 'node:fs/promises';
import type { Db } from './db.js';

const FOLDER = new URL('../migrations/', import.meta.url);

/** Aplica las migraciones pendientes, en orden y una sola vez. */
export async function migrate(db: Db): Promise<string[]> {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
  const done = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).map(row => row.name));
  const pending = (await readdir(FOLDER)).filter(name => name.endsWith('.sql') && !done.has(name)).sort();
  for (const name of pending) {
    const sql = await readFile(new URL(name, FOLDER), 'utf8');
    await db.transaction(async tx => {
      await tx.script(sql);
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    });
  }
  return pending;
}
