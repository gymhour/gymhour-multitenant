import { classifyRequestError, isForeignScriptError } from './classify';

const failed = (status, data, url = '/cuotas/183?mes=2026-12') => ({ config: { method: 'post', url }, response: { status, data, headers: { 'x-railway-request-id': 'req-1' } } });

describe('pedidos fallidos', () => {
  it.each([
    ['500 con mensaje', failed(500, { message: 'No pudimos guardar.' }), true],
    ['503 de la autenticación, que usa `error`', failed(503, { error: 'No pudimos validar tu sesión.' }), true],
    ['404 sin explicación', failed(404, 'Ruta no encontrada'), true],
    ['429 del límite de pedidos', failed(429, 'Demasiadas peticiones'), true],
    ['400 vacío', failed(400, ''), true],
    ['400 con mensaje', failed(400, { message: 'Elegí un plan válido.' }), false],
    ['409 con motivo', failed(409, { motivo: 'Ya tiene un turno.' }), false],
    ['400 con lista de errores', failed(400, { errors: [{ fila: 2 }] }), false],
    ['400 de una descarga', failed(400, new Blob(['{}'], { type: 'application/json' })), false],
  ])('%s', (_name, error, show) => {
    expect(classifyRequestError(error)).toMatchObject({ kind: 'http', method: 'POST', path: '/cuotas/183', show, requestId: 'req-1' });
  });

  it('sin respuesta y con internet, la API no responde', () => {
    const error = { config: { url: '/auth/me' }, code: 'ERR_NETWORK' };
    expect(classifyRequestError(error)).toMatchObject({ kind: 'network', method: 'GET', show: true });
    expect(classifyRequestError(error, { online: false })).toBeNull();
    expect(classifyRequestError(error, { leaving: true })).toBeNull();
  });

  it.each([
    ['sesión vencida', failed(401, { error: 'Token vencido' }), { session: true }],
    ['suscripción vencida', failed(403, { code: 'SUBSCRIPTION_REQUIRED', message: 'Renová' }), { session: true }],
    ['ingreso rechazado', failed(404, { permitido: false, resultado: 'DENEGADO_NO_EXISTE', motivo: 'El DNI no pertenece a ningún alumno.' }), {}],
    ['pedido cancelado', { config: { url: '/x' }, code: 'ERR_CANCELED' }, {}],
    ['pedido cortado al cambiar de página', { config: { url: '/x' }, code: 'ECONNABORTED', message: 'Request aborted' }, {}],
    ['cancelación por token vencido, sin config', { message: 'Token expirado', __CANCEL__: true }, {}],
  ])('no registra: %s', (_name, error, options) => { expect(classifyRequestError(error, options)).toBeNull(); });

  it('un login con datos incorrectos es una validación', () => {
    expect(classifyRequestError(failed(401, { message: 'Email o contraseña incorrectos.' }))).toMatchObject({ status: 401, show: false });
  });
});

describe('errores de scripts', () => {
  it('descarta extensiones, terceros y avisos inofensivos', () => {
    expect(isForeignScriptError({ message: 'x', stack: 'Error: x\n at chrome-extension://abc/content.js:1:2' })).toBe(true);
    expect(isForeignScriptError({ message: 'x' }, 'https://connect.facebook.net/fbevents.js')).toBe(true);
    expect(isForeignScriptError('Script error.')).toBe(true);
    expect(isForeignScriptError('ResizeObserver loop completed with undelivered notifications.')).toBe(true);
  });

  it('conserva los propios', () => {
    expect(isForeignScriptError({ message: 'x is undefined', stack: `TypeError: x\n at ${window.location.origin}/static/js/main.js:2:9` })).toBe(false);
  });
});
