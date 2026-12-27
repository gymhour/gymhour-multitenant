import { systemPrisma } from '../models/Prisma.js';

/**
 * Errores y mensajes de los usuarios, guardados en gymhour-signal: un servicio con su propia base, que sigue
 * funcionando cuando esta API no. Acá solo se leen para el backoffice. Ver gymhour-signal/README.md.
 */

export class SignalError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const TIMEOUT_MS = 8_000;
const VIEWS = ['fallas', 'mensajes', 'validaciones', 'resueltas'];

type Reporter = { tenantId: number | null; userId: number | null };
type Group = Record<string, unknown> & { feedback: Reporter[]; events: Reporter[] };

async function callSignal<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const url = process.env.SIGNAL_URL?.replace(/\/$/, '');
  const token = process.env.SIGNAL_ADMIN_TOKEN;
  if (!url || !token) throw new SignalError(503, 'El registro de errores no está configurado. Cargá SIGNAL_URL y SIGNAL_ADMIN_TOKEN en la API.');
  let response: Response;
  try {
    response = await fetch(`${url}/v1/admin${path}`, {
      method: init.method ?? 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error('[signal] sin respuesta', (error as Error).message);
    throw new SignalError(502, 'gymhour-signal no respondió. Probá de nuevo en unos segundos.');
  }
  if (response.status === 404) throw new SignalError(404, 'No encontramos ese error.');
  if (response.status === 401) throw new SignalError(502, 'gymhour-signal rechazó el token. SIGNAL_ADMIN_TOKEN tiene que ser igual a su ADMIN_TOKEN.');
  if (!response.ok) {
    console.error('[signal] respondió', response.status, path);
    throw new SignalError(502, 'gymhour-signal no pudo completar la operación. Probá de nuevo en unos segundos.');
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}

/**
 * Agrega a cada reporte el gimnasio y el usuario. Los IDs los informó el navegador: el usuario se muestra solo si de
 * verdad pertenece a ese gimnasio.
 */
async function withPeople(group: Group) {
  const reports = [...group.feedback, ...group.events];
  const ids = (key: keyof Reporter) => [...new Set(reports.map(report => report[key]).filter((id): id is number => Number.isInteger(id)))];
  const [tenants, users] = await Promise.all([
    systemPrisma.tenant.findMany({ where: { id: { in: ids('tenantId') } }, select: { id: true, name: true, slug: true } }),
    systemPrisma.user.findMany({
      where: { ID_Usuario: { in: ids('userId') }, tenantId: { in: ids('tenantId') } },
      select: { ID_Usuario: true, tenantId: true, nombre: true, apellido: true, email: true, tel: true, role: true },
    }),
  ]);
  const tenantById = new Map(tenants.map(tenant => [tenant.id, tenant]));
  const userByKey = new Map(users.map(user => [`${user.tenantId}:${user.ID_Usuario}`, {
    id: user.ID_Usuario, name: [user.nombre, user.apellido].filter(Boolean).join(' ') || null, email: user.email, phone: user.tel, role: user.role,
  }]));
  const complete = <T extends Reporter>(report: T) => ({
    ...report,
    tenant: tenantById.get(report.tenantId ?? 0) ?? null,
    user: userByKey.get(`${report.tenantId}:${report.userId}`) ?? null,
  });
  return { ...group, feedback: group.feedback.map(complete), events: group.events.map(complete) };
}

export const signalSummary = () => callSignal<{ openFailures: number; unreadMessages: number }>('/summary');

export function listErrors(query: Record<string, unknown>) {
  const view = VIEWS.includes(String(query.view)) ? String(query.view) : 'fallas';
  const params = new URLSearchParams({ view, page: String(Number(query.page) || 1), pageSize: '25' });
  if (query.tenantId) {
    const tenantId = Number(query.tenantId);
    if (!Number.isSafeInteger(tenantId) || tenantId < 1) throw new SignalError(400, 'El ID del gimnasio no es válido.');
    params.set('tenantId', String(tenantId));
  }
  return callSignal(`/groups?${params}`);
}

export const errorDetail = async (id: number) => withPeople(await callSignal<Group>(`/groups/${id}`));

export async function updateError(id: number, body: Record<string, unknown>, by: string): Promise<void> {
  const { state, read } = body;
  if (state !== undefined && state !== 'OPEN' && state !== 'RESOLVED') throw new SignalError(400, 'El estado no es válido.');
  await callSignal(`/groups/${id}`, { method: 'PATCH', body: { state, read: read === true, by } });
}
