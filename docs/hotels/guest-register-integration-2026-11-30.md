# Registro de huéspedes hoteleros — integración para revisión

> **Dirección de producto actualizada el 1 de diciembre de 2026:** la asociación manual por reserva que describe este candidato es una limitación de la integración inicial. La [operación automática de hoteles](automation-direction-2026-12-01.md) requiere generar ese vínculo desde la reserva y sus estadías, sin una acción administrativa por cada huésped. Consulta, corrección y exportación siguen siendo herramientas de supervisión; el procedimiento manual de este documento no es el recorrido ordinario objetivo.

**Fecha:** 30 de noviembre de 2026.

**Jurisdicción inicial:** Puerto Rico (`US-PR`).

**Estado:** implementación en una rama de revisión; no desplegada ni activada en hoteles reales.

Esta entrega incorpora persistencia, formulario del huésped y API de consulta al [contrato documental V1](guest-register-pr-v1.md). El Dashboard complementario añade los paneles del hotel y de administración de Pin&Go. El punto de partida es el contrato de backend de PR #546 y el flujo comercial del Dashboard de PR #260.

## 1. Resultado para el hotel

Pin&Go vincula expresamente una reserva existente con una habitación guardada en la configuración de un hotel. Esa vinculación habilita un formulario ES/EN en el recorrido web existente del huésped. El formulario recoge nombre completo y dirección residencial de cada persona incluida en la ocupación de la reserva.

El hotel dispone de un panel **Registro de huéspedes** con listado, consulta, historial de versiones, correcciones con motivo, confirmación expresa de fechas reales y exportación CSV de una versión seleccionada. Las correcciones guardan una versión nueva; las versiones anteriores permanecen consultables.

El módulo no cambia la condición de pago, la verificación de identidad, los acuerdos existentes, la programación de accesos ni las credenciales de la reserva. Una reserva OTA con pago `NONE` puede ser elegible para el registro documental. Completar los datos significa que satisfacen la plantilla; no confirma por sí mismo identidad, llegada física o cumplimiento de todas las obligaciones del establecimiento.

### Alcance operativo de esta primera integración

La asociación es **manual y documental, una reserva con una habitación**. No provisiona propiedades, crea inventario, resuelve disponibilidad, asigna habitaciones desde el PMS ni divide una reserva de varias habitaciones. La capacidad de la categoría se comprueba al crear el vínculo; ese control no es un motor de asignación o sobreventa.

El enlace del formulario es adicional y no bloquea el check-in validado. Los huéspedes que utilicen exclusivamente la aplicación nativa o que no abran ese enlace pueden requerir seguimiento y captura por el personal del hotel. La entrega no demuestra cobertura automática de todos los huéspedes de todos los canales.

## 2. Flujo de administración y uso

| Responsable | Acción | Resultado |
|---|---|---|
| Pin&Go, `PLATFORM_ADMIN` activo | Abre la configuración del hotel, con estructura enviada (`PENDING_CONNECTIONS`). | Ve las habitaciones guardadas y el panel de vinculación. |
| Pin&Go | Busca por ID o referencia exacta de una reserva de la organización del hotel. | Revisa reserva, propiedad de origen, titular, fechas y cantidad de personas. |
| Pin&Go | Elige habitación, confirma Puerto Rico y guarda. | Se crea una asociación estable y una entrada de actividad. |
| Huésped con enlace vigente | Abre **Registro de huéspedes** desde su página existente. | Revisa hotel/habitación/fechas previstas y completa una entrada por persona. |
| Huésped o personal autorizado | Guarda o corrige. | El servidor valida el ámbito y la versión; persiste o reproduce un reintento idéntico. |
| Hotel, `ADMIN`/`ORG_ADMIN` activo | Consulta el expediente, selecciona una versión y exporta CSV. | Recibe exactamente la revisión autorizada, con fechas y datos de esa versión. |
| Hotel | Confirma llegada/salida real mediante controles explícitos y motivo. | Se guarda autoría y fecha documental, sin modificar la reserva operativa. |
| Pin&Go | Pausa o reanuda la captura del huésped. | El archivo conservado sigue disponible; se registra la acción administrativa. |

Compartir una organización no atribuye una reserva a un hotel. La vinculación se verifica también contra hotel y reserva. Una búsqueda o cursor de otro hotel no permite leer su expediente, incluso dentro de la misma organización.

Los formularios de vinculación, estructura y oferta comercial son independientes. Los paneles cancelan las solicitudes pendientes y eliminan datos anteriores al cambiar de hotel u organización, y verifican el ámbito de cada respuesta antes de mostrarla o descargarla.

## 3. Modelo persistente y custodia

La migración aditiva `20261130230000_hotel_guest_register` crea:

| Modelo | Función |
|---|---|
| `HotelGuestStay` | Asociación estable de organización, hotel, propiedad y reserva; captura nombre del hotel, habitación, zona horaria, jurisdicción y plantilla. |
| `HotelGuestRegisterRevision` | Versiones inmutables del registro, comando idempotente, contenido y huella del snapshot. |
| `HotelGuestStayActivity` | Historial inmutable de creación y pausa/reanudación de captura. |

Las relaciones compuestas de PostgreSQL comprueban organización–hotel, organización–propiedad y propiedad–reserva. Existe una sola asociación por reserva. Las relaciones de archivo usan `RESTRICT`; una transferencia o eliminación de entidades padre puede quedar rechazada cuando comprometa el expediente.

La asociación conserva una copia del identificador y etiqueta de la habitación, **sin FK hacia la habitación de preparación**. Editar la estructura de `HotelSetup` puede reemplazar sus habitaciones; no borra el archivo ni cambia retrospectivamente la habitación capturada.

Triggers de base de datos impiden modificar la identidad de una asociación y realizar `UPDATE`/`DELETE` sobre revisiones y actividades. Estas restricciones protegen las operaciones ordinarias de la aplicación. No son una certificación de almacenamiento inviolable frente a administradores privilegiados de PostgreSQL.

Una asociación errónea puede pausarse, pero la API no ofrece reasignación a otra reserva/habitación ni borrado del expediente. Ese caso requiere un procedimiento de rectificación de custodia antes de operar a escala.

## 4. Concurrencia, reintentos y cambios de la reserva

Las operaciones se ejecutan en transacciones serializables con reintentos acotados y control de versión. Las claves únicas por asociación y `requestId` impiden duplicar el resultado de un reintento idéntico. Dos correcciones basadas en la misma versión no se sobrescriben: una persiste y la otra recibe un conflicto.

La huella del comando del servicio incluye actor y fechas confirmadas. Es distinta de la huella del comando de captura del contrato puro. No deben compararse entre sí en SQL. La huella del snapshot sirve para consistencia e historial, no como firma digital de un tercero.

La reserva sigue siendo la autoridad para la cantidad actual de personas y las fechas previstas. Un cambio válido de cantidad/fechas marca el registro como pendiente de actualización y conserva el archivo anterior. Una cantidad posterior de 0 o superior a 50 devuelve `sourceIssue` explícito y `currentStay: null` en los paneles: conserva consulta, CSV y controles de pausa, y rechaza nuevas capturas hasta corregir el origen. No se utiliza la ocupación archivada para inventar un estado actual válido.

Las fechas documentales distinguen `SCHEDULED` de `CONFIRMED`. El huésped no puede confirmarlas mediante campos ocultos. El personal autorizado puede declarar fechas reales, no futuras en la zona horaria del hotel; confirmar una salida exige llegada confirmada. Estas declaraciones no son eventos automáticos del PMS o de la cerradura.

Una reserva cancelada conserva su archivo y admite correcciones de datos ya registrados; no permite crear una primera estancia ni confirmar una nueva llegada/salida. Una reserva finalizada deja de admitir captura por enlace del huésped, pero no elimina la consulta del hotel.

Límites técnicos: 1–50 personas por reserva, nombre de hasta 200 caracteres Unicode, dirección de hasta 1.000 y 100 revisiones por asociación. Alcanzado el límite de revisiones, siguen disponibles consulta, exportación y reproducción de solicitudes idénticas ya guardadas. Nuevas correcciones requieren una ampliación deliberada del límite; no se borra historia para hacer espacio.

## 5. Endpoints y controles

### Huésped

`GET/POST /guest/hotel-register/:token` reutiliza el token de la reserva y verifica vigencia, estado, propiedad activa, salida, ausencia de revocación del enlace, asociación explícita y captura habilitada. No impone `PAID` a las reservas OTA.

El formulario aplica cookie `Secure`/`HttpOnly`/`SameSite=Strict`, validación CSRF, escape de HTML, límites de cuerpo y campos escalares numerados. La excepción CORS se restringe al POST URL-encoded de esta ruta; no abre `Origin: null` para la API general. Las respuestas son privadas, sin caché ni indexación, y los retornos sólo apuntan a rutas canónicas de la reserva.

Un error de validación o versión conserva las entradas limitadas y el `requestId`/versión originales. Cuando la ocupación cambia, recargar el estado nuevo es una acción explícita; no descarta silenciosamente personas escritas por el huésped.

### Hotel

Base: `/api/dashboard/hotels/:hotelId/guest-register`

| Método/ruta | Operación |
|---|---|
| `GET /` | Listado paginado por hotel. |
| `GET /:stayId?version=` | Detalle y revisión seleccionada. |
| `GET /:stayId/export.csv?version=` | Exportación autorizada de esa revisión. |
| `POST /:stayId/revisions` | Captura/corrección o confirmación documental de fechas. |

Se vuelve a comprobar usuario activo, rol y organización en base de datos. Los cambios requieren JSON y origen de mutación autorizado. La selección de una versión histórica no habilita sobrescritura de esa versión.

### Pin&Go

Base: `/api/internal/admin/hotel-setups/:hotelId/guest-register`

| Método/ruta | Operación |
|---|---|
| `GET /` | Asociaciones documentales del hotel. |
| `GET /reservation?reference=` | Búsqueda exacta de reserva dentro de la organización autorizada. |
| `POST /associations` | Vínculo explícito con habitación guardada y versión de estructura comprobada. |
| `PATCH /:stayId` | Pausa/reanudación con `configVersion`. |

No existe endpoint de borrado, enlace público permanente de exportación o llamada a proveedores desde estos servicios. Los errores inesperados se registran por tipo, sin nombres, direcciones, payloads, token o mensaje completo del driver.

El CSV usa la revisión conservada, escapa celdas y neutraliza fórmulas de hojas de cálculo. Incluye cabeceras de ámbito y versión que el Dashboard verifica antes de descargar; el nombre de archivo se sanea. Cambios posteriores de reserva, habilitación u ocupación no alteran la exportación histórica.

## 6. Base documental de Puerto Rico y conservación

El alcance inicial implementa los datos del registro identificados en la sección 8 de la Ley 85-1956, sustituida por la Ley 126-2010: nombres, dirección residencial y fechas de llegada/salida. El Reglamento 8856, capítulo II, artículo 2(A), se refiere a todos los huéspedes. La enmienda de 2010 eliminó el requisito de firma del registro básico. [1–3]

No se agregan escaneo de identificación, pasaporte o selfie como requisito universal de esta plantilla. La verificación de identidad y los acuerdos de Pin&Go conservan sus reglas propias. No se realiza envío a autoridades.

El almacenamiento electrónico debe conservar fidelidad, accesibilidad y posibilidad de reproducción, conforme al artículo 11 de la Ley 148-2006 y a los requisitos administrativos que correspondan. [4]

La conservación básica mínima de un año no autoriza borrar automáticamente el expediente. El contrato usa la salida confirmada como referencia de diseño para un mínimo; esa referencia no es una cita literal de la sección 8. La clasificación fiscal puede imponer plazos distintos: el artículo 53 de la Ley 272-2003 contempla diez años desde la tasación y extensiones vinculadas a auditorías. [5]

**Esta integración no ejecuta borrado automático.** Conserva las restricciones de retención heredadas del contrato. No incorpora una gestión operativa completa de clasificación fiscal, suspensiones o liberación de custodia. Antes de un piloto real debe revisarse la clase de establecimiento, el tratamiento de menores/representantes, la responsabilidad del hotel y cualquier requisito específico de Turismo. El código no certifica cumplimiento universal ni de otras jurisdicciones.

Fuentes primarias revisadas:

1. [Ley 126-2010, sustitución de la sección 8](https://bvirtualogp.pr.gov/ogp/Bvirtual/leyesreferencia/PDF/2/0126-2010.pdf).
2. [Ley 85-1956](https://bvirtualogp.pr.gov/ogp/Bvirtual/leyesreferencia/PDF/85-1956.pdf).
3. [Reglamento 8856 de hospederías](https://tourism.pr.gov/wp-content/uploads/2019/06/Reglamento-de-Hospederi%CC%81as-Aprobado-22-de-noviembre-de-2016-1.pdf).
4. [Ley 148-2006, artículo 11](https://bvirtualogp.pr.gov/ogp/Bvirtual/leyesreferencia/PDF/Tecnolog%C3%ADas/148-2006/148-2006.pdf).
5. [Ley 272-2003 con enmiendas, artículo 53](https://tourism.pr.gov/wp-content/uploads/2024/11/Ley-272-2003-con-todas-las-enmiendas.pdf).

## 7. Validación realizada

| Evidencia | Resultado local |
|---|---|
| Contrato documental puro | 36 pruebas aprobadas. |
| Nuevo formulario HTTP | 11 pruebas aprobadas. |
| Regresión existente Channex/Direct Booking | 8 pruebas aprobadas. |
| Huella del núcleo certificado Channex | 3 pruebas aprobadas; archivos protegidos sin cambios. |
| PostgreSQL real, transacciones, API y E2E | 21 pruebas reportadas aprobadas, incluida la suite contenedora; 0 fallos/omisiones. |
| Historial completo de migraciones | 110 migraciones aplicadas en PostgreSQL desechable. |
| Upgrade poblado desde la base hotelera | Esquema comercial histórico y esquema final sin diferencias; organización, suscripción y evidencias de entrega sintéticas permanecen idénticas en ambos pasos. |
| Integridad de migraciones revisadas | 4 pruebas aprobadas; se rechazan alteraciones, eliminaciones, archivos extra y nuevas migraciones retroactivas. |
| Tipos y ensamblado del servidor | Contrato estricto, integración focalizada y bundle de `src/server.ts` aprobados. |
| Formulario en Chromium | ES/EN a 1280, 390 y 320 px; cookie/CSRF reales, guardado y redirección; 0 peticiones externas. |
| Dashboard complementario | 54 pruebas de interacción aprobadas, incluidos registro, estructura, entrada y flujo comercial; tipos completos, lint y build aprobados. |
| Dashboard en Chromium | Vinculación, pausa, corrección y descarga histórica a 1280/390/320 px; ES/EN, sin escrituras de estructura ni peticiones a proveedores. |

La prueba de extremo a extremo abre el formulario real de una reserva OTA `CHANNEX` con pago `NONE`, obtiene cookie/CSRF, envía dos personas, comprueba la revisión persistida y la exporta a través del endpoint autenticado del hotel. La fila de reserva completa antes/después permanece idéntica.

La base de pruebas demuestra límites entre organizaciones y entre hoteles de una misma organización, claves compuestas, carreras de altas/correcciones, reintentos, revocación de acceso, pausa, cambios de origen, archivo tras cancelación, preservación tras eliminar habitaciones de preparación y rechazo de modificación/borrado de revisiones.

Los harnesses de navegador usan datos sintéticos. No envían correo, no realizan cargos ni interactúan con TTLock, dispensadores o autoridades. Las capturas y resultados de CI deben revisarse en los commits publicados de los PR complementarios.

El verificador comercial conserva su base `4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc` y ahora compara primero con el esquema inmutable del checkpoint `8f118c6db368e213d8bbd4c9d3ffd39378695e60`, antes de aplicar las migraciones nuevas en orden. Esto permite comprobar el nuevo esquema sin atribuir sus tablas a la migración comercial anterior. No se cambia ningún verificador de aprobación de alcance ni el dispatch OTA.

## 8. Orden de entrega y límites de activación

1. Revisar los PR apilados y sus resultados sobre los commits concretos; resolver cualquier control histórico que requiera una revisión de alcance independiente.
2. Aplicar la migración antes de servir el nuevo backend y generar el cliente Prisma correspondiente. Las páginas web existentes seleccionan la relación opcional: desplegar código antes del esquema también puede afectar reservas de propiedades sin asociación.
3. Publicar el backend compatible y después el Dashboard correspondiente, en un entorno de prueba autorizado.
4. Probar el vínculo y el recorrido con un hotel/reserva sintéticos y comprobar confirmación de fechas, exportación, permisos y contingencias.
5. Acordar la operación del piloto: vínculo manual, reservas de una habitación, seguimiento de registros pendientes, atención al huésped y responsabilidades documentales del establecimiento.

La entrega actual no activa hoteles, no cambia suscripciones, no envía invitaciones y no modifica el dispensador NFC. La habilitación del servicio documental y la futura operación del hardware tienen ciclos de validación propios.
