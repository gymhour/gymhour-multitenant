import { jwtDecode } from 'jwt-decode';
import { getCurrentRole, getCurrentTenant, getCurrentUserId } from '../authSession';
import { classifyRequestError, isForeignScriptError } from './classify';

// Manda los errores a gymhour-signal, un servicio aparte de la API: tiene que funcionar justo cuando la API falla.
// Por eso usa fetch y no los clientes de axios. Nada de lo que pase acá puede afectar a la app.
//
// Nunca se mandan el cuerpo del pedido, los encabezados, el token ni los parámetros de la URL.

const QUEUE_KEY = 'gh_signal_queue';
const QUEUE_LIMIT = 20;
const QUEUE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const REPEAT_WINDOW_MS = 5 * 60 * 1000;
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000];
const SEND_TIMEOUT_MS = 10_000;

const signalUrl = () => (process.env.REACT_APP_SIGNAL_URL || '').trim().replace(/\/$/, '');
export const isSignalEnabled = () => Boolean(signalUrl());

const listeners = new Set();
const recent = new Map();
const crashes = new WeakSet();
let lastRequestErrorAt = 0;
let leavingAt = 0;
let retryTimer = null;
let retries = 0;
let flushing = false;

// Una falla propia termina acá. Si se escapara, volvería a entrar por `unhandledrejection` y se reportaría en bucle.
const contain = error => { console.warn('[signal] no se pudo registrar el error', error); };
const safely = action => {
  if (!isSignalEnabled()) return;
  try { action()?.catch(contain); } catch (error) { contain(error); }
};

const uuid = () => {
  if (window.crypto?.randomUUID) return window.crypto.randomUUID();
  // iOS anterior a 15.4.
  const bytes = window.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] % 16) + 64;
  bytes[8] = (bytes[8] % 64) + 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
};

// Con la API caída no se llega a cargar la sesión: en ese caso los IDs se leen del token guardado, que no sale del navegador.
const identity = () => {
  const tenant = getCurrentTenant();
  if (getCurrentUserId()) return { userId: getCurrentUserId(), role: getCurrentRole(), tenantId: tenant?.id, tenantName: tenant?.name };
  try {
    const { sub, role, tenantId } = jwtDecode(localStorage.getItem('token'));
    return { userId: Number(sub), role, tenantId };
  } catch { return {}; }
};

const deliver = async body => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    // text/plain evita el pedido previo de CORS, y keepalive deja terminar el envío si la persona cambia de página.
    const response = await fetch(`${signalUrl()}/v1/reports`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(body),
      keepalive: true, credentials: 'omit', signal: controller.signal,
    });
    if (response.ok) return 'sent';
    // Reintentar un reporte inválido daría siempre lo mismo.
    return [400, 403, 413].includes(response.status) ? 'rejected' : 'retry';
  } catch { return 'retry'; }
  finally { clearTimeout(timer); }
};

// ---------------------------------------------------------------- Reportes en espera

const readQueue = () => {
  try {
    const items = JSON.parse(localStorage.getItem(QUEUE_KEY));
    return Array.isArray(items) ? items.filter(item => item?.body && Date.now() - item.savedAt < QUEUE_MAX_AGE_MS) : [];
  } catch { return []; }
};
const writeQueue = items => {
  try {
    if (items.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(items));
    else localStorage.removeItem(QUEUE_KEY);
    return true;
  } catch { return false; }
};

const scheduleRetry = () => {
  if (retryTimer) return;
  const delay = RETRY_DELAYS_MS[Math.min(retries, RETRY_DELAYS_MS.length - 1)];
  retries += 1;
  retryTimer = setTimeout(() => { retryTimer = null; safely(flushQueue); }, delay);
};

const enqueue = body => {
  const items = [...readQueue(), { id: uuid(), savedAt: Date.now(), body }];
  // Si no entran todos, se pierden primero los errores sin mensaje: lo que alguien escribió no se puede recuperar.
  while (items.length > QUEUE_LIMIT) items.splice(Math.max(0, items.findIndex(item => !item.body.feedback)), 1);
  const saved = writeQueue(items);
  scheduleRetry();
  return saved;
};

export const flushQueue = async () => {
  if (flushing || !isSignalEnabled()) return;
  flushing = true;
  try {
    for (const item of readQueue()) {
      if (await deliver(item.body) === 'retry') { scheduleRetry(); return; }
      // Se vuelve a leer: mientras se enviaba pudo entrar otro, acá o en otra pestaña.
      writeQueue(readQueue().filter(({ id }) => id !== item.id));
    }
    retries = 0;
  } finally { flushing = false; }
};

// ---------------------------------------------------------------- Registro

const buildEvent = ({ show, ...details }, repeats = 1) => ({
  id: uuid(), occurredAt: new Date().toISOString(), repeats,
  screen: window.location.pathname, release: process.env.REACT_APP_RELEASE || undefined, ...identity(), ...details,
});

// Mismo criterio que la huella del servicio (gymhour-signal/src/report.ts): los IDs y los números no distinguen errores.
const plain = value => String(value ?? '').replace(/\d+/g, '#');
const keyOf = ({ kind, method, path, status, message, show }) => {
  if (kind === 'network') return kind;
  if (kind === 'http') return [kind, method, status, plain(path), show ? '' : plain(message)].join('|');
  return [kind, plain(message)].join('|');
};

const notify = (key, event) => listeners.forEach(listener => listener({ key, event }));

// El mismo error se manda una vez cada cinco minutos, con la cantidad de veces que pasó en el medio.
const report = async details => {
  const key = keyOf(details);
  const known = recent.get(key);
  if (known) {
    known.repeats += 1;
    if (details.show && known.confirmed) notify(key, known.event);
    return;
  }
  const entry = { event: buildEvent(details), repeats: 0, confirmed: details.kind !== 'network' };
  recent.set(key, entry);
  setTimeout(() => {
    recent.delete(key);
    if (entry.repeats) safely(() => deliver({ event: buildEvent(details, entry.repeats) }));
  }, REPEAT_WINDOW_MS);
  if (details.show && entry.confirmed) notify(key, entry.event);

  const result = await deliver({ event: entry.event });
  if (result === 'sent') {
    // El reporte salió, así que hay internet: la que no responde es la API.
    if (!entry.confirmed) { entry.confirmed = true; if (details.show) notify(key, entry.event); }
    if (readQueue().length) await flushQueue();
  } else if (!entry.confirmed) {
    // Tampoco salió el reporte: lo más probable es que la persona se haya quedado sin internet. No es una falla de Gymhour.
    recent.delete(key);
  } else if (result === 'retry') enqueue({ event: entry.event });
};

export const reportRequestError = (error, { session = false } = {}) => safely(() => {
  const details = classifyRequestError(error, { session, online: navigator.onLine !== false, leaving: Date.now() - leavingAt < 3_000 });
  if (!details) return undefined;
  lastRequestErrorAt = Date.now();
  return report(details);
});

const scriptError = (kind, error, extra = '') => ({
  kind, message: String(error?.message ?? error).slice(0, 400), stack: `${String(error?.stack || '')}${extra}`.slice(0, 5_000) || undefined,
});

/** Un error que dejó la pantalla sin contenido. */
export const reportCrash = (error, componentStack = '') => safely(() => {
  if (error && typeof error === 'object') crashes.add(error);
  return report({ ...scriptError('crash', error, componentStack && `\n\nComponentes:${componentStack}`), show: true });
});

const reportScriptError = (error, filename) => safely(() => {
  if (isForeignScriptError(error, filename)) return;
  // React avisa primero acá y después en AppErrorBoundary: se espera para no registrar dos veces la misma falla.
  setTimeout(() => {
    if (error && typeof error === 'object' && crashes.has(error)) return;
    safely(() => report({ ...scriptError('js', error), show: false }));
  }, 200);
});

/**
 * Manda el mensaje junto con el error que lo originó, por si ese error no había llegado.
 * Devuelve 'sent', 'queued' si quedó guardado para más tarde, o 'failed'.
 */
export const sendFeedback = async (event, { message, contact }) => {
  const body = { event, feedback: { id: uuid(), createdAt: new Date().toISOString(), message, contact: contact || undefined } };
  const result = await deliver(body);
  if (result === 'retry') return enqueue(body) ? 'queued' : 'failed';
  return result === 'sent' ? 'sent' : 'failed';
};

export const subscribeToFailures = listener => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const startReporter = () => {
  window.addEventListener('error', event => reportScriptError(event.error ?? event.message, event.filename));
  window.addEventListener('unhandledrejection', ({ reason }) => {
    // apiService relanza cada pedido fallido como un Error nuevo: ese pedido ya quedó registrado.
    if (reason?.isAxiosError || Date.now() - lastRequestErrorAt < 2_000) return;
    reportScriptError(reason);
  });
  const leaving = () => { leavingAt = Date.now(); };
  window.addEventListener('beforeunload', leaving);
  window.addEventListener('pagehide', leaving);
  window.addEventListener('online', () => { retries = 0; safely(flushQueue); });
  if (readQueue().length) safely(flushQueue);
};
