import "dotenv/config";
import app from "./app.js";
import { isMercadoPagoConfigured, isProductionRuntime, mercadoPagoConfigProblems } from "./services/mercadoPago.service.js";
import { verifyAppCredentials } from "./services/mercadoPagoAlerts.service.js";

const port = Number(process.env.PORT) || 3000;
const host = "0.0.0.0";

// Mercado Pago mal configurado: en producción la API no arranca, para que el error se vea en el deploy y no
// en el primer cobro de un socio. Fuera de producción solo avisa. Ver MERCADOPAGO.md, "Variables de la API".
const mercadoPagoProblems = mercadoPagoConfigProblems();
if (mercadoPagoProblems.length) {
  const message = `[mercadopago] configuración inválida:\n- ${mercadoPagoProblems.join("\n- ")}`;
  if (isProductionRuntime()) {
    console.error(`${message}\nLa API no arranca en producción con Mercado Pago mal configurado.`);
    process.exit(1);
  }
  console.warn(message);
}

app.listen(port, host, () => {
  console.log(`API corriendo en http://${host}:${port}/`);
  // Credenciales de la app de Mercado Pago: un Client Secret mal cargado se detecta en el deploy, no semanas después
  // cuando fallen las renovaciones. Avisa al equipo de Gymhour y no frena el arranque. Ver MERCADOPAGO.md.
  if (isMercadoPagoConfigured() && !mercadoPagoProblems.length) {
    void verifyAppCredentials("al arrancar la API").then(result => {
      console.log(`[mercadopago] credenciales de la app: ${result === "valid" ? "válidas" : result === "invalid" ? "INVÁLIDAS (se avisó al equipo)" : "no se pudieron verificar"}`);
    });
  }
});
