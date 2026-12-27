import { createHash } from 'node:crypto';

/**
 * Lectura y limpieza de los reportes que manda el navegador.
 *
 * El endpoint es público (también hay errores antes del login), así que nada de lo que llega se da por cierto:
 * se recorta, se limpia de datos personales y se valida antes de guardarlo.
 */

export type Kind = 'http' | 'network' | 'crash' | 'js';
export type Severity = 'FAILURE' | 'VALIDATION';

export type ReportEvent = {
  id: string; kind: Kind; severity: Severity; fingerprint: string;
  method: string | null; endpoint: string | null; path: string | null; status: number | null;
  message: string; stack: string | null; occurredAt: Date; repeats: number;
  tenantId: number | null; tenantName: string | null; userId: number | null; role: string | null; screen: string | null;
  requestId: string | null; release: string | null; userAgent: string | null;
};
export type ReportFeedback = { id: string; message: string; contact: string | null; createdAt: Date };
export type Report = { app: string; event: ReportEvent; feedback: ReportFeedback | null };

export class ReportError extends Error {}

const KINDS: Kind[] = ['http', 'network', 'crash', 'js'];
const ROLES = ['ADMIN', 'TRAINER', 'STUDENT'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_QUEUE_AGE_MS = 7 * DAY_MS;

const text = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  // Postgres no acepta el carácter nulo en TEXT.
  const clean = value.replaceAll('\u0000', '').trim();
  return clean ? clean.slice(0, max) : null;
};
const positiveInt = (value: unknown, max = 2_147_483_647): number | null => (
  Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= max ? value as number : null
);
const uuid = (value: unknown): string => {
  if (typeof value !== 'string' || !UUID.test(value)) throw new ReportError('ID inválido');
  return value.toLowerCase();
};

const scrubSecrets = (value: string): string => value
  .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '[email]')
  .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[token]')
  .replace(/(https?:\/\/[^\s?#)]+)[?#][^\s:)]*/g, '$1')
  .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[token]');

/** Quita del texto lo que no hace falta para arreglar un error: emails, tokens, documentos y parámetros de URL. */
export const scrub = (value: string): string => scrubSecrets(value).replace(/\b\d{7,}\b/g, '[número]');

// En un stack los números largos son columnas del archivo compilado: sin ellos no se puede ubicar el error.
const cleanStack = (value: unknown): string | null => { const stack = text(value, 6_000); return stack && scrubSecrets(stack); };
const cleanScreen = (value: unknown): string | null => { const screen = text(value, 200); return screen && scrub(screen.replace(/[?#].*$/, '')); };

/** `/cuotas/183/pay?x=1` y `/cuotas/9/pay` son el mismo endpoint: `/cuotas/:id/pay`. */
export const normalizePath = (value: string): string => {
  const path = value.replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, '').replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
  return path.split('/').map(part => (
    /^\d+$/.test(part) || UUID.test(part) || part.length >= 24 || /\d{4}-\d{2}-\d{2}/.test(part) || /@|%40/.test(part) ? ':id' : part
  )).join('/') || '/';
};

const NETWORK_MESSAGE = 'La API no responde';
const plain = (message: string): string => message.replace(/\d+/g, '#').toLowerCase();

/**
 * Qué identifica a un error. Los que comparten huella se cuentan juntos:
 * - API sin respuesta: uno solo, sin importar el pedido. Si no, una caída generaría decenas.
 * - Fallas de la API: método, endpoint y status. El mensaje no suma, es un texto genérico.
 * - Validaciones: además el mensaje, que es lo que muestra dónde se traba la gente.
 * - Errores de la pantalla: el mensaje. El stack no sirve porque cambia en cada versión.
 */
const fingerprint = (app: string, event: Pick<ReportEvent, 'kind' | 'severity' | 'method' | 'endpoint' | 'status' | 'message'>): string => {
  const parts = event.kind === 'network' ? []
    : event.kind === 'http' ? [event.method, event.endpoint, event.status, event.severity === 'VALIDATION' ? plain(event.message) : '']
      : [plain(event.message)];
  return createHash('sha256').update(JSON.stringify([app, event.kind, ...parts])).digest('hex');
};

/** Fecha informada por el navegador. Si su reloj está mal, se usa la de llegada. */
const reportedDate = (value: unknown, now: Date): Date => {
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime()) || date > now || now.getTime() - date.getTime() > MAX_QUEUE_AGE_MS + DAY_MS) return now;
  return date;
};

export function parseReport(body: any, userAgent: string | null, now = new Date()): Report {
  if (!body || typeof body !== 'object' || !body.event || typeof body.event !== 'object') throw new ReportError('Reporte inválido');
  const app = text(body.app, 40) ?? 'gymhour';
  if (!/^[a-z0-9-]+$/.test(app)) throw new ReportError('App inválida');
  const raw = body.event;
  if (!KINDS.includes(raw.kind)) throw new ReportError('Tipo de error inválido');
  const kind = raw.kind as Kind;
  const http = kind === 'http';
  const method = METHODS.includes(raw.method) ? raw.method as string : null;
  const path = text(raw.path, 500)?.replace(/[?#].*$/, '') ?? null;
  const status = http ? positiveInt(raw.status, 599) : null;
  if (http && (!method || !path || !status || status < 400)) throw new ReportError('Faltan datos del pedido');

  const severity: Severity = http && status! < 500 && raw.explained === true ? 'VALIDATION' : 'FAILURE';
  const message = kind === 'network' ? NETWORK_MESSAGE : scrub(text(raw.message, 500) ?? (http ? `Error ${status}` : 'Error sin mensaje'));
  const endpoint = http ? normalizePath(path!).slice(0, 200) : null;
  const base = { kind, severity, method: http ? method : null, endpoint, status, message };
  const event: ReportEvent = {
    ...base,
    id: uuid(raw.id),
    fingerprint: fingerprint(app, base),
    path: path && scrub(path),
    stack: http || kind === 'network' ? null : cleanStack(raw.stack),
    occurredAt: reportedDate(raw.occurredAt, now),
    repeats: positiveInt(raw.repeats, 500) ?? 1,
    tenantId: positiveInt(raw.tenantId), tenantName: text(raw.tenantName, 120), userId: positiveInt(raw.userId),
    role: ROLES.includes(raw.role) ? raw.role : null,
    screen: cleanScreen(raw.screen),
    requestId: text(raw.requestId, 80), release: text(raw.release, 40), userAgent: userAgent && userAgent.slice(0, 300),
  };

  if (!body.feedback) return { app, event, feedback: null };
  // El mensaje es lo que la persona quiso escribir: no se limpia ni se corta en silencio.
  const written = text(body.feedback.message, 2_001);
  if (!written) throw new ReportError('El mensaje está vacío');
  if (written.length > 2_000) throw new ReportError('El mensaje es demasiado largo');
  return { app, event, feedback: {
    id: uuid(body.feedback.id), message: written, contact: text(body.feedback.contact, 120), createdAt: reportedDate(body.feedback.createdAt, now),
  } };
}
