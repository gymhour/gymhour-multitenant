// Eventos para Meta Ads por la API de Conversiones. Meta se simula en la red: nunca sale un evento real.
import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
vi.mock('../src/services/cloudinary.service.js', () => ({
  deleteImage: vi.fn(), getTenantLogoUrl: vi.fn(() => 'https://logo.test/x.png'),
  uploadImageBuffer: vi.fn(async () => ({ public_id: 'tenants/7/branding/logo-7' })),
}));

import { authMethods } from '../src/controllers/auth.Controller.js';
import { tenantMethods } from '../src/controllers/tenant.Controller.js';
import {
  clientIp, normalizeName, normalizePhone, settleMetaEvents, trackAccountCreated, trackMembersLoaded, trackMembershipPayment,
  trackMercadoPagoConnected, trackRegistrationCompleted,
} from '../src/services/metaEvents.service.js';

const TOKEN = 'token-secreto-de-prueba';
const FBP = 'fb.1.1797785256101.1234567890';
const FBC = 'fb.1.1797785256101.IwAR0_aBcDeF-XyZ';
const BROWSER = 'Mozilla/5.0 (iPhone)';
const sha = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

type Sent = { url: string; body: any };
let sent: Sent[];
let reply: (attempt: number) => Promise<Response> | Response;
const accepted = () => new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
const rejected = (status: number, error: object) => new Response(JSON.stringify({ error }), { status });
const events = () => sent.map(item => item.body.data[0]);

const request = (overrides: Record<string, unknown> = {}) => ({
  body: {}, ip: '10.0.0.5',
  headers: { 'x-forwarded-for': '181.44.10.20, 10.0.0.5', 'user-agent': BROWSER },
  ...overrides,
}) as any;
const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: unknown) => { res.body = body; return res; });
  return res;
};
const addStudents = async (count: number, tenantId = 7) => {
  for (let index = 0; index < count; index += 1) {
    await db.user.create({ data: { tenantId, role: 'STUDENT', estado: true, email: `socio${index}@gym.test` } });
  }
};

let logs: string[];
beforeEach(async () => {
  resetFakePrisma();
  sent = [];
  logs = [];
  reply = accepted;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return reply(sent.length);
  }));
  for (const level of ['log', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(JSON.stringify(args)); });
  }
  Object.assign(process.env, { META_PIXEL_ID: '111222333', META_CAPI_ACCESS_TOKEN: TOKEN, FRONTEND_URL: 'https://portal.gymhour.test/' });
  delete process.env.META_TEST_EVENT_CODE;
  await db.tenant.create({ data: { id: 7, name: 'Gym', slug: 'gym', status: 'ACTIVE' } });
  await db.tenantSettings.create({ data: { tenantId: 7, onboardingCompleted: false, logoPublicId: null } });
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'ADMIN', estado: true, email: 'Ana@Gym.Test ',
    nombre: 'Ana María', apellido: "D'Ángelo", tel: '+54 9 341 123-4567' } });
});
afterEach(async () => {
  await settleMetaEvents();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const key of ['META_PIXEL_ID', 'META_CAPI_ACCESS_TOKEN', 'META_TEST_EVENT_CODE', 'FRONTEND_URL']) delete process.env[key];
});

describe('datos del usuario', () => {
  it.each([
    ['+54 9 341 123-4567', '5493411234567'],
    ['+54 341 1234567', '5493411234567'],
    ['0341 15 1234567', '5493411234567'],
    ['341 15 123 4567', '5493411234567'],
    ['3411234567', '5493411234567'],
    ['93411234567', '5493411234567'],
    ['0054 9 11 5123 4567', '5491151234567'],
    ['011 15 5123-4567', '5491151234567'],
    ['2966 15 412345', '5492966412345'],
    ['+598 99 123 456', '59899123456'],
  ])('normaliza el celular %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each(['4123456', '15 4123 4567', '123', '', null, 'sin celular'])('sin un número seguro (%s) no inventa uno', input => {
    expect(normalizePhone(input)).toBeNull();
  });

  it('los nombres van en minúsculas, sin signos ni espacios de más, y conservan los acentos', () => {
    expect(normalizeName("  Ana   María ")).toBe('ana maría');
    expect(normalizeName("D'Ángelo")).toBe('dángelo');
    expect(normalizeName('  ')).toBeNull();
  });

  it('toma la primera IP pública de x-forwarded-for; en local no hay ninguna', () => {
    expect(clientIp(request())).toBe('181.44.10.20');
    expect(clientIp(request({ headers: { 'x-forwarded-for': '::ffff:200.5.6.7' } }))).toBe('200.5.6.7');
    expect(clientIp(request({ headers: { 'x-forwarded-for': '2800:810:1::5' } }))).toBe('2800:810:1::5');
    expect(clientIp(request({ headers: { 'x-forwarded-for': 'cualquier cosa, 192.168.0.4' }, ip: '::1' }))).toBeNull();
  });
});

describe('CuentaCreada', () => {
  it('manda a Meta el mismo event_id que recibe el navegador, con los datos hasheados', async () => {
    const event = await trackAccountCreated(request({ body: { fbp: FBP, fbc: FBC } }), 7);
    await settleMetaEvents();
    expect(event).toEqual({ name: 'CuentaCreada', eventId: expect.stringMatching(/^[\da-f-]{36}$/) });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://graph.facebook.com/v27.0/111222333/events');
    expect(sent[0].body.access_token).toBe(TOKEN);
    expect(sent[0].body).not.toHaveProperty('test_event_code');
    const [data] = events();
    expect(data).toMatchObject({
      event_name: 'CuentaCreada', event_id: event!.eventId, action_source: 'website',
      event_source_url: 'https://portal.gymhour.test/sign-up',
      user_data: {
        em: [sha('ana@gym.test')], ph: [sha('5493411234567')], fn: [sha('ana maría')], ln: [sha('dángelo')],
        country: [sha('ar')], external_id: [sha('7')],
        fbp: FBP, fbc: FBC, client_ip_address: '181.44.10.20', client_user_agent: BROWSER,
      },
    });
    expect(Math.abs(data.event_time - Date.now() / 1000)).toBeLessThan(5);
    expect(db.metaEvent.rows[0]).toMatchObject({ id: event!.eventId, tenantId: 7, status: 'ENVIADO', attempts: 1 });
  });

  it('el log sirve para comparar el event_id y no trae datos personales ni el token', async () => {
    const event = await trackAccountCreated(request({ body: { fbp: FBP, fbc: FBC } }), 7);
    await settleMetaEvents();
    const log = logs.join('\n');
    expect(log).toContain(event!.eventId);
    expect(log).toContain('"events_received":1');
    for (const secret of [TOKEN, 'ana@gym', 'Ana@Gym', '341', '181.44.10.20', sha('ana@gym.test'), FBP, FBC]) {
      expect(log).not.toContain(secret);
    }
  });

  it('con META_TEST_EVENT_CODE todo va a "Probar eventos"', async () => {
    process.env.META_TEST_EVENT_CODE = 'TEST123';
    await trackAccountCreated(request(), 7);
    await settleMetaEvents();
    expect(sent[0].body.test_event_code).toBe('TEST123');
  });

  it('descarta cookies que no tienen el formato de Meta y sigue sin ellas', async () => {
    await trackAccountCreated(request({ body: { fbp: 'cualquiera', fbc: `fb.1.1797785256101.${'x'.repeat(600)}` }, headers: {}, ip: '127.0.0.1' }), 7);
    await settleMetaEvents();
    const { user_data: user } = events()[0];
    expect(user).not.toHaveProperty('fbp');
    expect(user).not.toHaveProperty('fbc');
    expect(user).not.toHaveProperty('client_ip_address');
    expect(user.em).toEqual([sha('ana@gym.test')]);
  });

  it('el alta responde con el evento y lo guarda con su gimnasio', async () => {
    const res = response();
    await authMethods.registerTenant(request({ body: { email: 'nuevo@gym.test', password: 'clave-larga', fbp: FBP, fbc: FBC } }), res);
    await settleMetaEvents();
    expect(res.statusCode).toBe(201);
    expect(res.body.metaEvent).toEqual({ name: 'CuentaCreada', eventId: events()[0].event_id });
    expect(events()[0].user_data.external_id).toEqual([sha(String(res.body.tenant.id))]);
    expect(events()[0].user_data.em).toEqual([sha('nuevo@gym.test')]);
    expect(db.metaAttribution.rows[0]).toMatchObject({ tenantId: res.body.tenant.id, fbp: FBP, fbc: FBC, clientIp: '181.44.10.20', userAgent: BROWSER });
  });
});

describe('CompleteRegistration', () => {
  const finish = async () => {
    const res = response();
    await tenantMethods.completeOnboarding(request({
      tenant: { id: 7 }, user: { id: 1 },
      body: { firstName: 'Ana', lastName: 'Pérez', name: 'Distrito Fitness', primaryColor: '#DA4632', contactPhone: '341 15 1234567',
        paymentAccountHolder: 'Ana Pérez', paymentAlias: 'distrito.fit', fbp: FBP },
      file: { buffer: Buffer.from('x'), mimetype: 'image/png' },
    }), res);
    await settleMetaEvents();
    return res;
  };

  it('sale una sola vez por cuenta, con el celular y el nombre del onboarding', async () => {
    const first = await finish();
    expect(first.statusCode).toBe(200);
    expect(first.body.metaEvent).toEqual({ name: 'CompleteRegistration', eventId: events()[0].event_id });
    expect(events()[0]).toMatchObject({
      event_name: 'CompleteRegistration', event_source_url: 'https://portal.gymhour.test/onboarding',
      user_data: { ph: [sha('5493411234567')], fn: [sha('ana')], ln: [sha('pérez')] },
    });
    // Volver a guardar el onboarding no es un registro nuevo.
    const again = await finish();
    expect(again.statusCode).toBe(200);
    expect(again.body.metaEvent).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it('con dos pedidos al mismo tiempo también sale uno solo', async () => {
    const results = await Promise.all([trackRegistrationCompleted(request(), 7), trackRegistrationCompleted(request(), 7)]);
    await settleMetaEvents();
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('si en este paso ya no están las cookies del anuncio, usa las del registro', async () => {
    await trackAccountCreated(request({ body: { fbp: FBP, fbc: FBC } }), 7);
    await trackRegistrationCompleted(request({ headers: { 'user-agent': 'Otro navegador', 'x-forwarded-for': '190.1.2.3' } }), 7);
    await settleMetaEvents();
    expect(events()[1].user_data).toMatchObject({ fbp: FBP, fbc: FBC, client_user_agent: 'Otro navegador', client_ip_address: '190.1.2.3' });
  });
});

describe('ImportoSocios y ConectoMercadoPago', () => {
  it('ImportoSocios sale al pasar los 10 alumnos; entrenadores y admins no cuentan', async () => {
    await trackAccountCreated(request({ body: { fbp: FBP } }), 7);
    await addStudents(10);
    for (const role of ['TRAINER', 'TRAINER', 'ADMIN']) await db.user.create({ data: { tenantId: 7, role, estado: true } });
    trackMembersLoaded(request(), 7, 10);
    await settleMetaEvents();
    expect(events().map(event => event.event_name)).toEqual(['CuentaCreada']);

    await addStudents(1);
    trackMembersLoaded(request(), 7, 1);
    await settleMetaEvents();
    expect(events()[1]).toMatchObject({ event_name: 'ImportoSocios', action_source: 'website',
      event_source_url: 'https://portal.gymhour.test/admin/usuarios', user_data: { fbp: FBP } });

    await addStudents(5);
    trackMembersLoaded(request(), 7, 5);
    await settleMetaEvents();
    expect(sent).toHaveLength(2);
  });

  it('un gimnasio anterior a la medición que ya tenía más de 10 no cuenta; uno que los pasa ahora, sí', async () => {
    await addStudents(31);
    trackMembersLoaded(request(), 7, 1);
    await settleMetaEvents();
    expect(sent).toHaveLength(0);

    await db.tenant.create({ data: { id: 8, name: 'Otro', slug: 'otro', status: 'ACTIVE' } });
    await addStudents(25, 8);
    trackMembersLoaded(request(), 8, 20);
    await settleMetaEvents();
    expect(events().map(event => event.event_name)).toEqual(['ImportoSocios']);
  });

  it('ConectoMercadoPago sale una vez por gimnasio', async () => {
    trackMercadoPagoConnected(request(), 7);
    trackMercadoPagoConnected(request(), 7);
    await settleMetaEvents();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ event_name: 'ConectoMercadoPago', event_source_url: 'https://portal.gymhour.test/admin/configuracion' });
  });
});

describe('Subscribe', () => {
  const pay = async (paymentId: string, renewal: boolean, tenantId = 7) => {
    trackMembershipPayment({ tenantId, paymentId, amountArs: 49999, renewal });
    await settleMetaEvents();
  };

  it('el primer pago es del sitio y las renovaciones son automáticas; cada pago cuenta una vez', async () => {
    await trackAccountCreated(request({ body: { fbp: FBP, fbc: FBC } }), 7);
    await settleMetaEvents();
    sent = [];
    await pay('pay_1', false);
    await pay('pay_1', false);
    await pay('pay_2', true);
    expect(events()).toHaveLength(2);
    const [first, renewal] = events();
    expect(first).toMatchObject({ event_name: 'Subscribe', action_source: 'website', custom_data: { value: 49999, currency: 'ARS' },
      event_source_url: 'https://portal.gymhour.test/admin/suscripcion',
      user_data: { fbp: FBP, fbc: FBC, client_user_agent: BROWSER, client_ip_address: '181.44.10.20' } });
    expect(renewal).toMatchObject({ event_name: 'Subscribe', action_source: 'system_generated', custom_data: { value: 49999, currency: 'ARS' },
      user_data: { fbp: FBP, fbc: FBC, em: [sha('ana@gym.test')] } });
    // En una renovación no hay nadie navegando.
    expect(renewal).not.toHaveProperty('event_source_url');
    expect(renewal.user_data).not.toHaveProperty('client_ip_address');
    expect(renewal.user_data).not.toHaveProperty('client_user_agent');
  });

  it('un gimnasio anterior a la medición no tiene navegador guardado: no se manda como evento del sitio', async () => {
    await pay('pay_9', false);
    expect(events()[0]).toMatchObject({ event_name: 'Subscribe', action_source: 'system_generated' });
  });
});

describe('si Meta falla', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const settle = async () => {
    const done = settleMetaEvents();
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
  };

  it('reintenta una vez con el mismo event_id y después sigue de largo', async () => {
    reply = () => { throw Object.assign(new Error('tardó'), { name: 'TimeoutError' }); };
    const event = await trackAccountCreated(request(), 7);
    expect(event).not.toBeNull();
    await settle();
    expect(events().map(item => item.event_id)).toEqual([event!.eventId, event!.eventId]);
    expect(db.metaEvent.rows[0]).toMatchObject({ status: 'FALLIDO', attempts: 2 });
    expect(logs.join()).toContain('TimeoutError');
  });

  it('si el segundo intento anda, queda enviado', async () => {
    reply = attempt => attempt === 1 ? rejected(500, { code: 2, message: 'Service temporarily unavailable' }) : accepted();
    await trackAccountCreated(request(), 7);
    await settle();
    expect(db.metaEvent.rows[0]).toMatchObject({ status: 'ENVIADO', attempts: 2 });
  });

  it('un rechazo definitivo no se reintenta, y el token no queda en el log aunque Meta lo repita', async () => {
    reply = () => rejected(400, { code: 190, message: `Malformed access token ${TOKEN}` });
    await trackAccountCreated(request(), 7);
    await settle();
    expect(sent).toHaveLength(1);
    expect(logs.join()).toContain('código 190');
    expect(logs.join()).not.toContain(TOKEN);
  });
});

describe('nunca rompe el registro', () => {
  const register = async () => {
    const res = response();
    await authMethods.registerTenant(request({ body: { email: 'nuevo@gym.test', password: 'clave-larga' } }), res);
    await settleMetaEvents();
    return res;
  };

  it('sin META_PIXEL_ID no guarda ni manda nada', async () => {
    delete process.env.META_PIXEL_ID;
    const res = await register();
    expect(res.statusCode).toBe(201);
    expect(res.body.metaEvent).toBeNull();
    expect(db.metaEvent.rows).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('sin el token, el navegador igual recibe el event_id y el servidor no manda nada', async () => {
    delete process.env.META_CAPI_ACCESS_TOKEN;
    const res = await register();
    expect(res.body.metaEvent).toMatchObject({ name: 'CuentaCreada' });
    expect(sent).toHaveLength(0);
    expect(db.metaEvent.rows[0].status).toBe('OMITIDO');
  });

  it('si falta aplicar la migración, la cuenta se crea igual y solo no hay evento', async () => {
    vi.spyOn(db.metaAttribution, 'findUnique').mockRejectedValue(Object.assign(new Error('tabla de nuevo@gym.test'), { code: 'P2021' }));
    const res = await register();
    expect(res.statusCode).toBe(201);
    expect(res.body.metaEvent).toBeNull();
    expect(logs.join()).toContain('P2021');
    expect(logs.join()).not.toContain('nuevo@gym.test');
  });
});
