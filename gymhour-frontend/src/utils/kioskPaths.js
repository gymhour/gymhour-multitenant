// Pantallas tipo kiosco (ingreso de socios): las usa cualquiera que pase, así que no llevan botones flotantes.
const KIOSK_PATHS = [/\/ingreso\/?$/];

export const isKioskPath = pathname => KIOSK_PATHS.some(pattern => pattern.test(pathname));
