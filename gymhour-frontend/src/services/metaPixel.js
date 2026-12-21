// Píxel de Meta del portal. Es el único lugar que lo carga y manda eventos desde el navegador.
// Ver gymhour-backend/META_EVENTS.md.
//
// Solo corre en el registro y el onboarding. Al resto del portal entran socios y entrenadores, y algunas páginas
// llevan un token en la URL (/verify-email, /reset-password) que terminaría en Meta. Los demás eventos salen del backend.

const PIXEL_ID = (process.env.REACT_APP_META_PIXEL_ID || '').trim();
const TRACKED_PATHS = ['/sign-up', '/onboarding'];
// El resto de los eventos son personalizados.
const STANDARD_EVENTS = ['CompleteRegistration'];
const AD_CLICK_DAYS = 90;

let started = false;
let identified = false;
let lastPath = null;

// La medición nunca puede romper el registro: un error acá no sale del módulo.
const safely = action => {
  if (!PIXEL_ID) return;
  try { action(); } catch (error) { console.warn('[meta] píxel no disponible'); }
};

// El código base de Meta, sin script en línea: así la política de seguridad del portal solo habilita su dominio.
const installLibrary = () => {
  if (window.fbq) return;
  const fbq = (...args) => {
    if (fbq.callMethod) fbq.callMethod(...args);
    else fbq.queue.push(args);
  };
  Object.assign(fbq, { push: fbq, loaded: true, version: '2.0', queue: [] });
  // En una app de una sola página, la librería manda sola un PageView en cada cambio de ruta. Se apaga: los manda
  // trackPageView. Y sin lo segundo descarta todos los PageView después del primero.
  fbq.disablePushState = true;
  fbq.allowDuplicatePageViews = true;
  window.fbq = fbq;
  if (!window._fbq) window._fbq = fbq;
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://connect.facebook.net/en_US/fbevents.js';
  document.head.appendChild(script);
};

const start = () => {
  if (started) return;
  started = true;
  installLibrary();
  // Sin esto, el píxel lee formularios y clics por su cuenta. Va antes del init.
  window.fbq('set', 'autoConfig', false, PIXEL_ID);
  window.fbq('init', PIXEL_ID);
};

const readCookie = name => document.cookie.split('; ')
  .find(item => item.startsWith(`${name}=`))?.slice(name.length + 1) || '';

// Si la persona llegó desde un anuncio (?fbclid=), guarda el clic en la cookie de Meta. Vale para todo gymhour.app,
// así sobrevive el paso de la landing al portal, y funciona aunque un bloqueador frene la librería.
const rememberAdClick = () => {
  const fbclid = new URLSearchParams(window.location.search).get('fbclid');
  if (!fbclid || !/^[\w.-]{1,450}$/.test(fbclid) || readCookie('_fbc').endsWith(`.${fbclid}`)) return;
  const { hostname, protocol } = window.location;
  document.cookie = [
    `_fbc=fb.1.${Date.now()}.${fbclid}`, 'path=/', `max-age=${AD_CLICK_DAYS * 24 * 60 * 60}`, 'samesite=lax',
    ...(/(^|\.)gymhour\.app$/.test(hostname) ? ['domain=.gymhour.app'] : []),
    ...(protocol === 'https:' ? ['secure'] : []),
  ].join('; ');
};

// Una por cada página medida que se abre. La misma ruta dos veces seguidas no cuenta de nuevo.
export const trackPageView = pathname => safely(() => {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === lastPath) return;
  lastPath = path;
  const tracked = TRACKED_PATHS.includes(path);
  // Fuera de las páginas medidas se calla la librería, que sigue cargada: si la persona sale del panel (por ejemplo, a
  // Mercado Pago) y vuelve con "Atrás", manda un PageView por su cuenta.
  if (started) window.fbq('set', 'trackSingleOnly', !tracked, PIXEL_ID);
  if (!tracked) return;
  rememberAdClick();
  start();
  window.fbq('track', 'PageView');
});

// Coincidencia avanzada: quién es la persona, una vez que creó la cuenta. El píxel hashea los datos solo.
// La librería acepta estos datos una sola vez por carga de página, así que el celular y el nombre, que se cargan
// después, viajan en el evento del backend.
export const identifyAccount = ({ email, accountId }) => safely(() => {
  if (identified || !email || !accountId) return;
  identified = true;
  start();
  window.fbq('init', PIXEL_ID, { em: email, external_id: String(accountId) });
});

// Evento confirmado por el backend. Lleva su mismo event_id, y Meta cuenta los dos como uno solo.
export const trackAccountEvent = metaEvent => safely(() => {
  if (!metaEvent?.eventId) return;
  start();
  window.fbq(STANDARD_EVENTS.includes(metaEvent.name) ? 'track' : 'trackCustom', metaEvent.name, {}, { eventID: metaEvent.eventId });
});

// Cookies de Meta que el backend necesita para atribuir el registro al anuncio.
export const adTracking = () => Object.fromEntries(
  [['fbp', readCookie('_fbp')], ['fbc', readCookie('_fbc')]].filter(([, value]) => value),
);
