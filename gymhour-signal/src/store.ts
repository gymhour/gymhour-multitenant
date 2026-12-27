import type { Db, Queryable, Row } from './db.js';
import type { Report, ReportEvent } from './report.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const EVENT_RETENTION_DAYS = 90;
const ALERTS_PER_HOUR = 30;

export type AlertReason = 'message' | 'new' | 'reopened' | 'again';
export type Ingested = { groupId: number; alert: AlertReason | null };

/** Suma uno al contador de la ventana actual y devuelve el total. */
export async function hit(db: Queryable, key: string, windowMs: number, now = new Date()): Promise<number> {
  const start = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
  const [row] = await db.query<{ hits: number }>(
    `INSERT INTO counters (key, window_start, hits) VALUES ($1, $2, 1)
     ON CONFLICT (key, window_start) DO UPDATE SET hits = counters.hits + 1 RETURNING hits`, [key, start]);
  return row!.hits;
}

/** Tope de mails por hora entre todos los errores, para que una caída o un abuso no llenen la casilla. */
export const alertAllowed = async (db: Queryable, now = new Date()): Promise<boolean> => await hit(db, 'alerts', HOUR, now) <= ALERTS_PER_HOUR;

async function saveEvent(tx: Queryable, app: string, event: ReportEvent, now: Date): Promise<Ingested> {
  const [previous] = await tx.query('SELECT state, resolved_at, last_seen FROM error_groups WHERE fingerprint = $1 FOR UPDATE', [event.fingerprint]);
  // Un reporte que quedó en espera y pasó antes de marcarlo resuelto no lo reabre.
  const reopened = previous?.state === 'RESOLVED' && event.occurredAt > previous.resolved_at;
  const [group] = await tx.query(
    `INSERT INTO error_groups AS g (app, fingerprint, kind, severity, method, endpoint, status, message, occurrences, first_seen, last_seen)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
     ON CONFLICT (fingerprint) DO UPDATE SET
       occurrences = g.occurrences + excluded.occurrences,
       first_seen = LEAST(g.first_seen, excluded.first_seen), last_seen = GREATEST(g.last_seen, excluded.last_seen),
       message = excluded.message,
       state = CASE WHEN $11 THEN 'OPEN' ELSE g.state END,
       resolved_at = CASE WHEN $11 THEN NULL ELSE g.resolved_at END,
       resolved_by = CASE WHEN $11 THEN NULL ELSE g.resolved_by END
     RETURNING id, (xmax = 0) AS created`,
    [app, event.fingerprint, event.kind, event.severity, event.method, event.endpoint, event.status, event.message,
      event.repeats, event.occurredAt, reopened]);
  await tx.query(
    `INSERT INTO error_events (id, group_id, occurred_at, repeats, tenant_id, tenant_name, user_id, role, screen, path, message, stack, request_id, release, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [event.id, group!.id, event.occurredAt, event.repeats, event.tenantId, event.tenantName, event.userId, event.role, event.screen,
      event.path, event.message, event.stack, event.requestId, event.release, event.userAgent]);

  // Las validaciones y los errores que no rompen la pantalla se guardan sin avisar.
  if (event.severity === 'VALIDATION' || event.kind === 'js') return { groupId: group!.id, alert: null };
  // Una falla que nadie marcó como resuelta avisa de nuevo si vuelve después de una pausa. En una caída de la API la
  // pausa es corta: la segunda caída del mes tiene que avisar aunque la primera siga abierta.
  const pause = event.kind === 'network' ? HOUR : DAY;
  const again = previous && now.getTime() - previous.last_seen.getTime() > pause;
  const reason: AlertReason | null = group!.created ? 'new' : reopened ? 'reopened' : again ? 'again' : null;
  if (!reason) return { groupId: group!.id, alert: null };
  const claimed = await tx.query(
    'UPDATE error_groups SET last_alert_at = $2 WHERE id = $1 AND (last_alert_at IS NULL OR last_alert_at < $3) RETURNING id',
    [group!.id, now, new Date(now.getTime() - Math.min(pause, 6 * HOUR))]);
  return { groupId: group!.id, alert: claimed.length ? reason : null };
}

/** Guarda el reporte. Se puede repetir sin riesgo: los IDs los genera el navegador y no se guardan dos veces. */
export const ingest = (db: Db, { app, event, feedback }: Report, now = new Date()): Promise<Ingested> => db.transaction(async tx => {
  // Dos pestañas pueden mandar a la vez el mismo reporte en espera.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [event.id]);
  const [known] = await tx.query('SELECT group_id FROM error_events WHERE id = $1', [event.id]);
  const saved = known ? { groupId: known.group_id as number, alert: null } : await saveEvent(tx, app, event, now);
  if (!feedback) return saved;
  const written = await tx.query(
    `INSERT INTO feedback (id, group_id, event_id, message, contact, tenant_id, tenant_name, user_id, role, screen, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [feedback.id, saved.groupId, event.id, feedback.message, feedback.contact, event.tenantId, event.tenantName, event.userId,
      event.role, event.screen, feedback.createdAt]);
  return { groupId: saved.groupId, alert: written.length ? 'message' : saved.alert };
});

/**
 * Borra lo viejo. La dispara el primer reporte de cada día, así no depende de un cron. Los mensajes y las fallas quedan;
 * las validaciones que dejaron de ocurrir y no tienen mensajes, no.
 */
export async function cleanupOncePerDay(db: Db, now = new Date()): Promise<boolean> {
  if (await hit(db, 'cleanup', DAY, now) !== 1) return false;
  const limit = new Date(now.getTime() - EVENT_RETENTION_DAYS * DAY);
  await db.query('DELETE FROM error_events WHERE received_at < $1', [limit]);
  await db.query(`DELETE FROM error_groups g WHERE severity = 'VALIDATION' AND last_seen < $1
    AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.group_id = g.id)`, [limit]);
  await db.query('DELETE FROM counters WHERE window_start < $1', [new Date(now.getTime() - 2 * DAY)]);
  return true;
}

// ---------------------------------------------------------------------------- Backoffice

const VIEWS = {
  fallas: { where: `g.state = 'OPEN' AND g.severity = 'FAILURE'`, order: 'g.last_seen DESC' },
  mensajes: { where: 'EXISTS (SELECT 1 FROM feedback f WHERE f.group_id = g.id)', order: '(m.unread > 0) DESC, m.last_at DESC' },
  // Primero donde más se traba la gente.
  validaciones: { where: `g.state = 'OPEN' AND g.severity = 'VALIDATION'`, order: 'g.occurrences DESC, g.last_seen DESC' },
  resueltas: { where: `g.state = 'RESOLVED'`, order: 'g.resolved_at DESC' },
} as const;
export type View = keyof typeof VIEWS;
export const isView = (value: unknown): value is View => typeof value === 'string' && Object.hasOwn(VIEWS, value);

const COUNTS = `
  CROSS JOIN LATERAL (SELECT COUNT(DISTINCT e.tenant_id)::int AS tenants FROM error_events e WHERE e.group_id = g.id) t
  CROSS JOIN LATERAL (SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE f.read_at IS NULL))::int AS unread, MAX(f.created_at) AS last_at
    FROM feedback f WHERE f.group_id = g.id) m`;

const groupJson = (row: Row) => ({
  id: row.id, app: row.app, kind: row.kind, severity: row.severity, method: row.method, endpoint: row.endpoint, status: row.status,
  message: row.message, state: row.state, occurrences: row.occurrences, firstSeen: row.first_seen, lastSeen: row.last_seen,
  resolvedAt: row.resolved_at, resolvedBy: row.resolved_by, tenants: row.tenants, messages: row.total, unread: row.unread,
});
const reporter = (row: Row) => ({ tenantId: row.tenant_id, tenantName: row.tenant_name, userId: row.user_id, role: row.role, screen: row.screen });

export async function summary(db: Queryable) {
  const [row] = await db.query(`SELECT
    (SELECT COUNT(*) FROM error_groups WHERE state = 'OPEN' AND severity = 'FAILURE')::int AS failures,
    (SELECT COUNT(*) FROM feedback WHERE read_at IS NULL)::int AS unread`);
  return { openFailures: row!.failures as number, unreadMessages: row!.unread as number };
}

export async function listGroups(db: Queryable, query: { view: View; tenantId: number | null; page: number; pageSize: number }) {
  const { where, order } = VIEWS[query.view];
  const filter = `${where} AND ($1::int IS NULL OR EXISTS (SELECT 1 FROM error_events e WHERE e.group_id = g.id AND e.tenant_id = $1)
    OR EXISTS (SELECT 1 FROM feedback f WHERE f.group_id = g.id AND f.tenant_id = $1))`;
  const [count] = await db.query(`SELECT COUNT(*)::int AS total FROM error_groups g WHERE ${filter}`, [query.tenantId]);
  const rows = await db.query(`SELECT g.*, t.tenants, m.total, m.unread FROM error_groups g ${COUNTS}
    WHERE ${filter} ORDER BY ${order}, g.id DESC LIMIT $2 OFFSET $3`,
  [query.tenantId, query.pageSize, (query.page - 1) * query.pageSize]);
  return { items: rows.map(groupJson), total: count!.total as number, page: query.page, pageSize: query.pageSize };
}

export async function groupDetail(db: Queryable, id: number) {
  const [group] = await db.query(`SELECT g.*, t.tenants, m.total, m.unread FROM error_groups g ${COUNTS} WHERE g.id = $1`, [id]);
  if (!group) return null;
  const messages = await db.query('SELECT * FROM feedback WHERE group_id = $1 ORDER BY created_at DESC LIMIT 100', [id]);
  const events = await db.query('SELECT * FROM error_events WHERE group_id = $1 ORDER BY occurred_at DESC LIMIT 50', [id]);
  return {
    ...groupJson(group),
    feedback: messages.map(row => ({ id: row.id, message: row.message, contact: row.contact, createdAt: row.created_at, readAt: row.read_at, ...reporter(row) })),
    events: events.map(row => ({
      id: row.id, occurredAt: row.occurred_at, receivedAt: row.received_at, repeats: row.repeats, path: row.path, message: row.message,
      stack: row.stack, requestId: row.request_id, release: row.release, userAgent: row.user_agent, ...reporter(row),
    })),
  };
}

export async function updateGroup(db: Db, id: number, change: { state?: 'OPEN' | 'RESOLVED'; read?: boolean; by: string | null }): Promise<boolean> {
  return db.transaction(async tx => {
    const [group] = await tx.query('SELECT id FROM error_groups WHERE id = $1 FOR UPDATE', [id]);
    if (!group) return false;
    if (change.state) {
      await tx.query(`UPDATE error_groups SET state = $2, resolved_at = CASE WHEN $2 = 'RESOLVED' THEN now() END,
        resolved_by = CASE WHEN $2 = 'RESOLVED' THEN $3 END WHERE id = $1`, [id, change.state, change.by]);
    }
    if (change.read) await tx.query('UPDATE feedback SET read_at = now() WHERE group_id = $1 AND read_at IS NULL', [id]);
    return true;
  });
}
