import { filterFields, filterSummary, followUpText, gymTitle, shortDate, subscriptionDetail, whatsappLink } from './crmFormat';

const params = value => new URLSearchParams(value);
const field = key => filterFields([{ id: 7, kind: 'TAG', name: 'Interesado', color: 'green' }]).find(item => item.key === key);

test('describe la suscripción y marca lo urgente', () => {
  expect(subscriptionDetail({ stage: 'TRIAL', daysLeft: 0 })).toEqual({ text: 'Termina hoy', urgent: true });
  expect(subscriptionDetail({ stage: 'TRIAL', daysLeft: 1 }).text).toBe('Queda 1 día');
  expect(subscriptionDetail({ stage: 'TRIAL', daysLeft: 8 })).toEqual({ text: 'Quedan 8 días', urgent: false });
  expect(subscriptionDetail({ stage: 'TRIAL_ENDED', daysLeft: -1, hadTrial: true }).text).toBe('Hace 1 día');
  expect(subscriptionDetail({ stage: 'TRIAL_ENDED', daysLeft: -1, hadTrial: false }).text).toBe('Se registró sin prueba');
});

test('una fecha sin hora no se corre de día', () => {
  expect(shortDate('2020-03-01')).toMatch(/^1 /);
  expect(followUpText({ on: '2020-03-01', daysUntil: -4 })).toBe('Atrasado 4 días');
});

test('arma el enlace de WhatsApp para Argentina y para números internacionales', () => {
  expect(whatsappLink('0341 15 555-0101')).toBe('https://wa.me/5493415550101');
  expect(whatsappLink('+598 99 123 456')).toBe('https://wa.me/59899123456');
  expect(whatsappLink('555 0101')).toBe('');
  expect(whatsappLink(null)).toBe('');
});

test('sin nombre propio, el gimnasio se identifica por su mail', () => {
  expect(gymTitle({ named: false, name: 'Mi gimnasio', contact: { email: 'a@b.c' } })).toBe('a@b.c');
  expect(gymTitle({ named: true, name: 'Box Sur', contact: { email: 'a@b.c' } })).toBe('Box Sur');
});

test('resume los filtros aplicados', () => {
  expect(filterSummary(field('tag'), params('tag=7,none'))).toBe('Interesado, Sin etiquetas');
  expect(filterSummary(field('tag'), params('tag=99'))).toBe('eliminada');
  expect(filterSummary(field('stage'), params(''))).toBeNull();
});
