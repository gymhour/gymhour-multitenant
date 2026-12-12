import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
const accounts = vi.hoisted(() => ({
  TOKEN_REFRESH_WINDOW_MS: 30 * 86_400_000, refreshAccount: vi.fn(), markAccountError: vi.fn(), withTenantToken: vi.fn(),
}));
vi.mock('../src/services/mercadoPagoAccount.service.js', () => accounts);
const debits = vi.hoisted(() => ({ expireStaleDebits: vi.fn(), reconcileActiveDebits: vi.fn(), syncDebitAmounts: vi.fn() }));
vi.mock('../src/services/automaticDebit.service.js', () => debits);
const webhook = vi.hoisted(() => ({ processQueuedNotifications: vi.fn() }));
vi.mock('../src/services/mercadoPagoWebhook.service.js', () => webhook);
const payments = vi.hoisted(() => ({ settleExpiredAttempt: vi.fn(), verifyAttempt: vi.fn() }));
vi.mock('../src/services/memberPayments.service.js', () => payments);

const alerts = vi.hoisted(() => ({ verifyAppCredentials: vi.fn(), checkExpiringTokens: vi.fn() }));
vi.mock('../src/services/mercadoPagoAlerts.service.js', () => alerts);

import { MercadoPagoError } from '../src/services/mercadoPago.service.js';
import { runMercadoPagoMaintenance } from '../src/services/mercadoPagoMaintenance.service.js';

const DAY = 86_400_000;
const rateLimited = () => new MercadoPagoError(503, 'MP_RATE_LIMITED');

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  Object.assign(process.env, {
    MP_CLIENT_ID: 'client', MP_CLIENT_SECRET: 'secret', MP_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
    API_PUBLIC_URL: 'https://api.gymhour.test', FRONTEND_URL: 'https://app.gymhour.test', MP_WEBHOOK_SECRET: 'w', MP_TEST_MODE: 'false',
  });
  accounts.refreshAccount.mockResolvedValue({});
  for (const fn of Object.values(debits)) fn.mockResolvedValue(0);
  webhook.processQueuedNotifications.mockResolvedValue(0);
  alerts.verifyAppCredentials.mockResolvedValue('valid');
  alerts.checkExpiringTokens.mockResolvedValue(0);
  // Tres gimnasios conectados con el token por vencer.
  for (const tenantId of [1, 2, 3]) {
    await db.mercadoPagoAccount.create({ data: {
      tenantId, mpUserId: String(tenantId), status: 'CONNECTED', refreshTokenEnc: 'enc', tokenExpiresAt: new Date(Date.now() + 5 * DAY),
    } });
  }
});

describe('tarea diaria de Mercado Pago con 429', () => {
  it('sin 429 renueva los tokens y recorre todos los gimnasios', async () => {
    const result = await runMercadoPagoMaintenance();
    expect(result).toMatchObject({ tokensRenovados: 3, conexionesConError: 0, errores: [] });
    expect(debits.syncDebitAmounts).toHaveBeenCalledTimes(3);
  });

  it('un 429 en la renovación frena la tarea, no cuenta como conexión con error y la corrida queda con error', async () => {
    accounts.refreshAccount.mockRejectedValueOnce(rateLimited());
    const result = await runMercadoPagoMaintenance();
    expect(accounts.refreshAccount).toHaveBeenCalledTimes(1);
    expect(accounts.markAccountError).not.toHaveBeenCalled();
    expect(result.conexionesConError).toBe(0);
    expect(result.errores[0]).toMatch(/limitó los pedidos/);
    // No sigue llamando a Mercado Pago por el resto de la corrida.
    for (const fn of [...Object.values(debits), webhook.processQueuedNotifications]) expect(fn).not.toHaveBeenCalled();
    // Las conexiones por vencer solo usan la base: se revisan igual.
    expect(alerts.checkExpiringTokens).toHaveBeenCalled();
  });

  it('con un 429, lo que no usa Mercado Pago sigue: se limpian las conexiones OAuth viejas', async () => {
    await db.mercadoPagoOAuthState.create({ data: { stateHash: 'viejo', tenantId: 1, userId: 1, codeVerifierEnc: 'x', expiresAt: new Date(Date.now() - 2 * DAY) } });
    accounts.refreshAccount.mockRejectedValueOnce(rateLimited());
    await runMercadoPagoMaintenance();
    expect(db.mercadoPagoOAuthState.rows).toHaveLength(0);
  });

  it('un 429 a mitad de los gimnasios frena los que faltan', async () => {
    debits.reconcileActiveDebits.mockResolvedValueOnce(0).mockRejectedValueOnce(rateLimited());
    const result = await runMercadoPagoMaintenance();
    expect(result.tokensRenovados).toBe(3);
    expect(debits.reconcileActiveDebits).toHaveBeenCalledTimes(2);
    // El segundo gimnasio no ajusta montos y el tercero no se procesa.
    expect(debits.syncDebitAmounts).toHaveBeenCalledTimes(1);
    expect(debits.expireStaleDebits).toHaveBeenCalledTimes(2);
    expect(result.errores.filter(error => /limitó los pedidos/.test(error))).toHaveLength(1);
  });

  it('una conexión que quedó en ERROR sí cuenta como conexión con error, y la tarea sigue', async () => {
    accounts.refreshAccount.mockRejectedValueOnce(new MercadoPagoError(409, 'MP_RECONNECT_REQUIRED'));
    const result = await runMercadoPagoMaintenance();
    expect(result).toMatchObject({ tokensRenovados: 2, conexionesConError: 1 });
    expect(debits.syncDebitAmounts).toHaveBeenCalledTimes(3);
  });

  it('una caída de Mercado Pago en la renovación no cuenta como conexión con error ni frena la tarea', async () => {
    accounts.refreshAccount.mockRejectedValueOnce(new MercadoPagoError(503, 'MP_UNAVAILABLE'));
    const result = await runMercadoPagoMaintenance();
    expect(result).toMatchObject({ tokensRenovados: 2, conexionesConError: 0 });
    expect(debits.syncDebitAmounts).toHaveBeenCalledTimes(3);
  });

});

describe('tarea diaria con las credenciales de la app mal cargadas', () => {
  it('si la verificación las rechaza, no intenta renovar tokens pero sigue con lo demás', async () => {
    alerts.verifyAppCredentials.mockResolvedValue('invalid');
    const result = await runMercadoPagoMaintenance();
    expect(alerts.verifyAppCredentials).toHaveBeenCalledWith('en la tarea diaria');
    expect(accounts.refreshAccount).not.toHaveBeenCalled();
    expect(result).toMatchObject({ credencialesDeLaApp: 'invalid', conexionesConError: 0 });
    expect(result.errores[0]).toMatch(/invalid_client/);
    expect(debits.syncDebitAmounts).toHaveBeenCalledTimes(3);
    expect(alerts.checkExpiringTokens).toHaveBeenCalled();
  });

  it('si una renovación responde invalid_client, deja de renovar las demás sin marcar conexiones con error', async () => {
    alerts.verifyAppCredentials.mockResolvedValue('unknown');
    accounts.refreshAccount.mockRejectedValueOnce(new MercadoPagoError(503, 'MP_INVALID_CLIENT'));
    const result = await runMercadoPagoMaintenance();
    expect(accounts.refreshAccount).toHaveBeenCalledTimes(1);
    expect(accounts.markAccountError).not.toHaveBeenCalled();
    expect(result.conexionesConError).toBe(0);
    expect(result.errores.filter(error => /invalid_client/.test(error))).toHaveLength(1);
    expect(debits.syncDebitAmounts).toHaveBeenCalledTimes(3);
  });

  it('informa cuántas conexiones están por vencer', async () => {
    alerts.checkExpiringTokens.mockResolvedValue(2);
    expect(await runMercadoPagoMaintenance()).toMatchObject({ tokensPorVencer: 2, credencialesDeLaApp: 'valid' });
  });
});
