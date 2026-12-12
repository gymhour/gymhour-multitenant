import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
const email = vi.hoisted(() => ({ sendPlatformAlertEmail: vi.fn(async () => undefined) }));
vi.mock('../src/services/email.service.js', () => email);
const mp = vi.hoisted(() => ({ checkAppCredentials: vi.fn() }));
vi.mock('../src/services/mercadoPago.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...mp }));

import {
  ALERT_INVALID_CREDENTIALS, ALERT_TOKENS_EXPIRING, checkExpiringTokens, mercadoPagoHealthSummary, verifyAppCredentials,
} from '../src/services/mercadoPagoAlerts.service.js';
import { raisePlatformAlert, resolvePlatformAlert } from '../src/services/platformAlerts.service.js';

const DAY = 86_400_000;
const audit = (action: string) => db.platformAuditLog.rows.filter((row: any) => row.action === action);
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  Object.assign(process.env, {
    MP_CLIENT_ID: 'client', MP_CLIENT_SECRET: 'secret', MP_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64), API_PUBLIC_URL: 'https://api.gymhour.test',
  });
  await db.platformUser.create({ data: { email: 'equipo@gymhour.com', active: true } });
  await db.platformUser.create({ data: { email: 'inactivo@gymhour.com', active: false } });
  await db.tenant.create({ data: { id: 1, name: 'Gym Uno', slug: 'gym-uno' } });
  await db.tenant.create({ data: { id: 2, name: 'Gym Dos', slug: 'gym-dos' } });
});
afterEach(() => { vi.useRealTimers(); });

describe('alertas para el equipo de Gymhour', () => {
  it('registra la alerta, manda un mail a los usuarios activos del panel y no la repite dentro de la ventana', async () => {
    const input = { action: 'PRUEBA', subject: 'Algo falló', reason: 'Motivo', details: ['Detalle'] };
    expect(await raisePlatformAlert(input)).toBe(true);
    expect(await raisePlatformAlert(input)).toBe(false);
    expect(audit('PRUEBA')).toHaveLength(1);
    expect(email.sendPlatformAlertEmail).toHaveBeenCalledTimes(1);
    expect(email.sendPlatformAlertEmail).toHaveBeenCalledWith('equipo@gymhour.com', { subject: 'Algo falló', reason: 'Motivo', details: ['Detalle'] });
  });

  it('pasada la ventana la vuelve a mandar, y después de resolverla también', async () => {
    const input = { action: 'PRUEBA', subject: 'Algo falló', reason: 'Motivo', repeatAfterMs: 1 };
    await raisePlatformAlert(input);
    await tick();
    expect(await raisePlatformAlert(input)).toBe(true);
    expect(await resolvePlatformAlert('PRUEBA', 'Resuelto')).toBe(true);
    // Resolver dos veces no llena Auditoría.
    expect(await resolvePlatformAlert('PRUEBA', 'Resuelto')).toBe(false);
    await tick();
    expect(await raisePlatformAlert({ ...input, repeatAfterMs: DAY })).toBe(true);
    expect(audit('PRUEBA').map((row: any) => row.outcome)).toEqual(['FAILURE', 'FAILURE', 'SUCCESS', 'FAILURE']);
  });

  it('si falla el mail o la base, no lanza errores', async () => {
    email.sendPlatformAlertEmail.mockRejectedValueOnce(new Error('SMTP caído'));
    await expect(raisePlatformAlert({ action: 'PRUEBA', subject: 's', reason: 'r' })).resolves.toBe(true);
    const create = db.platformAuditLog.create;
    db.platformAuditLog.create = vi.fn(async () => { throw new Error('base caída'); });
    try {
      await expect(raisePlatformAlert({ action: 'OTRA', subject: 's', reason: 'r' })).resolves.toBe(false);
      await expect(resolvePlatformAlert('PRUEBA', 'r')).resolves.toBe(false);
    } finally {
      db.platformAuditLog.create = create;
    }
  });
});

describe('credenciales de la app', () => {
  it('avisa si son inválidas y resuelve la alerta cuando vuelven a funcionar', async () => {
    mp.checkAppCredentials.mockResolvedValueOnce('invalid');
    expect(await verifyAppCredentials('al arrancar la API')).toBe('invalid');
    expect(audit(ALERT_INVALID_CREDENTIALS)[0]).toMatchObject({ outcome: 'FAILURE', reason: expect.stringContaining('al arrancar la API') });
    expect((await mercadoPagoHealthSummary()).credentialsAlert).toMatchObject({ reason: expect.stringContaining('invalid_client') });

    await tick();
    mp.checkAppCredentials.mockResolvedValueOnce('valid');
    expect(await verifyAppCredentials('en la tarea diaria')).toBe('valid');
    expect(audit(ALERT_INVALID_CREDENTIALS).map((row: any) => row.outcome)).toEqual(['FAILURE', 'SUCCESS']);
    expect((await mercadoPagoHealthSummary()).credentialsAlert).toBeNull();
  });

  it('si no se puede verificar (Mercado Pago caído), no avisa ni resuelve', async () => {
    mp.checkAppCredentials.mockResolvedValueOnce('unknown');
    expect(await verifyAppCredentials('en la tarea diaria')).toBe('unknown');
    expect(db.platformAuditLog.rows).toHaveLength(0);
  });

  it('sin Mercado Pago configurado no verifica nada', async () => {
    delete process.env.MP_CLIENT_ID;
    expect(await verifyAppCredentials('al arrancar la API')).toBe('unknown');
    expect(mp.checkAppCredentials).not.toHaveBeenCalled();
  });
});

describe('conexiones por vencer', () => {
  const connect = (tenantId: number, expiresInDays: number, extra: Record<string, unknown> = {}) => db.mercadoPagoAccount.create({ data: {
    tenantId, mpUserId: String(tenantId), status: 'CONNECTED', tokenExpiresAt: new Date(Date.now() + expiresInDays * DAY), ...extra,
  } });

  it('avisa por las que vencen en menos de 7 días, con el gimnasio y el último error', async () => {
    await connect(1, 3, { lastError: 'Mercado Pago no respondió' });
    await connect(2, 40);
    expect(await checkExpiringTokens()).toBe(1);
    const [row] = audit(ALERT_TOKENS_EXPIRING);
    expect(row).toMatchObject({ outcome: 'FAILURE', reason: expect.stringContaining('1 conexión') });
    const details = email.sendPlatformAlertEmail.mock.calls[0][1].details.join('\n');
    expect(details).toContain('Gym Uno (gym-uno)');
    expect(details).toContain('Mercado Pago no respondió');
    expect(details).not.toContain('Gym Dos');
  });

  it('las conexiones en ERROR no cuentan: al gimnasio ya se le avisó que reconecte', async () => {
    await connect(1, 3, { status: 'ERROR' });
    expect(await checkExpiringTokens()).toBe(0);
    expect(db.platformAuditLog.rows).toHaveLength(0);
  });

  it('cuando ya no queda ninguna, resuelve la alerta', async () => {
    await connect(1, 3);
    await checkExpiringTokens();
    await tick();
    db.mercadoPagoAccount.rows[0].tokenExpiresAt = new Date(Date.now() + 180 * DAY);
    expect(await checkExpiringTokens()).toBe(0);
    expect(audit(ALERT_TOKENS_EXPIRING).map((row: any) => row.outcome)).toEqual(['FAILURE', 'SUCCESS']);
  });

  it('el resumen del dashboard muestra conectados, para reconectar, por vencer y la próxima renovación', async () => {
    const now = Date.now();
    await connect(1, 100);
    await connect(2, 3);
    await db.mercadoPagoAccount.create({ data: { tenantId: 3, mpUserId: '3', status: 'ERROR', tokenExpiresAt: new Date(now + DAY) } });
    const summary = await mercadoPagoHealthSummary(now);
    expect(summary).toMatchObject({ configured: true, connected: 2, needReconnect: 1, expiringSoon: 1, credentialsAlert: null });
    // La más cercana (Gym Dos) ya está dentro de los 30 días: su renovación es ahora.
    expect(summary.nextRenewalAt!.getTime()).toBe(now);
    expect(summary.nextExpiryAt!.getTime()).toBe(db.mercadoPagoAccount.rows[1].tokenExpiresAt.getTime());
  });
});
