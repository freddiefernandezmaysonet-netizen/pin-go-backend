# Extensiones y cambios de habitación por noches

**Fecha:** 1 de diciembre de 2026, Puerto Rico.  
**Base:** `3b29b86`, persistencia del inventario hotelero.  
**Estado:** candidato local de backend, con API interna de planificación y persistencia. Esta entrega todavía no constituye un flujo del huésped publicado.

## Resultado funcional

Una reserva puede conservar una misma estadía aunque se divida en varios tramos de habitación. Se puede asignar inicialmente un cuarto, añadir noches, cambiar de cuarto desde una noche concreta y cancelar antes de la llegada. La reserva, sus cantidades, el plan físico y el historial del cambio se guardan en la misma transacción.

Ejemplo: una Doble del 1 al 3 de junio se amplía hasta el 5. El segmento original del 1 al 3 permanece intacto; se añade otro del 3 al 5. La llegada sigue siendo el día 1. Si el cuarto actual está ocupado desde el día 3, la extensión en ese cuarto se rechaza aunque haya otra Doble disponible. Seleccionar expresamente otro cuarto permite crear allí el tramo añadido si está disponible.

Los intervalos representan noches locales del hotel, con salida exclusiva. Un tramo del 1 al 3 consume las noches 1 y 2. Una fecha de cambio no acredita un traslado físico a una hora concreta, la entrega de tarjeta ni el estado de la cerradura.

## Estadías lógicas y segmentos

`HotelStayPlan.logicalStays` conserva una identidad estable por habitación contratada. Cada estadía contiene segmentos contiguos; cada segmento corresponde exactamente a una línea `HotelBookedRoom` y añade `roomId`, que puede ser `null` antes de asignar.

La interfaz futura debe contar `logicalStays`, no las líneas de inventario. Una reserva de dos habitaciones continúa teniendo dos estadías lógicas aunque una se divida en varios tramos por una extensión o un traslado.

Al leer una reserva todavía no administrada por esta capa, se deriva un plan sin escribirlo: una estadía por línea original, con habitación sin asignar. La primera operación efectiva persiste el plan completo. Las otras estadías de la reserva conservan sus fechas, categoría, tarifa, ocupación y asignación.

El identificador lógico original se conserva incluso si un traslado efectivo desde la llegada retira su primer segmento. El journal de inventario mantiene la propiedad histórica del identificador. Las continuaciones y los comandos tienen IDs deterministas derivados del ámbito, la reserva y la solicitud.

## Reglas de cada operación

| Operación | Reglas de admisión y resultado |
|---|---|
| `ASSIGN_ROOM` | La estadía seleccionada debe estar sin asignar. Se permite hasta el día local de llegada inclusive; asignar después inventaría un historial que esta operación no pretende registrar. El cuarto debe pertenecer al hotel y corresponder a la categoría de sus segmentos. |
| `EXTEND_STAY` | La nueva salida debe ser posterior a la actual. Se permite hasta el día de salida actual inclusive, sin afirmar validez de acceso después de la hora de checkout. El último tramo debe tener cuarto asignado. Se añade un segmento para las nuevas noches, conservando todos los anteriores. |
| `MOVE_ROOM` | La fecha efectiva debe ser hoy o posterior y estar dentro de la estadía, antes de la salida. Conserva el prefijo anterior a esa fecha y reemplaza toda la cola futura por un segmento en el cuarto y plan tarifario elegidos. La estadía debe estar asignada. |
| `CANCEL_BOOKING` | Sólo se admite antes de la primera llegada de la reserva. Vacía el plan vigente y cancela el inventario; los registros anteriores quedan en el historial. No representa salida anticipada durante la estancia. |

Una extensión conserva por defecto el último cuarto y plan tarifario. Puede recibir un destino y una tarifa explícitos para las noches añadidas. Si cambia la categoría, la tarifa seleccionada debe corresponder a la nueva categoría y admitir la ocupación existente.

Un traslado dentro de la misma categoría divide los tramos físicos sin cambiar las cantidades vendibles agregadas. Un traslado Doble → Suite conserva las noches anteriores en Doble y modifica exclusivamente las noches desde la fecha efectiva. Una solicitud que no cambia el cuarto ni la tarifa de la cola se rechaza como operación vacía.

Se mantienen los límites del contrato de inventario, incluidos los rangos de hasta 730 noches por segmento. Un traslado que requiera una cola individual mayor se rechaza sin cambiar el estado; esta entrega no amplía ese límite.

## Disponibilidad y autoridad

Todas las operaciones comprueban categoría, tarifa y ocupación contra la configuración operativa del hotel. El nuevo plan se valida contra todos los planes administrados del mismo hotel y sus bloqueos de habitaciones. Ningún cuarto puede tener segmentos superpuestos, ni siquiera dentro de una misma reserva. Las reservas sin cuarto asignado siguen consumiendo inventario por categoría.

Una previsualización no retiene capacidad. Al aplicar el cambio, la operación vuelve a leer y validar el estado bajo el bloqueo del hotel. Otra reserva puede haber consumido una noche que estaba disponible al consultar.

La autoridad se revalida en `DashboardUser`. Las reservas directas permiten administradores activos de la organización propietaria y administradores de plataforma. Las modificaciones sobre reservas OTA conservan el requisito de autoridad de plataforma del servicio de inventario. Además, toda modificación voluntaria debe evitar aumentar un déficit de capacidad, aunque su reserva haya llegado de una OTA. Esto no ejecuta una modificación en el canal externo.

La fecha actual se calcula con la zona horaria guardada del hotel y el reloj del servidor, después de adquirir el bloqueo. El reloj inyectable es una dependencia interna usada en las pruebas, no un campo de la solicitud. Si la operación espera y cruza de día, utiliza la fecha posterior a esa espera.

## Persistencia, reintentos e historial

La migración `20261201050000_hotel_stay_changes` añade dos tablas:

| Tabla | Función |
|---|---|
| `HotelStayPlan` | Proyección vigente de una reserva, versión y referencia a su último cambio del mismo hotel y reserva. |
| `HotelStayChange` | Registro de la solicitud completa, actor, huella canónica, fecha local de evaluación, revisión/comando de inventario y planes anterior/posterior. |

Las claves compuestas incluyen organización y hotel. Los checks SQL refuerzan la identidad y forma de los JSON. La aplicación sólo inserta en el historial de cambios; no ofrece una operación que edite o compacte esas evidencias.

El servicio captura actor, ámbito y solicitud antes de cualquier espera. Dentro de una sola transacción revalida al actor, bloquea `HotelInventory`, reconstruye el estado y sus planes, resuelve reintentos, calcula el cambio y guarda inventario, identidades, intención, historial y plan. Usa el writer de inventario extraído de la implementación anterior; no abre una segunda transacción ni un motor alternativo de cantidades.

La huella incluye la solicitud física completa: cuarto de destino, fecha efectiva o nueva salida, estadía lógica, versión esperada, ámbito y actor. Reutilizar la misma clave con otro destino produce conflicto. Repetir exactamente una operación aplicada devuelve el plan y la reserva actuales junto a la revisión donde se aplicó originalmente. Se resuelve antes de volver a evaluar fechas o versiones, por lo que un reintento antiguo no restaura un cuarto ni una reserva cancelada.

Una reserva que ya tiene plan queda protegida frente al escritor genérico de snapshots: sus mutaciones nuevas reciben `HOTEL_STAY_PLAN_REQUIRED`. Los replays genéricos válidos siguen siendo operaciones sin escritura. No hay un parámetro de bypass para el cliente.

El lector comprueba la cadena completa de cambios. Reconstruye cada operación con su estado anterior y fecha histórica, compara el plan resultante y la huella del comando central, y ata el primer estado anterior a su comando de inventario original. Esta reconstrucción verifica la operación y su evidencia; no vuelve a decidir la disponibilidad histórica de otros huéspedes. También comprueba que la proyección actual coincida con el último cambio y con la reserva vigente. Una incoherencia produce `HOTEL_STAY_PLAN_CORRUPT`.

## API interna

```ts
getHotelStayPlan(db, actor, scope, bookingId);
previewHotelStayChange(db, actor, scope, request, options?);
applyHotelStayChange(db, actor, scope, request, options?);
```

Todas las respuestas identifican el alcance como `HOTEL_STAY_PLAN_ONLY`. La previsualización entrega estado actual, reserva/plan propuestos y cambios de disponibilidad. La aplicación devuelve `APPLIED` o `REPLAYED`, estado vigente y revisión aplicada.

Estas funciones todavía no están montadas en rutas, pantallas ni workers. Los IDs de plan tarifario comprueban compatibilidad; no son una cotización ni contienen un importe a cobrar.

## Verificación reproducible

El runner existente incorpora el nuevo suite y su typecheck:

```sh
node scripts/hotel-inventory-test.mjs --embedded-runtime /ruta/absoluta/runtime-postgres
```

El runtime externo debe contener `node_modules/embedded-postgres`. El runner crea un cluster nuevo en loopback, utiliza la base exacta `pingo_hotel_inventory_test` y puerto 55450, verifica el servidor y carga una configuración temporal de Prisma sin `.env`. Aplica el historial completo de migraciones únicamente allí y detiene PostgreSQL al terminar. No regenera el cliente compartido.

**Resultado final:** 75/75 pruebas aprobadas, cero fallos y cero omitidas; ambos typechecks aprobados. El runner terminó con código 0 y detuvo PostgreSQL.

| Comprobación | Resultado |
|---|---:|
| Contrato de inventario y aislamiento de capacidades | 32/32 |
| Persistencia de inventario anterior | 16/16 |
| Cambios de estadía con PostgreSQL | 23/23 |
| Guardas del destino de pruebas | 4/4 |
| TypeScript estricto de inventario y cambios de estadía | Ambos aprobados |
| Esquema Prisma, validación sin conexión | Aprobado |
| Migraciones en base nueva descartable | 112 aplicadas |
| Núcleo certificado Channex | 3/3 |

La ejecución final, posterior al endurecimiento del historial, conserva sus logs en `/tmp/pingo-hotel-inventory-hde0yB`: `migrations.log`, `inventory-tests.log`, `inventory-types.log` y `stay-change-types.log`. El runner verifica explícitamente que Prisma omite la carga automática del entorno. Los casos y el procedimiento reproducible permanecen en el repositorio.

La matriz cubre la extensión real manteniendo llegada; cambio de una sola habitación de una reserva múltiple; falta de capacidad en una noche añadida; continuidad física; traslado de categoría; límites temporales y permisos; replay después de modificaciones y cancelación; protección frente al escritor genérico; rollback con fallos inducidos al guardar plan o historial; e integridad de los snapshots históricos.

Las regresiones finales comprueban el traslado desde la propia llegada, seguido de reconexión y extensión con el identificador lógico original; y tres corrupciones del historial que se rechazan: cuarto cambiado simultáneamente en historial y proyección, fecha histórica incompatible, y estado anterior inventado para una cancelación inicial. Cada alteración de prueba se limita al hotel sintético y se restaura antes de continuar.

Las pruebas concurrentes usan conexiones independientes y observan dos PIDs esperando el bloqueo real antes de liberarlo. Comprueban una extensión frente a otra reserva por la última unidad, dos reservas que compiten por el mismo cuarto físico y la evaluación del reloj después de esperar. También verifican que modificar el objeto enviado mientras espera no cambie la solicitud capturada.

Los tres controles del núcleo certificado Channex pasaron. Los archivos del arreglo de calendario mantienen sus huellas `c747b0d244dbb318da1ef3fdd131bfd3ac849099` y `fe06ec9f276d5cd1cdd859ae53f26198a74b1195`.

## Integraciones pendientes

Para ofrecer estos cambios al huésped falta conectar la solicitud y aprobación con una cotización vigente, las reglas de precio del hotel, el cobro o ajuste correspondiente y su confirmación. El cobro por usar Pin&Go y el importe de las noches del huésped tienen autoridades y contratos distintos.

La ejecución física requiere coordinar habitación lista, instante real del traslado, revocación del acceso anterior y confirmación del acceso nuevo. Ampliar el plan de una estadía no demuestra que una tarjeta NFC o un PIN ya tenga la vigencia ampliada. La limpieza y la disponibilidad operativa del cuarto anterior requieren sus propias confirmaciones.

También falta la entrada/salida hotelera de Channex, el vínculo con el registro comercial/documental y la interfaz correspondiente. La cancelación durante una estancia, salida anticipada, acortamiento y reasignación retrospectiva necesitan operaciones distintas que preserven las noches utilizadas.

El lector reconstruye el estado completo y el historial del hotel. El alcance son pequeños hoteles; la suite no acredita rendimiento con años de operaciones ni sustituye una futura estrategia de paginación o proyecciones verificables.

## Archivos principales

- [Contrato y respuestas](../../src/hotel-stay-changes/model.ts).
- [Política por noches](../../src/hotel-stay-changes/policy.ts).
- [Servicio transaccional](../../src/hotel-stay-changes/service.ts).
- [Pruebas con PostgreSQL](../../tests/hotel-stay-changes.database.test.ts).
- [Persistencia de inventario anterior](inventory-persistence-2026-11-30.md).
- [Laboratorio de acceso por habitación](room-access-lab-2026-11-30.md).
