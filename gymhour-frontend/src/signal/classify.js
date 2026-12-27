// Qué pasó con un pedido fallido y si corresponde mostrar el botón "Detectamos un error".
// La tabla completa está en gymhour-signal/README.md.

const hasText = value => typeof value === 'string' && value.trim() !== '';

// La API ya le explicó a la persona qué corregir. Un Blob JSON es la respuesta de error de una descarga.
const isExplained = data => {
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.type.includes('json');
  if (!data || typeof data !== 'object') return false;
  return [data.message, data.error, data.motivo].some(hasText) || Array.isArray(data.errors);
};

// Al salir de la página el navegador corta los pedidos en curso, y axios los informa como un error más.
const isAborted = error => error.code === 'ERR_CANCELED' || error.__CANCEL__ === true
  || (error.code === 'ECONNABORTED' && /aborted/i.test(error.message || ''));

// `session`: el pedido iba con el token de la persona. Ahí un 401 es una sesión vencida; en el login, datos incorrectos.
// Devuelve null si no hay nada para registrar.
export const classifyRequestError = (error, { session = false, online = true, leaving = false } = {}) => {
  if (!error?.config || isAborted(error) || leaving) return null;
  const request = {
    method: String(error.config.method || 'get').toUpperCase(),
    path: String(error.config.url || '').replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, ''),
  };
  if (!error.response) return online ? { kind: 'network', ...request, message: 'Sin respuesta', show: true } : null;

  const { status, data, headers } = error.response;
  if (status < 400) return null;
  if (session && status === 401) return null;
  if (data?.code === 'SUBSCRIPTION_REQUIRED') return null;
  // Ingreso de un socio rechazado (cuota vencida, DNI inexistente): es el resultado normal del control, no un error.
  if (data?.permitido === false) return null;

  const explained = isExplained(data);
  return {
    kind: 'http', ...request, status, explained,
    message: [data?.message, data?.error, data?.motivo].find(hasText) || `Error ${status}`,
    requestId: headers?.['x-railway-request-id'],
    show: status >= 500 || !explained,
  };
};

// Errores que no son de Gymhour: extensiones del navegador, scripts de terceros y avisos inofensivos.
export const isForeignScriptError = (error, filename = '') => {
  const message = String(error?.message ?? error ?? '');
  if (!message || /^Script error\.?$/i.test(message) || /ResizeObserver loop/i.test(message)) return true;
  const origin = window.location.origin;
  const source = filename || String(error?.stack || '').match(/(?:https?|[a-z-]+-extension):\/\/[^\s)]+/i)?.[0] || '';
  return Boolean(source) && !source.startsWith(origin);
};
