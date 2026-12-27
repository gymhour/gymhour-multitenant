# gymhour-signal

Registra los errores que sufren los usuarios de Gymhour y los mensajes que mandan sobre ellos. Tiene su propia API y su propia base: sigue funcionando cuando la API de Gymhour, su base o Railway están caídos.

```text
App (Vercel) ── error o mensaje ──> gymhour-signal (Vercel + Neon) ──> mail al equipo
Backoffice ──> API de Gymhour (/platform/errors) ── token privado ──> gymhour-signal
```

| Parte | Dónde está |
|-------|------------|
| Servicio y base | Esta carpeta |
| Detección y botón | `gymhour-frontend/src/signal/` |
| Lectura desde el backoffice | `gymhour-backend/src/services/signal.service.ts` |
| Pantalla Errores | `gymhour-frontend/src/platform/errors/` |

El backoffice depende de la API de Gymhour para el login. Durante una caída no se puede entrar, pero los errores se siguen guardando y los mails salen desde acá.

## Qué se registra

| Situación | Se guarda | Muestra el botón |
|-----------|-----------|------------------|
| Respuesta 500 o mayor | Sí | Sí |
| API sin respuesta | Sí | Sí |
| Pantalla rota | Sí | Sí, con una pantalla para recargar |
| 4xx sin explicación | Sí | Sí |
| 4xx con `message`, `error` o `motivo` | Sí, en Validaciones | No |
| Error de JavaScript que no rompe la pantalla | Sí | No |
| Sesión vencida, suscripción vencida, ingreso de socio rechazado, pedido cancelado | No | No |
| Usuario sin internet | No | No |

- **API sin respuesta:** el navegador no distingue una API caída de una conexión cortada. Si el reporte llega a este servicio, hay internet y la que falla es la API. Si tampoco llega, se descarta.
- **Repetidos:** cada navegador manda el mismo error una vez cada 5 minutos, con la cantidad de veces que pasó.
- **Sin conexión con este servicio:** el reporte queda en el navegador (hasta 20, por 7 días) y se reintenta solo.
- **Botón cerrado:** el mismo error no lo vuelve a mostrar por 30 minutos. En las pantallas de `/ingreso` no aparece nunca.

## Qué datos se guardan

Pantalla, método y ruta del pedido, status, mensaje de la API, navegador, versión, y los IDs de gimnasio y usuario. **Nunca** el cuerpo del pedido, la contraseña, el token ni los parámetros de la URL. Los emails, tokens y números de documento que aparezcan en un mensaje de error se reemplazan.

El nombre y el contacto del usuario no se copian: el backoffice los busca en la base de Gymhour. Los IDs los informa el navegador, así que son orientativos.

Las ocurrencias se borran a los 90 días, con el primer reporte de cada día. Las fallas y los mensajes quedan.

## Mails al equipo

- Cada mensaje de un usuario.
- Una falla nueva, una resuelta que vuelve a ocurrir, o una abierta que vuelve después de un día (una hora si es la API caída).

Hay un tope de 30 mails por hora. Las validaciones y los errores de JavaScript que no rompen la pantalla no mandan mail.

## Desarrollo

```bash
cd gymhour-signal
npm install
npm run dev        # http://localhost:3010, con una base local en .data/
npm test
npm run typecheck
```

No hace falta instalar Postgres. Sin SMTP, los mails se muestran en la consola. Para verlo completo en local:

| Archivo | Variables |
|---------|-----------|
| `gymhour-frontend/.env` | `REACT_APP_SIGNAL_URL=http://localhost:3010` |
| `gymhour-backend/.env` | `SIGNAL_URL=http://localhost:3010` y `SIGNAL_ADMIN_TOKEN=solo-para-desarrollo-local-0123456789` |

Está fuera de los workspaces del monorepo: se instala por separado.

## Puesta en producción

El código se puede mergear antes que nada: sin las variables de los pasos 6 y 7, la app no reporta y la pantalla Errores avisa que falta configurar. Además, así la carpeta ya está en `master` cuando se crea el proyecto de Vercel.

1. **Mergear a `master`.** No hay migraciones en la base de Gymhour.
2. **Neon:** crear un proyecto en AWS São Paulo. En *Connect* están las dos cadenas de conexión: *pooled* (el host lleva `-pooler`) y directa (con *Connection pooling* apagado). En ambas, cambiar `sslmode=require` por `sslmode=verify-full`; si no, el driver muestra una advertencia.
3. **Tablas:** `DATABASE_URL="<cadena directa>" npm run migrate`. Se repite cuando haya migraciones nuevas, antes de desplegar.
4. **Vercel:** proyecto nuevo sobre este repo, con Root Directory `gymhour-signal` y las variables de `.env.example`, solo para Production. El resto sale de `vercel.json`.
5. **Dominio:** por ejemplo `signal.gymhour.app`. Evitar palabras como "error" o "tracking": los bloqueadores de anuncios las frenan. `https://signal.gymhour.app/health` tiene que responder `{"status":"ok"}`.
6. **API de Gymhour (Railway):** `SIGNAL_URL` y `SIGNAL_ADMIN_TOKEN`, y desplegar.
7. **App de gimnasios (Vercel):** `REACT_APP_SIGNAL_URL`, solo en el proyecto de la app, y volver a desplegar: se lee al compilar.

**Probarlo en producción sin afectar a nadie:** en la app, abrir las herramientas del navegador, bloquear el dominio de la API desde la pestaña Red y cambiar de sección. Para ese navegador la API no responde y aparece el botón.

**Apagarlo:** borrar `REACT_APP_SIGNAL_URL` y volver a desplegar la app.

| Variable | Dónde | Para qué |
|----------|-------|----------|
| `DATABASE_URL` | gymhour-signal | Base en Neon, cadena *pooled* |
| `ALLOWED_ORIGINS` | gymhour-signal | Sitios que pueden reportar: `https://portal.gymhour.app` y el de prueba |
| `ADMIN_TOKEN` | gymhour-signal | Lectura desde la API. Mínimo 32 caracteres |
| `ALERT_EMAILS`, `SMTP_*` | gymhour-signal | Mails al equipo |
| `BACKOFFICE_URL` | gymhour-signal | Enlace de los mails |
| `SIGNAL_URL`, `SIGNAL_ADMIN_TOKEN` | API de Gymhour | Lectura para el backoffice. El token es el mismo que `ADMIN_TOKEN` |
| `REACT_APP_SIGNAL_URL` | App de gimnasios | Enciende el registro y el botón |

Para ver la versión en cada error, el proyecto del frontend en Vercel tiene que exponer las variables de sistema (`VERCEL_GIT_COMMIT_SHA`).

## API

| Ruta | Acceso |
|------|--------|
| `POST /v1/reports` | Público, desde `ALLOWED_ORIGINS`. 16 KB por reporte, y por IP cada 10 minutos: 300 reportes y 30 mensajes |
| `GET /v1/admin/summary` | `ADMIN_TOKEN` |
| `GET /v1/admin/groups?view=&tenantId=&page=` | `ADMIN_TOKEN` |
| `GET`, `PATCH /v1/admin/groups/:id` | `ADMIN_TOKEN` |
| `GET /health` | Público |

## Límites conocidos

- Si la app no llega a descargarse, no hay botón.
- No registra errores sin navegador, como los del cron o los webhooks.
