# Hoteles: pre-check-in y acceso por habitación

**Fecha de trabajo:** 30 de noviembre de 2026, Puerto Rico.

**Alcance:** candidato local de laboratorio sobre la integración documental de PR #547. No constituye un checkout hotelero público, integración productiva con cerraduras ni certificación multihabitación de Channex.

## Decisión

El pre-check-in puede completarse antes de la llegada. La entrega de acceso se decide para cada estancia de habitación, usando su asignación física vigente, preparación y ventana de entrada. Una reserva de dos habitaciones puede tener una habitación con acceso entregable y otra pendiente de limpieza.

La cuota de plataforma que paga el hotel se mantiene en el flujo comercial existente. Esta ampliación no inicia pagos ni sustituye los requisitos de elegibilidad del huésped correspondientes a su canal. En el laboratorio, una reserva directa es un fixture persistido y no cobrable; las condiciones previas de Direct Booking se representan como evidencia sintética aprobada o pendiente.

## 1. Auditoría: por qué no basta con dos permisos en la reserva actual

| Camino actual revisado | Limitación encontrada | Consecuencia para hoteles |
|---|---|---|
| `src/pms/adapters/channex.adapter.ts`, `getPrimaryRoom` | Selecciona `rooms[0]` para obtener un único `externalListingId`. | Se pierde la distinción entre partidas de habitación si se reutiliza este contrato para grupos. |
| `src/services/direct-booking.service.ts` y `Reservation` | Cotización/ingestión por un `propertyId`; un `stripeCheckoutSessionId` único. | La compra hotelera necesita un padre comercial y varias partidas, sin duplicar el total o el cobro. |
| `src/services/ingest.service.ts` | Selecciona la primera cerradura activa de la propiedad. | La puerta debe derivarse de una asignación física explícita. |
| `src/workers/reservation.worker.ts` | Busca reservas sin ningún grant GUEST activo y marca una liberación global al activar uno. | El primer permiso puede ocultar el trabajo pendiente de otra habitación. |
| `src/guest-mobile/mobile-access-eligibility.service.ts` | Selecciona el primer grant de la estancia. | El cliente necesita identificar la partida y su asignación vigente. |
| `src/routes/guest.routes.ts` | Selecciona el primer grant ACTIVE para mostrar el acceso. | El portal necesita estados y selección por habitación. |
| `src/services/arrival-cleaning-readiness.service.ts` | La evidencia existente se usa para estimar early check-in. | No es hoy una condición universal de entrega de acceso hotelero. |
| `HotelGuestStay` del PR #547 | Archivo documental de una reserva y una habitación capturada; identidad inmutable. | El archivo histórico no debe convertirse en una asignación operativa mutable. |

La documentación oficial de Channex define `rooms` como una lista de objetos Booking Room, con fechas y ocupación por habitación. `room_type_id` identifica el tipo; no equivale al número físico 101/102. `ota_unique_id` de habitación tiene disponibilidad limitada según el canal, por lo que ni el tipo ni la posición del array son una identidad universal de habitación reservada. [1]

El adaptador está incluido en el conjunto certificado. Esta primera fase conserva sus bytes y usa exclusivamente el caso directo sintético del laboratorio.

## 2. Identidades y estados separados

| Concepto | Identidad y responsabilidad |
|---|---|
| Reserva hotelera | Una compra/grupo, titular y estado general. |
| Partida de habitación | Una estancia estable dentro de la reserva; categoría, ocupación y ventana propias. Dos partidas pueden compartir categoría. |
| Habitación física | Unidad durable del hotel y cerradura exacta. No es una fila reemplazable del editor de preparación `HotelSetupRoom`. |
| Asignación | Relación versionada entre partida y habitación física, con historial. |
| Evidencia de preparación | Estado y versión aplicables a esa asignación/rotación; una marca READY antigua no se hereda automáticamente. |
| Operación de credencial | Intención de emitir o revocar para la asignación, puerta y ventana exactas. |
| Entrega | Decisión final de revelar la credencial tras volver a comprobar el estado vigente. |

La documentación del huésped debe seguir vinculada a una estancia estable y conservar la habitación histórica capturada en cada revisión. Reasignar una habitación física no autoriza sobrescribir registros guardados. La evolución del archivo documental 1:1 del PR #547 hacia partidas de una reserva hotelera requiere una integración posterior explícita.

En este laboratorio cada identificador de habitación corresponde a una puerta simulada. La relación con un registro `Lock` real, el portal del huésped y los permisos del personal se integrarán en la fase operativa.

### Condición de entrega

Para una partida, el laboratorio exige reserva/partida vigentes, pre-check-in completado, elegibilidad previa aprobada, asignación vigente, preparación válida, ventana abierta (`startsAt <= ahora < endsAt`), credencial confirmada y ausencia de una revocación incierta que afecte a la partida o a la habitación asignada.

Completar el pre-check-in sólo guarda ese resultado. Preparar una credencial y entregarla son operaciones distintas. Antes de entregar se vuelve a leer la asignación, su versión y el estado actual; una respuesta tardía del proveedor no concede autoridad por sí misma.

El estado técnico `RELEASED` significa **entregable tras comprobar estas condiciones**. No acredita que el huésped haya recibido o utilizado la credencial. Las respuestas a comandos y sus reintentos omiten el secreto; sólo las lecturas de entrega del laboratorio pueden devolverlo cuando las condiciones siguen vigentes.

## 3. Reasignación, cancelación y dispositivos sin confirmación

Una reasignación invalida de inmediato la autoridad de entrega de la asignación anterior. La intención de revocación queda persistida. La habitación anterior no se considera libre de credenciales mientras exista una emisión o revocación pendiente de resolver.

La cancelación de una partida conserva independiente el acceso de la otra. Cancelar la reserva completa retira la autoridad de todas sus partidas. Las solicitudes repetidas deben converger en la misma operación lógica, y dos procesos no deben generar permisos duplicados.

Si una emisión antigua termina después de cancelar o reasignar, se registra y se compensa mediante revocación; no se entrega al huésped. Si una cerradura está desconectada o la respuesta es incierta, el estado sigue siendo **revocación pendiente** y se bloquea la entrega de reemplazo hasta resolverla.

Si el proceso pierde la respuesta y se reinicia, recupera el identificador del intento persistido para **consultar su resultado**. Esa recuperación no autoriza una emisión nueva fuera de las condiciones vigentes. Un resultado desconocido conserva la barrera; una emisión confirmada de una asignación retirada se compensa antes de liberar la habitación. La cuarentena también impide entregar acceso a otra estancia que ya estuviera asignada a esa habitación para un periodo posterior.

Un código ya conocido no deja de abrir una puerta por ocultarlo en la aplicación. En producción, la invalidez física necesitará confirmación del dispositivo/proveedor, vencimiento demostrable o una intervención operativa conforme al medio de acceso. El simulador de este laboratorio comprueba su propio estado de credenciales; no demuestra comportamiento de una cerradura TTLock real.

El simulador conserva resultados por identificador de operación y marcas permanentes para identificadores de credenciales revocadas. Esas capacidades permiten comprobar reintentos y respuestas fuera de orden dentro del laboratorio. La disponibilidad de idempotencia, consulta de resultados y revocación equivalente en el proveedor real queda pendiente de validación.

Los mensajes pendientes y las aplicaciones deberán consultar la misma asignación vigente antes de revelar una credencial. Un mensaje ya enviado no puede recuperarse: la corrección de ese riesgo está en la credencial de la puerta y su revocación.

## 4. Escenario de prueba

Reserva directa sintética con dos partidas de categoría Doble. Habitaciones físicas 101 y 102 con cerraduras simuladas distintas. La unidad 103 sólo sirve como destino libre para la prueba de reasignación; la reserva continúa siendo de dos habitaciones.

| Paso | Habitación 101 | Habitación 102 | Resultado esperado |
|---|---|---|---|
| Pre-check-in anticipado | Asignada, lista | Asignada, en limpieza | Se guardan datos; ninguna entrega antes de la ventana. |
| Abre la ventana | Lista | En limpieza | Sólo la partida de 101 obtiene acceso entregable. |
| Finaliza preparación de 102 | Sigue vigente | Evidencia READY de su asignación | Cada partida dispone de su propia credencial y puerta. |
| Intento de mover 102 a 101 ocupada | Ocupada por otra partida | Solicitud rechazada | No se oculta una sobreasignación bajo una reasignación. |
| Reasignación de la partida de 101 a 103 | Credencial anterior en revocación | Conserva su estado | Nuevo acceso bloqueado hasta confirmar la revocación anterior y preparar 103. |
| Revocación confirmada | Token antiguo rechazado por simulador | Sin cambios | Sólo la asignación vigente puede entregar acceso en 103. |
| Cancelación de una partida | Pierde autoridad si es la cancelada | Se conserva si no se canceló | No se cancela involuntariamente la otra habitación. |
| Cancelación del grupo | Pierde autoridad | Pierde autoridad | Se revocan las credenciales correspondientes. |

La matriz también cubre respuestas tardías, recuperación tras reinicio, reintentos, concurrencia, cruces de organización/hotel, ventanas vencidas, preparación obsoleta y otra estancia sobre una habitación todavía retenida por revocación pendiente. Los casos son fixtures independientes; no se interpreta la tabla como una única reserva que acumula todas las transiciones.

## 5. Aislamiento y reproducción

El laboratorio vive en `src/hotel-room-access-lab/`. No está importado por el servidor, rutas, workers ni integraciones productivas. Utiliza un esquema SQL propio y no modifica `prisma/schema.prisma` ni añade una migración productiva.

La ejecución requiere `NODE_ENV=test`, `HOTEL_ROOM_ACCESS_LAB=1` y una URL PostgreSQL de loopback para la base exacta `pingo_hotel_room_access_lab_test`. `DATABASE_URL` y `HOTEL_ROOM_ACCESS_LAB_DATABASE_URL` deben coincidir. El cliente de datos se construye con esa URL validada; no se recibe un cliente productivo externo. Se rechazan credenciales y banderas de ejecución de proveedores reales.

Una vez preparada esa base local desechable, los comandos de validación son:

```sh
node --import tsx --test --test-concurrency=1 src/hotel-room-access-lab/isolation.test.ts src/hotel-room-access-lab/service.database.test.ts
./node_modules/.bin/tsc -p tsconfig.hotel-room-access-lab.json
node --import tsx --test src/contracts/channex-certified-core.freeze.test.ts
```

### Resultados ejecutados

La ejecución completa utilizó PostgreSQL local desechable, un entorno sin configuración de proveedores y el banco de cerraduras simulado. Terminó con **24/24 entradas del runner Node aprobadas, cero fallos y cero pruebas omitidas**: 16 escenarios persistentes, 7 controles de aislamiento/simulador y la prueba contenedora.

| Validación | Resultado y alcance |
|---|---|
| Escenarios persistentes de acceso hotelero | 16/16; la prueba de cuarentena compartida incluye variantes de la siguiente estancia en cola y ya preparada. |
| Aislamiento y simulador | 7/7; incluye rechazo previo de destinos remotos, configuración de proveedores y workers de aplicación. |
| TypeScript del laboratorio | `tsconfig.hotel-room-access-lab.json` aprobado después de los arreglos finales. |
| Corrección de calendario | 23/23: 8 de checkout, 4 de calendario y 11 de disponibilidad ARI; typecheck focalizado aprobado. |
| Contrato del núcleo certificado Channex | 3/3, ejecutado tras integrar el calendario; el laboratorio no modifica ninguno de esos archivos. |

La revisión independiente detectó y cerró dos problemas antes de esta ejecución final: recuperación del intento tras perder el proceso original y comprobación de cuarentena para una estancia posterior ya asignada. Sus pruebas usan una nueva instancia del servicio y el estado separado del dispositivo simulado, respectivamente.

El primer intento del harness fue detenido por el guard antes de conectar a la base, porque Node añade `NODE_TEST_WORKER_ID`. Se añadió una excepción exclusiva para ese nombre con valor numérico y se probó que las banderas de workers de aplicación siguen rechazándose. La ejecución final completa aprobó todos los escenarios.

No debe extrapolarse esta evidencia a un checkout público, a los permisos reales del personal, a una entrega por aplicación móvil ni a una puerta física. Tampoco se ha ejecutado una migración productiva del modelo hotelero: el esquema SQL del laboratorio es independiente.

## 6. Corrección productiva del calendario preservada

El 30 de noviembre se confirmó, mediante lectura de metadatos de Railway, que producción ejecutaba:

- Proyecto `Pin&Go Deploy`, entorno `production`, servicio `pin-go-backend`.
- Deployment `f4be2d9c-0d2b-4a34-a2b3-d870fa6f8810`, estado `SUCCESS`.
- Commit `fbdd6f64653e0005287748bf468f4a93b8d6e6de`, rama `fix/host-calendar-checkout-night`.
- Última actualización: 30 de noviembre de 2026, **2:04:07 p. m., Puerto Rico**.

El arreglo corresponde a [PR #542](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/542). Ese PR sigue en borrador; producción se desplegó desde su rama. En esta verificación, `main` no representa la revisión productiva vigente. [2]

Se incorporaron al candidato hotelero sólo los dos archivos finales de la corrección, con bytes idénticos a los blobs productivos:

| Archivo | Blob Git verificado |
|---|---|
| `src/routes/dashboard.properties.route.ts` | `c747b0d244dbb318da1ef3fdd131bfd3ac849099` |
| `src/services/property-checkout-time-validation.test.ts` | `fe06ec9f276d5cd1cdd859ae53f26198a74b1195` |

Commit local de integración: `31a398f3c18e2874c3ccc0d9a4cfffc682832dd5`, sobre el candidato documental `e3d90cd7deb66e62d656eae7406c60a495855691`.

El calendario valida bloques de fechas como noches locales y permite bloquear la noche del checkout. Mantiene el rechazo para una llegada existente, una noche ocupada y los intervalos con hora exacta. No cambia almacenamiento ni transporte Channex.

**Validación ejecutada:** 23 pruebas aprobadas —8 de checkout, 4 de calendario y 11 de disponibilidad ARI—, más `tsconfig.host-calendar.json` y comprobación de whitespace. No se afirma haber repetido las 36 pruebas ni el POST local de la evidencia histórica del PR.

## 7. Secuencia posterior

La revisión posterior de la configuración Channex precisó este orden. El contrato de inventario por categoría y tarifa se documenta en [inventory-contract-2026-11-30.md](inventory-contract-2026-11-30.md); precede a conectar el Checkout y los accesos al modelo operativo.

1. Revisar el candidato local, los resultados del laboratorio y el arrastre exacto del calendario antes de publicar cambios nuevos.
2. Cerrar y persistir las entidades hoteleras operativas, cantidades por categoría, planes y mapeos Channex; después integrar el checkout directo padre/partidas, preservando un solo cobro y la elegibilidad correspondiente a Direct Booking.
3. Adaptar portal, aplicación, mensajes y workers al mismo control por partida/asignación; integrar evidencia de preparación de la habitación y contingencias del hotel.
4. Validar en un hotel de prueba autorizado con cerraduras físicas, incluyendo desconexión, revocación y respuestas tardías. La prueba local no sustituye esa validación.
5. Abordar reservas multihabitación de canales en una revisión específica de identidad, modificaciones y cancelaciones por Booking Room, preservando la certificación vigente.
6. Validar después el dispensador: lectura de UID, autorización de la asignación vigente, entrega, no recogida, devolución y reutilización de la tarjeta.

El control de alcance OTA pendiente de PR #547 conserva su estado. Este trabajo no añade excepciones a los verificadores de certificación. La publicación, integración y activación se revisan sobre el candidato concreto y las autorizaciones correspondientes.

## Fuentes

1. [Channex: Booking Revision y Booking Room](https://docs.channex.io/api-v.1-documentation/bookings-collection#booking-room), consultado el 30 de noviembre de 2026.
2. [Servicio productivo verificado en Railway](https://railway.com/project/ebd61f2e-fffc-4673-a89e-7ee4e6b84348/service/75c57d28-e6b5-486b-ace7-c0e8d023be80?environmentId=1443193f-1c65-4f39-ab00-47dfa1db4145).
3. [Adaptador en la revisión citada por el usuario](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/fbdd6f64653e0005287748bf468f4a93b8d6e6de/src/pms/adapters/channex.adapter.ts).
4. [Integración documental preparada, PR #547](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/547).
