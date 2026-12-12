import { systemPrisma } from '../models/Prisma.js';
import { expireStaleDebits, reconcileActiveDebits, syncDebitAmounts } from './automaticDebit.service.js';
import { MercadoPagoError, isMercadoPagoConfigured, isProductionRuntime, mercadoPagoConfigProblems } from './mercadoPago.service.js';
import { TOKEN_REFRESH_WINDOW_MS, markAccountError, refreshAccount, withTenantToken } from './mercadoPagoAccount.service.js';
import { checkExpiringTokens, verifyAppCredentials } from './mercadoPagoAlerts.service.js';
import { processQueuedNotifications } from './mercadoPagoWebhook.service.js';
import { settleExpiredAttempt, verifyAttempt } from './memberPayments.service.js';

// Tarea diaria de cobros con Mercado Pago. Corre para TODOS los gimnasios conectados, incluso los
// bloqueados: la plata de un pago ya cobrado tiene que quedar registrada, y el token se mantiene vivo
// para cuando el gimnasio vuelva. Ver MERCADOPAGO.md, "Tareas diarias".

const HOUR_MS = 60 * 60 * 1000;

export async function runMercadoPagoMaintenance() {
  const result = {
    tokensRenovados: 0, conexionesConError: 0, intentosResueltos: 0,
    debitosVencidos: 0, cobrosDeDebitoRecuperados: 0, montosDeDebitoActualizados: 0, avisosProcesados: 0,
    credencialesDeLaApp: 'unknown' as 'valid' | 'invalid' | 'unknown', tokensPorVencer: 0, errores: [] as string[],
  };
  // El cron no pasa por src/server.ts: los problemas de configuración se informan acá, y la corrida queda
  // como fallida en Railway. Igual sigue con las tareas que se puedan hacer, como renovar los tokens.
  // Fuera de producción solo avisa, como la API.
  const configProblems = mercadoPagoConfigProblems();
  if (configProblems.length && isProductionRuntime()) {
    result.errores.push(...configProblems.map(problem => `configuración: ${problem}`));
    console.error('[mercadopago:cron] configuración inválida', configProblems);
  } else if (configProblems.length) {
    console.warn('[mercadopago:cron] configuración inválida', configProblems);
  }
  if (!isMercadoPagoConfigured()) return result;
  const now = Date.now();
  // Si Mercado Pago sigue respondiendo 429 después de los reintentos del cliente, la tarea deja de llamarlo por
  // hoy: insistir con cada gimnasio solo alarga el bloqueo. Todo es idempotente y vuelve a correr mañana. Los
  // tokens se renuevan con 30 días de margen, así que una noche salteada no deja vencer ninguno.
  let rateLimited = false;
  const fail = (scope: string, error: unknown) => {
    if (error instanceof MercadoPagoError && error.code === 'MP_RATE_LIMITED' && !rateLimited) {
      rateLimited = true;
      result.errores.push('Mercado Pago limitó los pedidos (429): la tarea se frenó y sigue en la próxima corrida.');
    }
    result.errores.push(`${scope}: ${(error as Error).message}`);
    console.error('[mercadopago:cron]', scope, error);
  };

  // 0) Credenciales de la app (Client ID y Client Secret). Si Mercado Pago las rechaza, se avisa al equipo de
  // Gymhour y no se intenta renovar ningún token: fallarían todos igual. Lo demás sigue con los tokens vigentes.
  let appCredentialsInvalid = false;
  const invalidCredentials = () => {
    if (appCredentialsInvalid) return;
    appCredentialsInvalid = true;
    result.errores.push('Mercado Pago rechazó las credenciales de la app (invalid_client): no se renuevan tokens hasta corregirlas.');
  };
  result.credencialesDeLaApp = await verifyAppCredentials('en la tarea diaria');
  if (result.credencialesDeLaApp === 'invalid') invalidCredentials();

  // 1) Tokens: se renuevan los que vencen en menos de 30 días.
  const accounts = await systemPrisma.mercadoPagoAccount.findMany({ where: { status: 'CONNECTED' } });
  for (const account of accounts) {
    if (rateLimited || appCredentialsInvalid) break;
    if (!account.tokenExpiresAt || account.tokenExpiresAt.getTime() > now + TOKEN_REFRESH_WINDOW_MS) continue;
    try {
      if (account.refreshTokenEnc) {
        await refreshAccount(account);
        result.tokensRenovados += 1;
      } else if (account.tokenExpiresAt.getTime() < now) {
        await markAccountError(account.tenantId, 'La conexión con Mercado Pago venció. Volvé a conectarla.');
        result.conexionesConError += 1;
      }
    } catch (error) {
      // Solo cuenta como conexión con error si quedó en ERROR. Un 429 o una caída de Mercado Pago no.
      if (error instanceof MercadoPagoError && error.code === 'MP_RECONNECT_REQUIRED') result.conexionesConError += 1;
      if (error instanceof MercadoPagoError && error.code === 'MP_INVALID_CLIENT') invalidCredentials();
      fail(`token gimnasio ${account.tenantId}`, error);
    }
  }

  // 2) Pagos sin resolver: checkouts vencidos y pagos en revisión que no se consultan hace una hora.
  const attempts = await systemPrisma.cuotaPago.findMany({ where: { lockKey: { not: null }, OR: [
    { status: 'INICIADO', expiresAt: { lt: new Date(now - 60_000) } },
    { status: 'PENDIENTE', OR: [{ checkedAt: null }, { checkedAt: { lt: new Date(now - HOUR_MS) } }] },
  ] }, take: 500 });
  for (const attempt of attempts) {
    if (rateLimited) break;
    try {
      if (attempt.status === 'INICIADO') {
        await withTenantToken(attempt.tenantId, ({ account, accessToken }) => settleExpiredAttempt(attempt, account, accessToken));
      } else {
        await verifyAttempt(attempt.tenantId, attempt.externalReference);
      }
      result.intentosResueltos += 1;
    } catch (error) {
      fail(`intento ${attempt.id}`, error);
    }
  }

  const tenantIds = Array.from(new Set(accounts.map(account => account.tenantId)));
  for (const tenantId of tenantIds) {
    if (rateLimited) break;
    // 3) Débitos que nadie autorizó en 48 horas.
    try { result.debitosVencidos += await expireStaleDebits(tenantId); } catch (error) { fail(`débitos gimnasio ${tenantId}`, error); }
    // 4) Avisos que llegaron mientras el token no servía.
    if (rateLimited) break;
    try { result.avisosProcesados += await processQueuedNotifications(tenantId); } catch (error) { fail(`avisos gimnasio ${tenantId}`, error); }
    // 5) Cobros de débitos cuyo aviso se perdió: Mercado Pago cobró y Gymhour no se enteró.
    if (rateLimited) break;
    try { result.cobrosDeDebitoRecuperados += await reconcileActiveDebits(tenantId); } catch (error) { fail(`cobros de débitos gimnasio ${tenantId}`, error); }
    // 6) Montos: cada débito pasa a cobrar el importe de la cuota que le toca, que el cron generó antes.
    if (rateLimited) break;
    try { result.montosDeDebitoActualizados += await syncDebitAmounts(tenantId); } catch (error) { fail(`montos de débitos gimnasio ${tenantId}`, error); }
  }

  // 7) Conexiones que vencen en menos de 7 días sin renovarse: alerta para el equipo de Gymhour. Solo usa la base,
  // así que corre aunque Mercado Pago haya limitado los pedidos.
  try { result.tokensPorVencer = await checkExpiringTokens(); } catch (error) { fail('conexiones por vencer', error); }

  // 8) Conexiones OAuth que nunca se completaron.
  await systemPrisma.mercadoPagoOAuthState.deleteMany({ where: { expiresAt: { lt: new Date(now - 24 * HOUR_MS) } } });
  return result;
}
