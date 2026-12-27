const MINUTE = 60_000;
const QUEUE = 'gh_signal_queue';
// Payload: { sub: "41", tenantId: 7, role: "ADMIN" }
const TOKEN = `x.${window.btoa(JSON.stringify({ sub: '41', tenantId: 7, role: 'ADMIN' }))}.firma-secreta`;
const failure = (overrides = {}) => ({
  config: { method: 'put', url: '/usuarios/41?token=secreto-url', data: '{"password":"clave-secreta"}', headers: { Authorization: `Bearer ${TOKEN}` } },
  response: { status: 500, data: { message: 'No pudimos guardar.' }, headers: {} }, ...overrides,
});
const network = { config: { method: 'get', url: '/auth/me' }, code: 'ERR_NETWORK' };

let reporter;
let shown;
// jsdom no trae `crypto`.
const cryptoStub = { getRandomValues: bytes => require('crypto').webcrypto.getRandomValues(bytes) };
const flush = async () => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); };
const sent = () => global.fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
const answer = status => global.fetch.mockResolvedValue({ ok: status < 300, status });
const queue = () => JSON.parse(localStorage.getItem(QUEUE)) ?? [];

beforeEach(() => {
  jest.useFakeTimers();
  jest.resetModules();
  localStorage.clear();
  Object.defineProperty(window, 'crypto', { configurable: true, value: cryptoStub });
  process.env.REACT_APP_SIGNAL_URL = 'https://signal.test/';
  global.fetch = jest.fn();
  answer(202);
  reporter = require('./reporter');
  shown = [];
  reporter.subscribeToFailures(item => shown.push(item));
});
afterEach(() => { jest.useRealTimers(); delete process.env.REACT_APP_SIGNAL_URL; });

it('sin REACT_APP_SIGNAL_URL queda apagado', async () => {
  process.env.REACT_APP_SIGNAL_URL = '';
  reporter.reportRequestError(failure());
  await flush();
  expect(global.fetch).not.toHaveBeenCalled();
  expect(shown).toEqual([]);
});

it('manda quién y dónde, y nunca la contraseña, el token ni los parámetros', async () => {
  localStorage.setItem('token', TOKEN);
  reporter.reportRequestError(failure(), { session: true });
  await flush();
  expect(global.fetch.mock.calls[0][0]).toBe('https://signal.test/v1/reports');
  expect(sent()[0].event).toMatchObject({ kind: 'http', method: 'PUT', path: '/usuarios/41', status: 500, userId: 41, tenantId: 7, role: 'ADMIN', repeats: 1 });
  const everything = JSON.stringify(global.fetch.mock.calls);
  ['clave-secreta', 'secreto-url', 'firma-secreta', 'Bearer'].forEach(secret => expect(everything).not.toContain(secret));
});

it('muestra el botón con un 500 aunque el servicio de errores no conteste', async () => {
  global.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
  reporter.reportRequestError(failure());
  await flush();
  expect(shown).toHaveLength(1);
  expect(queue()).toHaveLength(1);
});

it('una validación se registra sin mostrar el botón', async () => {
  reporter.reportRequestError(failure({ response: { status: 400, data: { message: 'Elegí un plan.' }, headers: {} } }));
  await flush();
  expect(sent()).toHaveLength(1);
  expect(shown).toEqual([]);
});

it('manda el mismo error una vez cada cinco minutos, con su cantidad', async () => {
  reporter.reportRequestError(failure());
  reporter.reportRequestError(failure({ config: { method: 'put', url: '/usuarios/9' } }));
  reporter.reportRequestError(failure());
  await flush();
  expect(sent()).toHaveLength(1);
  jest.advanceTimersByTime(5 * MINUTE);
  await flush();
  expect(sent().map(body => body.event.repeats)).toEqual([1, 2]);
  expect(sent()[0].event.id).not.toBe(sent()[1].event.id);
});

it('una falla propia no se escapa ni se reporta a sí misma', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  Object.defineProperty(window, 'crypto', { configurable: true, value: undefined });
  expect(() => reporter.reportRequestError(failure())).not.toThrow();
  await flush();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(global.fetch).not.toHaveBeenCalled();
  warn.mockRestore();
});

it('genera IDs válidos en navegadores sin randomUUID', async () => {
  reporter.reportRequestError(failure());
  await flush();
  expect(sent()[0].event.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

describe('API sin respuesta', () => {
  it('muestra el botón recién cuando el reporte llega: eso confirma que hay internet', async () => {
    reporter.reportRequestError(network);
    expect(shown).toEqual([]);
    await flush();
    expect(shown).toHaveLength(1);
  });

  it('si tampoco sale el reporte, es la conexión de la persona: ni botón ni registro', async () => {
    global.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    reporter.reportRequestError(network);
    await flush();
    expect(shown).toEqual([]);
    expect(queue()).toEqual([]);
    // Y no tapa una caída real que venga después.
    answer(202);
    reporter.reportRequestError(network);
    await flush();
    expect(shown).toHaveLength(1);
  });
});

describe('mensajes', () => {
  const event = { id: 'e1', kind: 'http' };

  it('van junto con el error que los originó', async () => {
    expect(await reporter.sendFeedback(event, { message: 'No me deja guardar', contact: '' })).toBe('sent');
    expect(sent()[0]).toMatchObject({ event, feedback: { message: 'No me deja guardar' } });
  });

  it('si no salen, quedan guardados y se mandan solos una única vez', async () => {
    global.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await reporter.sendFeedback(event, { message: 'Hola' })).toBe('queued');
    answer(202);
    global.fetch.mockClear();
    jest.advanceTimersByTime(30_000);
    await flush();
    expect(sent()).toMatchObject([{ feedback: { message: 'Hola' } }]);
    expect(queue()).toEqual([]);
    jest.advanceTimersByTime(10 * MINUTE);
    await flush();
    expect(sent()).toHaveLength(1);
  });

  it('un rechazo del servicio se informa y no se reintenta', async () => {
    answer(400);
    expect(await reporter.sendFeedback(event, { message: 'Hola' })).toBe('failed');
    expect(queue()).toEqual([]);
  });

  it('con la espera llena se pierden antes los errores que los mensajes', async () => {
    global.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await reporter.sendFeedback(event, { message: 'Importante' });
    for (let index = 0; index < 25; index += 1) {
      reporter.reportRequestError(failure({ config: { method: 'get', url: `/ruta-${'abcdefghijklmnopqrstuvwxyz'[index]}` } }));
      await flush();
    }
    expect(queue()).toHaveLength(20);
    expect(queue()[0].body.feedback.message).toBe('Importante');
  });
});

describe('errores de la pantalla', () => {
  it('una pantalla rota muestra el botón y se registra una sola vez', async () => {
    reporter.startReporter();
    const error = new Error('x is undefined');
    error.stack = `Error: x is undefined\n at ${window.location.origin}/static/js/main.js:1:2`;
    window.dispatchEvent(new ErrorEvent('error', { error, message: error.message }));
    reporter.reportCrash(error, '\n at Cuotas');
    jest.advanceTimersByTime(300);
    await flush();
    expect(sent()).toHaveLength(1);
    expect(sent()[0].event).toMatchObject({ kind: 'crash', message: 'x is undefined' });
    expect(sent()[0].event.stack).toContain('at Cuotas');
    expect(shown).toHaveLength(1);
  });

  it('un error que no rompe la pantalla se registra sin mostrar el botón', async () => {
    reporter.startReporter();
    window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('falló un clic'), filename: `${window.location.origin}/main.js` }));
    jest.advanceTimersByTime(300);
    await flush();
    expect(sent()[0].event).toMatchObject({ kind: 'js', message: 'falló un clic' });
    expect(shown).toEqual([]);
  });
});
