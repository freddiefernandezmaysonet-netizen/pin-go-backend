# Contrato de inventario hotelero y correspondencia con Channex

**Fecha:** 30 de noviembre de 2026, Puerto Rico.

**Estado:** contrato de dominio ejecutable, preparado localmente sobre `a66058f`. Las funciones nuevas calculan y validan datos en memoria; no son un conector activo, una migración, una reserva pública ni una certificación Channex. Esta revisión precede a conectar el Checkout y los accesos hoteleros.

**Continuación:** la persistencia transaccional y la promoción de este contrato se documentan en [inventory-persistence-2026-11-30.md](inventory-persistence-2026-11-30.md). Los resultados de esta página corresponden a la entrega de dominio `3c55de2`.

## 1. Decisión y fundamento

El hotel operativo corresponde a un establecimiento Channex. Cada categoría vendible tiene su tipo de habitación y cantidad de unidades; cada plan de tarifa pertenece a una categoría. La documentación admite también habitaciones vendidas individualmente y agrupaciones que reflejen la estructura comercial de la OTA. [1][2]

El contrato de esta primera entrega cubre un hotel que vende por categorías, con planes `per_room`. No convierte automáticamente las habitaciones físicas en propiedades del circuito STR. El tipo `hotel`, la moneda y la zona horaria son explícitos.

La disponibilidad se calcula por categoría y noche. Los planes comparten ese inventario. Los números de habitación, su limpieza, su asignación y sus cerraduras conservan una autoridad operativa separada. La preparación para entrar no es una reducción automática del inventario vendible de toda una categoría. [3][4]

### Ejemplo de configuración

| Categoría | Habitaciones físicas | Cantidad | Planes de tarifa |
|---|---|---:|---|
| Doble | 101–106 | 6 | Doble — Flexible; Doble — No reembolsable |
| Suite | 201–202 | 2 | Suite — Flexible; Suite — No reembolsable |

El hotel tiene ocho unidades y cuatro definiciones de tarifa. La cantidad de planes no multiplica las unidades. Los títulos de planes son únicos dentro del establecimiento, conforme al contrato documentado de Channex; por eso incluyen la categoría. [3] Sus nombres no implementan por sí solos condiciones de cancelación, alimentación ni suplementos; los calendarios de precios y las condiciones comerciales requieren su propia integración.

## 2. Entidades y correspondencias

| Entidad | Identidad y responsabilidad |
|---|---|
| `HotelConfiguration` | Versión del contrato y del establecimiento; organización, hotel, moneda y zona horaria. |
| Categoría | Identificador estable, nombre y ocupación máxima. |
| Unidad física | Identificador estable y etiqueta única en el hotel; referencia a su categoría. |
| Plan de tarifa | Identificador estable, categoría, título y ocupación de referencia del plan `per_room`. |
| Mapeo candidato | UUID del establecimiento, tipos y planes externos con sus relaciones padre. |
| Reserva | Identidad, origen y versión interna; instantánea completa de sus estancias confirmadas. |
| Estancia reservada | Identidad propia, categoría, plan, fechas y ocupación; consume una unidad aun sin asignación física. |
| Bloqueo | Una unidad física, intervalo de noches y motivo explícito: fuera de servicio o bloqueo del propietario. |
| Comando aplicado | Identificador de solicitud, huella, reserva, versión e identidades de estancia utilizadas. |

Los mapeos se validan como un grafo: cada tipo declara el establecimiento al que pertenece; cada plan externo declara establecimiento y tipo. La categoría local del plan debe coincidir con el tipo externo correspondiente. Un conjunto incompleto, duplicado o cruzado no produce una previsualización válida. Esta validación es estructural: no prueba que esos UUID existan ni que un canal esté conectado.

La configuración se construye separadamente del borrador `HotelSetup`. El editor existente preserva los IDs de filas cuyas claves públicas se conservan, pero su contrato sigue siendo de preparación. La futura promoción deberá capturar una versión explícita y mantener identidades operativas estables, evitando que editar el borrador altere reservas, mapeos o credenciales activas.

## 3. Cálculo de inventario

Para cada categoría y noche:

1. Capacidad: cantidad de unidades físicas de esa categoría en la configuración.
2. Bloqueadas: cantidad de unidades distintas con un bloqueo aplicable. Dos bloqueos superpuestos sobre la misma unidad cuentan una sola vez.
3. Reservadas: cantidad de estancias confirmadas que incluyen esa noche, con independencia de la tarifa elegida o de una asignación física.
4. Vendibles: `max(0, capacidad − bloqueadas − reservadas)`.
5. Exceso: `max(0, bloqueadas + reservadas − capacidad)`.

Las fechas son noches locales `YYYY-MM-DD`, con entrada inclusiva y salida exclusiva. Se rechazan fechas imposibles, intervalos vacíos/invertidos y rangos superiores al límite computacional de 730 noches por intervalo. La función no convierte una fecha local a partir de un instante UTC; esa conversión pertenece a la futura integración de entrada.

La configuración no incluye un estado `CLEANING` que automáticamente reste unidades. Una intervención de mantenimiento se representa mediante un bloqueo explícito por unidad y fechas. La limpieza y la ventana de entrada continúan gobernando el acceso en su dominio correspondiente.

### Reservas directas y reservas ya aceptadas por una OTA

Una operación directa que aumentaría un exceso de reservas se rechaza sin modificar el estado recibido. Se permiten reducciones y cancelaciones que alivien un exceso previo, aunque no lo eliminen completamente.

Una reserva OTA ya aceptada debe conservarse aun cuando exceda la capacidad. El contrato registra la reserva, muestra el exceso y deja la cantidad vendible en cero. No resuelve el incidente ni autoriza asignar una habitación inexistente. La futura capa de recepción debe conservar primero el mensaje recibido y gestionar las inconsistencias; un error de mapeo no autoriza perder la reserva ni confirmar su recepción antes de guardarla. [8]

## 4. Modificaciones, cancelaciones e idempotencia

`HotelBookingCommand` es una instantánea canónica completa. Su `expectedVersion` es una versión de concurrencia interna de Pin&Go, no una secuencia supuesta de Channex. La capa de entrada deberá reconciliar las revisiones reales antes de producir estos comandos.

Las estancias llevan IDs estables. No se identifican sólo por categoría ni por posición de un array. El contrato no normaliza directamente el payload de Channex; la documentación de Booking Room aporta datos por estancia, pero el identificador OTA de habitación no está garantizado en todos los canales. [5]

El registro conserva la asociación histórica de los IDs de estancia con su reserva, incluso cuando una modificación los retira. Otra reserva no puede apropiarse de esos IDs. La futura persistencia debe preservar esa asociación aunque compacte su registro de solicitudes.

Reglas:

- Comando nuevo válido: reemplaza la instantánea vigente de la reserva e incrementa su versión.
- Mismo identificador y contenido equivalente: devuelve el estado actual, sin repetir cambios de inventario.
- Mismo identificador con otro contenido: conflicto.
- Versión esperada obsoleta: conflicto; no sobrescribe el estado más reciente.
- Reducción de dos estancias a una: libera únicamente las noches de la estancia retirada.
- Cambio de categoría o fechas: restaura el consumo anterior y aplica el nuevo sobre las fechas afectadas.
- Cancelación completa: deja cero estancias confirmadas y conserva la reserva cancelada.
- Reserva cancelada: un comando posterior no la reactiva; una nueva compra requiere una identidad nueva.

La respuesta identifica estancias retiradas y modificadas para que la futura integración de accesos gestione sus revocaciones. No ejecuta esas revocaciones ni interpreta una reducción de inventario como confirmación de cierre de una puerta.

### Alcance de concurrencia

El motor es puro y devuelve una transición completa sin mutar sus entradas. Todavía no persiste el estado ni hace transacciones entre procesos. Antes de conectarlo al Checkout se deben guardar en una transacción el comando, la versión de reserva, las modificaciones del inventario y las intenciones de salida. También debe protegerse la capacidad compartida entre reservas distintas, con bloqueo de inventario o aislamiento serializable y reintentos; una versión por reserva no basta para ese caso.

La sincronización posterior debe descartar previsualizaciones obsoletas y recalcular desde el estado comprometido. Los ensayos de esta entrega no demuestran carreras entre un webhook real, un cobro y un envío ARI.

## 5. Correspondencia con Channex y límite del envío

El plan de configuración y la previsualización de disponibilidad se etiquetan para revisión. Expresan cantidades enteras y los identificadores correspondientes; no llaman a un proveedor ni son una orden autorizada de publicación.

La previsualización recibe conjuntamente configuración, reservas, bloqueos y rango de fechas. Calcula las cantidades dentro de esa misma llamada y comprueba que reservas y bloqueos pertenecen a la organización y al hotel de la configuración. No acepta un array independiente de cantidades diarias que pudiera haberse calculado para otro hotel. El resultado conserva el ámbito y la versión de configuración que lo originaron; eso permite revisarlo, pero no sustituye comprobar su vigencia antes de un futuro envío.

La API de disponibilidad de Channex acepta cantidades por tipo y fecha, y los planes derivan su disponibilidad de la del tipo. Crear un tipo deja inicialmente su inventario en cero, por lo que crear la estructura no equivale a abrir ventas. [2][4]

La regla de reconciliación es enviar el resultado absoluto calculado desde el inventario local. No se toma una disponibilidad remota que ya contiene la reserva para descontarla otra vez. Hay una discrepancia documental sobre el ajuste automático en confirmaciones entre Properties Collection y el changelog; se debe comprobar el comportamiento y la configuración reales en staging. [1][6]

La futura integración deberá agrupar cambios y respetar el transporte, la cola, los límites y la recepción existentes. No se añade un segundo polling por hotel ni una credencial por habitación a este contrato. La guía oficial favorece lotes y una recepción que confirme sólo datos guardados. [8]

### Restricciones actuales del código revisado

| Camino existente | Supuesto que impide utilizarlo directamente para este hotel |
|---|---|
| `src/distribution/channex-white-label.adapter.ts` | Un tipo principal con cantidad 1 y un plan principal. |
| `src/distribution/ota-connection-orchestrator.service.ts` | Una única pareja principal de tipo y plan. |
| `src/pms/outbound/channex-ari-mapping.service.ts` | Exige un único listing por propiedad. |
| `src/pms/outbound/channex-ari-availability-snapshot.policy.ts` | Calcula únicamente 0/1. |
| `src/pms/outbound/channex-ari-delivery.service.ts` | Rechaza disponibilidad distinta de 0/1. |
| `src/pms/adapters/channex.adapter.ts` | Conserva la primera habitación para su contrato unitario. |

Esta entrega no cambia esos archivos ni sus verificadores. El nuevo módulo de dominio no es importado por el runtime de la aplicación. Su ubicación separada describe una capacidad nueva; no sirve para evadir el contrato de entrega, reenviar por otra ruta ni considerar aprobada la ampliación de certificación.

## 6. Verificación y evidencia

Comandos focalizados:

```sh
node --import tsx --test src/hotel-inventory/configuration.test.ts src/hotel-inventory/booking-state.test.ts src/hotel-inventory/isolation.test.ts
./node_modules/.bin/tsc -p tsconfig.hotel-inventory.json
node --import tsx --test src/contracts/channex-certified-core.freeze.test.ts
```

Resultados del candidato completo, después de corregir y revisar de forma independiente la separación de ámbitos en la previsualización:

| Verificación | Resultado |
|---|---|
| Reservas, modificaciones, cancelaciones e idempotencia | 17/17 aprobadas |
| Configuración, disponibilidad y separación entre hoteles/organizaciones | 10/10 aprobadas |
| Aislamiento respecto de proveedores, datos y runtime de aplicación | 2/2 aprobadas |
| **Suite del nuevo contrato** | **29/29 aprobadas; cero fallos y cero omitidas** |
| TypeScript focalizado, estricto y con `noUncheckedIndexedAccess` | Aprobado |
| Guardas del núcleo certificado Channex | 3/3 aprobadas; conjunto de 126 archivos conservado |

La revisión final del alcance confirma que no hay cambios frente a `a66058f` en Prisma, PMS, servicios, rutas, workers, portal de huésped ni manifiestos de dependencias. Los archivos de la corrección del calendario conservan las huellas verificadas de `31a398f`:

- `src/routes/dashboard.properties.route.ts`: `c747b0d244dbb318da1ef3fdd131bfd3ac849099`.
- `src/services/property-checkout-time-validation.test.ts`: `fe06ec9f276d5cd1cdd859ae53f26198a74b1195`.

El escenario principal parte de seis Dobles disponibles y conserva dos Suites disponibles:

| Operación sobre las mismas noches | Dobles reservadas | Dobles vendibles |
|---|---:|---:|
| Estado inicial | 0 | 6 |
| Confirmar una reserva de dos Dobles | 2 | 4 |
| Reducir esa reserva a una Doble | 1 | 5 |
| Cancelar la estancia restante | 0 | 6 |

El cambio de tarifa utiliza la misma capacidad. Las pruebas también verifican cambio de fechas y categoría, reintentos posteriores a una cancelación, protección de IDs históricos de estancia, exceso de reservas OTA, bloqueos superpuestos y aislamiento entre hoteles con los mismos identificadores locales de categoría.

Estas pruebas de dominio no sustituyen persistencia, autorización del personal, un Checkout real, el envío a staging ni las pruebas desde la interfaz operativa de Pin&Go. Channex diferencia el alcance unitario del multitarifa/multicategoría y evalúa acciones reales del PMS; no se afirma haber ampliado la certificación con este módulo. [7]

## 7. Próxima integración concreta

1. Promover la estructura preparada por un administrador activo a entidades operativas versionadas y persistentes, incorporando moneda, planes y correspondencias validadas.
2. Persistir las transiciones y su registro de idempotencia con protección de la capacidad entre reservas; adaptar el Checkout directo manteniendo una sola compra.
3. Integrar la recepción hotelera por estancia y las intenciones ARI con una revisión específica del alcance certificado, sin relajar el circuito STR existente.
4. Probar en staging desde la interfaz operativa de Pin&Go: dos categorías, cantidades mayores de uno, varios planes, reservas de dos unidades, modificaciones y cancelaciones.
5. Conectar asignación física, preparación y acceso; después verificar puertas reales y el dispensador por separado.

La cuota SaaS del hotel y los requisitos documentales siguen siendo capacidades distintas del inventario por noche. La corrección del calendario y el laboratorio de accesos se heredan de `31a398f` y `a66058f`.

## Referencias oficiales

1. [Properties Collection](https://docs.channex.io/api-v.1-documentation/hotels-collection).
2. [Room Types Collection](https://docs.channex.io/api-v.1-documentation/room-types-collection).
3. [Rate Plans Collection](https://docs.channex.io/api-v.1-documentation/rate-plans-collection).
4. [Availability and Rates](https://docs.channex.io/api-v.1-documentation/ari).
5. [Bookings Collection](https://docs.channex.io/api-v.1-documentation/bookings-collection#booking-room).
6. [Changelog, cambio del 26 de enero de 2026](https://docs.channex.io/changelog).
7. [PMS Certification Tests](https://docs.channex.io/api-v.1-documentation/pms-certification-tests).
8. [Best Practices Guide](https://docs.channex.io/guides/best-practices-guide).
