# Persistencia del inventario hotelero

**Fecha:** 30 de noviembre de 2026, Puerto Rico.

**Base del candidato:** `3c55de2`, contrato de inventario por categoría.

**Alcance:** implementación candidata de persistencia y promoción administrativa, con validación en PostgreSQL local descartable. Las funciones reciben el cliente de base de datos y el actor de la aplicación; todavía no están montadas en rutas, workers, Checkout ni proveedores.

## 1. Resultado funcional

El borrador que prepara Pin&Go puede convertirse en una configuración operativa inicial persistida. Las reservas de inventario se aplican sobre esa configuración dentro de una transacción y un bloqueo por hotel. La cantidad vendible continúa calculándose mediante el contrato de dominio de la entrega anterior.

El campo `capacity` de una categoría del borrador significa ocupación máxima de huéspedes. La cantidad de unidades vendibles se obtiene de las habitaciones físicas incluidas en esa categoría. El motor conserva esta distinción al promover.

La promoción no es activación de ventas ni aceptación del contrato comercial. Puede prepararse antes del cobro SaaS. Las reglas de facturación, elegibilidad comercial, pago del huésped, registro documental y acceso físico requieren sus integraciones explícitas.

## 2. Datos guardados

| Tabla nueva | Responsabilidad |
|---|---|
| `HotelInventory` | Configuración inicial independiente del borrador, ámbito, versiones, actor de promoción, huella de solicitud y bloqueos de unidades. Es la fila de exclusión del hotel. |
| `HotelInventoryBooking` | Estado actual de cada reserva de inventario, versión, origen y estancias por categoría/fechas. |
| `HotelInventoryCommand` | Solicitudes aplicadas, huella canónica, versión de reserva, revisión de inventario y actor. |
| `HotelInventoryStayIdentity` | Propiedad histórica de cada identificador de estancia, incluso después de retirarlo o cancelar la reserva. |
| `HotelInventoryIntent` | Evidencia de cada operación confirmada y claves que una futura integración debe reconciliar. |

Las tablas se relacionan mediante claves compuestas que incluyen organización y hotel. El padre referencia el `HotelSetup` de la misma organización. Los comandos y las identidades históricas referencian una reserva del mismo ámbito; cada intención referencia una revisión del journal correspondiente.

La migración `20261201040000_hotel_inventory_persistence` crea únicamente estas tablas, índices, claves externas y comprobaciones. No modifica columnas ni datos de tablas anteriores. Prisma incorpora las relaciones inversas sin cambiar su almacenamiento existente.

Las comprobaciones SQL refuerzan los ámbitos JSON, las versiones, los estados, las formas básicas del snapshot y la correspondencia externa. La validación del dominio sigue siendo necesaria para las reglas de ocupación, categorías, tarifas, fechas e identidades.

## 3. Promoción administrativa

API interna:

```ts
promoteHotelInventory(db, actor, hotelSetupId, {
  requestId,
  expectedSetupVersion,
  currency,
  ratePlans,
  channexMapping?,
});
```

La función revalida un administrador activo de plataforma y bloquea el borrador antes de leer su estructura. Exige la versión solicitada, el estado `PENDING_CONNECTIONS` y ausencia de incidencias de preparación. Ese nombre de estado identifica la fase del borrador; no acredita conexión a un proveedor.

Organización, hotel, nombre, zona horaria, categorías y habitaciones se obtienen de los datos guardados. Las claves públicas UUID de las categorías y habitaciones pasan al contrato operativo. El cliente proporciona moneda, planes y, opcionalmente, un mapeo completo declarado. No puede sustituir el ámbito ni enviar otra estructura física durante esta operación.

Reglas de persistencia:

- Primera promoción: configuración versión 1, revisión de inventario 0 y bloqueos vacíos.
- Misma solicitud y contenido canónico: devuelve el inventario actual, incluidas reservas posteriores, sin escribir otra promoción.
- Misma solicitud con otros datos: conflicto.
- Otra solicitud para un hotel promovido: conflicto; no reemplaza la configuración operativa.
- Edición posterior del borrador: conserva su comportamiento anterior y no modifica la copia operativa.

La huella incluye el administrador que originó la solicitud. La normalización de arrays e identificadores externos hace equivalentes los reintentos cuyo contenido lógico es el mismo.

Un establecimiento externo declarado sólo puede estar reclamado por un hotel operativo en esta base. El UUID es único y se compara con el de la configuración. Esta restricción no verifica la existencia del establecimiento ni sus credenciales, canales o entorno remoto.

## 4. Transacción de reserva y concurrencia

API interna:

```ts
applyHotelInventoryBooking(db, actor, scope, command);
```

La secuencia es:

1. Capturar copias de actor, ámbito y comando antes de comenzar las esperas asíncronas.
2. Revalidar el usuario activo y su organización/rol, manteniendo un bloqueo compartido sobre su fila durante la operación.
3. Bloquear con `FOR UPDATE` la fila `HotelInventory` del hotel.
4. Leer después de ese bloqueo configuración, reservas, journal, identidades e intenciones; comprobar su coherencia.
5. Ejecutar el motor puro sobre el estado vigente.
6. Si la operación es nueva, guardar reserva, journal, identidades nuevas, intención y revisión de inventario en la misma transacción.
7. Devolver éxito tras confirmar la transacción.

Si dos reservas distintas compiten por la última unidad del mismo hotel, ambas atraviesan la misma fila de exclusión. La segunda calcula contra los datos confirmados por la primera. Una versión optimista por reserva no sustituye este control compartido.

Se usa `ReadCommitted` explícito. PostgreSQL permite que una sentencia posterior vea el estado recién confirmado después de esperar un bloqueo; por ello la lectura de hijos se hace después de adquirir el padre, y se conserva ese bloqueo hasta terminar. Las consultas de inventario usan `FOR SHARE` sobre el mismo padre para reconstruir un estado consistente. [1][2]

El orden es usuario, borrador cuando corresponde, y hotel operativo. Los reintentos por deadlock o conflicto de serialización repiten la transacción completa, con un máximo de tres intentos. No hay llamadas a proveedores dentro de ella.

La protección descrita corresponde a las operaciones que usan este servicio y su fila de exclusión. Una futura operación que cambie bloqueos o configuración debe respetar el mismo límite. No se promete exclusión frente a escrituras arbitrarias de un administrador directamente en SQL.

## 5. Autoridad, idempotencia y recuperación

La promoción exige `PLATFORM_ADMIN` activo. Las consultas y las operaciones directas permiten administradores activos de la organización propietaria, con rol y organización revalidados en la base. En esta entrada interna, los comandos OTA requieren autoridad de plataforma porque el motor conserva reservas externas aceptadas aunque excedan capacidad. Una futura entrada pública debe fijar el origen desde su autoridad de recepción y nunca dejarlo a elección del huésped.

Los argumentos se copian antes de abrir la transacción. Cambiar un objeto del caller durante la espera no puede transformar una solicitud DIRECT en OTA ni redirigir sus escrituras a otro hotel.

Un replay devuelve la reserva y revisión actuales sin nuevo journal, intención o decremento. Después de cancelar, repetir la confirmación antigua no restaura estancias. Las identidades históricas se conservan en una tabla única además del journal; esta entrega no compacta ninguno de los dos.

El lector valida las versiones consecutivas de cada reserva, la secuencia global de revisiones, la correspondencia de identidades y una intención por comando. Un estado incoherente produce `HOTEL_INVENTORY_CORRUPT`, sin continuar a una nueva escritura.

## 6. Versiones y disponibilidad

| Valor | Qué representa |
|---|---|
| `sourceSetupVersion` | Revisión del borrador usada para la promoción original. |
| `configuration.version` | Versión del contrato operativo; la inicial permanece inmutable en esta entrega. |
| `booking.version` | Secuencia de modificaciones de una reserva concreta. |
| `inventoryRevision` | Secuencia de comandos nuevos aplicados al hotel, compartida entre reservas distintas. |

`getHotelInventoryAvailability` acepta `expectedInventoryRevision`. Si ya hubo otra operación, rechaza esa expectativa con `HOTEL_INVENTORY_REVISION_CONFLICT`. La respuesta incluye la revisión que originó la previsualización.

Esta comprobación detecta obsolescencia al leer; no es una reserva de capacidad, un bloqueo que sobreviva a la llamada ni una garantía de entrega a un canal. La futura salida deberá reconciliar y recalcular desde estado vigente antes de utilizar las cantidades.

Cada intención guarda `BOOKING_COMMITTED`, ámbito, revisiones, reserva, claves de categoría/noche afectadas e IDs de estancias cambiadas o retiradas. No guarda un payload autorizado de envío. Todavía no hay consumidor de estas intenciones ni cambios en el transporte Channex.

## 7. Pruebas y reproducción

La ejecución usa un cluster PostgreSQL nuevo, limitado a loopback, con base exacta `pingo_hotel_inventory_test` y puerto 55450. El runner construye un entorno permitido de forma explícita, comprueba la identidad del servidor y utiliza una configuración temporal de Prisma que no carga `.env`. No regenera el cliente compartido ni añade dependencias del proyecto.

El runtime `embedded-postgres` debe estar instalado aparte. Comando del runner:

```sh
node scripts/hotel-inventory-test.mjs --embedded-runtime /ruta/absoluta/runtime-postgres
```

El argumento señala un directorio que contiene `node_modules/embedded-postgres`. El runner aplica las migraciones del candidato sólo al cluster creado y ejecuta guardas, integración, contrato y typecheck; detiene el servidor en `finally`. Los logs se conservan en el directorio temporal que informa la ejecución.

**Resultado final:** 50/50 pruebas aprobadas, cero fallos y cero omitidas. El runner terminó con código 0 y detuvo PostgreSQL.

| Verificación | Resultado |
|---|---:|
| Contrato de dominio y aislamiento de capacidades | 30/30 |
| Persistencia y concurrencia en PostgreSQL | 16/16 |
| Guardas del destino de pruebas | 4/4 |
| TypeScript focalizado estricto | Aprobado |
| Validación del esquema Prisma | Aprobada |
| Guardas del núcleo certificado Channex | 3/3 |

Se aplicó el historial completo de 111 migraciones sobre una base nueva. Este candidato aporta una de ellas, `20261201040000_hotel_inventory_persistence`. El log verificó que Prisma omitió la carga automática del entorno. La ejecución final conservó sus logs en `/tmp/pingo-hotel-inventory-NBeb6M`; la evidencia reproducible y los casos permanecen en el repositorio.

| Escenario observado | Resultado |
|---|---|
| Dos reservas distintas por la última Doble | Una aceptada; una rechazada; una reserva, un comando, una identidad y una intención guardados. Doble disponible: 0; Suite disponible: 1. |
| Dos reintentos simultáneos de una reserva de dos habitaciones | Un `APPLIED` y un `REPLAYED`; una revisión y una intención. |
| Edición de borrador que obtiene el bloqueo antes de la promoción | La promoción obsoleta se rechaza y no crea configuración operativa. |
| Cambio del objeto solicitado durante la espera | Conserva origen, actor y hotel capturados; sin escrituras en el otro hotel. |
| Fallo real al insertar la intención | Rollback completo tanto de una reserva nueva como de una cancelación. |
| Cancelación y replay después de reconectar | Se conserva la cancelación; las estancias retiradas mantienen su propietario histórico. |
| Mismo establecimiento externo para dos hoteles | Conflicto controlado y cero filas nuevas para la promoción rechazada. |

Las cinco pruebas de concurrencia observaron dos backends distintos esperando una barrera de PostgreSQL antes de liberarla. La prueba de atomicidad instala un trigger limitado a un hotel sintético que hace fallar la escritura de la intención y comprueba el rollback de la operación completa. Los conteos y el registro sintético de referencia de los dominios existentes se conservaron durante la suite.

El núcleo certificado Channex conserva sus tres guardas aprobadas. Los archivos del arreglo del calendario mantienen las huellas verificadas `c747b0d244dbb318da1ef3fdd131bfd3ac849099` y `fe06ec9f276d5cd1cdd859ae53f26198a74b1195`. No se cambiaron rutas, servicios existentes, workers, servidor, dependencias ni código PMS en esta entrega.

## 8. Límites y siguiente integración

La primera configuración operativa sólo puede crearse; una nueva promoción no la reemplaza. Aún faltan las operaciones versionadas para cambiar estructura, mapeos y bloqueos después de promover. Tampoco hay una pantalla o endpoint que invoque estas funciones.

El registro de reserva de inventario no sustituye la reserva comercial completa: no incluye pago, datos del huésped, confirmación documental ni asignación de cerradura. Los modelos existentes `Reservation`, `Property` y `HotelGuestStay` conservan sus contratos.

Esta versión reconstruye el estado completo del hotel y serializa sus operaciones de escritura. Su alcance inicial son pequeños hoteles; estas pruebas no constituyen un benchmark de carga ni prueban un histórico de varios años. Cualquier optimización de lecturas o compactación futura debe preservar la propiedad histórica de las estancias y la secuencia de revisión.

El siguiente paso es conectar la preparación administrativa a esta promoción y definir la entrada de reserva comercial que use la transacción, manteniendo las validaciones de cobro y elegibilidad. Después se integra la recepción y salida hotelera de Channex con la revisión específica del alcance certificado, y finalmente la asignación física/acceso ya ensayados en el laboratorio.

## Referencias

1. [PostgreSQL 16: Explicit Locking](https://www.postgresql.org/docs/16/explicit-locking.html).
2. [PostgreSQL 16: Transaction Isolation](https://www.postgresql.org/docs/16/transaction-iso.html).
3. [Contrato de dominio anterior](inventory-contract-2026-11-30.md).
4. [Laboratorio de acceso por habitación](room-access-lab-2026-11-30.md).
