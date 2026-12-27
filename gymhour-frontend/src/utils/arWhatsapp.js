// Normaliza un teléfono argentino al formato que espera wa.me: "54 9" + (área + abonado).
// Contempla +54 / 0054, el código de país 54, el prefijo de larga distancia 0,
// el "9" de móvil y el "15" heredado que queda entre el área y el número.
export const normalizeArWhatsapp = tel => {
  let d = String(tel ?? '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);   // salida internacional (00)
  if (d.startsWith('54')) d = d.slice(2);   // código de país
  if (d.startsWith('9')) d = d.slice(1);    // prefijo de móvil (se re-agrega al final)
  if (d.startsWith('0')) d = d.slice(1);    // prefijo de larga distancia
  if (d.length > 10) {
    // Quita el "15" que queda entre el código de área (2, 3 o 4 dígitos) y el abonado.
    const m = d.match(/^(11|\d{3}|\d{4})15(\d+)$/);
    if (m && (m[1] + m[2]).length === 10) d = m[1] + m[2];
  }
  if (d.length !== 10) return '';            // no parece un número argentino válido
  if (d.startsWith('15')) return '';         // "15" suelto sin código de área: ambiguo, no se puede resolver
  return `549${d}`;
};

export const buildWhatsappLink = tel => {
  const num = normalizeArWhatsapp(tel);
  return num ? `https://wa.me/${num}` : '';
};
