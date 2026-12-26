import { supportWhatsAppLink } from '../../utils/supportWhatsApp';

export const subscriptionLink = tenant => {
  const message = `Hola, soy administrador de ${tenant?.name || 'mi gimnasio'} (${tenant?.slug || ''}). Necesito ayuda con el pago de Gymhour o tengo una consulta sobre mi suscripción.`;
  return supportWhatsAppLink(message);
};
