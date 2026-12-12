import crypto from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as mp from '../src/services/mercadoPago.service.js';

// La única forma de hablar con Mercado Pago es este módulo, y solo con estas rutas.
const ALLOWED = [
  /^POST https:\/\/api\.mercadopago\.com\/oauth\/token$/,
  /^GET https:\/\/api\.mercadopago\.com\/users\/me$/,
  /^POST https:\/\/api\.mercadopago\.com\/checkout\/preferences$/,
  /^GET https:\/\/api\.mercadopago\.com\/v1\/payments\/\d+$/,
  /^GET https:\/\/api\.mercadopago\.com\/v1\/payments\/search\?external_reference=[\w-]+&sort=date_created&criteria=desc$/,
  /^POST https:\/\/api\.mercadopago\.com\/preapproval$/,
  /^GET https:\/\/api\.mercadopago\.com\/preapproval\/[\w-]+$/,
  /^PUT https:\/\/api\.mercadopago\.com\/preapproval\/[\w-]+$/,
  /^GET https:\/\/api\.mercadopago\.com\/authorized_payments\/\d+$/,
  /^GET https:\/\/api\.mercadopago\.com\/authorized_payments\/search\?preapproval_id=[\w-]+&limit=15&offset=\d+$/,
];

const fetchMock = vi.fn();
const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  process.env.MP_CLIENT_ID = 'client-id';
  process.env.MP_CLIENT_SECRET = 'client-secret';
  process.env.API_PUBLIC_URL = 'https://api.gymhour.test';
  process.env.MP_TEST_MODE = 'false';
  delete process.env.MP_API_BASE_URL;
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('lista cerrada de operaciones', () => {
  it('solo expone las rutas permitidas', () => {
    expect(Object.keys(mp.MERCADOPAGO_ROUTES).sort()).toEqual([
      'createPreapproval', 'createPreference', 'currentUser', 'getAuthorizedPayment', 'getPayment',
      'getPreapproval', 'oauthToken', 'searchAuthorizedPayments', 'searchPayments', 'updatePreapproval',
    ]);
  });

  it('cada función llama solo a rutas de la lista, con el token del gimnasio', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/oauth/token')) return reply({ access_token: 'APP_USR-x', refresh_token: 'TG-y', user_id: 99, expires_in: 100, live_mode: true });
      if (url.includes('/users/me')) return reply({ id: 99, nickname: 'GYM' });
      if (url.includes('/checkout/preferences')) return reply({ id: 'pref_1', init_point: 'https://www.mercadopago.com.ar/checkout' });
      if (url.includes('/payments/search')) return reply({ results: [{ id: 1, status: 'approved' }] });
      if (url.includes('/v1/payments/')) return reply({ id: 1, status: 'approved' });
      if (url.includes('/authorized_payments/search')) return reply({ results: [{ id: 5, preapproval_id: 'pre_123456' }], paging: { total: 1 } });
      if (url.includes('/authorized_payments/')) return reply({ id: 5, preapproval_id: 'pre_123456', payment: { id: 1, status: 'approved' } });
      return reply({ id: 'pre_123456', status: 'authorized', init_point: 'https://www.mercadopago.com.ar/subscriptions' });
    });
    await mp.exchangeAuthorizationCode('TG-code', 'verifier');
    await mp.refreshAccessToken('TG-refresh');
    await mp.getCurrentUser('TOKEN');
    await mp.createPreference('TOKEN', { items: [] });
    await mp.getPayment('TOKEN', '123');
    await mp.searchPaymentsByReference('TOKEN', '7b7c2e3a-1111-2222-3333-444455556666');
    await mp.createPreapproval('TOKEN', { reason: 'x' });
    await mp.getPreapproval('TOKEN', 'pre_123456');
    await mp.cancelPreapproval('TOKEN', 'pre_123456');
    await mp.updatePreapprovalAmount('TOKEN', 'pre_123456', 30000);
    await mp.getAuthorizedPayment('TOKEN', '5');
    await mp.searchAuthorizedPayments('TOKEN', 'pre_123456');
    for (const [url, init] of fetchMock.mock.calls) {
      expect(ALLOWED.some(pattern => pattern.test(`${init.method} ${url}`))).toBe(true);
      if (!String(url).includes('/oauth/token')) expect(init.headers.authorization).toBe('Bearer TOKEN');
    }
    // PUT /preapproval solo cancela o cambia el monto.
    const puts = fetchMock.mock.calls.filter(([, init]) => init.method === 'PUT').map(([, init]) => JSON.parse(init.body));
    expect(puts).toEqual([{ status: 'cancelled' }, { auto_recurring: { transaction_amount: 30000, currency_id: 'ARS' } }]);
  });

  it('busca los cobros de una suscripción: primera página y, si hay más, la última; solo los de esa suscripción', async () => {
    const item = (id: number, preapproval = 'pre_123456') => ({
      id, preapproval_id: preapproval, status: 'processed', transaction_amount: '25000.00', debit_date: '2026-12-08T10:00:00.000-03:00',
      external_reference: 'deb-ref', payment: { id: 900 + id, status: 'approved', status_detail: 'accredited' },
    });
    fetchMock.mockImplementation(async (url: string) => (url.endsWith('offset=0')
      ? reply({ paging: { offset: 0, limit: 15, total: 20 }, results: [item(1), item(2), item(3, 'pre_otra')] })
      : reply({ paging: { offset: 5, limit: 15, total: 20 }, results: [item(2), item(19), item(20)] })));
    const charges = await mp.searchAuthorizedPayments('TOKEN', 'pre_123456');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://api.mercadopago.com/authorized_payments/search?preapproval_id=pre_123456&limit=15&offset=0',
      'https://api.mercadopago.com/authorized_payments/search?preapproval_id=pre_123456&limit=15&offset=5',
    ]);
    expect(charges.map(charge => charge.id)).toEqual(['1', '2', '19', '20']);
    expect(charges[0]).toMatchObject({ preapprovalId: 'pre_123456', paymentId: '901', paymentStatus: 'approved', amount: 25000 });
    await expect(mp.searchAuthorizedPayments('TOKEN', 'pre&x=1')).rejects.toMatchObject({ code: 'MP_INVALID_ID' });
  });

  it('rechaza identificadores que no son de Mercado Pago, sin llamar a la API', async () => {
    await expect(mp.getPayment('TOKEN', '../users/me')).rejects.toMatchObject({ code: 'MP_INVALID_ID' });
    await expect(mp.getPreapproval('TOKEN', 'a/b')).rejects.toMatchObject({ code: 'MP_INVALID_ID' });
    await expect(mp.searchPaymentsByReference('TOKEN', 'x&y=1')).rejects.toMatchObject({ code: 'MP_INVALID_ID' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ningún otro archivo del backend llama a la API de Mercado Pago', async () => {
    const root = new URL('../src/', import.meta.url);
    const files = async (dir: string): Promise<string[]> => (await Promise.all((await readdir(dir, { withFileTypes: true }))
      .map(entry => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]))).flat();
    const offenders: string[] = [];
    let scanned = 0;
    for (const file of await files(decodeURIComponent(root.pathname).replace(/^\/([A-Za-z]:)/, '$1'))) {
      if (!file.endsWith('.ts') || file.endsWith('mercadoPago.service.ts')) continue;
      scanned += 1;
      if (/api\.mercadopago\.com|auth\.mercadopago\.com/.test(await readFile(file, 'utf8'))) offenders.push(file);
    }
    expect(scanned).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });
});

describe('errores', () => {
  it('un 401 se informa como MP_UNAUTHORIZED, sin incluir el token', async () => {
    fetchMock.mockResolvedValue(reply({ message: 'invalid access token' }, 401));
    const error = await mp.getPayment('SECRET_TOKEN', '1').catch(e => e);
    expect(error).toMatchObject({ code: 'MP_UNAUTHORIZED' });
    expect(String(error.message)).not.toContain('SECRET_TOKEN');
  });

  it('un 403 se informa como MP_FORBIDDEN, distinto de un token inválido', async () => {
    fetchMock.mockResolvedValue(reply({ message: 'forbidden' }, 403));
    await expect(mp.getPayment('TOKEN', '1')).rejects.toMatchObject({ code: 'MP_FORBIDDEN', status: 403 });
  });

  it('una renovación rechazada se informa como MP_INVALID_GRANT', async () => {
    fetchMock.mockResolvedValue(reply({ error: 'invalid_grant' }, 400));
    await expect(mp.refreshAccessToken('TG-old')).rejects.toMatchObject({ code: 'MP_INVALID_GRANT' });
  });

  it('si Mercado Pago no responde, es MP_UNAVAILABLE', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(mp.getPayment('TOKEN', '1')).rejects.toMatchObject({ code: 'MP_UNAVAILABLE' });
  });
});

describe('credenciales de la app mal cargadas', () => {
  // Respuesta real de Mercado Pago con un Client ID o Client Secret inválido (probada el 12 de diciembre de 2026).
  const invalidClient = { message: 'invalid client_id or client_secret', error: 'invalid_client', status: 400, cause: [] };

  it('invalid_client es MP_INVALID_CLIENT y no MP_BAD_REQUEST, aunque llegue con 400 o con 401', async () => {
    fetchMock.mockResolvedValueOnce(reply(invalidClient, 400));
    await expect(mp.refreshAccessToken('TG-refresh')).rejects.toMatchObject({ code: 'MP_INVALID_CLIENT' });
    fetchMock.mockResolvedValueOnce(reply(invalidClient, 401));
    await expect(mp.exchangeAuthorizationCode('TG-code', 'verifier')).rejects.toMatchObject({ code: 'MP_INVALID_CLIENT' });
  });

  it('la verificación de credenciales usa la ruta de renovación con un token inventado y distingue los casos', async () => {
    fetchMock.mockResolvedValueOnce(reply(invalidClient, 400));
    expect(await mp.checkAppCredentials()).toBe('invalid');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.mercadopago.com/oauth/token');
    expect(JSON.parse(init.body)).toMatchObject({
      client_id: 'client-id', client_secret: 'client-secret', grant_type: 'refresh_token', refresh_token: 'TG-gymhour-verificacion-de-credenciales',
    });

    fetchMock.mockResolvedValueOnce(reply({ error: 'invalid_grant', message: 'invalid refresh_token' }, 400));
    expect(await mp.checkAppCredentials()).toBe('valid');
    fetchMock.mockResolvedValueOnce(reply({ message: 'internal error' }, 500));
    expect(await mp.checkAppCredentials()).toBe('unknown');
    fetchMock.mockRejectedValueOnce(new Error('timeout'));
    expect(await mp.checkAppCredentials()).toBe('unknown');
  });
});

describe('429: demasiados pedidos', () => {
  const tooMany = (retryAfter?: string) => ({
    ok: false, status: 429, headers: new Headers(retryAfter ? { 'retry-after': retryAfter } : {}),
    text: async () => JSON.stringify({ message: 'too many requests' }),
  });
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('la espera sale de Retry-After (segundos o fecha) o, si no viene, es de 1 s y 2 s', () => {
    const now = Date.UTC(2026, 11, 12, 12, 0, 0);
    expect(mp.rateLimitDelayMs('3', 0)).toBe(3000);
    expect(mp.rateLimitDelayMs('0.5', 0)).toBe(500);
    expect(mp.rateLimitDelayMs(new Date(now + 2000).toUTCString(), 0, now)).toBe(2000);
    expect(mp.rateLimitDelayMs(null, 0)).toBe(1000);
    expect(mp.rateLimitDelayMs('cualquier cosa', 1)).toBe(2000);
    // Si pide esperar demasiado, no se espera dentro del pedido.
    expect(mp.rateLimitDelayMs('60', 0)).toBeNull();
  });

  it('reintenta después de la espera y devuelve la respuesta', async () => {
    fetchMock.mockResolvedValueOnce(tooMany('2')).mockResolvedValueOnce(reply({ id: 1001, status: 'approved' }));
    const result = mp.getPayment('TOKEN', '1001');
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ id: '1001', status: 'approved' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('una renovación de token con 429 se reintenta con el mismo pedido', async () => {
    fetchMock.mockResolvedValueOnce(tooMany()).mockResolvedValueOnce(reply({
      access_token: 'APP_USR-nuevo', refresh_token: 'TG-nuevo', user_id: 99, expires_in: 100, live_mode: true,
    }));
    const result = mp.refreshAccessToken('TG-viejo');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ accessToken: 'APP_USR-nuevo' });
    expect(fetchMock.mock.calls[1][1].body).toBe(fetchMock.mock.calls[0][1].body);
  });

  it('si sigue respondiendo 429 después de 2 reintentos, es MP_RATE_LIMITED y no MP_BAD_REQUEST', async () => {
    fetchMock.mockResolvedValue(tooMany());
    const result = mp.refreshAccessToken('TG-viejo').catch(error => error);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toMatchObject({ code: 'MP_RATE_LIMITED', status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('si Retry-After pide esperar demasiado, no espera ni reintenta', async () => {
    fetchMock.mockResolvedValue(tooMany('120'));
    await expect(mp.getPayment('TOKEN', '1')).rejects.toMatchObject({ code: 'MP_RATE_LIMITED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('OAuth', () => {
  it('la URL de autorización lleva state, PKCE S256 y la URL de vuelta fija', () => {
    const url = new URL(mp.buildAuthorizationUrl('state-123', 'challenge-abc'));
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('code_challenge')).toBe('challenge-abc');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe('https://api.gymhour.test/pagos/mercadopago/oauth/callback');
  });

  it('el canje del code envía el verificador PKCE y pide token de prueba solo en modo prueba', async () => {
    fetchMock.mockResolvedValue(reply({ access_token: 'TEST-x', user_id: 1, live_mode: false }));
    process.env.MP_TEST_MODE = 'true';
    await mp.exchangeAuthorizationCode('TG-code', 'verifier-xyz');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ grant_type: 'authorization_code', code: 'TG-code', code_verifier: 'verifier-xyz', test_token: true });
  });
});

describe('pagos', () => {
  it('normaliza el pago con el número de operación, el medio y el neto', () => {
    expect(mp.normalizePayment({
      id: 123456789, status: 'approved', status_detail: 'accredited', transaction_amount: 26500, currency_id: 'ARS',
      external_reference: 'ref-1', collector_id: 99, order: { id: 555 }, payment_method_id: 'visa',
      payment_type_id: 'debit_card', transaction_details: { net_received_amount: 25000.5 }, payer: { email: 'socio@x.com' },
      date_approved: '2026-11-19T10:00:00.000-03:00',
    })).toMatchObject({
      id: '123456789', status: 'approved', amount: 26500, collectorId: '99', merchantOrderId: '555',
      paymentMethod: 'Visa débito', netAmount: 25000.5, externalReference: 'ref-1',
    });
    expect(mp.paymentMethodLabel('account_money', 'account_money')).toBe('Dinero en cuenta');
  });
});

describe('firma de los avisos', () => {
  const secret = 'webhook-secret';
  const sign = (manifest: string) => crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const now = Date.UTC(2026, 10, 19, 13, 0, 0);
  const ts = String(Math.floor(now / 1000));

  it('acepta una firma válida y rechaza una alterada', () => {
    const v1 = sign(`id:123;request-id:req-1;ts:${ts};`);
    expect(mp.verifyWebhookSignature({ signature: `ts=${ts},v1=${v1}`, requestId: 'req-1', dataId: '123', secret, now })).toBe('valid');
    expect(mp.verifyWebhookSignature({ signature: `ts=${ts},v1=${v1}`, requestId: 'req-1', dataId: '124', secret, now })).toBe('invalid');
  });

  it('pasa a minúsculas los IDs alfanuméricos, como indica Mercado Pago', () => {
    const v1 = sign(`id:abc123;request-id:req-1;ts:${ts};`);
    expect(mp.verifyWebhookSignature({ signature: `ts=${ts},v1=${v1}`, requestId: 'req-1', dataId: 'ABC123', secret, now })).toBe('valid');
  });

  it('rechaza firmas muy viejas y distingue los avisos sin firma', () => {
    const old = String(Math.floor(now / 1000) - 3 * 24 * 3600);
    const v1 = sign(`id:123;request-id:req-1;ts:${old};`);
    expect(mp.verifyWebhookSignature({ signature: `ts=${old},v1=${v1}`, requestId: 'req-1', dataId: '123', secret, now })).toBe('invalid');
    expect(mp.verifyWebhookSignature({ signature: undefined, requestId: 'req-1', dataId: '123', secret, now })).toBe('missing');
  });
});

describe('validación de la configuración al arrancar', () => {
  const NAMES = [
    'NODE_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'MP_CLIENT_ID', 'MP_CLIENT_SECRET', 'MP_TOKEN_ENCRYPTION_KEY', 'MP_WEBHOOK_SECRET',
    'API_PUBLIC_URL', 'FRONTEND_URL', 'MP_TEST_MODE',
  ];
  const saved: Record<string, string | undefined> = {};
  const KEY = 'a'.repeat(64);
  const production = () => {
    process.env.NODE_ENV = 'production';
    process.env.MP_CLIENT_ID = 'client-id';
    process.env.MP_CLIENT_SECRET = 'client-secret';
    process.env.MP_TOKEN_ENCRYPTION_KEY = KEY;
    process.env.MP_WEBHOOK_SECRET = 'webhook-secret';
    process.env.API_PUBLIC_URL = 'https://api.gymhour.com';
    process.env.FRONTEND_URL = 'https://app.gymhour.com';
    process.env.MP_TEST_MODE = 'false';
  };
  beforeEach(() => {
    for (const name of NAMES) { saved[name] = process.env[name]; delete process.env[name]; }
  });
  afterEach(() => {
    for (const name of NAMES) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  });

  it('sin variables de Mercado Pago no hay problemas: la función queda apagada', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://app.gymhour.com';
    expect(mp.mercadoPagoConfigProblems()).toEqual([]);
  });

  it('una configuración de producción completa es válida', () => {
    production();
    expect(mp.mercadoPagoConfigProblems()).toEqual([]);
  });

  it('con alguna variable cargada, exige las demás', () => {
    process.env.MP_CLIENT_ID = 'client-id';
    expect(mp.mercadoPagoConfigProblems()).toEqual([
      'Falta MP_CLIENT_SECRET.', 'Falta MP_TOKEN_ENCRYPTION_KEY.', 'Falta API_PUBLIC_URL.', 'Falta FRONTEND_URL.',
    ]);
  });

  it('detecta una clave de cifrado que no tiene 32 bytes', () => {
    production();
    process.env.MP_TOKEN_ENCRYPTION_KEY = 'corta';
    expect(mp.mercadoPagoConfigProblems()).toEqual(['MP_TOKEN_ENCRYPTION_KEY debe contener exactamente 32 bytes.']);
  });

  it('en producción exige URLs https públicas, la clave de webhooks y que no esté el modo de prueba viejo', () => {
    production();
    process.env.API_PUBLIC_URL = 'http://api.gymhour.com';
    process.env.FRONTEND_URL = 'https://localhost:3001';
    delete process.env.MP_WEBHOOK_SECRET;
    process.env.MP_TEST_MODE = 'true';
    const problems = mp.mercadoPagoConfigProblems();
    expect(problems).toHaveLength(4);
    expect(problems.join('\n')).toMatch(/API_PUBLIC_URL tiene que ser https/);
    expect(problems.join('\n')).toMatch(/FRONTEND_URL no puede ser local/);
    expect(problems.join('\n')).toMatch(/Falta MP_WEBHOOK_SECRET/);
    expect(problems.join('\n')).toMatch(/MP_TEST_MODE=true/);
  });

  it('el entorno production de Railway cuenta como producción aunque falte NODE_ENV', () => {
    production();
    delete process.env.NODE_ENV;
    process.env.RAILWAY_ENVIRONMENT_NAME = 'production';
    process.env.API_PUBLIC_URL = 'http://api.gymhour.com';
    expect(mp.isProductionRuntime()).toBe(true);
    expect(mp.mercadoPagoConfigProblems()).toEqual([expect.stringMatching(/API_PUBLIC_URL tiene que ser https/)]);
  });

  it('fuera de producción acepta http y localhost, para probar en local', () => {
    production();
    process.env.NODE_ENV = 'development';
    process.env.API_PUBLIC_URL = 'http://localhost:3000';
    process.env.FRONTEND_URL = 'http://localhost:3001';
    delete process.env.MP_WEBHOOK_SECRET;
    expect(mp.mercadoPagoConfigProblems()).toEqual([]);
  });

  it('rechaza URLs inválidas o con parámetros', () => {
    production();
    process.env.API_PUBLIC_URL = 'api.gymhour.com';
    process.env.FRONTEND_URL = 'https://app.gymhour.com/?x=1';
    expect(mp.mercadoPagoConfigProblems()).toEqual([
      'API_PUBLIC_URL no es una URL válida.', 'FRONTEND_URL no puede tener parámetros ni #.',
    ]);
  });
});
