import crypto from 'node:crypto';
import net from 'node:net';
import type { Request } from 'express';
import { systemPrisma } from '../models/Prisma.js';

// Eventos de Gymhour para Meta Ads por la API de Conversiones. Es el único lugar del backend que arma y manda
// eventos a Meta. Ver META_EVENTS.md.
//
// - Un evento sale recién cuando la acción quedó confirmada en la base, nunca antes.
// - Cada uno se reserva en MetaEvent con una clave única: sale una sola vez, aunque lleguen dos pedidos juntos.
// - Nada de esto frena ni rompe el registro, un pago o el alta de un socio: si falla, solo queda en el log.
// - En los logs no van datos personales ni el token.

const GRAPH_URL = 'https://graph.facebook.com/v27.0';
const TIMEOUT_MS = 3_000;
const RETRY_DELAY_MS = 1_000;
const MAX_ATTEMPTS = 2;
// ImportoSocios sale cuando el gimnasio supera esta cantidad de alumnos.
const MEMBERS_THRESHOLD = 10;

type AccountEvent = 'CuentaCreada' | 'CompleteRegistration';
type MetaEventName = AccountEvent | 'ConectoMercadoPago' | 'ImportoSocios' | 'Subscribe';

// Lo que el navegador necesita para mandar el mismo evento con el píxel: Meta descarta el repetido.
export type BrowserEvent = { name: AccountEvent; eventId: string };

type Settings = { pixelId: string; accessToken: string | null; testEventCode: string | null };
type Tracking = { fbp: string | null; fbc: string | null; clientIp: string | null; userAgent: string | null };
type EventInput = {
  tenantId: number;
  name: MetaEventName;
  eventId: string;
  tracking: Tracking;
  // Página donde ocurrió la acción. Sin página, el evento es automático (una renovación).
  path: string | null;
  customData?: { value: number; currency: string };
};

// Sin META_PIXEL_ID la medición está apagada.
function settings(): Settings | null {
  const pixelId = process.env.META_PIXEL_ID?.trim();
  if (!pixelId) return null;
  return {
    pixelId,
    accessToken: process.env.META_CAPI_ACCESS_TOKEN?.trim() || null,
    testEventCode: process.env.META_TEST_EVENT_CODE?.trim() || null,
  };
}

// --- Datos del usuario ---

export const hashForMeta = (value: string): string => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

// Meta pide nombres en minúsculas y sin signos. Los acentos se conservan.
export const normalizeName = (value: unknown): string | null => String(value ?? '')
  .toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim() || null;

// Celular en formato internacional y solo con dígitos. En Argentina: 549 + código de área + número, sin 0 ni 15.
// Si no se puede armar con seguridad devuelve null, y el evento sale sin ese dato.
export function normalizePhone(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  let digits = raw.replace(/\D/g, '').replace(/^00/, '');
  if (raw.startsWith('+') && !digits.startsWith('54')) return digits.length >= 8 && digits.length <= 15 ? digits : null;
  if (digits.startsWith('54') && digits.length >= 12) digits = digits.slice(2);
  if (digits.startsWith('9') && digits.length >= 11) digits = digits.slice(1);
  digits = digits.replace(/^0/, '');
  if (digits.length === 12) {
    // El 15 va después del código de área: 11 para Buenos Aires, de 3 o 4 dígitos en el resto.
    const areaLengths = digits.startsWith('11') ? [2] : [3, 4];
    const area = areaLengths.find(length => digits.startsWith('15', length));
    if (area) digits = digits.slice(0, area) + digits.slice(area + 2);
  }
  return /^(11|2\d|3\d)\d{8}$/.test(digits) ? `549${digits}` : null;
}

const isPrivateIp = (ip: string): boolean => net.isIPv4(ip)
  ? /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
  : /^(::1?$|f[cd]|fe[89ab])/i.test(ip);

// La API está detrás del proxy de Railway: la IP del usuario es la primera pública de x-forwarded-for. En local no
// hay ninguna, y el evento sale sin IP.
export function clientIp(req: Request): string | null {
  const forwarded = String(req.headers?.['x-forwarded-for'] ?? '').split(',');
  for (const candidate of [...forwarded, req.ip ?? '']) {
    const ip = candidate.trim().replace(/^::ffff:/i, '');
    if (net.isIP(ip) && !isPrivateIp(ip)) return ip;
  }
  return null;
}

// fbp y fbc los manda el navegador: solo se aceptan con el formato de las cookies de Meta.
const metaCookie = (value: unknown, maxLength: number): string | null =>
  typeof value === 'string' && value.length <= maxLength && /^fb\.\d\.\d{10,14}\.[\w.-]+$/.test(value) ? value : null;

function trackingFrom(req: Request): Tracking {
  return {
    fbp: metaCookie(req.body?.fbp, 100),
    fbc: metaCookie(req.body?.fbc, 500),
    clientIp: clientIp(req),
    userAgent: String(req.headers?.['user-agent'] ?? '').trim().slice(0, 500) || null,
  };
}

const NO_TRACKING: Tracking = { fbp: null, fbc: null, clientIp: null, userAgent: null };

// Los datos del pedido actual y, si falta alguno, los del registro.
const mergeTracking = (current: Tracking, stored: Tracking | null): Tracking => ({
  fbp: current.fbp ?? stored?.fbp ?? null,
  fbc: current.fbc ?? stored?.fbc ?? null,
  clientIp: current.clientIp ?? stored?.clientIp ?? null,
  userAgent: current.userAgent ?? stored?.userAgent ?? null,
});

const storedTracking = (tenantId: number) => systemPrisma.metaAttribution.findUnique({ where: { tenantId } });

// Guarda el origen del registro. Del anuncio vale el primer clic; de la IP y el navegador, lo último.
async function saveTracking(tenantId: number, tracking: Tracking): Promise<Tracking | null> {
  const stored = await storedTracking(tenantId);
  const data = {
    fbp: stored?.fbp ?? tracking.fbp,
    fbc: stored?.fbc ?? tracking.fbc,
    clientIp: tracking.clientIp ?? stored?.clientIp ?? null,
    userAgent: tracking.userAgent ?? stored?.userAgent ?? null,
  };
  await systemPrisma.metaAttribution.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
  return stored;
}

// --- Reserva y envío ---

const logFailure = (name: MetaEventName, error: unknown): void => {
  // Solo el código: el mensaje de un error de la base puede traer datos de la consulta.
  console.error('[meta] no se pudo preparar el evento', {
    event_name: name, error: (error as { code?: string })?.code ?? (error as Error)?.name ?? 'ERROR',
  });
};

// Reserva el evento. Devuelve null si ya se había mandado.
async function claimEvent(tenantId: number, name: MetaEventName, dedupeKey: string): Promise<string | null> {
  const id = crypto.randomUUID();
  try {
    await systemPrisma.metaEvent.create({ data: { id, tenantId, eventName: name, dedupeKey } });
    return id;
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002') return null;
    throw error;
  }
}

async function buildEvent(input: EventInput) {
  const { tenantId, tracking, path } = input;
  // La persona que creó la cuenta: el primer admin del gimnasio.
  const owner = await systemPrisma.user.findFirst({
    where: { tenantId, role: 'ADMIN' }, orderBy: { ID_Usuario: 'asc' },
    select: { email: true, tel: true, nombre: true, apellido: true },
  });
  const hashed = (value: string | null | undefined) => value ? [hashForMeta(value)] : undefined;
  const portal = (process.env.FRONTEND_URL || 'https://portal.gymhour.app').replace(/\/+$/, '');
  return {
    event_name: input.name,
    event_id: input.eventId,
    event_time: Math.floor(Date.now() / 1000),
    // "website" exige página y navegador. Una renovación la cobra Rebill sola: para Meta es "system_generated".
    ...(path && tracking.userAgent
      ? { action_source: 'website', event_source_url: `${portal}${path}` }
      : { action_source: 'system_generated' }),
    user_data: {
      em: hashed(owner?.email?.trim().toLowerCase()),
      ph: hashed(normalizePhone(owner?.tel)),
      fn: hashed(normalizeName(owner?.nombre)),
      ln: hashed(normalizeName(owner?.apellido)),
      country: hashed('ar'),
      external_id: hashed(String(tenantId)),
      // Estos cuatro van sin hash, como pide Meta.
      fbp: tracking.fbp ?? undefined,
      fbc: tracking.fbc ?? undefined,
      client_ip_address: tracking.clientIp ?? undefined,
      client_user_agent: tracking.userAgent ?? undefined,
    },
    ...(input.customData ? { custom_data: input.customData } : {}),
  };
}

type MetaEventPayload = Awaited<ReturnType<typeof buildEvent>>;
type Attempt = { received: number } | { retry: boolean; reason: string };

async function postEvent(config: Settings & { accessToken: string }, event: MetaEventPayload): Promise<Attempt> {
  try {
    const response = await fetch(`${GRAPH_URL}/${config.pixelId}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // El token va en el cuerpo y no en la URL, para que no quede en ningún registro de pedidos.
      body: JSON.stringify({
        data: [event], access_token: config.accessToken,
        ...(config.testEventCode ? { test_event_code: config.testEventCode } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null) as any;
    if (response.ok) return { received: Number(body?.events_received ?? 0) };
    const error = body?.error ?? {};
    const detail = [error.code && `código ${error.code}`, error.error_subcode && `subcódigo ${error.error_subcode}`,
      error.error_user_msg || error.message].filter(Boolean).join(' · ');
    return {
      retry: response.status >= 500 || response.status === 429 || error.is_transient === true,
      // Un token mal cargado puede volver dentro del mensaje de Meta.
      reason: `HTTP ${response.status} ${detail}`.split(config.accessToken).join('[token]').slice(0, 300),
    };
  } catch (error) {
    // Sin respuesta o fuera de tiempo. Si Meta lo había recibido, el event_id evita que cuente dos veces.
    return { retry: true, reason: (error as Error)?.name ?? 'ERROR' };
  }
}

const markEvent = (id: string, data: { status: string; attempts?: number; sentAt?: Date }) =>
  systemPrisma.metaEvent.update({ where: { id }, data }).catch(() => undefined);

async function sendEvent(config: Settings, input: EventInput): Promise<void> {
  const { accessToken } = config;
  if (!accessToken) {
    await markEvent(input.eventId, { status: 'OMITIDO' });
    return;
  }
  const event = await buildEvent(input);
  const summary = { event_name: event.event_name, event_id: event.event_id };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const result = await postEvent({ ...config, accessToken }, event);
    if ('received' in result) {
      console.log('[meta] evento enviado', { ...summary, events_received: result.received, prueba: Boolean(config.testEventCode) });
      await markEvent(input.eventId, { status: 'ENVIADO', attempts: attempt, sentAt: new Date() });
      return;
    }
    if (!result.retry || attempt === MAX_ATTEMPTS) {
      console.error('[meta] evento rechazado', { ...summary, intentos: attempt, motivo: result.reason });
      await markEvent(input.eventId, { status: 'FALLIDO', attempts: attempt });
      return;
    }
    await new Promise(resolve => { setTimeout(resolve, RETRY_DELAY_MS); });
  }
}

const pending = new Set<Promise<void>>();

// Corre sin que nadie lo espere: quien llama ya respondió, o responde enseguida.
function inBackground(name: MetaEventName, task: () => Promise<void>): void {
  const running: Promise<void> = task().catch(error => logFailure(name, error)).finally(() => { pending.delete(running); });
  pending.add(running);
}

// Espera los envíos en curso. La usa el cron, que termina el proceso al final.
export async function settleMetaEvents(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}

// --- Eventos ---

// Registro y onboarding: el mismo evento lo mandan el servidor y el navegador. La reserva se espera, para devolverle
// el event_id al navegador; el envío a Meta no.
async function trackAccountEvent(req: Request, tenantId: number, name: AccountEvent, path: string): Promise<BrowserEvent | null> {
  const config = settings();
  if (!config) return null;
  try {
    const current = trackingFrom(req);
    const tracking = mergeTracking(current, await saveTracking(tenantId, current));
    const eventId = await claimEvent(tenantId, name, `${tenantId}:${name}`);
    if (!eventId) return null;
    inBackground(name, () => sendEvent(config, { tenantId, name, eventId, tracking, path }));
    return { name, eventId };
  } catch (error) {
    logFailure(name, error);
    return null;
  }
}

// El alta con email y contraseña quedó creada.
export const trackAccountCreated = (req: Request, tenantId: number) => trackAccountEvent(req, tenantId, 'CuentaCreada', '/sign-up');

// "Finalizar configuración" respondió bien por primera vez. Es el evento por el que optimiza la campaña.
export const trackRegistrationCompleted = (req: Request, tenantId: number) =>
  trackAccountEvent(req, tenantId, 'CompleteRegistration', '/onboarding');

// Eventos de un admin en el panel: salen solo desde el servidor, una vez por gimnasio.
async function trackOnce(config: Settings, tenantId: number, name: MetaEventName, current: Tracking, path: string): Promise<void> {
  const tracking = mergeTracking(current, await storedTracking(tenantId));
  const eventId = await claimEvent(tenantId, name, `${tenantId}:${name}`);
  if (eventId) await sendEvent(config, { tenantId, name, eventId, tracking, path });
}

// El gimnasio conectó Mercado Pago por primera vez.
export function trackMercadoPagoConnected(req: Request, tenantId: number): void {
  const config = settings();
  if (!config) return;
  const current = trackingFrom(req);
  inBackground('ConectoMercadoPago', () => trackOnce(config, tenantId, 'ConectoMercadoPago', current, '/admin/configuracion'));
}

// Se cargaron `added` alumnos, a mano o con la importación. Solo cuentan los alumnos: ni entrenadores ni admins.
export function trackMembersLoaded(req: Request, tenantId: number, added: number): void {
  const config = settings();
  if (!config || added < 1) return;
  const current = trackingFrom(req);
  inBackground('ImportoSocios', async () => {
    const total = await systemPrisma.user.count({ where: { tenantId, role: 'STUDENT' } });
    if (total <= MEMBERS_THRESHOLD) return;
    if (await systemPrisma.metaEvent.findUnique({ where: { dedupeKey: `${tenantId}:ImportoSocios` }, select: { id: true } })) return;
    // Un gimnasio anterior a la medición que ya había pasado el límite no cuenta como nuevo.
    if (total - added > MEMBERS_THRESHOLD && !await storedTracking(tenantId)) return;
    await trackOnce(config, tenantId, 'ImportoSocios', current, '/admin/usuarios');
  });
}

// Se acreditó un pago de la membresía de Gymhour. Uno por pago: las renovaciones también salen, cada una con el suyo.
export function trackMembershipPayment(input: { tenantId: number; paymentId: string; amountArs: number; renewal: boolean }): void {
  const config = settings();
  if (!config) return;
  const { tenantId, paymentId, amountArs, renewal } = input;
  inBackground('Subscribe', async () => {
    const stored = await storedTracking(tenantId);
    const eventId = await claimEvent(tenantId, 'Subscribe', `${tenantId}:Subscribe:${paymentId}`);
    if (!eventId) return;
    // En una renovación no hay nadie navegando: van las cookies del registro, pero no su IP ni su navegador.
    const tracking = mergeTracking(NO_TRACKING, stored && renewal ? { ...stored, clientIp: null, userAgent: null } : stored);
    await sendEvent(config, {
      tenantId, name: 'Subscribe', eventId, tracking, path: renewal ? null : '/admin/suscripcion',
      customData: { value: amountArs, currency: 'ARS' },
    });
  });
}
