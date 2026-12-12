// Fuerza la renovación del token de Mercado Pago de un gimnasio, sin esperar a los 30 días previos al vencimiento.
// Sirve para probar en el entorno test que la renovación funciona y que Mercado Pago entrega un refresh token nuevo
// que también sirve. Usa el mismo código que el cron (refreshAccount). Nunca muestra los tokens.
//
//   npm run build && npm run mp:renovar-token -- --gimnasio=<id> [--dos-veces]
//
// Con --dos-veces renueva una segunda vez con el refresh token que acaba de llegar: prueba que el nuevo es válido.
// Necesita las variables de Mercado Pago del entorno (por ejemplo, con `railway run` en test) y, desde la PC,
// DATABASE_URL con la URL pública del MySQL: la interna de Railway no se alcanza desde afuera.
// Ver MERCADOPAGO.md, "Prueba en sandbox".
import 'dotenv/config';
import crypto from 'node:crypto';
import { systemPrisma } from '../models/Prisma.js';
import { isMercadoPagoConfigured } from '../services/mercadoPago.service.js';
import { refreshAccount } from '../services/mercadoPagoAccount.service.js';
import { openSecret, parseEncryptionKey } from '../services/secretBox.service.js';

const arg = (name: string) => process.argv.find(value => value.startsWith(`--${name}=`))?.split('=')[1];
const tenantId = Number.parseInt(arg('gimnasio') ?? '', 10);
const twice = process.argv.includes('--dos-veces');

// Huella del refresh token para comparar sin mostrarlo.
const fingerprint = (sealed: string | null) => {
  if (!sealed) return null;
  const key = parseEncryptionKey(process.env.MP_TOKEN_ENCRYPTION_KEY, 'MP_TOKEN_ENCRYPTION_KEY');
  return crypto.createHash('sha256').update(openSecret(sealed, key)).digest('hex').slice(0, 12);
};
const day = (date: Date | null) => date?.toISOString().slice(0, 16).replace('T', ' ') ?? '—';

async function renew(label: string) {
  const before = await systemPrisma.mercadoPagoAccount.findUnique({ where: { tenantId } });
  if (!before) throw new Error(`El gimnasio ${tenantId} no tiene Mercado Pago conectado.`);
  if (before.status !== 'CONNECTED') throw new Error(`La conexión del gimnasio ${tenantId} está en ${before.status}: hay que reconectar.`);
  const after = await refreshAccount(before);
  const changed = fingerprint(before.refreshTokenEnc) !== fingerprint(after.refreshTokenEnc);
  console.log(`\n${label}`);
  console.log(`  Vencimiento: ${day(before.tokenExpiresAt)} → ${day(after.tokenExpiresAt)}`);
  console.log(`  Refresh token nuevo: ${changed ? 'sí' : 'no (Mercado Pago devolvió el mismo o ninguno)'}`);
  console.log(`  Estado de la conexión: ${after.status}`);
  return after;
}

async function main(): Promise<number> {
  if (!Number.isInteger(tenantId) || tenantId <= 0) {
    console.error('Uso: npm run mp:renovar-token -- --gimnasio=<id> [--dos-veces]');
    return 1;
  }
  if (!isMercadoPagoConfigured()) {
    console.error('Faltan las variables de Mercado Pago (MP_CLIENT_ID, MP_CLIENT_SECRET, MP_TOKEN_ENCRYPTION_KEY, API_PUBLIC_URL).');
    return 1;
  }
  const tenant = await systemPrisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, slug: true } });
  console.log(`Gimnasio ${tenantId}${tenant ? ` · ${tenant.name} (${tenant.slug})` : ''}`);
  await renew('Primera renovación');
  if (twice) await renew('Segunda renovación, con el refresh token que llegó en la primera');
  console.log('\nLa renovación funciona.');
  return 0;
}

main()
  .then(async code => { await systemPrisma.$disconnect(); process.exit(code); })
  .catch(async error => {
    console.error(`\nLa renovación falló: ${(error as { code?: string }).code ?? ''} ${(error as Error).message}`);
    await systemPrisma.$disconnect();
    process.exit(1);
  });
