// Comprueba contra la API de Rebill lo que la identificación de pagos por orden da por supuesto y la
// documentación no detalla. Ver BILLING_REBILL.md, "Cómo se identifica cada pago".
//
//   node scripts/rebillSandboxCheck.mjs                 Solo lectura: la búsqueda de pagos sin email.
//   node scripts/rebillSandboxCheck.mjs --create-plan   Además crea un plan de prueba con metadata y lo relee.
//
// Usa REBILL_SECRET_KEY y REBILL_API_BASE_URL del .env. Correlo con las claves de sandbox. No muestra emails.
import 'dotenv/config';

const base = (process.env.REBILL_API_BASE_URL || 'https://api.rebill.com').replace(/\/$/, '');
const key = process.env.REBILL_SECRET_KEY;
if (!key) { console.error('Falta REBILL_SECRET_KEY.'); process.exit(1); }

async function rebill(path, method = 'GET', payload) {
  const response = await fetch(`${base}/v3/${path}`, {
    method, headers: { 'x-api-key': key, ...(payload ? { 'content-type': 'application/json' } : {}) },
    ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const check = (ok, label) => { console.log(`${ok ? '✓' : '✗'} ${label}`); return ok; };
let failed = false;
const verify = (ok, label) => { if (!check(ok, label)) failed = true; };

console.log(`Rebill: ${base}\n`);
console.log('1) POST /v3/payments/search sin texto de búsqueda');
const page = offset => rebill('payments/search', 'POST', { pagination: { limit: 20, offset, sort: 'created_at', order: 'DESC' } });
const first = await page(0);
const records = Array.isArray(first.records) ? first.records : [];
verify(Array.isArray(first.records), `responde { records: [...] } (${records.length} pagos en la primera página)`);
if (records.length) {
  const dates = records.map(item => new Date(item.createdAt).getTime());
  verify(dates.every(Number.isFinite), 'cada pago trae createdAt');
  verify(dates.every((date, index) => index === 0 || date <= dates[index - 1]), 'vienen del más nuevo al más viejo');
  verify(records.every(item => 'metadata' in item), 'cada pago trae metadata');
  const withReference = records.filter(item => item.metadata?.gymhourOrderId || item.metadata?.gymhourPlanChangeId).length;
  console.log(`  ${withReference} con referencia de Gymhour. Campos del primero: ${Object.keys(records[0]).join(', ')}`);
  const customers = new Set(records.map(item => item.customer?.email ?? item.customerId).filter(Boolean));
  console.log(`  ${customers.size} clientes distintos en la página (más de 1 confirma que no filtra por cliente)`);
  if (records.length === 20) {
    const second = (await page(20)).records ?? [];
    const ids = new Set(records.map(item => item.id));
    verify(second.length > 0 && second.some(item => !ids.has(item.id)), `offset 20 trae la página siguiente (${second.length} pagos)`);
  }
} else {
  console.log('  La cuenta no tiene pagos: hacé uno de prueba y volvé a correrlo.');
}

if (process.argv.includes('--create-plan')) {
  console.log('\n2) Plan de una compra: metadata y nombre con el gimnasio');
  const orderId = `sandbox_check_${Date.now()}`;
  const name = 'Gymhour Esencial Mensual · Prueba de sandbox';
  const created = await rebill('plans', 'POST', {
    name: [{ language: 'es', text: name }], frequency: { period: 'month', count: 1 },
    prices: [{ amount: 1000, currency: 'ARS', isDefault: true }],
    metadata: { gymhourPlanCode: 'ESSENTIAL_MONTHLY', gymhourOrderId: orderId, gymhourTenantId: '0' },
  });
  const plan = created.data?.plan ?? created.data ?? created.plan ?? created;
  verify(/^(test_)?pln_[\w-]+$/.test(String(plan.id ?? '')), `se creó ${plan.id}`);
  const stored = await rebill(`plans/${encodeURIComponent(plan.id)}`);
  const read = stored.data?.plan ?? stored.data ?? stored.plan ?? stored;
  verify(read.metadata?.gymhourOrderId === orderId, 'GET /v3/plans/:id devuelve metadata.gymhourOrderId');
  verify(read.name?.some?.(item => item.text === name), 'conserva el nombre con el gimnasio');
  verify(read.status === 'active' && read.repetitions == null, `queda activo y sin fin (status ${read.status}, repetitions ${read.repetitions})`);
  const search = await rebill('plans/search', 'POST', { search: name, pagination: { limit: 30, offset: 0, order: 'DESC' } });
  const listed = (search.records ?? []).find(item => item.id === plan.id);
  check(Boolean(listed?.metadata?.gymhourOrderId), 'plans/search devuelve la metadata (no es imprescindible)');
  console.log(`  Plan de prueba: ${plan.id}. Archivalo desde el panel de Rebill.`);
}

console.log(failed ? '\nHay comprobaciones que fallaron: revisá antes de pasar a producción.' : '\nTodo lo comprobado coincide con lo que espera Gymhour.');
process.exit(failed ? 1 : 0);
