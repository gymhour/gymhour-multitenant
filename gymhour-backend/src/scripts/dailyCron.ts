// Entrypoint del servicio de CRON de Railway. Corre 1 vez por día (10:00 UTC / 07:00 ART),
// ejecuta todas las tareas programadas y termina.
//
// Railway exige que el proceso SALGA al terminar: si queda vivo, la corrida siguiente se saltea.
// Por eso importamos los servicios directamente y nunca `app.ts` (que hace app.listen).
//
// Tareas que ejecuta:
//   runNightlyTasks   -> próximas cuotas · cuotas vencidas · turnos ausentes · mails de cumpleaños
//   runReminderTasks  -> mails: turno de hoy · cuota que vence en 3 días · inactividad 15 días
//   runTrialEmails    -> mails de la prueba gratuita a los admins de gimnasios nuevos (cada 3 días)
//
// Los recordatorios de cuota se envían una sola vez por vencimiento. Otros mails siguen siendo diarios.
//
// Para ver el alcance sin escribir ni enviar nada: node prisma/runCron.js --tarea=<nombre>
import 'dotenv/config'; // ANTES de todo: email.service lee SMTP_* a nivel de módulo
import prisma from '../models/Prisma.js';
import { settleMetaEvents } from '../services/metaEvents.service.js';
import { runMercadoPagoMaintenance } from '../services/mercadoPagoMaintenance.service.js';
import { runRebillMaintenance } from '../services/rebillMaintenance.service.js';
import { runAllTenantDailyTasks } from '../services/tenantJobs.service.js';
import { runTrialEmails } from '../services/trialEmails.service.js';

async function main(): Promise<number> {
    const inicio = Date.now();
    console.log('[cron] inicio', new Date().toISOString());

    // Pagos de Rebill que no llegaron por aviso. Va primero: un gimnasio que pagó pero figura vencido
    // queda al día antes de las tareas de cada gimnasio, que se saltean a los vencidos. Ver BILLING_REBILL.md.
    let rebill: Awaited<ReturnType<typeof runRebillMaintenance>> | { error: string };
    try {
        rebill = await runRebillMaintenance();
    } catch (error) {
        rebill = { error: (error as Error).message };
    }
    const erroresRebill = 'error' in rebill ? 1 : rebill.errores.length;

    // Cada helper ya aísla sus sub-tareas con try/catch: una falla no frena las demás.
    const resultado = await runAllTenantDailyTasks();
    const errores = JSON.stringify(resultado).match(/Error/g) ?? [];

    // Mails de la prueba gratuita a los admins. Corre aparte porque también les escribe a los gimnasios vencidos.
    let trialEmails: Awaited<ReturnType<typeof runTrialEmails>> | { error: string };
    try {
        trialEmails = await runTrialEmails();
    } catch (error) {
        trialEmails = { error: (error as Error).message };
    }
    const erroresTrialEmails = 'error' in trialEmails ? 1 : trialEmails.errores.length;

    // Cobros con Mercado Pago: tokens, pagos sin resolver, débitos sin autorizar y avisos en cola.
    // Corre para todos los gimnasios conectados, también los bloqueados. Ver MERCADOPAGO.md.
    let mercadoPago: Awaited<ReturnType<typeof runMercadoPagoMaintenance>> | { error: string };
    try {
        mercadoPago = await runMercadoPagoMaintenance();
    } catch (error) {
        mercadoPago = { error: (error as Error).message };
    }
    const erroresMercadoPago = 'error' in mercadoPago ? 1 : mercadoPago.errores.length;

    // Las renovaciones que se acreditaron recién mandan su evento a Meta: se espera antes de terminar el proceso.
    await settleMetaEvents();

    console.log('[cron] rebill', JSON.stringify(rebill, null, 2));
    console.log('[cron] resultado', JSON.stringify(resultado, null, 2));
    console.log('[cron] mails de la prueba', JSON.stringify(trialEmails, null, 2));
    console.log('[cron] mercado pago', JSON.stringify(mercadoPago, null, 2));
    console.log(`[cron] fin en ${Date.now() - inicio}ms`);
    return errores.length + erroresMercadoPago + erroresRebill + erroresTrialEmails;
}

main()
    .then(async (errores) => {
        await prisma.$disconnect();
        process.exit(errores > 0 ? 1 : 0); // exit≠0 -> Railway marca la corrida como fallida
    })
    .catch(async (e) => {
        console.error('[cron] fallo fatal', e);
        await prisma.$disconnect();
        process.exit(1);
    });
