# Medición para Meta Ads: píxel y API de Conversiones

Gymhour le informa a Meta los registros y lo que hace cada gimnasio después, para que las campañas puedan optimizar por registros reales.

- **Píxel (dataset):** `1842510903083973`, "Pixel gymhourapp". Es el único que se usa, en todos los dominios.
- **Píxel del navegador:** en la landing (`gymhour.app`) y en el registro del portal (`portal.gymhour.app`).
- **API de Conversiones:** desde el backend, con la Graph API `v27.0`.

| Parte | Archivo |
|---|---|
| Backend | `src/services/metaEvents.service.ts` |
| Portal | `gymhour-frontend/src/services/metaPixel.js` |
| Landing (repo `gymhour-web-new`) | `src/metaPixel.js` |

Son los únicos tres lugares que hablan con Meta. Para sumar un evento se agrega ahí y se llama desde donde se confirma la acción.

## Eventos

| Evento | Cuándo | Desde dónde se dispara | Envía | Cuántas veces |
|---|---|---|---|---|
| `PageView` | Se abre una página o cambia la ruta | Landing: todas. Portal: `/sign-up` y `/onboarding` | Navegador | Siempre |
| `Contact` | Clic en un botón de WhatsApp de la landing | Encabezado, botón flotante, "Hablar con ventas", promo y página de contacto | Navegador | Siempre |
| `Lead` | El formulario de la promo se envió bien | Landing, `PROMO15_3M` | Navegador | Siempre |
| `CuentaCreada` | El alta con email y contraseña quedó creada | `registerTenant` | Navegador y servidor | 1 por gimnasio |
| `CompleteRegistration` | "Finalizar configuración" respondió bien por primera vez | `completeOnboarding` | Navegador y servidor | 1 por gimnasio |
| `ConectoMercadoPago` | Conectó Mercado Pago por primera vez | `oauthCallback` | Servidor | 1 por gimnasio |
| `ImportoSocios` | Pasó de 10 alumnos | `createUser` e `importUsers` | Servidor | 1 por gimnasio |
| `Subscribe` | Se acreditó un pago de la membresía | `confirmCard`, `creditTransferOrder`, `processRenewalPayment`, `resolveUnlinkedSubscription` y `linkUnlinkedPayment` | Servidor | 1 por pago |

- `CompleteRegistration` es el evento por el que optimiza la campaña.
- "Cuenta" es gimnasio: si alguien registra un segundo gimnasio, cuenta de nuevo.
- `ImportoSocios` cuenta solo alumnos: ni entrenadores, ni administradores, ni el dueño. Un gimnasio anterior a la medición que ya tenía más de 10 no lo manda.
- `Subscribe` lleva `value` y `currency: "ARS"`. El proporcional que se paga al subir de plan no cuenta.
- Las renovaciones van con `action_source: "system_generated"`, que es como Meta define los cobros automáticos. El resto va con `website`. Si no hay un navegador guardado (gimnasios anteriores a la medición), el primer pago también va como `system_generated`, porque `website` lo exige.

## Cómo no se repiten

1. La acción se confirma en la base.
2. El backend reserva el evento en `MetaEvent`. Su `id` es el `event_id`, y la clave única (`<gimnasio>:<evento>`, más el ID del pago en `Subscribe`) impide reservarlo dos veces, aunque lleguen dos pedidos juntos.
3. En `CuentaCreada` y `CompleteRegistration`, la respuesta trae `metaEvent: { name, eventId }`. El portal manda el mismo evento con ese `eventID`.
4. Meta recibe los dos con el mismo nombre y el mismo ID, y cuenta uno.

Si la respuesta trae `metaEvent: null`, el portal no manda nada.

## Datos que se envían

- **Con hash SHA-256:** email, celular, nombre, apellido, país (`ar`) e ID del gimnasio (`external_id`). Son los de la persona que creó la cuenta, el primer administrador.
- **Sin hash, como pide Meta:** IP, navegador, `fbp` y `fbc`.
- **Celular:** se normaliza a `549` + código de área + número. Si no se puede armar con seguridad, el evento sale sin ese dato.
- **IP:** la primera pública de `x-forwarded-for`, porque la API está detrás del proxy de Railway. En local no hay ninguna.
- **En el navegador:** el píxel recibe solo el email y el ID, y los hashea él. Su librería acepta estos datos una sola vez por carga de página, así que el celular y el nombre van por el servidor.
- **Nunca** se mandan datos de los socios.

La política de privacidad de la landing lo informa en "Servicios externos".

## De qué anuncio vino

1. El anuncio abre la landing con `?fbclid=`. La landing lo guarda en la cookie `_fbc` con el formato de Meta (`fb.1.<milisegundos>.<fbclid>`), para todo `.gymhour.app` y por 90 días.
2. El portal lee `_fbp` y `_fbc` y se las manda al backend en el registro y en el onboarding. Van en el cuerpo del pedido porque la API no usa cookies.
3. Quedan en `MetaAttribution`, con la IP y el navegador. Los eventos posteriores las usan, también los pagos que avisa Rebill sin nadie navegando.

## Envío

- Sale después de confirmar la acción y nadie lo espera. Tiene 3 segundos de límite y un reintento, con el mismo `event_id`.
- Si Meta falla, si falta la migración o si falta una variable, el registro y los pagos siguen igual. Solo queda en el log.
- El log es `[meta] evento enviado`, con `event_name`, `event_id` y `events_received`. Si Meta lo rechaza, `[meta] evento rechazado` con el motivo. Nunca lleva datos personales ni el token.
- `MetaEvent.status` guarda el resultado: `ENVIADO`, `FALLIDO`, `OMITIDO` (sin token) o `PENDIENTE`.
- El cron espera los envíos antes de terminar, porque acredita renovaciones.

## El píxel en el navegador

- **En el portal solo corre en `/sign-up` y `/onboarding`.** Al resto entran socios y entrenadores, y `/verify-email` y `/reset-password` llevan un token en la URL que terminaría en Meta.
- **`autoConfig` va apagado antes del `init`.** Si no, el píxel lee formularios y clics por su cuenta.
- **`disablePushState` y `allowDuplicatePageViews` van en `true`.** Sin lo primero, la librería manda otro PageView en cada cambio de ruta. Sin lo segundo, descarta todos los PageView después del primero.
- **`trackSingleOnly` se prende al salir de las páginas medidas del portal.** La librería sigue cargada en el panel y, si la persona vuelve con "Atrás" desde otro sitio, manda un PageView por su cuenta.
- **Política de seguridad:** `gymhour-frontend/vercel.json` habilita `https://connect.facebook.net`. En local no se aplica, así que se prueba en una vista previa de Vercel.

No hay que crear reglas en el Administrador de eventos ("Herramienta de configuración de eventos"): mandan eventos falsos que no se ven en el código. El `Lead` falso del píxel viejo salía de ahí.

## Variables

| Variable | Dónde | Si falta |
|---|---|---|
| `META_PIXEL_ID` | API y cron | La medición del servidor queda apagada |
| `META_CAPI_ACCESS_TOKEN` | API y cron. Nunca en el frontend | El servidor no manda eventos. El navegador sí |
| `META_TEST_EVENT_CODE` | Solo para probar. **No va en producción** | Los eventos van sin código de prueba |
| `REACT_APP_META_PIXEL_ID` | Build del portal | El portal no carga el píxel |
| `VITE_META_PIXEL_ID` | Build de la landing | La landing no carga el píxel |
| `VITE_PORTAL_URL` | Build de la landing | Los botones de registro van a `https://portal.gymhour.app` |

El cron de Railway necesita las mismas que la API: acredita renovaciones.

## Base de datos

Migración `20261220000100_meta_events`. Solo agrega las tablas `MetaEvent` y `MetaAttribution`; las dos se borran con el gimnasio. Se aplica antes de desplegar.

## Probar

**Los eventos de prueba cuentan como reales.** Meta no los descarta, ni con `META_TEST_EVENT_CODE`. Conviene probar antes de lanzar una campaña y con pocos registros.

1. Cargar `META_TEST_EVENT_CODE` con el código de "Probar eventos".
2. Entrar a la landing con `?fbclid=prueba123`, tocar "Empezar prueba gratis", crear la cuenta y completar el onboarding.
3. En el navegador, con Meta Pixel Helper, mirar el `eventID` de `CuentaCreada` y `CompleteRegistration`.
4. En el log de la API, buscar `[meta] evento enviado`: el `event_id` tiene que ser el mismo.
5. En "Probar eventos", cada uno aparece una vez por el navegador y otra por el servidor, y figura como deduplicado.
6. Volver a entrar a `/onboarding` y guardar: no tiene que salir otro `CompleteRegistration`.
7. Importar 11 alumnos: sale `ImportoSocios`. Importar más: no sale de nuevo.

**En local**, cada proyecto en su terminal de PowerShell (los dos primeros, desde la raíz de este repo). El backend usa la base del `.env`: antes hay que mirar a cuál apunta.

```powershell
npm run dev:backend
$env:PORT="3001"; $env:REACT_APP_META_PIXEL_ID="1842510903083973"; npm run dev:frontend
$env:VITE_PORTAL_URL="http://localhost:3001"; $env:VITE_META_PIXEL_ID="1842510903083973"; npm run dev
```

**En las vistas previas de Vercel** la landing y el portal están en dominios distintos, así que la cookie del anuncio no pasa de una al otro. Para probar la atribución hay que entrar directo a `/sign-up?fbclid=prueba123`.

## Tests

| Archivo | Qué cubre |
|---|---|
| `test/metaEvents.test.ts` | Datos, hash, deduplicación, reintentos, logs y que nunca rompe el registro |
| `test/metaEventsWiring.test.ts` | Alta manual de un usuario y vuelta de Mercado Pago |
| `test/billingFlow.test.ts`, `test/unlinkedPayments.test.ts` | Un `Subscribe` por pago, por cualquier camino |
| `gymhour-frontend/src/services/metaPixel.test.js` | Píxel del portal: rutas, cookies e identificación |
| `gymhour-frontend/src/Pages/Auth/registrationEvents.test.jsx` | Registro y onboarding: cuándo se informa y con qué ID |

La landing no tiene tests automáticos.
