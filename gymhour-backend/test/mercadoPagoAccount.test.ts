import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetFakePrisma, sharedFakePrisma as db } from './helpers/fakePrisma.js';

vi.mock('../src/models/Prisma.js', async () => {
  const { sharedFakePrisma } = await import('./helpers/fakePrisma.js');
  return { systemPrisma: sharedFakePrisma, default: sharedFakePrisma };
});
const mp = vi.hoisted(() => ({ exchangeAuthorizationCode: vi.fn(), refreshAccessToken: vi.fn(), getCurrentUser: vi.fn() }));
vi.mock('../src/services/mercadoPago.service.js', async importOriginal => ({ ...(await importOriginal<any>()), ...mp }));
const access = vi.hoisted(() => ({ tenantPlanAccess: vi.fn() }));
vi.mock('../src/services/planAccess.service.js', () => access);
const notify = vi.hoisted(() => ({ notifyTenantAdmins: vi.fn() }));
vi.mock('../src/services/billingNotifications.service.js', () => notify);
const email = vi.hoisted(() => ({ sendMercadoPagoReconnectEmail: vi.fn(), sendPlatformAlertEmail: vi.fn(async () => undefined) }));
vi.mock('../src/services/email.service.js', () => email);

import { MercadoPagoError } from '../src/services/mercadoPago.service.js';
import {
  completeConnection, connectionStatus, refreshAccount, startConnection, tokenFor, withTenantToken,
} from '../src/services/mercadoPagoAccount.service.js';
import { openSecret, parseEncryptionKey } from '../src/services/secretBox.service.js';

const KEY_HEX = 'a'.repeat(64);
const key = () => parseEncryptionKey(KEY_HEX, 'MP_TOKEN_ENCRYPTION_KEY');
const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

const begin = async () => {
  const url = new URL(await startConnection(7, 1));
  return { url, state: url.searchParams.get('state')! };
};

beforeEach(async () => {
  vi.clearAllMocks();
  resetFakePrisma();
  Object.assign(process.env, {
    MP_CLIENT_ID: 'client', MP_CLIENT_SECRET: 'secret', MP_TOKEN_ENCRYPTION_KEY: KEY_HEX,
    API_PUBLIC_URL: 'https://api.gymhour.test', MP_TEST_MODE: 'false',
  });
  access.tenantPlanAccess.mockResolvedValue({ features: { MEMBER_PAYMENTS: true } });
  mp.exchangeAuthorizationCode.mockResolvedValue({
    accessToken: 'APP_USR-access', refreshToken: 'TG-refresh', userId: '99', expiresIn: 15_552_000, liveMode: true, scope: 'read write offline_access',
  });
  mp.getCurrentUser.mockResolvedValue({ id: '99', nickname: 'GIMNASIO', email: null });
  await db.tenant.create({ data: { id: 7, name: 'Gym', slug: 'gym', status: 'ACTIVE' } });
  await db.user.create({ data: { ID_Usuario: 1, tenantId: 7, role: 'ADMIN', estado: true, email: 'admin@gym.test' } });
});

describe('inicio de la conexión', () => {
  it('guarda el state solo como hash y el verificador PKCE cifrado, y la URL lleva el challenge S256', async () => {
    const { url, state } = await begin();
    const [row] = db.mercadoPagoOAuthState.rows;
    expect(row.stateHash).toBe(sha256(state));
    expect(JSON.stringify(row)).not.toContain(state);
    const verifier = openSecret(row.codeVerifierEnc, key());
    expect(url.searchParams.get('code_challenge')).toBe(crypto.createHash('sha256').update(verifier).digest('base64url'));
    expect(row.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);
  });

  it('sin la configuración de Mercado Pago no arranca', async () => {
    delete process.env.MP_CLIENT_SECRET;
    await expect(startConnection(7, 1)).rejects.toMatchObject({ code: 'MP_NOT_CONFIGURED' });
  });
});

describe('vuelta de Mercado Pago (callback)', () => {
  it('guarda los tokens cifrados y canjea el code con el verificador', async () => {
    const { state } = await begin();
    const verifier = openSecret(db.mercadoPagoOAuthState.rows[0].codeVerifierEnc, key());
    await expect(completeConnection(state, 'TG-code')).resolves.toEqual({ tenantId: 7, firstConnection: true });
    expect(mp.exchangeAuthorizationCode).toHaveBeenCalledWith('TG-code', verifier);
    const [account] = db.mercadoPagoAccount.rows;
    expect(account).toMatchObject({ tenantId: 7, mpUserId: '99', status: 'CONNECTED', nickname: 'GIMNASIO', liveMode: true });
    expect(account.accessTokenEnc).not.toContain('APP_USR-access');
    expect(openSecret(account.accessTokenEnc, key())).toBe('APP_USR-access');
    expect(openSecret(account.refreshTokenEnc, key())).toBe('TG-refresh');
  });

  it('reconectar la misma cuenta no es una conexión nueva', async () => {
    await completeConnection((await begin()).state, 'TG-code');
    await expect(completeConnection((await begin()).state, 'TG-code')).resolves.toEqual({ tenantId: 7, firstConnection: false });
  });

  it('el state se usa una sola vez y vence', async () => {
    const { state } = await begin();
    await completeConnection(state, 'TG-code');
    await expect(completeConnection(state, 'TG-code')).rejects.toMatchObject({ code: 'STATE_INVALID' });
    const second = await begin();
    db.mercadoPagoOAuthState.rows.find((row: any) => row.stateHash === sha256(second.state)).expiresAt = new Date(Date.now() - 1);
    await expect(completeConnection(second.state, 'TG-code')).rejects.toMatchObject({ code: 'STATE_INVALID' });
    await expect(completeConnection('inventado', 'TG-code')).rejects.toMatchObject({ code: 'STATE_INVALID' });
  });

  it('si el admin ya no es admin, o el gimnasio perdió el plan, no conecta', async () => {
    const { state } = await begin();
    db.user.rows[0].role = 'STUDENT';
    await expect(completeConnection(state, 'TG-code')).rejects.toMatchObject({ code: 'STATE_INVALID' });
    db.user.rows[0].role = 'ADMIN';
    access.tenantPlanAccess.mockResolvedValue({ features: { MEMBER_PAYMENTS: false } });
    const second = await begin();
    await expect(completeConnection(second.state, 'TG-code')).rejects.toMatchObject({ code: 'PLAN_UPGRADE_REQUIRED' });
    expect(db.mercadoPagoAccount.rows).toHaveLength(0);
  });

  it('no mezcla cuentas de prueba con cobros reales', async () => {
    mp.exchangeAuthorizationCode.mockResolvedValue({ accessToken: 'TEST-x', refreshToken: null, userId: '99', expiresIn: 100, liveMode: false, scope: '' });
    const { state } = await begin();
    await expect(completeConnection(state, 'TG-code')).rejects.toMatchObject({ code: 'MODE_MISMATCH' });
  });

  it('con las credenciales de la app mal cargadas, la conexión falla con MP_INVALID_CLIENT y se avisa al equipo', async () => {
    process.env.PLATFORM_ALERT_EMAILS = 'ops@gymhour.com, pedro@gymhour.com';
    try {
      mp.exchangeAuthorizationCode.mockRejectedValue(new MercadoPagoError(503, 'MP_INVALID_CLIENT'));
      const { state } = await begin();
      await expect(completeConnection(state, 'TG-code')).rejects.toMatchObject({ code: 'MP_INVALID_CLIENT' });
      expect(db.mercadoPagoAccount.rows).toHaveLength(0);
      expect(db.platformAuditLog.rows[0]).toMatchObject({ action: 'MERCADOPAGO_CREDENCIALES_INVALIDAS', outcome: 'FAILURE' });
      expect(email.sendPlatformAlertEmail.mock.calls.map(call => call[0])).toEqual(['ops@gymhour.com', 'pedro@gymhour.com']);
    } finally {
      delete process.env.PLATFORM_ALERT_EMAILS;
    }
  });

  it('no deja cambiar a otra cuenta de Mercado Pago con pagos en curso o débitos activos', async () => {
    await completeConnection((await begin()).state, 'TG-code');
    await db.debitoAutomatico.create({ data: { tenantId: 7, ID_Usuario: 5, activeKey: '7:5', status: 'ACTIVO', externalReference: 'ref-deb-1' } });
    mp.exchangeAuthorizationCode.mockResolvedValue({ accessToken: 'APP_USR-otra', refreshToken: 'TG-2', userId: '555', expiresIn: 100, liveMode: true, scope: '' });
    await expect(completeConnection((await begin()).state, 'TG-code')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGE_BLOCKED' });
    // Reconectar la misma cuenta sí se puede.
    mp.exchangeAuthorizationCode.mockResolvedValue({ accessToken: 'APP_USR-nuevo', refreshToken: 'TG-3', userId: '99', expiresIn: 100, liveMode: true, scope: '' });
    await expect(completeConnection((await begin()).state, 'TG-code')).resolves.toEqual({ tenantId: 7, firstConnection: false });
  });
});

describe('token y renovación', () => {
  beforeEach(async () => { await completeConnection((await begin()).state, 'TG-code'); });

  it('si el token vence, lo renueva y guarda el refresh token nuevo', async () => {
    db.mercadoPagoAccount.rows[0].tokenExpiresAt = new Date(Date.now() - 1000);
    mp.refreshAccessToken.mockResolvedValue({ accessToken: 'APP_USR-renovado', refreshToken: 'TG-nuevo', userId: '99', expiresIn: 100, liveMode: true, scope: '' });
    const { accessToken } = await tokenFor(7);
    expect(mp.refreshAccessToken).toHaveBeenCalledWith('TG-refresh');
    expect(accessToken).toBe('APP_USR-renovado');
    expect(openSecret(db.mercadoPagoAccount.rows[0].refreshTokenEnc, key())).toBe('TG-nuevo');
  });

  it('dos procesos que renuevan a la vez usan el refresh token una sola vez y la conexión sigue andando', async () => {
    db.mercadoPagoAccount.rows[0].tokenExpiresAt = new Date(Date.now() - 1000);
    mp.refreshAccessToken.mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return { accessToken: 'APP_USR-renovado', refreshToken: 'TG-nuevo', userId: '99', expiresIn: 100_000, liveMode: true, scope: '' };
    });
    const [first, second] = await Promise.all([tokenFor(7), tokenFor(7)]);
    expect(mp.refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(first.accessToken).toBe('APP_USR-renovado');
    expect(second.accessToken).toBe('APP_USR-renovado');
    expect(db.mercadoPagoAccount.rows[0].status).toBe('CONNECTED');
    expect(notify.notifyTenantAdmins).not.toHaveBeenCalled();
  });

  it('el cron no renueva si otro proceso ya lo hizo: usa el token vigente', async () => {
    const stale = { ...db.mercadoPagoAccount.rows[0], tokenExpiresAt: new Date(Date.now() + 10 * 86_400_000) };
    // Otro proceso renovó después de que el cron leyó la cuenta.
    Object.assign(db.mercadoPagoAccount.rows[0], { lastRefreshAt: new Date(Date.now() + 1000) });
    const result = await refreshAccount(stale);
    expect(mp.refreshAccessToken).not.toHaveBeenCalled();
    expect(result.status).toBe('CONNECTED');
  });

  it('un rechazo por un refresh token que ya renovó otro proceso no deja la conexión en ERROR', async () => {
    const before = { ...db.mercadoPagoAccount.rows[0], tokenExpiresAt: new Date(Date.now() - 1000) };
    mp.refreshAccessToken.mockImplementation(async () => {
      // Mientras tanto otro proceso guardó un refresh token nuevo (por ejemplo, el gimnasio reconectó).
      db.mercadoPagoAccount.rows[0].refreshTokenEnc = 'otro-refresh-token';
      throw new MercadoPagoError(400, 'MP_INVALID_GRANT');
    });
    await expect(refreshAccount(before)).resolves.toMatchObject({ status: 'CONNECTED' });
    expect(notify.notifyTenantAdmins).not.toHaveBeenCalled();
  });

  it('si Mercado Pago rechaza la renovación, pide reconectar y avisa al admin una sola vez', async () => {
    db.mercadoPagoAccount.rows[0].tokenExpiresAt = new Date(Date.now() - 1000);
    mp.refreshAccessToken.mockRejectedValue(new MercadoPagoError(400, 'MP_INVALID_GRANT'));
    await expect(tokenFor(7)).rejects.toMatchObject({ code: 'MP_RECONNECT_REQUIRED' });
    expect(db.mercadoPagoAccount.rows[0].status).toBe('ERROR');
    await expect(tokenFor(7)).rejects.toMatchObject({ code: 'MP_RECONNECT_REQUIRED' });
    expect(notify.notifyTenantAdmins).toHaveBeenCalledTimes(1);
    expect(await connectionStatus(7)).toMatchObject({ connected: true, status: 'ERROR', lastError: expect.any(String) });
  });

  it('un 429 en la renovación no deja la conexión en ERROR ni avisa: se renueva en el próximo intento', async () => {
    db.mercadoPagoAccount.rows[0].tokenExpiresAt = new Date(Date.now() - 1000);
    mp.refreshAccessToken.mockRejectedValueOnce(new MercadoPagoError(503, 'MP_RATE_LIMITED'));
    await expect(tokenFor(7)).rejects.toMatchObject({ code: 'MP_RATE_LIMITED' });
    expect(db.mercadoPagoAccount.rows[0]).toMatchObject({ status: 'CONNECTED', lastError: null });
    expect(notify.notifyTenantAdmins).not.toHaveBeenCalled();

    mp.refreshAccessToken.mockResolvedValueOnce({ accessToken: 'APP_USR-renovado', refreshToken: 'TG-nuevo', userId: '99', expiresIn: 100_000, liveMode: true, scope: '' });
    await expect(tokenFor(7)).resolves.toMatchObject({ accessToken: 'APP_USR-renovado' });
    expect(mp.refreshAccessToken).toHaveBeenLastCalledWith('TG-refresh');
  });

  it('con el Client Secret mal cargado, la renovación no deja la conexión en ERROR ni avisa al gimnasio: avisa al equipo', async () => {
    await db.platformUser.create({ data: { email: 'equipo@gymhour.com', active: true } });
    db.mercadoPagoAccount.rows[0].tokenExpiresAt = new Date(Date.now() - 1000);
    mp.refreshAccessToken.mockRejectedValue(new MercadoPagoError(503, 'MP_INVALID_CLIENT'));
    await expect(tokenFor(7)).rejects.toMatchObject({ code: 'MP_INVALID_CLIENT' });
    await expect(tokenFor(7)).rejects.toMatchObject({ code: 'MP_INVALID_CLIENT' });
    expect(db.mercadoPagoAccount.rows[0]).toMatchObject({ status: 'CONNECTED', lastError: null });
    expect(notify.notifyTenantAdmins).not.toHaveBeenCalled();
    // Una sola alerta registrada y un solo mail al equipo, aunque fallen varias renovaciones.
    expect(db.platformAuditLog.rows).toHaveLength(1);
    expect(db.platformAuditLog.rows[0]).toMatchObject({ action: 'MERCADOPAGO_CREDENCIALES_INVALIDAS', outcome: 'FAILURE' });
    expect(email.sendPlatformAlertEmail).toHaveBeenCalledTimes(1);
    expect(email.sendPlatformAlertEmail).toHaveBeenCalledWith('equipo@gymhour.com', expect.objectContaining({ subject: 'Credenciales de Mercado Pago inválidas' }));

    // Corregidas las credenciales, la próxima renovación funciona y marca la alerta como resuelta.
    await new Promise(resolve => setTimeout(resolve, 5));
    mp.refreshAccessToken.mockResolvedValue({ accessToken: 'APP_USR-renovado', refreshToken: 'TG-nuevo', userId: '99', expiresIn: 100_000, liveMode: true, scope: '' });
    await expect(tokenFor(7)).resolves.toMatchObject({ accessToken: 'APP_USR-renovado' });
    expect(db.platformAuditLog.rows.map((row: any) => row.outcome)).toEqual(['FAILURE', 'SUCCESS']);
  });

  it('si Mercado Pago responde 401 durante una operación, la conexión queda en ERROR', async () => {
    await expect(withTenantToken(7, async () => { throw new MercadoPagoError(401, 'MP_UNAUTHORIZED'); }))
      .rejects.toMatchObject({ code: 'MP_RECONNECT_REQUIRED' });
    expect(db.mercadoPagoAccount.rows[0].status).toBe('ERROR');
  });

  it('un 403 por un recurso puntual no deja la conexión en ERROR', async () => {
    await expect(withTenantToken(7, async () => { throw new MercadoPagoError(403, 'MP_FORBIDDEN'); }))
      .rejects.toMatchObject({ code: 'MP_FORBIDDEN' });
    expect(db.mercadoPagoAccount.rows[0].status).toBe('CONNECTED');
    expect(notify.notifyTenantAdmins).not.toHaveBeenCalled();
  });

  it('sin conexión, no hay token', async () => {
    await expect(tokenFor(8)).rejects.toMatchObject({ code: 'MP_NOT_CONNECTED' });
  });
});
