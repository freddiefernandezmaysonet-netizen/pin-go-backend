# Solicitudes y cotizaciones de cambios de estadía

> **Actualización del 1 de diciembre de 2026:** este documento conserva el historial del prototipo manual de los commits `6ea5dde` y `0022e6c`. Su panel y router dejaron de estar montados en el candidato. La [dirección vigente de operación automática](automation-direction-2026-12-01.md) exige cotización según reglas y consentimiento del huésped, sin aprobación rutinaria del host. Las capacidades y pruebas descritas abajo corresponden al prototipo aislado y no representan el flujo normal aprobado para hoteles.

**Fecha:** 1 de diciembre de 2026, Puerto Rico.

**Base backend:** `2012e4c`, cambios de habitación y extensiones por noches.

**Base dashboard:** `2d77d25`, preparación hotelera, contratación y registro documental.

**Alcance:** panel del hotel, API de personal autorizado y persistencia de solicitudes/cotizaciones. Candidatos locales; esta entrega no implica despliegue.

## Qué puede hacer el hotel

Dentro del detalle de un hotel, un administrador de su organización puede seleccionar una reserva hotelera y una estadía concreta, revisar un traslado o una ampliación, guardar la solicitud y preparar una cotización manual. La cotización incluye un desglose, condiciones y vigencia. Una segunda acción registra la aprobación del hotel sobre esa versión exacta.

La aprobación confirma la propuesta del hotel. La aceptación del huésped, el pago, la reserva temporal de capacidad y la ejecución del cambio siguen siendo pasos distintos. Los endpoints de esta entrega no modifican fechas de inventario, habitaciones asignadas, accesos, cargos ni canales.

Las solicitudes se registran por personal autenticado. No se presentan como peticiones recibidas directamente del huésped, ni se genera una identidad o autorización de huésped a partir del correo, primera habitación o registro documental.

## Por qué el flujo de propiedades no se conectó directamente

La auditoría encontró que `ReservationModification` y los servicios de cambios de propiedades requieren `Reservation`, `Property`, `guestToken`, importes previos y snapshots de precio. Su aplicación también genera trabajo de distribución y reconciliación de acceso. La disponibilidad corresponde a un alojamiento completo, mientras que el hotel requiere capacidad por categoría y continuidad de una habitación física.

`HotelInventoryBooking` todavía no tiene un vínculo comercial verificado con ese token. `HotelGuestStay` es una asociación documental con `Reservation` y una habitación copiada; no representa la identidad lógica multihabitación. Reutilizarla automáticamente dejaría dos autoridades sobre las fechas y el cuarto, además de lectores documentales y accesos apoyados en el estado anterior.

El módulo comercial hotelero existente administra la contratación del hotel con Pin&Go. Esta nueva cotización describe el ajuste propuesto al huésped para una estadía y no utiliza las tablas, metadata ni Checkout de esa suscripción.

## Flujo y estados

| Estado | Significado |
|---|---|
| `REQUESTED` | Solicitud concreta guardada por el hotel, con revisión del antes/después y sin importe asignado. |
| `QUOTED` | Cotización preparada con desglose, condiciones, vencimiento y huella. Puede revisarse antes de aprobarla. |
| `APPROVED` | El hotel aprobó la versión y huella exactas. Sus importes y condiciones quedan inmutables. |
| `WITHDRAWN` | El hotel retiró la propuesta con motivo registrado; el historial se conserva. |
| `STALE` | Estado efectivo de lectura: la reserva cambió de versión o fue cancelada. |
| `EXPIRED` | Estado efectivo de lectura: la cotización alcanzó su vencimiento. |

Una propuesta con estado persistido `QUOTED` puede recotizarse después de vencer si la reserva y la planificación siguen siendo válidas. Una propuesta aprobada no se edita: se puede retirar y preparar otra. Retirar está permitido aunque la reserva haya cambiado o la propuesta haya vencido.

La solicitud se limita inicialmente a reservas `DIRECT` confirmadas y con plan de habitaciones administrado. La estadía seleccionada debe cumplir las condiciones del planificador. Las reservas OTA requieren un flujo comercial del canal que esta entrega no crea.

## Precio configurable por el hotel

Los planes tarifarios del inventario no contienen precios monetarios. Por ello el formulario solicita un importe explícito; no convierte un `ratePlanId` en una tarifa ni supone que un cambio sin cotizar sea gratuito.

La primera versión comercial utiliza USD y centavos enteros. Cada línea tiene ID, descripción, tipo de cargo o crédito e importe. El hotel puede registrar entre 1 y 30 líneas. Las sumas usan `BigInt` y se rechazan fracciones o resultados fuera del rango seguro.

- Diferencia positiva: propuesta de cargo adicional (`PAYMENT_DUE`).
- Diferencia cero: requiere una línea explícita y un motivo de cambio sin cargo (`NO_CHARGE`).
- Diferencia negativa: propuesta de crédito (`CREDIT_DUE`).

El resultado es un ajuste propuesto, no un total nuevo de reserva calculado sin evidencia del contrato original. Un crédito no prueba que exista un pago reembolsable y no ejecuta un reembolso. Los impuestos o cargos que incluya el hotel se registran como importes declarados; no hay un motor tributario automático.

La vigencia se elige entre 1 y 1.440 minutos y se fija con el reloj del servidor. Repetir la misma solicitud conserva el vencimiento original. Una cotización caducada no puede aprobarse.

## Disponibilidad y versiones

Guardar, cotizar y aprobar vuelven a planificar bajo el mismo bloqueo de `HotelInventory` que utilizan las reservas y los cambios de estadía. Se comprueba la versión original del booking, la categoría, la ocupación, los bloqueos y los solapamientos físicos.

Una consulta previa no retiene capacidad. Si después otra reserva ocupa una noche añadida o el cuarto de destino, la acción se rechaza sin alterar la propuesta ni el inventario. La aprobación del hotel tampoco constituye un bloqueo de venta.

Cada cotización queda ligada al ámbito, propuesta, reserva, estadía, operación, versiones, planes antes/después, desglose, condiciones y vencimiento. Aprobar requiere la versión actual de la propuesta y su huella exacta. Una revisión del precio invalida la huella anterior.

## Persistencia y recuperación

La migración aditiva `20261201060000_hotel_stay_proposals` crea:

| Tabla | Función |
|---|---|
| `HotelStayProposal` | Proyección actual de la propuesta, enlazada a una reserva del mismo hotel y organización. |
| `HotelStayProposalCommand` | Comando canónico, autor, huella, versión aplicada, snapshot resultante y fecha evaluada. |

Cada comando se registra junto con la proyección en una sola transacción. La clave de idempotencia incluye el ámbito; la huella incluye el actor y todos los datos del comando. El mismo identificador con otro cuarto, precio, actor o contenido produce conflicto.

El replay devuelve la proyección actual y la versión aplicada originalmente. Se resuelve antes de exigir otra vez la versión, vigencia o disponibilidad de una operación antigua. No vuelve a extender el plazo, restaurar una propuesta retirada ni crear otra cotización.

El lector reconstruye las versiones consecutivas del historial. El primer plan anterior debe coincidir con una versión del mismo booking en el historial de asignaciones previamente validado. Los comandos posteriores se reproducen con su autor y fecha guardados para comprobar su snapshot. Una proyección alterada, un comando incompatible o un historial incompleto producen `HOTEL_STAY_PROPOSAL_CORRUPT`.

La aplicación sólo escribe las dos tablas nuevas. Reutiliza lectores y el planificador hotelero; no importa los escritores de inventario ni los servicios de propiedades, pagos o proveedores. Las pruebas de aislamiento mantienen esta separación mediante listas de consumidores explícitas.

## API y controles de acceso

Base autenticada: `/api/dashboard/hotels/:hotelId/stay-proposals`.

| Método y ruta relativa | Operación |
|---|---|
| `GET /` | Workspace con reservas y propuestas paginadas por separado, 25 de cada una. |
| `POST /preview` | Revisión del antes/después sin escritura. |
| `POST /` | Guardar solicitud. |
| `POST /:proposalId/quote` | Preparar o revisar cotización. |
| `POST /:proposalId/approve` | Registrar aprobación del hotel. |
| `POST /:proposalId/withdraw` | Retirar con motivo. |

El router admite los roles hoteleros existentes `ADMIN` y `ORG_ADMIN`. Obtiene organización de la sesión y hotel de la URL. El servicio vuelve a comprobar usuario activo, rol, organización y existencia del hotel dentro de la transacción. No acepta una organización, rol o identidad de huésped en el cuerpo como autoridad.

Las mutaciones requieren JSON y el control de origen confiable existente. Las respuestas son privadas y sin caché; los errores imprevistos no exponen cuerpos, precios, datos personales ni mensajes del driver. El router no ofrece rutas de ejecución, aceptación del huésped o cobro.

Si el hotel existe pero todavía no tiene inventario operativo promovido, el workspace responde `NOT_PROMOTED` y el panel muestra ese estado. No crea reservas sintéticas ni trata `PENDING_CONNECTIONS` como prueba de operación activa.

## Interfaz

El panel se incorpora a `HotelDetail` dentro de `/hotels/:id`. Mantiene el perímetro de navegación de las cuentas `HOTEL_ONLY`, los roles actuales y los estilos del espacio hotelero. Usa textos completos en español e inglés.

La selección se hace por estadía lógica, con sus tramos y cuarto asignado; no cuenta cada segmento como otra habitación contratada. La revisión muestra el antes/después y el desglose monetario antes de aprobar.

Las respuestas se validan contra el ámbito solicitado, incluidos configuración, reservas, planes y propuestas. El detalle del hotel comprueba además que el hotel recibido corresponde a la URL y a la organización autenticada antes de montar los paneles. Al cambiar de contexto se cancelan lecturas y se descartan resultados anteriores. Ante una respuesta incierta de una mutación se conservan el comando y su identificador, se bloquea la edición y se permite reintentar esa misma operación.

Un temporizador compartido actualiza cada 30 segundos los estados de vencimiento de la lista y del detalle; la API vuelve a comprobar el plazo con el reloj del servidor al aprobar. Los importes se convierten y presentan con centavos exactos, incluido el límite de enteros seguros.

## Verificación

| Comprobación | Resultado |
|---|---|
| Suite de inventario, planes por noches y propuestas | **99/99 aprobadas**, sin omisiones. Incluye persistencia, HTTP, aislamiento, concurrencia real con dos conexiones y fallos transaccionales. |
| Migraciones en base desechable | **113 aplicadas**, incluida la nueva migración de propuestas. |
| TypeScript backend | **3 comprobaciones aprobadas**: inventario, cambios de estadía y propuestas. |
| Contrato congelado del núcleo certificado de Channex | **3/3 aprobadas**. |
| Calendario de propiedades | Se conservaron sin cambios los archivos del arreglo incorporado en la base. |
| Interacción del dashboard | **26/26 aprobadas**: 15 del módulo nuevo y 11 del acceso hotelero afectado. |
| TypeScript del módulo frontend nuevo | **Aprobado** para API, panel y tipos de Vite. |
| Lint de fuentes modificadas | **Aprobado** para API, panel y `HotelsPage.tsx`. |
| Compilación del dashboard | **Aprobada**; conserva advertencias existentes de CSS, tamaño de bundle y datos de Browserslist. |
| Navegador local con respuestas simuladas | **Aprobado** en 1280, 390 y 320 píxeles, español e inglés; 4 escrituras de propuesta simuladas, cero peticiones externas o a proveedores y cero rutas inesperadas. |

La revisión visual cubrió el antes/después, cotización con cargo y crédito, aprobación, retiro y motivo de cambio sin cargo. Se inspeccionaron las capturas de escritorio y móvil y se verificó la ausencia de desbordamiento horizontal.

**Límite del chequeo de tipos del dashboard:** al ampliar la configuración estricta a `HotelsPage.tsx`, sus imports incorporan nueve errores `TS18047` sobre `item.currentStay` en `HotelGuestRegisterPanel.tsx`, archivo previo que esta entrega no modifica. El chequeo estricto aprobado se limita al módulo nuevo. La integración de `HotelDetail` queda comprobada por sus pruebas de interacción, lint y compilación; no se presenta esta entrega como una limpieza de tipos de todo el dashboard.

La evidencia definitiva del backend está en `/tmp/pingo-hotel-inventory-6z69J4`: `inventory-tests.log`, `migrations.log` y los tres logs de tipos. El runner finalizó con código 0 y detuvo PostgreSQL. Las pruebas del dashboard y el navegador quedan reproducibles en `src/pages/hotels/hotelStayProposals.interaction.test.mjs`, `src/pages/hotels/hotelOwnerEntry.interaction.test.mjs` y `tests/hotel-stay-proposals.browser.mjs` del candidato frontend.

El runner backend crea un PostgreSQL nuevo limitado a loopback, verifica la identidad del destino y aplica únicamente allí todas las migraciones. Utiliza un entorno permitido y configuración temporal de Prisma sin `.env`, y detiene el servidor al finalizar. La implementación nueva usa SQL parametrizado; no regenera el cliente compartido.

El dashboard utiliza las pruebas de interacción existentes, DTOs de respuesta comprobados y una revisión visual en navegador local con datos de prueba. Las pruebas no realizan cobros, envíos de correo ni llamadas a Channex, TTLock o el dispensador.

## Siguiente integración operativa

Antes de permitir aceptación digital o Checkout, hace falta una identidad comercial de huésped vinculada de forma explícita a la reserva y estadías autorizadas. También se requiere una reserva temporal de capacidad que reconozcan todos los escritores hoteleros relevantes, para coordinar el plazo de pago con la habitación física y las noches.

La aplicación posterior deberá confirmar importe, cuenta y evidencia del pago cuando corresponda, ejecutar el cambio exacto de forma atómica y conciliar el registro documental y acceso. Las horas reales de entrega, habitación lista, revocación y confirmación de credenciales siguen siendo autoridades operativas distintas del plan por noches.

Este candidato no modifica la certificación Channex ni sustituye el arreglo del calendario. Para publicar deberá integrarse con la versión vigente de la rama de entrega y pasar los controles de despliegue correspondientes.

## Referencias de implementación

- [Modelo de propuestas](../../src/hotel-stay-proposals/model.ts).
- [Política de cotización](../../src/hotel-stay-proposals/policy.ts).
- [Servicio transaccional](../../src/hotel-stay-proposals/service.ts).
- [Router del hotel](../../src/routes/hotel-stay-proposals.routes.ts).
- [Pruebas de persistencia](../../tests/hotel-stay-proposals.database.test.ts).
- [Entrega de planificación por noches](stay-changes-2026-12-01.md).
