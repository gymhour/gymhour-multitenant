// Número de soporte de Gymhour (código de país incluido, sin "+").
export const SUPPORT_PHONE = '5493415936396';

export const supportWhatsAppLink = (message) =>
  `https://wa.me/${SUPPORT_PHONE}?text=${encodeURIComponent(message)}`;
