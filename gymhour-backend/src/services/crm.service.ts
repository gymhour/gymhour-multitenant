// CRM del backoffice: seguimiento comercial de los gimnasios registrados.
//
// Junta lo que Gymhour ya sabe de cada gimnasio (contacto, prueba, mails, uso) con lo que carga el equipo
// (etiquetas, responsable, próximo contacto y notas). Los datos del equipo nunca se muestran a los gimnasios.
//
// La lista se filtra y se ordena en memoria, no en la base. Casi todo lo que se filtra es calculado (días de
// prueba, estado de la suscripción, contacto con prioridad del CRM), y MySQL no puede dejar los vacíos al final
// desde Prisma. Con unos miles de gimnasios sigue siendo una consulta liviana.
import type { Prisma } from '@prisma/client';
import { systemPrisma } from '../models/Prisma.js';
import { getBillingAccess } from './billing.service.js';
import { tenantPlanAccess } from './planAccess.service.js';
import { TRIAL_EMAIL_STEPS } from './trialEmailTemplates.service.js';
import { argentinaDay, hadTrial, trialEmailTimeline, trialStats } from './trialEmails.service.js';

const DAY_MS = 86_400_000;
// Nombre que pone el registro hasta que el gimnasio completa la configuración inicial.
const DEFAULT_GYM_NAME = 'Mi gimnasio';

export const CRM_LABEL_COLORS = ['gray', 'red', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'] as const;
export type CrmLabelKind = 'TAG' | 'OWNER';
export type CrmStage = 'TRIAL' | 'PAID' | 'TRIAL_ENDED' | 'LAPSED' | 'EXEMPT';

export class CrmError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type LabelRef = { id: number; name: string; color: string };

export type CrmRow = {
  id: number;
  slug: string;
  status: string;
  name: string;
  // false mientras el gimnasio no eligió nombre y el equipo tampoco cargó uno.
  named: boolean;
  createdAt: Date;
  lastActivityAt: Date | null;
  contact: { name: string | null; phone: string | null; email: string | null };
  location: string | null;
  onboardingCompleted: boolean;
  emailVerified: boolean;
  source: 'META_ADS' | null;
  subscription: { stage: CrmStage; endsAt: Date | null; daysLeft: number | null; hadTrial: boolean; inGrace: boolean };
  emails: { steps: string[]; total: number; lastSentAt: Date | null; unsubscribed: boolean };
  students: number;
  owner: LabelRef | null;
  tags: LabelRef[];
  followUp: { on: string; note: string | null; daysUntil: number } | null;
  lastNote: { body: string; createdAt: Date } | null;
  // Todo lo que encuentra la búsqueda, aunque no se muestre: otros admins o el dato que el CRM reemplaza.
  // No sale en la respuesta.
  keywords: { text: string; phones: string[] };
};

const text = (value: string | null | undefined): string | null => value?.trim() || null;
const labelRef = (label: LabelRef): LabelRef => ({ id: label.id, name: label.name, color: label.color });
const dateOnly = (value: Date): string => value.toISOString().slice(0, 10);
const dateOnlyDay = (value: string): number => Date.parse(`${value}T00:00:00.000Z`) / DAY_MS;
const formatDay = (value: string): string => value.split('-').reverse().join('/');

// --- Lista ---

const TENANT_SELECT = {
  id: true, name: true, slug: true, status: true, createdAt: true, lastActivityAt: true,
  trialEndsAt: true, paidUntil: true, billingExempt: true, billingGraceUntil: true,
  settings: { select: { contactEmail: true, contactPhone: true, location: true, onboardingCompleted: true } },
  users: {
    where: { role: 'ADMIN' as const }, orderBy: { ID_Usuario: 'asc' as const },
    select: {
      ID_Usuario: true, nombre: true, apellido: true, email: true, tel: true, estado: true,
      emailVerifiedAt: true, trialEmailsOptOutAt: true,
    },
  },
  trialEmails: { select: { step: true, sentAt: true }, orderBy: { sentAt: 'asc' as const } },
  metaAttribution: { select: { fbc: true } },
  crm: { include: { owner: true } },
  crmTags: { include: { label: true }, orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.TenantSelect;

type CrmTenant = Prisma.TenantGetPayload<{ select: typeof TENANT_SELECT }>;

export function buildCrmRow(
  tenant: CrmTenant, extra: { students: number; lastNote: CrmRow['lastNote'] }, now = new Date(),
): CrmRow {
  const { crm, settings } = tenant;
  const admin = tenant.users.find(user => user.estado) ?? tenant.users[0];
  const activeAdmins = tenant.users.filter(user => user.estado);
  const onboardingCompleted = settings?.onboardingCompleted ?? false;

  const billing = getBillingAccess(tenant, now);
  const stage: CrmStage = billing.state === 'EXPIRED' ? (tenant.paidUntil ? 'LAPSED' : 'TRIAL_ENDED') : billing.state as CrmStage;
  const endsAt = stage === 'EXEMPT' ? null : stage === 'PAID' || stage === 'LAPSED' ? tenant.paidUntil : tenant.trialEndsAt;

  const followUpOn = crm?.followUpOn ? dateOnly(crm.followUpOn) : null;
  return {
    id: tenant.id,
    slug: tenant.slug,
    status: tenant.status,
    name: text(crm?.gymName) ?? tenant.name,
    named: Boolean(text(crm?.gymName)) || onboardingCompleted || tenant.name !== DEFAULT_GYM_NAME,
    createdAt: tenant.createdAt,
    lastActivityAt: tenant.lastActivityAt,
    contact: {
      name: text(crm?.contactName) ?? text([admin?.nombre, admin?.apellido].filter(Boolean).join(' ')),
      phone: text(crm?.contactPhone) ?? text(settings?.contactPhone) ?? text(admin?.tel),
      email: text(crm?.contactEmail) ?? text(admin?.email) ?? text(settings?.contactEmail),
    },
    location: text(crm?.location) ?? text(settings?.location),
    onboardingCompleted,
    emailVerified: tenant.users.some(user => user.emailVerifiedAt),
    source: tenant.metaAttribution?.fbc ? 'META_ADS' : null,
    subscription: {
      stage, endsAt, hadTrial: hadTrial(tenant), inGrace: billing.inGrace,
      daysLeft: endsAt ? argentinaDay(endsAt) - argentinaDay(now) : null,
    },
    emails: {
      steps: tenant.trialEmails.map(item => item.step),
      total: TRIAL_EMAIL_STEPS.length,
      lastSentAt: tenant.trialEmails.at(-1)?.sentAt ?? null,
      unsubscribed: activeAdmins.length > 0 && activeAdmins.every(user => user.trialEmailsOptOutAt),
    },
    students: extra.students,
    owner: crm?.owner ? labelRef(crm.owner) : null,
    tags: tenant.crmTags.map(item => labelRef(item.label)),
    followUp: followUpOn
      ? { on: followUpOn, note: text(crm?.followUpNote), daysUntil: dateOnlyDay(followUpOn) - argentinaDay(now) }
      : null,
    lastNote: extra.lastNote,
    keywords: {
      text: [
        tenant.name, tenant.slug, crm?.gymName, crm?.contactName, crm?.contactEmail, crm?.location, crm?.summary, crm?.followUpNote,
        crm?.contactPhone, crm?.owner?.name, settings?.contactEmail, settings?.contactPhone, settings?.location,
        ...tenant.users.flatMap(user => [user.nombre, user.apellido, user.email, user.tel]),
        ...tenant.crmTags.map(item => item.label.name), extra.lastNote?.body,
      ].filter(Boolean).join(' '),
      phones: [crm?.contactPhone, settings?.contactPhone, ...tenant.users.map(user => user.tel)]
        .map(phone => (phone ?? '').replace(/\D/g, '')).filter(Boolean),
    },
  };
}

async function loadCrmTenants(where: Prisma.TenantWhereInput, now: Date): Promise<Array<{ tenant: CrmTenant; row: CrmRow }>> {
  const byTenant = where.id ? { tenantId: Number(where.id) } : {};
  const [tenants, students, lastNoteIds] = await Promise.all([
    systemPrisma.tenant.findMany({ where, select: TENANT_SELECT }),
    systemPrisma.user.groupBy({ by: ['tenantId'], where: { ...byTenant, role: 'STUDENT', estado: true }, _count: { _all: true } }),
    systemPrisma.crmActivity.groupBy({ by: ['tenantId'], where: { ...byTenant, kind: 'NOTE' }, _max: { id: true } }),
  ]);
  const notes = lastNoteIds.length ? await systemPrisma.crmActivity.findMany({
    where: { id: { in: lastNoteIds.map(item => item._max.id!) } }, select: { tenantId: true, body: true, createdAt: true },
  }) : [];
  const studentsByTenant = new Map(students.map(item => [item.tenantId, item._count._all]));
  const noteByTenant = new Map(notes.map(note => [note.tenantId, { body: note.body, createdAt: note.createdAt }]));
  return tenants.map(tenant => ({ tenant, row: buildCrmRow(tenant, {
    students: studentsByTenant.get(tenant.id) ?? 0, lastNote: noteByTenant.get(tenant.id) ?? null,
  }, now) }));
}

// --- Filtros ---

const inTrial = (row: CrmRow) => row.subscription.stage === 'TRIAL';

/** Vistas rápidas de la lista. Los filtros se suman a la vista elegida. */
export const CRM_VIEWS: Record<string, (row: CrmRow) => boolean> = {
  todos: () => true,
  seguimiento: row => row.followUp !== null && row.followUp.daysUntil <= 0,
  prueba: inTrial,
  'por-vencer': row => inTrial(row) && (row.subscription.daysLeft ?? 0) <= 3,
  'prueba-vencida': row => row.subscription.stage === 'TRIAL_ENDED',
  pagos: row => row.subscription.stage === 'PAID',
};

const daysSince = (date: Date, now: Date) => (now.getTime() - date.getTime()) / DAY_MS;

// Cada filtro acepta varios valores separados por coma: alcanza con cumplir uno. Entre filtros, se cumplen todos.
type Predicate = (row: CrmRow, value: string, now: Date) => boolean;
const FILTERS: Record<string, Predicate> = {
  stage: (row, value) => row.subscription.stage === value,
  status: (row, value) => row.status === value,
  trialDays: (row, value) => inTrial(row) && (row.subscription.daysLeft ?? 0) <= Number(value),
  owner: (row, value) => (value === 'none' ? !row.owner : row.owner?.id === Number(value)),
  tag: (row, value) => (value === 'none' ? !row.tags.length : row.tags.some(tag => tag.id === Number(value))),
  mail: (row, value) => (value === 'none' ? !row.emails.steps.length
    : value === 'unsubscribed' ? row.emails.unsubscribed : row.emails.steps.includes(value)),
  followUp: (row, value) => {
    const days = row.followUp?.daysUntil;
    if (days === undefined) return value === 'none';
    return value === 'overdue' ? days < 0 : value === 'today' ? days === 0 : value === 'week' ? days >= 0 && days <= 7 : false;
  },
  activity: (row, value, now) => {
    if (!row.lastActivityAt) return value === 'never';
    const days = daysSince(row.lastActivityAt, now);
    return value === 'recent' ? days <= 3 : value === 'idle' ? days > 7 : false;
  },
  students: (row, value) => (value === '0' ? row.students === 0
    : value === '1-30' ? row.students >= 1 && row.students <= 30
      : value === '31-100' ? row.students >= 31 && row.students <= 100
        : value === '101+' && row.students > 100),
  onboarding: (row, value) => row.onboardingCompleted === (value === 'yes'),
  verified: (row, value) => row.emailVerified === (value === 'yes'),
  phone: (row, value) => Boolean(row.contact.phone) === (value === 'yes'),
  source: (row, value) => (row.source === 'META_ADS') === (value === 'meta'),
};
// Filtros por ausencia: queda afuera el gimnasio que cumpla cualquiera de los valores.
const EXCLUDING: Record<string, Predicate> = { notTag: FILTERS.tag, notMail: FILTERS.mail };

const normalize = (value: string): string => value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

function matchesSearch(row: CrmRow, search: string): boolean {
  const haystack = normalize(row.keywords.text);
  if (normalize(search).split(/\s+/).filter(Boolean).every(word => haystack.includes(word))) return true;
  // Un teléfono se encuentra aunque esté escrito con espacios o guiones.
  const digits = search.replace(/\D/g, '');
  return digits.length >= 4 && /^[\d\s()+-]+$/.test(search) && row.keywords.phones.some(phone => phone.includes(digits));
}

const withoutKeywords = ({ keywords: _keywords, ...row }: CrmRow): Omit<CrmRow, 'keywords'> => row;

export type CrmQuery = {
  view: string;
  search: string;
  location: string;
  createdFrom: string | null;
  createdTo: string | null;
  filters: Record<string, string[]>;
  sort: string;
  direction: 'asc' | 'desc';
  page: number;
  pageSize: number;
};

export function filterCrmRows(rows: CrmRow[], query: CrmQuery, now = new Date()): CrmRow[] {
  const inView = CRM_VIEWS[query.view];
  const from = query.createdFrom ? dateOnlyDay(query.createdFrom) : -Infinity;
  const to = query.createdTo ? dateOnlyDay(query.createdTo) : Infinity;
  const active = Object.entries(query.filters);
  return rows.filter(row => {
    const createdDay = argentinaDay(row.createdAt);
    return inView(row)
      && createdDay >= from && createdDay <= to
      && (!query.location || normalize(row.location ?? '').includes(normalize(query.location)))
      && (!query.search || matchesSearch(row, query.search))
      && active.every(([key, values]) => (EXCLUDING[key]
        ? !values.some(value => EXCLUDING[key](row, value, now))
        : values.some(value => FILTERS[key](row, value, now))));
  });
}

// --- Orden ---

type SortValue = string | number | null;
const time = (date: Date | null | undefined): number | null => date?.getTime() ?? null;
const STAGE_ORDER: CrmStage[] = ['TRIAL', 'PAID', 'TRIAL_ENDED', 'LAPSED', 'EXEMPT'];

// Primero las pruebas, de la que vence antes a la que vence después; al final, lo ya vencido, de lo más reciente
// a lo más viejo. Cada etapa ocupa un rango propio.
const subscriptionOrder = ({ subscription }: CrmRow): number => {
  const days = subscription.daysLeft ?? 0;
  return STAGE_ORDER.indexOf(subscription.stage) * 1e6 + (days < 0 ? -days : days);
};

const SORTS: Record<string, { value: (row: CrmRow) => SortValue; direction: 'asc' | 'desc' }> = {
  name: { value: row => (row.named ? row.name : null), direction: 'asc' },
  contact: { value: row => row.contact.name ?? row.contact.email, direction: 'asc' },
  location: { value: row => row.location, direction: 'asc' },
  createdAt: { value: row => row.createdAt.getTime(), direction: 'desc' },
  subscription: { value: subscriptionOrder, direction: 'asc' },
  emails: { value: row => row.emails.steps.length, direction: 'desc' },
  students: { value: row => row.students, direction: 'desc' },
  activity: { value: row => time(row.lastActivityAt), direction: 'desc' },
  owner: { value: row => row.owner?.name ?? null, direction: 'asc' },
  tags: { value: row => row.tags.map(tag => tag.name).sort().join(' ') || null, direction: 'asc' },
  followUp: { value: row => row.followUp?.on ?? null, direction: 'asc' },
  lastNote: { value: row => time(row.lastNote?.createdAt), direction: 'desc' },
  onboarding: { value: row => Number(row.onboardingCompleted), direction: 'desc' },
  source: { value: row => row.source, direction: 'asc' },
};

/** Los vacíos van siempre al final, en los dos sentidos. A igual valor, primero el registro más nuevo. */
export function sortCrmRows(rows: CrmRow[], sort: string, direction: 'asc' | 'desc'): CrmRow[] {
  const { value } = SORTS[sort];
  const sign = direction === 'asc' ? 1 : -1;
  return rows.map(row => ({ row, key: value(row) })).sort((a, b) => {
    if (a.key !== b.key) {
      if (a.key === null) return 1;
      if (b.key === null) return -1;
      const order = typeof a.key === 'string' ? a.key.localeCompare(String(b.key), 'es') : a.key - Number(b.key);
      if (order) return order * sign;
    }
    return b.row.id - a.row.id;
  }).map(item => item.row);
}

const isDay = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(dateOnlyDay(value))
  && dateOnly(new Date(dateOnlyDay(value) * DAY_MS)) === value;

/** Interpreta la query string. Lo desconocido se ignora, para que un enlace viejo nunca dé error. */
export function parseCrmQuery(raw: Record<string, unknown>): CrmQuery {
  const read = (key: string): string => (typeof raw[key] === 'string' ? (raw[key] as string).trim().slice(0, 300) : '');
  const day = (key: string): string | null => (isDay(read(key)) ? read(key) : null);
  const filters: Record<string, string[]> = {};
  for (const key of [...Object.keys(FILTERS), ...Object.keys(EXCLUDING)]) {
    const values = read(key).split(',').map(value => value.trim()).filter(Boolean);
    if (values.length) filters[key] = values;
  }
  const sort = Object.keys(SORTS).includes(read('sort')) ? read('sort') : 'createdAt';
  const direction = read('direction');
  return {
    view: Object.keys(CRM_VIEWS).includes(read('view')) ? read('view') : 'todos',
    search: read('search').slice(0, 100),
    location: read('location').slice(0, 100),
    createdFrom: day('createdFrom'),
    createdTo: day('createdTo'),
    filters,
    sort,
    direction: direction === 'asc' || direction === 'desc' ? direction : SORTS[sort].direction,
    page: Math.max(1, Number.parseInt(read('page'), 10) || 1),
    pageSize: Math.min(100, Math.max(1, Number.parseInt(read('pageSize'), 10) || 25)),
  };
}

export async function listCrmTenants(query: CrmQuery, now = new Date()) {
  const rows = (await loadCrmTenants({}, now)).map(item => item.row);
  const matching = sortCrmRows(filterCrmRows(rows, query, now), query.sort, query.direction);
  const pages = Math.max(1, Math.ceil(matching.length / query.pageSize));
  // Si al filtrar quedan menos páginas, muestra la última en vez de una tabla vacía.
  const page = Math.min(query.page, pages);
  return {
    items: matching.slice((page - 1) * query.pageSize, page * query.pageSize).map(withoutKeywords),
    pagination: { page, pageSize: query.pageSize, total: matching.length, pages },
    views: Object.fromEntries(Object.entries(CRM_VIEWS).map(([key, inView]) => [key, rows.filter(inView).length])),
    sort: { field: query.sort, direction: query.direction },
  };
}

// --- Ficha ---

const ACTIVITY_LIMIT = 200;

export async function crmTenantDetail(tenantId: number, now = new Date()) {
  const [loaded] = await loadCrmTenants({ id: tenantId }, now);
  if (!loaded) throw new CrmError(404, 'Gimnasio no encontrado.');
  const { tenant, row } = loaded;
  const [stats, access, logins, activities] = await Promise.all([
    trialStats(tenantId),
    tenantPlanAccess(tenantId),
    systemPrisma.trialLogin.count({ where: { tenantId } }),
    systemPrisma.crmActivity.findMany({
      where: { tenantId }, orderBy: { id: 'desc' }, take: ACTIVITY_LIMIT,
      select: { id: true, kind: true, body: true, authorEmail: true, createdAt: true, editedAt: true },
    }),
  ]);
  const admin = tenant.users.find(user => user.estado) ?? tenant.users[0];
  return {
    ...withoutKeywords(row),
    // Lo que cargó el equipo y, al lado, lo que aparece si el campo queda vacío.
    fields: {
      gymName: { value: text(tenant.crm?.gymName), fallback: tenant.name === DEFAULT_GYM_NAME ? null : tenant.name },
      contactName: { value: text(tenant.crm?.contactName), fallback: text([admin?.nombre, admin?.apellido].filter(Boolean).join(' ')) },
      contactPhone: { value: text(tenant.crm?.contactPhone), fallback: text(tenant.settings?.contactPhone) ?? text(admin?.tel) },
      contactEmail: { value: text(tenant.crm?.contactEmail), fallback: text(admin?.email) ?? text(tenant.settings?.contactEmail) },
      location: { value: text(tenant.crm?.location), fallback: text(tenant.settings?.location) },
      summary: { value: text(tenant.crm?.summary), fallback: null },
    },
    planTier: row.subscription.stage === 'PAID' ? access.tierCode : null,
    emailTimeline: trialEmailTimeline(tenant, tenant.trialEmails, row.emails.unsubscribed, now),
    usage: { ...stats, trialLogins: logins },
    activities,
  };
}

const TEXT_FIELDS = {
  gymName: 120, contactName: 120, contactPhone: 40, contactEmail: 191, location: 191, summary: 5000, followUpNote: 200,
} as const;

const requireTenant = async (tenantId: number): Promise<void> => {
  if (!await systemPrisma.tenant.count({ where: { id: tenantId } })) throw new CrmError(404, 'Gimnasio no encontrado.');
};

const requireLabel = async (id: unknown, kind: CrmLabelKind) => {
  const label = Number.isInteger(id) ? await systemPrisma.crmLabel.findFirst({ where: { id: id as number, kind } }) : null;
  if (!label) throw new CrmError(404, kind === 'TAG' ? 'La etiqueta ya no existe.' : 'El responsable ya no existe.');
  return label;
};

/** Actualiza solo los campos que vienen en el pedido. Un texto vacío borra el dato. */
export async function updateCrmTenant(tenantId: number, body: Record<string, unknown>, authorEmail: string): Promise<void> {
  await requireTenant(tenantId);
  const current = await systemPrisma.tenantCrm.findUnique({ where: { tenantId } });
  const data: Prisma.TenantCrmUncheckedUpdateInput = {};
  const activities: Array<{ kind: string; body: string }> = [];

  for (const [field, limit] of Object.entries(TEXT_FIELDS) as Array<[keyof typeof TEXT_FIELDS, number]>) {
    if (body[field] === undefined) continue;
    const value = body[field] === null ? '' : String(body[field]).trim();
    if (value.length > limit) throw new CrmError(400, `El texto no puede superar los ${limit} caracteres.`);
    data[field] = value || null;
  }
  if (data.contactEmail && !/^\S+@\S+\.\S+$/.test(String(data.contactEmail))) throw new CrmError(400, 'El email no es válido.');

  if (body.ownerId !== undefined && body.ownerId !== (current?.ownerId ?? null)) {
    const owner = body.ownerId === null ? null : await requireLabel(body.ownerId, 'OWNER');
    data.ownerId = owner?.id ?? null;
    activities.push({ kind: 'OWNER', body: owner ? `Responsable: ${owner.name}` : 'Quedó sin responsable' });
  }

  if (body.followUpOn !== undefined) {
    const value = body.followUpOn === null ? null : String(body.followUpOn);
    if (value !== null && !isDay(value)) throw new CrmError(400, 'La fecha del próximo contacto no es válida.');
    data.followUpOn = value ? new Date(`${value}T00:00:00.000Z`) : null;
    // Sin fecha, la nota no tiene dónde mostrarse.
    if (!value) data.followUpNote = null;
    const previous = current?.followUpOn ? dateOnly(current.followUpOn) : null;
    const note = data.followUpNote === undefined ? current?.followUpNote ?? null : data.followUpNote as string | null;
    if (value !== previous || note !== (current?.followUpNote ?? null)) {
      activities.push({ kind: 'FOLLOW_UP', body: value
        ? `Próximo contacto: ${formatDay(value)}${note ? ` · ${note}` : ''}` : 'Próximo contacto: sin fecha' });
    }
  }

  if (!Object.keys(data).length) return;
  await systemPrisma.$transaction([
    systemPrisma.tenantCrm.upsert({
      where: { tenantId }, update: data, create: { ...(data as Prisma.TenantCrmUncheckedCreateInput), tenantId },
    }),
    ...activities.map(activity => systemPrisma.crmActivity.create({ data: { ...activity, tenantId, authorEmail } })),
  ]);
}

// Las etiquetas se agregan y se quitan de a una: dos personas pueden editar el mismo gimnasio sin pisarse.
export async function addCrmTag(tenantId: number, labelId: number, authorEmail: string): Promise<void> {
  await requireTenant(tenantId);
  const label = await requireLabel(labelId, 'TAG');
  try {
    await systemPrisma.$transaction([
      systemPrisma.tenantCrmTag.create({ data: { tenantId, labelId } }),
      systemPrisma.crmActivity.create({ data: { tenantId, kind: 'TAG_ADDED', body: `Etiqueta agregada: ${label.name}`, authorEmail } }),
    ]);
  } catch (error: any) {
    // Ya la tenía: el resultado es el que se pidió.
    if (error?.code !== 'P2002') throw error;
  }
}

export async function removeCrmTag(tenantId: number, labelId: number, authorEmail: string): Promise<void> {
  const label = await requireLabel(labelId, 'TAG');
  const removed = await systemPrisma.tenantCrmTag.deleteMany({ where: { tenantId, labelId } });
  if (removed.count) {
    await systemPrisma.crmActivity.create({ data: { tenantId, kind: 'TAG_REMOVED', body: `Etiqueta quitada: ${label.name}`, authorEmail } });
  }
}

// --- Notas ---

const noteBody = (value: unknown): string => {
  const body = String(value ?? '').trim();
  if (!body) throw new CrmError(400, 'Escribí la nota.');
  if (body.length > 5000) throw new CrmError(400, 'La nota no puede superar los 5000 caracteres.');
  return body;
};

export async function addCrmNote(tenantId: number, body: unknown, authorEmail: string): Promise<void> {
  const data = { tenantId, kind: 'NOTE', body: noteBody(body), authorEmail };
  await requireTenant(tenantId);
  await systemPrisma.crmActivity.create({ data });
}

// Solo se editan y se borran las notas: los cambios que registra el sistema quedan como están.
export async function updateCrmNote(id: number, body: unknown): Promise<void> {
  const updated = await systemPrisma.crmActivity.updateMany({
    where: { id, kind: 'NOTE' }, data: { body: noteBody(body), editedAt: new Date() },
  });
  if (!updated.count) throw new CrmError(404, 'La nota ya no existe.');
}

export async function deleteCrmNote(id: number): Promise<void> {
  await systemPrisma.crmActivity.deleteMany({ where: { id, kind: 'NOTE' } });
}

// --- Etiquetas y responsables ---

export async function listCrmLabels() {
  const labels = await systemPrisma.crmLabel.findMany({
    orderBy: { name: 'asc' }, include: { _count: { select: { tenants: true, owned: true } } },
  });
  return labels.map(({ _count, ...label }) => ({
    id: label.id, kind: label.kind, name: label.name, color: label.color,
    uses: label.kind === 'OWNER' ? _count.owned : _count.tenants,
  }));
}

const labelName = (value: unknown): string => {
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 40) throw new CrmError(400, 'El nombre debe tener entre 1 y 40 caracteres.');
  return name;
};
const labelColor = (value: unknown): string => {
  if (!(CRM_LABEL_COLORS as readonly unknown[]).includes(value)) throw new CrmError(400, 'Elegí un color de la lista.');
  return value as string;
};
const onDuplicate = (error: any): never => {
  if (error?.code === 'P2002') throw new CrmError(409, 'Ya existe una con ese nombre.');
  if (error?.code === 'P2025') throw new CrmError(404, 'Ya no existe.');
  throw error;
};

export async function createCrmLabel(body: Record<string, unknown>) {
  if (body.kind !== 'TAG' && body.kind !== 'OWNER') throw new CrmError(400, 'Tipo de etiqueta inválido.');
  const label = await systemPrisma.crmLabel.create({
    data: { kind: body.kind, name: labelName(body.name), color: labelColor(body.color) },
  }).catch(onDuplicate);
  return { id: label.id, kind: label.kind, name: label.name, color: label.color, uses: 0 };
}

export async function updateCrmLabel(id: number, body: Record<string, unknown>): Promise<void> {
  const data = {
    ...(body.name === undefined ? {} : { name: labelName(body.name) }),
    ...(body.color === undefined ? {} : { color: labelColor(body.color) }),
  };
  await systemPrisma.crmLabel.update({ where: { id }, data }).catch(onDuplicate);
}

/** La saca de todos los gimnasios. El historial conserva el nombre. */
export async function deleteCrmLabel(id: number): Promise<void> {
  await systemPrisma.crmLabel.deleteMany({ where: { id } });
}
