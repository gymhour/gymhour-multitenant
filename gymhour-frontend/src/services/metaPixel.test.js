// Píxel de Meta del portal. En los tests la librería nunca se descarga: se mira lo que queda en la cola de fbq.
const EVENT = { name: 'CuentaCreada', eventId: '11111111-2222-3333-4444-555555555555' };

const load = pixelId => {
  let pixel;
  process.env.REACT_APP_META_PIXEL_ID = pixelId;
  jest.isolateModules(() => { pixel = require('./metaPixel'); });
  return pixel;
};
const calls = () => (window.fbq?.queue ?? []).map(args => [...args]);
const pageViews = () => calls().filter(([method, name]) => method === 'track' && name === 'PageView');
const libraries = () => document.querySelectorAll('script[src="https://connect.facebook.net/en_US/fbevents.js"]');
const visit = url => window.history.pushState({}, '', url);

beforeEach(() => {
  delete window.fbq;
  delete window._fbq;
  document.head.innerHTML = '';
  for (const name of ['_fbc', '_fbp']) document.cookie = `${name}=; max-age=0; path=/`;
  visit('/sign-up');
});
afterAll(() => { delete process.env.REACT_APP_META_PIXEL_ID; });

it('se carga una sola vez, con la lectura automática apagada antes del init', () => {
  const pixel = load('1842510903083973');
  pixel.trackPageView('/sign-up');
  pixel.trackPageView('/onboarding');
  expect(libraries()).toHaveLength(1);
  expect(calls().slice(0, 3)).toEqual([
    ['set', 'autoConfig', false, '1842510903083973'],
    ['init', '1842510903083973'],
    ['track', 'PageView'],
  ]);
  expect(calls().filter(([method]) => method === 'init')).toHaveLength(1);
  // Sin lo primero la librería mandaría otro PageView en cada cambio de ruta; sin lo segundo, descartaría los nuestros.
  expect(window.fbq.disablePushState).toBe(true);
  expect(window.fbq.allowDuplicatePageViews).toBe(true);
});

it('manda un PageView por ruta, sin duplicar la misma', () => {
  const pixel = load('1842510903083973');
  // StrictMode ejecuta dos veces cada efecto en desarrollo.
  ['/sign-up', '/sign-up', '/sign-up/', '/onboarding', '/onboarding', '/sign-up'].forEach(path => pixel.trackPageView(path));
  expect(pageViews()).toHaveLength(3);
});

it('no se carga en el resto del portal ni en las páginas con un token en la URL', () => {
  const pixel = load('1842510903083973');
  ['/', '/verify-email', '/reset-password', '/mi-gym/reset-password', '/admin/inicio', '/admin/usuarios', '/alumno/cuotas', '/entrenador/inicio', '/sign-up-otro']
    .forEach(path => pixel.trackPageView(path));
  expect(libraries()).toHaveLength(0);
  expect(window.fbq).toBeUndefined();
});

it('al pasar del onboarding al panel no manda nada más, y la librería queda callada', () => {
  const pixel = load('1842510903083973');
  const events = () => calls().filter(([method]) => method !== 'set');
  const silenced = () => calls().filter(([, option]) => option === 'trackSingleOnly').map(args => args[2]).pop();
  pixel.trackPageView('/onboarding');
  const before = events().length;
  pixel.trackPageView('/admin/inicio');
  pixel.trackPageView('/admin/usuarios');
  expect(events()).toHaveLength(before);
  // Si no, al volver con "Atrás" desde otro sitio la librería manda sola un PageView del panel.
  expect(silenced()).toBe(true);
  pixel.trackPageView('/onboarding');
  expect(silenced()).toBe(false);
  expect(pageViews()).toHaveLength(2);
});

it('los eventos de la cuenta llevan el event_id del backend', () => {
  const pixel = load('1842510903083973');
  pixel.trackAccountEvent(EVENT);
  pixel.trackAccountEvent({ name: 'CompleteRegistration', eventId: 'otro-id' });
  expect(calls().slice(-2)).toEqual([
    ['trackCustom', 'CuentaCreada', {}, { eventID: EVENT.eventId }],
    ['track', 'CompleteRegistration', {}, { eventID: 'otro-id' }],
  ]);
});

it('si el backend no confirmó el evento, no manda nada', () => {
  const pixel = load('1842510903083973');
  [null, undefined, { name: 'CompleteRegistration' }].forEach(event => pixel.trackAccountEvent(event));
  expect(window.fbq).toBeUndefined();
});

it('identifica a la persona una sola vez, con los datos sin hashear', () => {
  const pixel = load('1842510903083973');
  pixel.trackPageView('/sign-up');
  pixel.identifyAccount({ email: undefined, accountId: undefined });
  pixel.identifyAccount({ email: 'ana@gym.test', accountId: 35 });
  pixel.identifyAccount({ email: 'ana@gym.test', accountId: 35 });
  expect(calls().filter(([method]) => method === 'init')).toEqual([
    ['init', '1842510903083973'],
    ['init', '1842510903083973', { em: 'ana@gym.test', external_id: '35' }],
  ]);
});

it('guarda el clic del anuncio y se lo pasa al backend', () => {
  const pixel = load('1842510903083973');
  document.cookie = '_fbp=fb.1.1797785256101.123; path=/';
  visit('/sign-up?fbclid=IwAR0_aBc-XyZ');
  pixel.trackPageView('/sign-up');
  const { fbp, fbc } = pixel.adTracking();
  expect(fbp).toBe('fb.1.1797785256101.123');
  expect(fbc).toMatch(/^fb\.1\.\d{13}\.IwAR0_aBc-XyZ$/);
  // El mismo clic no se vuelve a guardar; uno nuevo lo reemplaza.
  pixel.trackPageView('/onboarding');
  pixel.trackPageView('/sign-up');
  expect(pixel.adTracking().fbc).toBe(fbc);
  visit('/sign-up?fbclid=OtroClic');
  pixel.trackPageView('/onboarding');
  expect(pixel.adTracking().fbc).toMatch(/\.OtroClic$/);
});

it('ignora un fbclid con caracteres raros', () => {
  const pixel = load('1842510903083973');
  visit(`/sign-up?fbclid=${encodeURIComponent('x; domain=.otro.com')}`);
  pixel.trackPageView('/sign-up');
  expect(pixel.adTracking()).toEqual({});
});

it('sin el ID configurado no carga nada, y un error del píxel no llega a la pantalla', () => {
  const off = load('');
  off.trackPageView('/sign-up');
  off.identifyAccount({ email: 'ana@gym.test', accountId: 35 });
  off.trackAccountEvent(EVENT);
  expect(libraries()).toHaveLength(0);

  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const broken = load('1842510903083973');
  window.fbq = () => { throw new Error('roto'); };
  expect(() => broken.trackAccountEvent(EVENT)).not.toThrow();
  warn.mockRestore();
});
