import { systemPrisma } from '../models/Prisma.js';
import { TOKEN_REFRESH_WINDOW_MS, checkAppCredentials, isMercadoPagoConfigured } from './mercadoPago.service.js';
import { latestPlatformAlert, raisePlatformAlert, resolvePlatformAlert } from './platformAlerts.service.js';

// Alertas de Mercado Pago para el equipo de Gymhour. Ver MERCADOPAGO.md, "Alertas para el equipo de Gymhour".

export const ALERT_INVALID_CREDENTIALS = 'MERCADOPAGO_CREDENCIALES_INVALIDAS';
export const ALERT_TOKENS_EXPIRING = 'MERCADOPAGO_TOKENS_POR_VENCER';
const DAY_MS = 24 * 60 * 60 * 1000;
// Los tokens se renuevan desde 30 días antes de vencer. Si a 7 días todavía no se renovó, las renovaciones vienen
// fallando hace más de 3 semanas: hay que mirarlo antes de que el gimnasio se quede sin cobros.
export const TOKEN_EXPIRY_ALERT_MS = 7 * DAY_MS;

export async function reportInvalidAppCredentials(context: string): Promise<boolean> {
  return raisePlatformAlert({
    action: ALERT_INVALID_CREDENTIALS,
    subject: 'Credenciales de Mercado Pago inválidas',
    reason: `Mercado Pago rechazó el Client ID o el Client Secret de la app de Gymhour (invalid_client), ${context}.`,
    details: [
      'Mientras no se corrija, no se pueden conectar gimnasios ni renovar los tokens de los que ya están conectados.',
      'Las conexiones de los gimnasios no quedan en error y a los gimnasios no se les avisa: se arregla del lado de Gymhour.',
      'Revisá MP_CLIENT_ID y MP_CLIENT_SECRET en Railway (API y cron) contra las credenciales de producción de la app en Mercado Pago Developers, y volvé a desplegar.',
      'Al arrancar, la API vuelve a verificar las credenciales y, si funcionan, marca la alerta como resuelta.',
    ],
    metadata: { context },
  });
}

export async function reportAppCredentialsWorking(): Promise<boolean> {
  return resolvePlatformAlert(ALERT_INVALID_CREDENTIALS, 'Mercado Pago volvió a aceptar el Client ID y el Client Secret de la app.');
}

// Verifica las credenciales de la app contra Mercado Pago: avisa si son inválidas y resuelve la alerta si volvieron
// a funcionar. Corre al arrancar la API (src/server.ts) y en la tarea diaria. Nunca lanza errores.
export async function verifyAppCredentials(context: string): Promise<'valid' | 'invalid' | 'unknown'> {
  if (!isMercadoPagoConfigured()) return 'unknown';
  try {
    const result = await checkAppCredentials();
    if (result === 'invalid') await reportInvalidAppCredentials(context);
    if (result === 'valid') await reportAppCredentialsWorking();
    return result;
  } catch (error) {
    console.error('[mercadopago] no se pudieron verificar las credenciales de la app', (error as Error).message);
    return 'unknown';
  }
}

// Conexiones que vencen en menos de 7 días sin haberse renovado. Corre en la tarea diaria, después de las
// renovaciones: avisa al equipo una vez por día mientras haya alguna, y resuelve la alerta cuando no queda ninguna.
export async function checkExpiringTokens(now = Date.now()): Promise<number> {
  const accounts = await systemPrisma.mercadoPagoAccount.findMany({
    where: { status: 'CONNECTED', tokenExpiresAt: { lt: new Date(now + TOKEN_EXPIRY_ALERT_MS) } },
    orderBy: { tokenExpiresAt: 'asc' },
  });
  if (!accounts.length) {
    await resolvePlatformAlert(ALERT_TOKENS_EXPIRING, 'No quedan conexiones de Mercado Pago por vencer sin renovar.');
    return 0;
  }
  const tenants = await systemPrisma.tenant.findMany({
    where: { id: { in: accounts.map(account => account.tenantId) } }, select: { id: true, name: true, slug: true },
  });
  const names = new Map(tenants.map(tenant => [tenant.id, `${tenant.name} (${tenant.slug})`]));
  const details = accounts.slice(0, 20).map(account => {
    const when = account.tokenExpiresAt!.toISOString().slice(0, 10);
    const error = account.lastError ? ` · último error: ${account.lastError}` : '';
    return `${names.get(account.tenantId) ?? `Gimnasio ${account.tenantId}`}: vence el ${when}${error}`;
  });
  if (accounts.length > 20) details.push(`Y ${accounts.length - 20} más.`);
  details.push('Mirá en los logs del cron de Railway los errores "[mercadopago:cron] token gimnasio". Si vencen, el gimnasio tiene que reconectar.');
  await raisePlatformAlert({
    action: ALERT_TOKENS_EXPIRING,
    subject: 'Conexiones de Mercado Pago por vencer',
    reason: `${accounts.length === 1 ? '1 conexión de un gimnasio vence' : `${accounts.length} conexiones de gimnasios vencen`} en menos de 7 días y no se pudo renovar.`,
    details,
    metadata: { tenantIds: accounts.map(account => account.tenantId) },
    repeatAfterMs: 20 * 60 * 60 * 1000,
  });
  return accounts.length;
}

// Resumen para el dashboard del panel de plataforma.
export async function mercadoPagoHealthSummary(now = Date.now()) {
  const [credentials, connected, needReconnect, expiringSoon, next] = await Promise.all([
    latestPlatformAlert(ALERT_INVALID_CREDENTIALS),
    systemPrisma.mercadoPagoAccount.count({ where: { status: 'CONNECTED' } }),
    systemPrisma.mercadoPagoAccount.count({ where: { status: 'ERROR' } }),
    systemPrisma.mercadoPagoAccount.count({ where: { status: 'CONNECTED', tokenExpiresAt: { lt: new Date(now + TOKEN_EXPIRY_ALERT_MS) } } }),
    systemPrisma.mercadoPagoAccount.findFirst({
      where: { status: 'CONNECTED', tokenExpiresAt: { not: null } }, orderBy: { tokenExpiresAt: 'asc' }, select: { tokenExpiresAt: true },
    }),
  ]);
  const nextExpiry = next?.tokenExpiresAt ?? null;
  return {
    configured: isMercadoPagoConfigured(),
    credentialsAlert: credentials?.outcome === 'FAILURE' ? { at: credentials.createdAt, reason: credentials.reason } : null,
    connected,
    needReconnect,
    expiringSoon,
    // La próxima renovación automática: 30 días antes del vencimiento más cercano (o ya, si está dentro de esa ventana).
    nextRenewalAt: nextExpiry ? new Date(Math.max(now, nextExpiry.getTime() - TOKEN_REFRESH_WINDOW_MS)) : null,
    nextExpiryAt: nextExpiry,
  };
}
