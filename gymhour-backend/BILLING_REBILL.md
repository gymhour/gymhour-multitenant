# Suscripción de Gymhour

## Recorrido

1. El gimnasio se registra y recibe 14 días de prueba.
2. Al vencer, el administrador ve el catálogo calculado según sus alumnos activos y elige plan y medio de pago.
3. Tarjeta: al iniciar la compra, Gymhour crea en Rebill un plan propio de la orden, con el nombre del gimnasio, y el checkout cobra con ese plan (`plan-id`). El checkout crea una suscripción recurrente. Gymhour confirma el primer pago contra la API de Rebill y guarda el vencimiento. Los pagos automáticos posteriores llegan por webhook firmado (`payment.created` o `payment.updated`, porque Rebill puede crear el cobro pendiente y aprobarlo después) y extienden el acceso una sola vez por pago. Si el aviso se pierde, los acredita la [conciliación diaria](#conciliación-diaria).
4. Transferencia: Rebill muestra un QR para un pago único y avisa al navegador antes de que exista el pago. Gymhour busca el pago en la API de Rebill por la orden (`metadata.gymhourOrderId`), cada 15 segundos durante 10 minutos o cuando el administrador lo pide, y el webhook también lo acredita. Al vencer, reaparece el modal para iniciar otro pago.

## Cómo se identifica cada pago

Cada pago se vincula por la referencia de Gymhour que Rebill guarda con él, nunca por el email: en el checkout el admin puede escribir cualquier email (el de la cuenta viene precargado, pero se puede cambiar).

| Pago | Referencia | Dónde se lee |
|---|---|---|
| Suscripción con tarjeta | Plan propio de la orden: `metadata.gymhourOrderId`, `gymhourPlanCode` y `gymhourTenantId`. Se crea una vez por orden (`TenantBillingOrder.rebillPlanId`, único) y se reutiliza mientras siga pendiente. Si Rebill no devuelve la metadata del plan, la orden se identifica por ese ID de plan | `GET /v3/subscriptions/:id` y su plan, `GET /v3/plans/:id` |
| Transferencia | `metadata.gymhourOrderId` del pago único | El pago (`GET /v3/payments/:id`) |
| Ajuste proporcional | `metadata.gymhourPlanChangeId` del pago único | El pago |

- Un pago solo puede acreditar la orden o el cambio que nombra, con su importe. Si alguien paga la orden de otro gimnasio, le regala ese período, pero no puede usar el pago de otro para su cuenta.
- Sin el ID del pago (transferencia), Gymhour lista los pagos de la cuenta de Rebill desde que se inició la orden o el cambio (`payments/search` sin texto, del más nuevo al más viejo, hasta 2000) y busca la referencia. La conciliación diaria hace una sola búsqueda por corrida.
- El nombre del plan de la compra es "Gymhour Esencial Mensual · Nombre del gimnasio" (hasta 40 caracteres del nombre): el admin lo ve en el checkout y el equipo, en el panel de Rebill. Es solo para leerlo: al crearlo se controla el nivel, el importe y la frecuencia, no el nombre del gimnasio. Si el gimnasio cambia de nombre, el plan conserva el anterior. Los pagos únicos también llevan el nombre del gimnasio.
- Una compra pendiente se retoma solo si el importe sigue siendo el mismo. Si cambió el precio o el saldo a favor, se crea otra orden (con su plan) por el importe de hoy.
- Si Rebill rechaza un pedido por su contenido (400 o 422), el log guarda la respuesta (`[rebill] pedido rechazado`). Si crea un plan con datos inesperados, el log guarda lo que devolvió. Si un cobro con tarjeta no coincide con su orden, el log dice qué condición falló (`el cobro no coincide con la orden`).
- Al cambiar de plan, la suscripción pasa al plan compartido del nivel nuevo ("Gymhour Pro Mensual") y sigue vinculada a la orden por su ID de suscripción. La búsqueda de planes compartidos nunca devuelve el plan de una compra.
- Las suscripciones creadas antes, con el plan compartido, siguen renovándose igual. Una compra pendiente iniciada con ese plan no se vincula sola: queda en [Pagos sin vincular](#pagos-sin-vincular).

## Tarjeta rechazada

Rebill reintenta el cobro 4 veces en 10 días (`retrying`) y después pausa la suscripción (`paused`). Gymhour mantiene el acceso 48 horas desde el vencimiento (`Tenant.billingGraceUntil`) y luego lo bloquea, aunque Rebill siga reintentando. Si un reintento se aprueba, el acceso se extiende por webhook.

Durante la tolerancia y después del bloqueo, Mi suscripción ofrece dos salidas:

- **Cambiar tarjeta:** abre la página segura de Rebill. Cuando llega `subscription.updated` con `cardUpdated` y el acceso está vencido, Gymhour reactiva el cobro con `nextChargeDate` = hoy.
- **Pagar de otra forma:** cancela la suscripción anterior y sigue el checkout normal, para que no queden dos débitos.

## Cancelación y suspensión

- El administrador cancela desde Mi suscripción y el backoffice desde el detalle del gimnasio, con motivo. El acceso sigue hasta el vencimiento y no hay más débitos. La cancelación en Rebill es definitiva.
- Eliminar un gimnasio cancela la suscripción. Si Rebill falla, no se elimina nada.
- Suspender un gimnasio pausa el débito, y reactivarlo retoma solo lo que pausó la suspensión. Si Rebill falla, el estado no cambia.
- La orden guarda quién canceló (`cancelledBy`), y el backoffice lo muestra.

## Mails

Gymhour avisa a los administradores del gimnasio cuando se confirma una compra, se cobra una renovación, falla el cobro de la tarjeta (una vez por período), Rebill pausa la suscripción por falta de pago y se cancela la suscripción. Rebill manda además su propio recibo de cada pago.

## Configuración requerida

- Aplicar las migraciones de Prisma antes de desplegar el backend.
- Definir `REBILL_PUBLIC_KEY` y `REBILL_SECRET_KEY` en el backend. La clave secreta nunca debe ir al frontend. No hay que cargar planes ni configurar IDs manualmente: Gymhour busca el plan correspondiente en Rebill y lo crea automáticamente si falta. El checkout con tarjeta usa `plan-id` para crear una suscripción recurrente.
- Para renovaciones automáticas y acreditaciones de transferencias sin la página abierta, crear un webhook HTTPS en Rebill para `payment.created`, `payment.updated` y `subscription.updated`, apuntando a `/billing/webhooks/rebill`. Guardar el secreto de firma completo en `REBILL_SIGNING_SECRET`.
- Si se usa un dominio de API distinto, configurar `REBILL_API_BASE_URL`; el valor por defecto es `https://api.rebill.com`.

El checkout con tarjeta está disponible para los planes mensuales del catálogo cuando las claves de Rebill están configuradas. Cada plan se prepara al seleccionarlo por primera vez; los que ya existen con el nombre, precio y frecuencia esperados se reutilizan. La transferencia usa un producto instantáneo de Rebill y no necesita datos bancarios en Gymhour. Los gimnasios con más de 200 alumnos ven la opción de contacto comercial.

## Primera prueba local

Iniciá backend y frontend en `localhost:3000` y `localhost:3001`, entrá como administrador de un gimnasio cuya prueba haya vencido y tenga hasta 100 alumnos activos, elegí **Mensual → Tarjeta** y completá el checkout con una [tarjeta de prueba argentina de Rebill](https://docs.rebill.com/sdk/test-payment-methods), con cualquier email. Tras un pago aprobado, el modal debe desaparecer y el acceso figurar como pago.

Para probar transferencia, elegí **Mensual → Transferencia**. Rebill debe mostrar el QR. El acceso debe permanecer bloqueado hasta que el pago figure como aprobado. La confirmación manual en el modal consulta el estado en Rebill. Para acreditar el pago aunque el navegador esté cerrado, hace falta configurar el webhook firmado.

## Verificación antes de producción

- Ejecutar un pago sandbox con tarjeta y comprobar el primer desbloqueo, la renovación por webhook, la repetición del mismo webhook y el bloqueo al vencer un período no renovado.
- Registrar una transferencia sandbox y comprobar que Rebill la acredite antes de habilitar acceso, y que el vencimiento vuelva a mostrar el modal.
- Verificar que el importe y la frecuencia de la suscripción creada por el plan de Rebill coinciden con la orden del backend. Gymhour rechaza pagos cuyo importe, frecuencia o suscripción no correspondan, o cuyo plan sea de otra orden.
- Planes por compra: iniciar una compra con tarjeta y comprobar en Rebill que el plan tiene el nombre del gimnasio y la metadata de la orden, y que `GET /v3/plans/:id` devuelve esa metadata. Pagar con un email distinto al de la cuenta y comprobar que se habilita. Después, cambiar de plan y comprobar que `PATCH /v3/subscriptions/:id/plan` pasa la suscripción del plan de la compra al compartido.
- `npm run rebill:check` (con las claves de sandbox) comprueba la búsqueda sin email, y con `-- --create-plan` crea un plan de prueba y verifica que Rebill devuelve su metadata.
- Búsqueda sin email: comprobar que `POST /v3/payments/search` sin `search` devuelve los pagos de la cuenta ordenados del más nuevo al más viejo, con `createdAt` y `metadata`, y que pagina con `offset`. Pagar una transferencia con otro email y dejar que la encuentre `confirm-transfer` sin el ID del pago.
- Rechazar un cobro con tarjeta y comprobar las 48 horas de acceso, el bloqueo, el cambio de tarjeta con cobro inmediato y la compra de reemplazo sin doble suscripción.
- Cancelar como administrador y desde el backoffice, suspender y reactivar, y eliminar un gimnasio con suscripción activa.
- Pagar con tarjeta sin dejar que el navegador confirme, y vincular el pago desde "Pagos sin vincular" en el backoffice.
- Conciliación: con el webhook desactivado, forzar una renovación y una transferencia, correr `GET /cron/nightly` y comprobar que se acreditan una sola vez. De esto depende que la API de pagos devuelva `subscriptionId` en cada cobro de la suscripción, que `payments/search` por email traiga las renovaciones, y que sin `search` liste los pagos de la cuenta.

## Bajas programadas

Una baja de Pro a Esencial vale solo para el período en que se programó (`periodEnd` igual al vencimiento de ese momento). En la renovación de ese período, la orden pasa a Esencial. Si después el gimnasio vuelve a Pro, la baja vieja ya no cuenta: ni para la renovación ni para lo que muestra Mi suscripción.

**Cada renovación acredita el plan que Rebill cobró** (`processRenewalPayment` en `services/rebillPayments.service.ts`). Rebill cobra el plan en el que está la suscripción, y ese plan solo lo cambia Gymhour (suba, baja o cancelación de la baja). Se acredita si la suscripción está en un plan del catálogo y el importe es el precio del plan de la orden, el de la baja de ese período o el del plan actual de la suscripción. Un precio fuera del catálogo nunca se acredita. Con eso, una baja, su cancelación a medio hacer o un cambio que se cruza con el cobro nunca dejan una renovación sin acreditar:

| Rebill cobró | Plan actual en Rebill | Resultado |
|---|---|---|
| Esencial | cualquiera | La orden pasa a Esencial y la baja queda aplicada (también si se estaba cancelando). |
| Pro | Esencial | La orden sigue en Pro y la baja (o su cancelación pendiente) pasa al período siguiente. |
| Pro | Pro | La orden sigue en Pro y la baja queda cancelada. |

Si "Cancelar baja programada" falla a mitad de camino (`CANCELLING_DOWNGRADE`), y si "Completar programación" de una baja falla (`PENDING`), la conciliación diaria los reintenta antes de la renovación.

## Conciliación diaria

Si un aviso de Rebill no llega (servidor caído, secreto mal configurado, reintentos agotados), un pago cobrado quedaría sin acreditar y el gimnasio se bloquearía aunque pagó. `runRebillMaintenance` (`services/rebillMaintenance.service.ts`) corre todos los días en `scripts/dailyCron.ts` y en `GET /cron/nightly`, **antes** de las tareas de cada gimnasio, que se saltean a los vencidos. Acredita lo que falte con la misma lógica que el webhook (`services/rebillPayments.service.ts`):

- **Renovaciones con tarjeta:** suscripciones que vencen en los próximos 3 días, ya vencidas, en reintento o pausadas. Busca los pagos del cliente por el email con que se pagó la suscripción (el del primer pago, sea cual sea), vuelve a consultar cada uno y acredita, en orden, los aprobados de esa suscripción que no figuren en `RebillProcessedPayment`. Un pago aprobado anterior al período vigente no se suma solo: queda en el log para revisarlo. También actualiza el estado de la suscripción y avisa un rechazo de la renovación en curso, una vez por período.
- **Transferencias** pendientes de las últimas 2 semanas: busca el pago por la orden entre los pagos recientes de la cuenta. Si el gimnasio ya tenía acceso pago más allá de la fecha del pago, el período se suma al final y nunca se acorta.
- **Ajustes de plan** del período en curso: los pagados que no se aplicaron (se buscan por el cambio), y los confirmados cuyo cambio en Rebill falló.
- **Bajas a medio hacer** que vencen en más de 15 minutos: programa las que quedaron `PENDING` y termina de cancelar las que quedaron `CANCELLING_DOWNGRADE`.
- **Compras con tarjeta sin confirmar** de las últimas 2 semanas: entre los pagos recientes de la cuenta, guarda como pagos sin vincular los cobros de suscripciones que no estén vinculadas a ninguna orden.
- **Suscripciones sin vincular** de los últimos 60 días: las resuelve como se explica en [Pagos sin vincular](#pagos-sin-vincular).
- **Transferencias vencidas:** si la transferencia guardada en una orden se rechazó o venció, libera la orden para generar otra.

Los pagos recientes se buscan una sola vez, desde la compra o el ajuste pendiente más viejo. Si esa búsqueda falla, queda en `errores` y se aplican igual los ajustes ya confirmados.

Es idempotente: cada pago se acredita una sola vez aunque el webhook y la conciliación lo procesen a la vez (el pago se reserva en `RebillProcessedPayment` antes de extender el acceso). Un error en una suscripción no frena a las demás y queda en `errores`, y el cron de Railway termina con código distinto de 0.

## Pagos sin vincular

Un primer pago con tarjeta se vincula cuando el navegador completa `confirm-card`, si la suscripción se creó con el plan propio de esa orden (ver [Cómo se identifica cada pago](#cómo-se-identifica-cada-pago)). El email con que se pagó no cuenta. Si Rebill cobró una suscripción que no quedó vinculada a ninguna orden, se guarda en `RebillUnlinkedPayment` y se resuelve (`services/rebillOrphans.service.ts`), en el webhook, en `confirm-card` y en la conciliación diaria:

| Caso | Qué pasa |
|---|---|
| El navegador se cerró antes de confirmar y el plan de la suscripción nombra una compra con tarjeta pendiente con la que coincide (plan, importe, fecha) | Se vincula sola a esa orden, con la misma validación que `confirm-card`, y se acreditan las renovaciones que también hayan quedado sueltas. |
| El gimnasio de esa orden ya tenía otra suscripción vigente (el admin pagó dos veces) | La suscripción de más se cancela en Rebill. `confirm-card` responde `DUPLICATE_SUBSCRIPTION`. El primer cobro queda en "Pagos sin vincular" para devolverlo desde Rebill. |
| Plan compartido (sin orden), cobro que no coincide con la orden, u orden ya pagada cuya suscripción terminó | Queda en "Pagos sin vincular". `confirm-card` responde `PAYMENT_NEEDS_REVIEW` y le pide al admin que no vuelva a pagar. Si en 7 días nadie la vinculó, se cancela en Rebill para que no siga cobrando sin dar acceso. Vincularla después da acceso por el período pagado. |
| Suscripción de la cuenta de Rebill con un plan que no es de Gymhour (el nombre no empieza con "Gymhour " y no tiene metadata de Gymhour) | No se toca: se marca como "Ignorado · no es un plan de Gymhour" y no aparece en el backoffice. Si Rebill no devuelve el plan, queda en "Pagos sin vincular" y no se cancela sola. |

En el backoffice, un operador vincula a mano con motivo y MFA, y Rebill vuelve a validar el pago contra esa orden. A mano se puede vincular una suscripción con el plan compartido; nunca una cuyo plan nombra otra orden. Las sugerencias del backoffice siguen saliendo del email de los admins. Ver `DOCUMENTACION_BASE.md`, sección 7.

## Transferencias vencidas

Si la transferencia guardada en una orden se rechaza o vence en Rebill, `confirm-transfer` responde `TRANSFER_NOT_COMPLETED` y libera la orden; el modal vuelve a mostrar el checkout para generar otra. Si el admin generó otra transferencia para la misma orden y la pagó, se acredita esa. Mientras se espera una transferencia, el modal deja elegir otro medio, con el aviso de no pagar dos veces.

Documentación: [planes](https://docs.rebill.com/api/reference/plans), [checkout](https://docs.rebill.com/sdk/checkout), [webhooks](https://docs.rebill.com/guides/webhooks).
