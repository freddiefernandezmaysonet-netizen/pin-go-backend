# Ofertas comerciales y contratación hotelera

## Resultado y alcance

Pin&Go prepara una oferta individual para cada hotel. El propietario entra con
su cuenta existente, revisa esa versión, acepta sus condiciones y continúa a
Stripe Checkout. El importe se configura desde la administración de Pin&Go.
No hay una tarifa hotelera universal ni un segundo registro público.

Esta entrega implementa la **contratación inicial**. Una nueva revisión de un
contrato aceptado se puede preparar como borrador, pero no reemplaza el contrato
ni inicia otra suscripción. Aplicar cambios futuros, prorrateos, recontrataciones
o renegociaciones requiere un flujo de modificación comercial independiente.

La preparación del hotel, sus habitaciones y su facturación son estados
independientes. Ninguna de estas operaciones activa Property, Channex, TTLock,
tarjetas NFC, accesos de huéspedes ni el dispensador SK-AD390. Tampoco envía
invitaciones o mensajes automáticamente.

## Condiciones configurables

| Campo | Comportamiento |
| --- | --- |
| Moneda | USD en esta primera entrega; importes enteros en centavos |
| Período | Mensual o anual; el importe anual es el total del año |
| Precio | Cuota fija negociada o base más precio por habitación contratada |
| Habitaciones | Cantidad comercial acordada, independiente de la estructura |
| Descuento | Importe fijo que se descuenta en cada período |
| Servicios | Lista visible en la oferta y conservada en su versión |
| Cargos iniciales | Hasta 20 conceptos con su importe; se cobran una sola vez |
| Condiciones | Texto comercial de la versión publicada |
| Disponibilidad | Fecha mínima para abrir Checkout; no programa un débito futuro |
| Vencimiento | Límite de aceptación/pago; Checkout nunca lo prolonga |
| Impuestos | Confirmación explícita: ninguno añadido o cálculo automático |
| Presentación fiscal | Importe con impuestos incluidos o antes de impuestos |

Los totales y la huella de la oferta se calculan en el servidor. El navegador
del propietario nunca envía importes, Customer IDs, Price IDs, Subscription IDs
ni una organización seleccionada por el cliente.

Publicar exige una estructura hotelera preparada, al menos una habitación
contratada, servicios, condiciones, un precio recurrente válido y tratamiento
fiscal confirmado. Una oferta publicada es inmutable: los cambios generan otra
revisión. Si todavía no se aceptó, el equipo puede sustituirla o retirarla.

Una oferta aceptada que venza antes del pago necesita revisión por Pin&Go.
Esta versión no borra su consentimiento ni permite reemplazarla silenciosamente.

## Flujo

1. Un PLATFORM_ADMIN activo crea y guarda el borrador comercial del hotel.
2. Revisa los totales calculados por backend y publica esa versión.
3. El propietario activo de la organización ve la oferta dentro de
   `/hotels/:id`, en «Plan y facturación».
4. La aceptación registra usuario, fecha, versión y huella exacta. La versión
   devuelta después de aceptar es la que utiliza la siguiente solicitud.
5. El servidor reserva un intento durable y genera un Checkout de suscripción
   alojado en Stripe. Reutiliza el Customer organizacional si es consistente.
6. El regreso a `/hotels/:id?checkout=return&lang=es|en` consulta el estado local.
   El parámetro de la URL no prueba un pago ni concede servicio.
7. El webhook firmado y la reconciliación explícita verifican los objetos de
   Stripe antes de actualizar el estado de facturación del contrato.

El regreso con `checkout=cancel` tampoco cancela una suscripción. Una sesión
abierta se puede continuar; solo una expiración confirmada permite crear otro
intento con una nueva solicitud explícita.

## Separación de la facturación de propiedades

`Subscription.organizationId` conserva su unicidad y comportamiento anteriores.
Cada hotel usa su propio `HotelBillingContract` y su propia suscripción de
Stripe. El webhook despacha los eventos hoteleros antes del procesamiento
genérico y hay una segunda protección dentro del sincronizador legado.

Los contratos de una organización reutilizan el Customer cuando las referencias
persistidas coinciden. Una discrepancia entre organización, plan legado u otro
tenant bloquea la operación. Nunca se crea un `Subscription` vacío para guardar
el Customer de un hotel.

**Un Customer compartido no consolida las facturas.** Los hoteles pueden tener
precios, períodos y fechas diferentes, con facturas/cargos separados. Los datos
de facturación y el historial del Customer pertenecen a toda la organización.

El portal hotelero usa una configuración dedicada que permite actualizar el
método de pago y consultar facturas, con cambios de plan, pausa y cancelación
deshabilitados. La ruta anterior de propiedades permanece intacta. La
configuración predeterminada consultada el 30 de noviembre de 2026 tenía cambios
de plan y pausa deshabilitados, y cancelación de renovación al final del período
habilitada. Los propietarios de organizaciones mixtas conservan esa posibilidad
por el portal anterior; no se promete una prohibición global de cancelación.

Los saldos, descuentos y ajustes a nivel de Customer compartido necesitan una
política comercial específica. No se transfieren ni eliminan automáticamente
para hacer pasar un Checkout. Las discrepancias con la oferta deben detener el
inicio o dejar la factura/contrato en revisión, según cuándo se detecten.

## Persistencia y concurrencia

- `HotelCommercialOffer`: revisiones, importes, condiciones y aceptación.
- `HotelCommercialCommand`: idempotencia de los comandos de administración y
  aceptación; una solicitud no puede reutilizarse con otro actor o contenido.
- `HotelBillingContract`: identidad hotel/organización/oferta aceptada,
  suscripción, estado comercial y evidencia de la última reconciliación.
- `HotelCheckoutAttempt`: solicitud y parámetros persistidos, clave idempotente,
  sesión, entorno y resultado pendiente/abierto/completado/vencido.
- `HotelBillingCustomerProvisioning`: operación durable para crear un Customer
  cuando la organización todavía no tiene uno.

Las claves foráneas compuestas vinculan organización, hotel, contrato y oferta
aceptada. Los índices parciales limitan a un borrador/publicación/aceptación por
hotel y a un intento sin resolver por contrato. Los triggers protegen los
importes y condiciones publicados y las identidades de un contrato enlazado.

Las transacciones serializables y el control de versión resuelven carreras de
publicación/aceptación y solicitudes simultáneas. La red se utiliza fuera de la
transacción. Los reintentos conservan la clave y los parámetros originales.

Si se pierde una respuesta de Stripe, una reconciliación puede recuperar el
mismo intento durante la ventana segura de 23 horas. Fuera de esa ventana se
requiere investigación; no se vuelve a crear un Customer o Checkout con una
clave que Stripe podría haber dejado de conservar. Un intento COMPLETED tampoco
autoriza otra compra aunque la vinculación local todavía requiera confirmación.

Una observación concurrente de Stripe solo se persiste con la versión local
capturada antes de consultar al proveedor. Si otro proceso avanzó el contrato,
se consulta de nuevo para no sobrescribir información más reciente.

## Evidencia de pago y eventos

El webhook existente conserva la verificación de firma sobre el cuerpo crudo y
su ledger de eventos. La ruta hotelera verifica asociaciones persistidas,
Customer, entorno, oferta, importes, moneda, periodicidad y cantidades. La
metadata solo ayuda a encontrar la relación; no concede autoridad por sí sola.
Los eventos de cuentas Connect no modifican los contratos hoteleros de la
cuenta de plataforma.

Se contemplan sesiones completadas, vencidas y pagos asíncronos; ciclo de la
suscripción; facturas pagadas, fallidas o pendientes de acción; reembolsos,
disputas y alertas tempranas de fraude. Los cambios de riesgo dejan una revisión
persistente; un evento normal posterior no la borra.

`active` en una suscripción no sustituye evidencia del pago. La confirmación
requiere Checkout completado y evidencia compatible de factura e intención de
pago. El flujo inicial no admite trials, cantidades ajustables, promociones
añadidas por el propietario ni modificaciones de plan fuera de la oferta.

La consulta GET no llama a Stripe ni produce cambios. Un propietario puede
solicitar `POST /commercial/reconcile` para recuperar evidencia si un webhook
falló o quedó pendiente. Esta vía también evita depender exclusivamente de un
evento cuyo claim del ledger haya quedado en curso tras una interrupción.

## Endpoints

Todos requieren sesión, alcance vigente, `Cache-Control: no-store` y una
comprobación adicional del usuario activo en base de datos. Las mutaciones por
cookie exigen origen autorizado.

| Rol | Método y sufijo bajo el hotel |
| --- | --- |
| PLATFORM_ADMIN | `GET /commercial` |
| PLATFORM_ADMIN | `POST /commercial/offers` |
| PLATFORM_ADMIN | `PUT /commercial/offers/:offerId` |
| PLATFORM_ADMIN | `POST /commercial/offers/:offerId/publish` |
| PLATFORM_ADMIN | `POST /commercial/offers/:offerId/withdraw` |
| ADMIN / ORG_ADMIN | `GET /commercial` |
| ADMIN / ORG_ADMIN | `POST /commercial/accept` |
| ADMIN / ORG_ADMIN | `POST /commercial/checkout` |
| ADMIN / ORG_ADMIN | `POST /commercial/reconcile` con `{}` |
| ADMIN / ORG_ADMIN | `POST /commercial/portal` con `{language}` |

Las bases son `/api/internal/admin/hotel-setups/:id` y
`/api/dashboard/hotels/:id`, respectivamente. El DTO del propietario no incluye
borradores, historial interno, IDs de usuario de auditoría ni IDs de Stripe.

## Configuración de activación

La creación de Checkout queda deshabilitada por defecto. Se conserva el cliente
existente Stripe 14 / API `2023-10-16`; esta entrega no actualiza globalmente los
cobros de la plataforma.

| Variable | Uso |
| --- | --- |
| `HOTEL_COMMERCIAL_CHECKOUT_ENABLED` | Debe ser `true` para abrir Checkout |
| `HOTEL_COMMERCIAL_STRIPE_MODE` | `test` o `live`, coherente con la clave existente |
| `APP_URL` | Origen de regreso fijo; HTTPS, salvo localhost en pruebas |
| `HOTEL_COMMERCIAL_PORTAL_CONFIGURATION_ID` | Configuración dedicada validada en runtime |
| `HOTEL_COMMERCIAL_TAX_READY` | Preparación declarada para ofertas con impuesto automático |
| `HOTEL_COMMERCIAL_RECURRING_TAX_CODE` | Código fiscal confirmado para la suscripción |
| `HOTEL_COMMERCIAL_ONE_TIME_TAX_CODE` | Código confirmado para cargos únicos, si existen |

Las flags fiscales no son prueba suficiente: el proveedor comprueba los
settings, registros activos y códigos. No se asume una jurisdicción, exención
ni porcentaje. Los conceptos con tratamientos fiscales distintos dentro de los
cargos únicos requieren ampliar la clasificación por línea; esta versión usa
un código configurado para esa categoría de cargos.

Antes de activar cobros reales se necesita un entorno Stripe de prueba
autorizado, un Checkout real de prueba y webhooks del proveedor, además de la
confirmación del tratamiento fiscal y del portal. Las pruebas locales usan
respuestas sintéticas y no certifican registros fiscales, taxability de una
jurisdicción, entrega real de webhooks ni cobros en una cuenta Stripe.

## Migración y despliegue

La migración nueva es
`20261130180000_hotel_commercial_offers`, posterior a las dos migraciones de
preparación y acceso hotelero. Se debe aplicar antes del nuevo runtime, porque
el despachador de webhooks consulta las tablas nuevas aunque Checkout siga
deshabilitado. No se modifican migraciones anteriores.

El desarrollo parte del backend hotelero revisado
`4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc`, que conserva la producción
`06c89bfa639e3763ac7d82aecec064ae903985e1`. No se debe desplegar desde otra base
que pierda los arreglos de producción ya preservados.

Los certificados y guards exactos de la entrega hotelera anterior permanecen
sin cambios. Esta ampliación tiene su propio workflow; no convierte aquel
certificado en aprobación de la nueva funcionalidad. El dashboard se prepara
en una rama sin despliegue automático, pues su configuración de preview apunta
al API de producción.

## Verificación reproducible

- `npm run test:hotel-commercial`: política, autorización y parámetros/evidencia
  del proveedor mediante respuestas sintéticas.
- `npm run typecheck:hotel-commercial`: tipos de los módulos y tests nuevos.
- `tests/hotel-commercial*.test.ts`: PostgreSQL real para concurrencia,
  inmutabilidad, tenant, idempotencia y compatibilidad; HTTP real local para
  verificación de firma y despacho del webhook.
- `scripts/verify-hotel-commercial-migration.mjs`: en una base local vacía,
  inicializa los ocho archivos del esquema base revisado, aplica solo la nueva
  migración y verifica esquema completo y datos/índices/columnas legados.
- Workflow `Hotel Commercial Offers`: agrega regresiones hoteleras, ledger,
  gracia, Stripe Connect y el núcleo Channex congelado; un segundo job aplica
  las 109 migraciones desde cero para verificar el orden completo.
- Dashboard: tests de interacción, TypeScript, lint, build y navegación real con
  Chromium, API sintética y pantallas de 1280, 390 y 320 px en español e inglés.

Los tests de base de datos exigen explícitamente
`HOTEL_COMMERCIAL_TEST_DATABASE_URL` apuntando a localhost y a
`pingo_hotel_setup_test`. No usan la URL de producción ni reinician bases
existentes. Los fixtures y capturas contienen precios de demostración.

## Referencias oficiales

- [Suscripciones con Checkout](https://docs.stripe.com/payments/checkout/build-subscriptions)
- [Eventos del ciclo de suscripción](https://docs.stripe.com/billing/subscriptions/webhooks)
- [Portal de facturación](https://docs.stripe.com/customer-management)
- [Claves de idempotencia](https://docs.stripe.com/api/idempotent_requests)
- [Stripe Tax en Checkout](https://docs.stripe.com/tax/checkout)
