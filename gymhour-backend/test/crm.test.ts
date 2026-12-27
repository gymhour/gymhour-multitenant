import { describe, expect, it, vi } from 'vitest';

// Son funciones puras. Sin este mock se cargaría el cliente real de Prisma, que lee el .env y se lo deja puesto a
// las pruebas que corren después en el mismo proceso.
vi.mock('../src/models/Prisma.js', () => ({ systemPrisma: {}, default: {} }));

import {
  buildCrmRow, CRM_VIEWS, filterCrmRows, parseCrmQuery, sortCrmRows, type CrmRow,
} from '../src/services/crm.service.js';
import { trialEmailTimeline } from '../src/services/trialEmails.service.js';

const DAY = 86_400_000;
const NOW = new Date('2026-12-27T15:00:00.000Z');
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY);
const admin = (overrides = {}) => ({
  ID_Usuario: 1, nombre: null, apellido: null, email: 'admin@gym.test', tel: null, estado: true,
  emailVerifiedAt: NOW, trialEmailsOptOutAt: null, ...overrides,
});
const tenant = (overrides: Record<string, unknown> = {}): any => ({
  id: 1, name: 'Mi gimnasio', slug: 'nuevo-gimnasio-1', status: 'ACTIVE', createdAt: inDays(-10), lastActivityAt: null,
  trialEndsAt: inDays(4), paidUntil: null, billingExempt: false, billingGraceUntil: null,
  settings: { contactEmail: null, contactPhone: null, location: null, onboardingCompleted: false },
  users: [admin()], trialEmails: [], metaAttribution: null, crm: null, crmTags: [], ...overrides,
});
const row = (overrides = {}, extra = {}): CrmRow => buildCrmRow(tenant(overrides), { students: 0, lastNote: null, ...extra }, NOW);
const crm = (overrides = {}) => ({ gymName: null, contactName: null, contactPhone: null, contactEmail: null, location: null,
  summary: null, followUpOn: null, followUpNote: null, owner: null, ...overrides });
const label = (id: number, name: string) => ({ label: { id, name, color: 'gray' } });
const ids = (rows: CrmRow[]) => rows.map(item => item.id);
const search = (rows: CrmRow[], raw: Record<string, string>) => ids(filterCrmRows(rows, parseCrmQuery(raw), NOW));

describe('ficha del CRM', () => {
  it('sin configurar no tiene nombre propio; con el nombre que carga el equipo, sí', () => {
    expect(row()).toMatchObject({ name: 'Mi gimnasio', named: false });
    expect(row({ crm: crm({ gymName: 'Box Sur' }) })).toMatchObject({ name: 'Box Sur', named: true });
  });

  it('los datos del equipo tienen prioridad y, si faltan, se usan los del gimnasio', () => {
    const settings = { contactEmail: 'hola@gym.test', contactPhone: '341 111', location: 'Rosario', onboardingCompleted: true };
    expect(row({ settings, users: [admin({ nombre: 'Ana', apellido: 'Paz' })], crm: crm({ contactPhone: '351 222' }) }))
      .toMatchObject({ contact: { name: 'Ana Paz', phone: '351 222', email: 'admin@gym.test' }, location: 'Rosario' });
  });

  it.each([
    ['en prueba', {}, 'TRIAL', 4],
    ['pago', { paidUntil: inDays(20) }, 'PAID', 20],
    ['prueba vencida', { trialEndsAt: inDays(-3) }, 'TRIAL_ENDED', -3],
    ['pago vencido', { trialEndsAt: inDays(-60), paidUntil: inDays(-2) }, 'LAPSED', -2],
    ['exento', { billingExempt: true }, 'EXEMPT', null],
  ])('calcula la etapa: %s', (_name, overrides, stage, daysLeft) => {
    expect(row(overrides).subscription).toMatchObject({ stage, daysLeft });
  });

  it('cuenta los días en hora de Argentina: a la noche todavía es hoy', () => {
    const night = new Date('2026-12-28T01:30:00.000Z'); // 27/12, 22:30 en Argentina
    const build = (followUpOn: string) => buildCrmRow(tenant({ crm: crm({ followUpOn: new Date(`${followUpOn}T00:00:00.000Z`) }) }), { students: 0, lastNote: null }, night);
    expect(build('2026-12-27').followUp).toMatchObject({ on: '2026-12-27', daysUntil: 0 });
    expect(build('2026-12-28').followUp?.daysUntil).toBe(1);
  });
});

describe('filtros del CRM', () => {
  const rows = [
    row({ id: 1, crmTags: [label(1, 'Contactado')], crm: crm({ owner: { id: 9, name: 'Pedro', color: 'gray' }, followUpOn: new Date('2026-12-26') }) }),
    row({ id: 2, crmTags: [label(1, 'Contactado'), label(2, 'Reunión')], trialEmails: [{ step: 'WELCOME', sentAt: NOW }], trialEndsAt: inDays(2) }),
    row({ id: 3, settings: { contactEmail: null, contactPhone: '+54 9 341 510-1234', location: 'Córdoba', onboardingCompleted: true }, paidUntil: inDays(9) }, { students: 40 }),
  ];

  it('dentro de un filtro alcanza un valor; entre filtros se cumplen todos', () => {
    expect(search(rows, { tag: '1,2' })).toEqual([1, 2]);
    expect(search(rows, { tag: '1', owner: 'none' })).toEqual([2]);
  });
  it('filtra por lo que falta', () => {
    expect(search(rows, { tag: 'none' })).toEqual([3]);
    expect(search(rows, { notTag: '2' })).toEqual([1, 3]);
    expect(search(rows, { notMail: 'WELCOME', stage: 'TRIAL' })).toEqual([1]);
  });
  it('combina el resto de los filtros', () => {
    expect(search(rows, { trialDays: '3' })).toEqual([2]);
    expect(search(rows, { followUp: 'overdue' })).toEqual([1]);
    expect(search(rows, { students: '31-100', phone: 'yes', location: 'cordoba' })).toEqual([3]);
    expect(search(rows, { createdFrom: '2026-12-18' })).toEqual([]);
    expect(search(rows, { createdFrom: '2026-12-17', createdTo: '2026-12-17' })).toEqual([1, 2, 3]);
  });
  it('busca sin tildes, por teléfono con cualquier formato y por datos que el CRM reemplazó', () => {
    expect(search(rows, { search: 'reunion' })).toEqual([2]);
    expect(search(rows, { search: '341 5101234' })).toEqual([3]);
    const replaced = row({ id: 4, name: 'Nombre Original', users: [admin(), admin({ email: 'socio2@gym.test' })], crm: crm({ gymName: 'Otro', contactEmail: 'x@y.z' }) });
    expect(search([replaced], { search: 'original' })).toEqual([4]);
    expect(search([replaced], { search: 'socio2@gym.test' })).toEqual([4]);
  });
  it('las vistas cuentan lo que dicen', () => {
    expect(ids(rows.filter(CRM_VIEWS.seguimiento))).toEqual([1]);
    expect(ids(rows.filter(CRM_VIEWS['por-vencer']))).toEqual([2]);
    expect(ids(rows.filter(CRM_VIEWS.pagos))).toEqual([3]);
  });
  it('ignora parámetros desconocidos o inválidos', () => {
    expect(parseCrmQuery({ sort: 'constructor', view: 'toString', direction: 'x', page: '-4', pageSize: '9999', createdFrom: '2026-02-31', tag: ['1'] }))
      .toMatchObject({ sort: 'createdAt', direction: 'desc', view: 'todos', page: 1, pageSize: 100, createdFrom: null, filters: {} });
  });
});

describe('orden del CRM', () => {
  it('deja los vacíos al final en los dos sentidos', () => {
    const rows = [row({ id: 1 }), row({ id: 2, lastActivityAt: inDays(-1) }), row({ id: 3, lastActivityAt: inDays(-5) })];
    expect(ids(sortCrmRows(rows, 'activity', 'desc'))).toEqual([2, 3, 1]);
    expect(ids(sortCrmRows(rows, 'activity', 'asc'))).toEqual([3, 2, 1]);
  });
  it('por suscripción, primero la prueba que vence antes', () => {
    const rows = [row({ id: 1, trialEndsAt: inDays(-20) }), row({ id: 2, trialEndsAt: inDays(9) }), row({ id: 3, trialEndsAt: inDays(1) }), row({ id: 4, trialEndsAt: inDays(-2) })];
    expect(ids(sortCrmRows(rows, 'subscription', 'asc'))).toEqual([3, 2, 4, 1]);
  });
});

describe('estado de los mails de la prueba', () => {
  const started = tenant({ createdAt: new Date('2026-12-20T15:00:00.000Z'), trialEndsAt: new Date('2027-01-03T15:00:00.000Z') });
  const sent = [{ step: 'WELCOME', sentAt: new Date('2026-12-20T15:05:00.000Z') }, { step: 'CHECK_IN', sentAt: new Date('2026-12-26T10:00:00.000Z') }];

  it('separa lo enviado, lo salteado y lo que falta con su fecha', () => {
    const { items, stopReason } = trialEmailTimeline(started, sent, false, NOW);
    expect(stopReason).toBeNull();
    expect(items.map(item => `${item.step}:${item.state}:${item.at?.toISOString().slice(0, 10) ?? ''}`)).toEqual([
      'WELCOME:SENT:2026-12-20', 'MEMBERS:NOT_SENT:', 'CHECK_IN:SENT:2026-12-26', 'PAYMENTS:SCHEDULED:2026-12-29',
      'LAST_DAYS:SCHEDULED:2027-01-01', 'EXPIRED:SCHEDULED:2027-01-04', 'FEEDBACK:SCHEDULED:2027-01-06',
    ]);
  });
  it.each([
    ['PAID', { paidUntil: inDays(30) }, false], ['SUSPENDED', { status: 'SUSPENDED' }, false],
    ['EXEMPT', { billingExempt: true }, false], ['UNSUBSCRIBED', {}, true],
  ])('no programa nada si se cortó: %s', (reason, overrides, unsubscribed) => {
    const result = trialEmailTimeline({ ...started, ...overrides }, sent, unsubscribed, NOW);
    expect(result.stopReason).toBe(reason);
    expect(result.items.some(item => item.state === 'SCHEDULED')).toBe(false);
  });
});
