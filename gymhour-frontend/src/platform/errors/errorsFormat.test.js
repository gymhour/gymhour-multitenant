import { browserName, errorSubtitle, replyLinks, reporterText, timeAgo } from './errorsFormat';

const NOW = Date.parse('2026-12-27T15:00:00Z');
const ago = minutes => timeAgo(new Date(NOW - minutes * 60_000).toISOString(), NOW);

it('muestra hace cuánto pasó', () => {
  expect([0.5, 5, 59, 60, 23 * 60, 25 * 60, 72 * 60].map(ago)).toEqual(['Recién', 'Hace 5 min', 'Hace 59 min', 'Hace 1 h', 'Hace 23 h', 'Hace 1 día', 'Hace 3 días']);
});

it('muestra el pedido que falló', () => {
  expect(errorSubtitle({ kind: 'http', method: 'PUT', endpoint: '/cuotas/:id', status: 500 })).toBe('PUT /cuotas/:id · 500');
});

it('identifica a la persona con lo que haya', () => {
  expect(reporterText({ tenant: { name: 'Box Sur' }, user: { name: 'Ana Paz', role: 'ADMIN' } })).toBe('Box Sur · Ana Paz · Administrador');
  expect(reporterText({ tenantId: 7, userId: 41, role: 'STUDENT' })).toBe('Gimnasio 7 · Usuario 41 · Socio');
  expect(reporterText({})).toBe('Sin sesión iniciada');
});

it('responde al contacto que dejó antes que al de la cuenta', () => {
  const user = { email: 'cuenta@gym.test', phone: '341 555-1234' };
  expect(replyLinks({ contact: 'otra@gym.test', user })).toEqual({ whatsapp: 'https://wa.me/5493415551234', email: 'otra@gym.test' });
  expect(replyLinks({ contact: '351 444-5678', user })).toEqual({ whatsapp: 'https://wa.me/5493514445678', email: 'cuenta@gym.test' });
  expect(replyLinks({ contact: null, user: null })).toEqual({ whatsapp: null, email: null });
});

it('reconoce el navegador', () => {
  expect(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari en iPhone');
  expect(browserName('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Edge en Windows');
});
