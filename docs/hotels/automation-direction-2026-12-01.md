# Operación automática de hoteles en Pin&Go

**Fecha:** 1 de diciembre de 2026, Puerto Rico.

**Decisión de producto vigente:** la operación hotelera debe mantener la forma de trabajar de Pin&Go, con poca o ninguna intervención rutinaria del host o de los administradores. Esta decisión corrige el enfoque manual del candidato `6ea5dde` de backend y `0022e6c` de dashboard.

**Estado:** dirección corregida, entradas del prototipo manual retiradas del candidato local y bases técnicas conservadas. El recorrido hotelero automático completo todavía requiere integración. Este documento no acredita activación en producción.

## 1. Responsabilidades

La separación hotelera organiza establecimientos, categorías, habitaciones físicas, inventario y contratación. El modelo de operación sigue siendo autoservicio del huésped y ejecución automática según reglas configuradas.

| Momento | Responsabilidad del hotel o Pin&Go | Responsabilidad automática del sistema |
|---|---|---|
| Preparación inicial | Configurar hotel, categorías, habitaciones, tarifas, políticas, documentos aplicables y proveedores. Acordar la suscripción hotel → Pin&Go. | Validar que esa configuración esté completa antes de habilitar cada capacidad. |
| Reserva ordinaria | Supervisión disponible, sin registrar vínculos individuales. | Persistir la reserva y sus estadías, vincular huésped y expediente, preparar asignación, comunicaciones y trabajo operativo. |
| Pre-check-in | Atender únicamente excepciones que requieran intervención. | Reutilizar el recorrido validado del huésped e incorporar los requisitos hoteleros configurados. |
| Entrega de acceso | El personal correspondiente confirma la preparación física dentro de su flujo de trabajo. | Comprobar habitación asignada, estado listo, ventana de acceso y credencial confirmada para cada estadía. |
| Extensión o traslado elegible | Las reglas y tarifas ya están configuradas. | Presentar alternativas y precio, obtener aceptación, coordinar disponibilidad y pago, aplicar y comunicar el resultado. |
| Incidencia | Resolver una excepción explícita fuera de las reglas o de la recuperación automática. | Reintentar fallos recuperables y escalar con contexto únicamente cuando sea necesario. |

La confirmación de limpieza por quien realiza el trabajo es evidencia operativa. No añade una aprobación del host para cada acceso. Del mismo modo, consultar un expediente o corregir un error no convierte el registro manual en el flujo habitual.

Los precios de suscripción del hotel a Pin&Go y los precios de alojamiento cobrados al huésped conservan autoridades separadas. Una oferta SaaS particular por hotel no determina el precio de una extensión.

## 2. Flujo ordinario de cambio de estadía

1. El huésped solicita añadir noches o cambiar de habitación desde su recorrido autorizado. Pin AI puede iniciar la misma operación mediante las capacidades existentes, respetando la identidad y los permisos del huésped.
2. Pin&Go resuelve la reserva y las estadías que ese huésped puede modificar, aplica las reglas del hotel y consulta disponibilidad por categoría y habitación física.
3. Calcula las alternativas y el ajuste monetario a partir de tarifas y políticas persistidas. La respuesta identifica qué cambia, cuánto cuesta y cuánto tiempo es válida.
4. El huésped acepta la versión exacta. El sistema vuelve a comprobarla y obtiene una retención temporal de capacidad antes de iniciar el pago cuando corresponda.
5. Si la regla configurada permite el cambio sin cargo, continúa automáticamente. Si requiere pago, comprueba la evidencia de pago y su relación con la reserva, oferta, moneda y cuenta.
6. Confirma la modificación una sola vez y coordina habitación, accesos, limpieza, registro documental, comunicaciones y distribución. El pago por sí solo no acredita que el nuevo acceso esté listo.
7. El huésped recibe el resultado. Los fallos recuperables se procesan automáticamente; una excepción no resuelta genera una incidencia con su causa y estado.

Una extensión debe contemplar todas las noches añadidas. Si no hay continuidad en el mismo cuarto, el sistema puede ofrecer una alternativa válida y pedir aceptación del huésped para ese traslado. No debe cambiar silenciosamente su habitación.

Un cambio de categoría usa la tarifa y política de upgrade configuradas. Un cambio sin costo requiere una regla que lo autorice; no se presume gratuito por falta de precio. Un crédito o reembolso sigue las reglas y la evidencia financiera aplicables. Las decisiones expresamente reservadas al hotel son excepciones identificadas.

La falta de configuración monetaria o de identidad es una capacidad pendiente de preparación. No se resuelve convirtiendo cada solicitud ordinaria en una cotización y aprobación manuales.

## 3. Qué demostró la auditoría del código actual

| Componente | Evidencia del candidato | Consecuencia para la integración |
|---|---|---|
| Cambios de propiedades | `getGuestReservationModificationPreview` calcula disponibilidad y precio; `confirmGuestReservationModification` verifica versión y consentimiento. | Reutilizar la secuencia y los contratos de consentimiento, cotización e idempotencia. |
| Decisión automática | `getGuestReservationModificationInitialStatus` devuelve `AWAITING_PAYMENT` o `APPLYING` para casos ordinarios. `HOST_APPROVAL_REQUIRED` corresponde a `REDUCTION_REVIEW_REQUIRED`. | La aprobación del host no debe convertirse en requisito general de hoteles. |
| Pago y aplicación de propiedades | Los servicios de Checkout, pago y aplicación verifican la evidencia financiera y coordinan el cambio. El adaptador de Pin AI usa esa misma secuencia. | Adaptar las autoridades e inventario hoteleros; no crear un segundo circuito comercial manual como sustituto. |
| Tarifas hoteleras | `HotelRatePlan` identifica categoría y ocupación; todavía no contiene la cotización monetaria de las noches. | Completar tarifas, políticas y snapshot comercial antes de publicar una oferta automática. |
| Identidad hotelera | `HotelInventoryBooking` todavía no acredita la relación del token de huésped con las estadías lógicas. | Incorporar autorización por reserva y estadía; no inferirla del correo, de la organización o de la primera habitación. |
| Registro documental | `createHotelGuestStay` crea hoy una asociación manual entre una `Reservation` y una habitación. | Crear el vínculo automáticamente a partir de la reserva hotelera estable y conservar el historial durante traslados. La asociación manual actual es una limitación del candidato. |
| Planes por noches | La planificación mantiene estadías lógicas, segmentos, continuidad física, capacidad y control de concurrencia. | Conservar esta base y conectarla al recorrido automático. |
| Autoridad de escritura | Los servicios hoteleros internos todavía exigen un `DashboardUser` administrativo activo. | Añadir una autoridad de ejecución automática ligada a operación, consentimiento y ámbito. No inventar un administrador ni debilitar la autorización existente. |
| Acceso hotelero | El laboratorio distingue pre-check-in, habitación asignada/lista, ventana y confirmación de credencial. | Integrar sus eventos operativos; no presentar el plan por noches como prueba de entrega física. |

Estos hallazgos describen código local inspeccionado. No verifican despliegue o activación actual de proveedores.

## 4. Corrección aplicada al candidato

- El detalle del hotel deja de importar y montar `HotelStayProposalsPanel`; también se retira su dependencia `proposalsApi`.
- El servidor deja de importar y montar `buildHotelStayProposalsRouter`.
- Las comprobaciones de identidad del hotel y organización autenticada, el descarte de respuestas tardías y la cancelación de solicitudes se conservan.
- El inventario, planificador, persistencia, historial y pruebas del prototipo quedan disponibles para revisión. La aprobación manual `APPROVED` de ese prototipo nunca equivale a consentimiento del huésped ni autoriza automáticamente una operación.
- Las pruebas de entrada del producto comprueban que el circuito manual no aparezca ni reciba peticiones. Las pruebas aisladas conservadas sólo certifican el comportamiento del prototipo desconectado.
- El documento anterior de propuestas se mantiene como historial con una referencia explícita a esta corrección. La vinculación manual del registro documental también queda señalada como automatización pendiente.

No se añade una pantalla que anuncie un autoservicio aún inexistente. Retirar el flujo equivocado y completar el flujo automático son resultados distintos.

## 5. Orden de integración corregido

### A. Reserva, huésped y operación autorizada

Persistir el vínculo comercial entre reserva, titular autorizado y estadías; crear sus asociaciones documentales automáticamente. Definir cómo una operación validada del sistema obtiene autoridad para escribir sin sesión de administrador. Mantener el ámbito de organización/hotel en cada transición.

### B. Tarifas y reglas configurables

Completar precios por categoría y fecha, restricciones, condiciones de cambio y las reglas necesarias para calcular el ajuste. Conservar el contrato original y la configuración usada para cada oferta. En una estancia iniciada, preservar las noches ya consumidas y cotizar el cambio correspondiente. No asignar precios por defecto inventados ni usar el importe de la suscripción SaaS.

### C. Consentimiento, capacidad y pago

Vincular oferta, aceptación y retención temporal a una misma operación. Todos los escritores de inventario relevantes deben respetar esa retención. Resolver vencimientos, reintentos y resultados inciertos sin duplicar cargos o cambios. La cuenta y el importe cobrados deben corresponder a la operación aprobada por el huésped.

### D. Ejecución y recuperación operativas

Aplicar el cambio exacto, confirmar acceso nuevo y gestionar acceso anterior según el momento efectivo del traslado. Actualizar limpieza, expediente, mensajes y distribución con recuperación idempotente. Una reserva de varias habitaciones conserva independencia de disponibilidad, preparación y acceso por estadía.

Para reservas originadas en canales externos se debe respetar la autoridad comercial y las capacidades verificadas de cada canal. El filtro `DIRECT` del prototipo no se convierte en una restricción permanente del producto hotelero. Esta corrección no modifica el núcleo certificado de Channex ni afirma nuevas capacidades de sus APIs.

## 6. Criterios de aceptación

| Escenario | Resultado exigido |
|---|---|
| Reserva nueva elegible, hotel configurado | Crea las asociaciones y trabajo operativo sin intervención administrativa por reserva. |
| Dos habitaciones, sólo una lista | Entrega acceso únicamente a la estadía que cumple sus condiciones. |
| Añadir noches, tarifa y disponibilidad válidas | Cotiza, obtiene consentimiento, cobra si aplica y completa sin que el host cree, cotice o apruebe la solicitud. |
| Traslado autorizado sin cargo | Aplica la regla configurada y coordina habitación/acceso sin aprobación rutinaria del host. |
| Upgrade con cargo | Presenta precio y condiciones, recibe aceptación y evidencia financiera antes de completar. |
| Sin disponibilidad | Ofrece opciones válidas o comunica que no es posible; no abre automáticamente una tarea de cotización manual. |
| Reserva o precio cambia antes de aceptar | Invalida la oferta antigua y presenta una nueva al huésped cuando proceda. |
| Pago, webhook o respuesta de dispositivo inciertos | Recupera la misma operación sin duplicados; escala sólo si no puede resolverse automáticamente. |
| Excepción fuera de las reglas | Registra causa concreta y pide la intervención mínima necesaria. |

La prueba decisiva del recorrido ordinario debe comprobar **cero mutaciones de administrador después de la configuración inicial**, además del resultado monetario, inventario y acceso. Un conjunto de pruebas de formularios manuales no acredita esa capacidad.

## 7. Verificación de esta corrección

- Backend: 7 pruebas de aislamiento y 3 comprobaciones del núcleo congelado de Channex aprobadas; no se cambió esquema ni persistencia.
- Frontend: 26 pruebas de interacción aprobadas, incluidas la entrada hotelera sin el circuito manual y las guardas de hotel/organización. Las pruebas aisladas conservadas del prototipo no prueban autoservicio del huésped.
- Navegador: ruta real del hotel con datos simulados, español e inglés, 1280/390/320 píxeles; perfil y habitaciones presentes, panel manual ausente, cero peticiones de propuestas, proveedores o dominios externos. Captura móvil inspeccionada.
- Lint de `HotelsPage.tsx` y compilación del dashboard aprobados. La compilación mantiene avisos existentes de Browserslist y tamaño de bundle.
- Evidencia frontend: `/workspace/scratch/a1ae54b35309/tmp/hotel-automation-correction-qa/interaction.log` y `browser.log`. El harness reproducible es `tests/hotel-automation-boundary.browser.mjs` del dashboard.
- No se han desplegado estas correcciones ni realizado operaciones con proveedores.

## Fuentes de implementación

- [Cambios del huésped en propiedades](../../src/services/guest-reservation-modification.service.ts).
- [Pago de una modificación](../../src/services/guest-reservation-modification-payment.service.ts).
- [Aplicación de una modificación](../../src/services/guest-reservation-modification-apply.service.ts).
- [Adaptador de Pin AI](../../src/pin-ai/actions/reservation-modification-action-adapter.service.ts).
- [Inventario hotelero](../../src/hotel-inventory/model.ts).
- [Autoridad hotelera actual](../../src/hotel-inventory-persistence/access.ts).
- [Planificador hotelero](../../src/hotel-stay-changes/policy.ts).
- [Asociación documental actual](../../src/services/hotel-guest-register.service.ts).
- [Preparación inicial](managed-setup.md).
- [Laboratorio de acceso por habitación](room-access-lab-2026-11-30.md).
- [Prototipo manual anterior](stay-proposals-2026-12-01.md).
