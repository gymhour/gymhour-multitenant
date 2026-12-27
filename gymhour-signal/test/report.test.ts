import { describe, expect, it } from 'vitest';
import { normalizePath, parseReport, scrub } from '../src/report.js';
import { httpEvent, message } from './helpers.js';

const parse = (event: Record<string, unknown>, feedback?: Record<string, unknown>) => parseReport({ event, feedback }, 'Safari');
const print = (overrides: Record<string, unknown>) => parse(httpEvent(overrides)).event.fingerprint;

describe('huella', () => {
  it('junta el mismo endpoint con otro ID, otro parámetro u otro mensaje', () => {
    const base = print({});
    expect(print({ path: '/cuotas/9?mes=2026-12' })).toBe(base);
    expect(print({ message: 'Otro texto' })).toBe(base);
  });

  it('separa por método, endpoint y status', () => {
    expect(new Set([print({}), print({ method: 'PUT' }), print({ path: '/planes/183' }), print({ status: 503 })]).size).toBe(4);
  });

  it('separa las validaciones por mensaje, sin contar los números', () => {
    const validation = (text: string) => print({ status: 400, message: text });
    expect(validation('Hay 3 horarios sin cupo')).toBe(validation('Hay 12 horarios sin cupo'));
    expect(validation('Elegí un plan válido.')).not.toBe(validation('Completá los campos.'));
  });

  it('una caída de la API es un solo error, sin importar el pedido', () => {
    const network = (path: string) => parse({ ...httpEvent(), kind: 'network', path }).event;
    expect(network('/cuotas').fingerprint).toBe(network('/auth/me').fingerprint);
    expect(network('/cuotas')).toMatchObject({ endpoint: null, path: '/cuotas', message: 'La API no responde' });
  });
});

describe('severidad', () => {
  it.each([
    [400, true, 'VALIDATION'], [409, true, 'VALIDATION'], [404, false, 'FAILURE'], [500, true, 'FAILURE'], [503, true, 'FAILURE'],
  ])('%i con explicación %s es %s', (status, explained, severity) => {
    expect(parse(httpEvent({ status, explained })).event.severity).toBe(severity);
  });
});

describe('limpieza de datos', () => {
  it('normaliza IDs, fechas y tokens de la ruta', () => {
    expect(normalizePath('/cuotas/183/pay?x=1')).toBe('/cuotas/:id/pay');
    expect(normalizePath('https://api.test/turnos/2026-12-27/')).toBe('/turnos/:id');
    expect(normalizePath('/usuarios/ana%40gym.test')).toBe('/usuarios/:id');
    expect(normalizePath('/')).toBe('/');
  });

  it('saca emails, tokens, documentos y parámetros de URL', () => {
    expect(scrub('ana@gym.test con DNI 30111222')).toBe('[email] con DNI [número]');
    expect(scrub('eyJhbGci.eyJzdWIi.firma')).toBe('[token]');
    expect(scrub('https://portal.test/reset-password?token=abc falló')).toBe('https://portal.test/reset-password falló');
  });

  it('no guarda el token de la pantalla ni pierde las columnas del stack', () => {
    const { event } = parse({ ...httpEvent(), kind: 'crash', message: 'x is undefined', screen: '/reset-password?token=secreto',
      stack: 'TypeError: x\n at Foo (https://portal.test/static/js/main.js?v=1:2:1834211)' });
    expect(event.screen).toBe('/reset-password');
    expect(event.stack).toContain('main.js:2:1834211');
  });

  it('no toca lo que escribió la persona', () => {
    const { feedback } = parse(httpEvent(), message({ message: 'Soy ana@gym.test, DNI 30111222', contact: '341 555-0000' }));
    expect(feedback).toMatchObject({ message: 'Soy ana@gym.test, DNI 30111222', contact: '341 555-0000' });
  });
});

describe('validación', () => {
  it.each([
    ['sin evento', {}], ['tipo desconocido', { event: httpEvent({ kind: 'otro' }) }], ['ID que no es UUID', { event: httpEvent({ id: '1' }) }],
    ['status que no es error', { event: httpEvent({ status: 200 }) }], ['mensaje vacío', { event: httpEvent(), feedback: message({ message: '  ' }) }],
    ['mensaje de más de 2.000 caracteres', { event: httpEvent(), feedback: message({ message: 'a'.repeat(2_001) }) }],
  ])('rechaza un reporte %s', (_name, body) => { expect(() => parseReport(body, null)).toThrow(); });

  it('usa la hora de llegada si el reloj del navegador está mal', () => {
    const now = new Date('2026-12-27T15:00:00Z');
    const at = (occurredAt: string) => parseReport({ event: httpEvent({ occurredAt }) }, null, now).event.occurredAt.toISOString();
    expect(at('2026-12-27T14:00:00Z')).toBe('2026-12-27T14:00:00.000Z');
    expect(at('2031-01-01T00:00:00Z')).toBe(now.toISOString());
    expect(at('2020-01-01T00:00:00Z')).toBe(now.toISOString());
  });
});
