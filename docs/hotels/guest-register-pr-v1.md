# Registro de huéspedes para hoteles de Puerto Rico — diseño V1

**Fecha de revisión:** 30 de noviembre de 2026.

**Producto:** Pin&Go.

**Estado de esta etapa:** diseño documental y base de política pura para revisión. La implementación posterior de persistencia, formulario y consulta está descrita en [Registro de huéspedes — integración](guest-register-integration-2026-11-30.md). El resto de este documento conserva el alcance y las pendientes identificadas al preparar el contrato, no el estado de la integración posterior.

## 1. Decisión y alcance de esta entrega

La ampliación prevista completa el registro documental del huésped dentro del check-in validado de Pin&Go, para conservar los datos exigibles al hotel y permitir consulta autorizada.

Esta entrega contiene diseño, política pura y pruebas locales. No integra persistencia, migraciones, portal o Dashboard, ni ejecuta cobros, accesos o proveedores. No debe presentarse como un registro hotelero operativo.

La jurisdicción inicial es Puerto Rico; otras requieren revisión propia. Este diseño no certifica legalmente a Pin&Go ni a un establecimiento.

## 2. Base existente y límite encontrado en la auditoría

Código revisado: backend `d5390e8caa6ed7f6d71c6dbee902ebc8156e7f35` y Dashboard `d9f76375013a13c673030b3ff7ff612d2565c09a`. No se verificó producción.

| Elemento revisado | Evidencia de código | Consecuencia para esta ampliación |
|---|---|---|
| Reserva | `prisma/schema.prisma`: nombre, fechas, adultos, menores y cantidad declarada | Reutilizar los datos disponibles y completar los datos documentales faltantes. |
| Acuerdo del huésped | `src/services/guest-agreement.service.ts` y `guest-verification-flow.service.ts`: texto/versiones y aceptación | Mantener la evidencia contractual separada del registro legal. |
| Formulario validado | `src/routes/guest.routes.ts`: `/guest/verify/:token` | El punto de captura vive en el backend; no hace falta reconstruir un check-in en React. |
| Datos faltantes | No se encontró dirección residencial ni relación individual completa de las personas alojadas en el modelo y formulario revisados | Una cantidad de acompañantes no sustituye sus datos individuales. |
| Exención de canal | `guest-registration-channel.policy.ts` y el servicio de acuerdos contemplan la exención de Channex | No trasladar automáticamente esa exención a una obligación documental hotelera. |
| Espacio hotelero | `HotelSetup`, `HotelSetupCategory` y `HotelSetupRoom` describen preparación | No representan por sí solos una estancia hotelera operativa. |
| Relación con reservas | No se encontró una vinculación explícita entre `HotelSetup`/sus habitaciones y `Reservation`/`Property` | Es un prerrequisito de integración, no un dato que pueda inferirse desde la organización. |
| Consulta del propietario | `hotel-workspace.service.ts` verifica usuario activo, rol y organización; DTO limitado al hotel | El registro necesitará autorización equivalente y alcance por hotel y estancia. |

**El límite principal es la falta de una vinculación hotel–estancia confiable.** Una organización `MIXED` puede contener propiedades y varios hoteles. Ni compartir `organizationId`, ni coincidir en nombre, dirección o etiqueta de habitación permite atribuir una reserva a un hotel.

Tampoco debe depender la conservación del registro de una habitación de preparación que pueda reemplazarse o eliminarse al editar la estructura. El identificador utilizado para custodiar el expediente debe sobrevivir a esos cambios.

## 3. Base normativa identificada

| Tema | Base confirmada en las disposiciones examinadas | Tratamiento de producto |
|---|---|---|
| Datos del registro | La sección 8 de la Ley 85-1956, sustituida por la Ley 126-2010, enumera nombre, dirección residencial, llegada y salida; exige conservación mínima de un año. [1][2] | Plantilla inicial de datos para Puerto Rico. |
| Personas incluidas | El Reglamento 8856, capítulo II, artículo 2(A), se refiere a todos los huéspedes. [3] | Registrar personas alojadas, no solamente al titular que pagó. |
| Firma del registro básico | La enmienda de 2010 eliminó ese requisito; su exposición de motivos lo explica. [1] | No imponer una firma manuscrita como condición legal universal de este registro. |
| Copias de identificación | No se encontró una obligación general de guardar pasaporte, licencia o selfie en las disposiciones de registro anteriores. | No convertir esos archivos en requisitos universales. Los supuestos particulares deben revisarse aparte. |
| Conservación electrónica | El artículo 11 de la Ley 148-2006 contempla almacenamiento fiel, accesible durante el plazo exigido y reproducible, sujeto a posibles requisitos administrativos adicionales. [4] | Diseñar registros recuperables y exportables con controles de acceso. |
| Documentos fiscales | El artículo 53 de la Ley 272-2003 establece diez años desde la tasación para documentos relacionados con el impuesto o canon de ocupación, y extensiones por revisión o auditoría. [5] | Clasificar el documento antes de calcular su conservación. |

Las condiciones del hotel y su aceptación siguen siendo documentos contractuales con versión conservada. Datos completos, acuerdo aceptado e identidad verificada son resultados distintos.

Antes de activación deben revisarse clasificación del establecimiento, requisitos particulares e instrucciones de Turismo. Quedan por precisar menores, representación por el titular y direcciones compartidas; las disposiciones citadas no resuelven todos esos detalles.

## 4. Formulario propuesto dentro del flujo existente

### Presentación ES/EN

| Elemento | Español | English |
|---|---|---|
| Título | Registro de huéspedes | Guest register |
| Introducción | Revisa los datos de tu estancia y completa la información de las personas que se alojarán contigo. El hotel conservará este registro conforme a los requisitos aplicables. | Review your stay details and complete the information for the people staying with you. The hotel will retain this register under the applicable requirements. |
| Nombre | Nombre completo | Full name |
| Dirección | Dirección residencial | Residential address |
| Ayuda de dirección | Escribe tu dirección de residencia habitual, con ciudad y país, e incluye estado o región y código postal cuando correspondan. | Enter your usual residential address, including city and country, and state or region and postal code where applicable. |
| Personas | Personas alojadas | Staying guests |
| Acción de alta | Añadir persona | Add guest |
| Acción de envío | Guardar datos del registro | Save register details |
| Confirmación | Datos completos | Details complete |
| Confirmación ampliada | Los datos del registro se guardaron. Puedes continuar con los pasos de tu reserva. | Your register details have been saved. You can continue with your reservation steps. |
| Información pendiente | Completa los datos indicados para guardar el registro. | Complete the indicated details to save the register. |

El contrato inicial usa `fullName` y `residentialAddress` como textos: hasta 200 y 1,000 caracteres Unicode, respectivamente, y hasta 50 huéspedes. Son límites técnicos propuestos, no legales. La dirección completa se captura en un campo, sin imponer formatos postales estadounidenses a direcciones internacionales.

### Datos de cada persona

- Una entrada por persona alojada; reutilizar y confirmar datos disponibles.
- Conciliar el total con la estancia autorizada sin modificar la ocupación contratada.
- Una dirección compartida debe quedar materializada en cada entrada. Grupos y menores necesitan la revisión indicada.
- No incorporar escaneo universal de identificación, selfie, cobro o firma manuscrita al registro básico.

### Fechas de la estancia

Mostrar fechas previstas como **“Llegada prevista / Expected arrival”** y **“Salida prevista / Expected departure”**; no son prueba de presencia o salida real.

Separar valores programados y confirmados. La integración debe identificar los eventos operativos confiables que confirman llegada/salida y su autoría. Una cancelación o no-show no genera una estancia realizada. Los cambios crean revisiones conservando el estado anterior.

**“Datos completos” significa que se satisfacen las validaciones documentales de la plantilla; no significa identidad verificada, estancia iniciada ni certificación legal.**

## 5. Configuración y vinculación necesarias

Pin&Go administra la configuración inicial. La jurisdicción canónica, inicialmente `US-PR`, corresponde al establecimiento; no se infiere del país del huésped o de textos libres del perfil.

Configurar hotel estable, jurisdicción, versión de plantilla, habilitación documental y constancia de revisión. Editar políticas contractuales no debe desactivar los mínimos de la plantilla legal.

Antes de aceptar datos reales se necesita:

1. Vincular persistentemente la estancia/reserva al hotel; confirmar si representa una habitación o varias.
2. Comprobar organización y pertenencia con restricciones persistentes y autorización del servidor. Los IDs del navegador no constituyen autorización.
3. Mantener identificador estable y datos históricos; retirar una habitación de preparación no borra expedientes.
4. Rechazar operaciones documentales sin relación inequívoca, conservando el funcionamiento de la reserva existente.

Esta vinculación documental reutiliza el modelo de reservas validado; no requiere otro PMS.

## 6. Identidad, canales y enlace del huésped

Reutilizar el enlace existente solo tras comprobar la vinculación. El servidor validará token, vigencia, reserva, organización, hotel y acción antes de leer o escribir datos.

Las reservas OTA pueden necesitar registro sin participar en el acuerdo o Identity Check de Direct Booking. La integración debe separar:

| Concepto | Alcance de la ampliación |
|---|---|
| Registro del hotel | Datos de las personas y de la estancia aplicables a ese hotel. |
| Identity Check | Mantiene el alcance aprobado de Direct Booking. Completar el registro OTA no crea una verificación. |
| Condiciones contractuales | Mantienen su propio texto, versión y reglas de aceptación. |
| Cobro de la reserva | Conserva su flujo existente; no se inicia un pago desde el registro. |
| Estado `PAID` | No heredarlo como requisito universal del registro OTA. La elegibilidad documental debe definirse por separado, considerando reservas cuyo cobro ocurre fuera de Pin&Go. |
| Acceso a la habitación | La captura documental no libera, bloquea ni regenera credenciales por sí sola. |

Conservar transporte/certificación Channex. Reutilizar datos del canal ya guardados legítimamente; no presumir que podrán recuperarse completos tras el ACK.

## 7. Persistencia, revisiones y consulta

Cada revisión persistirá hotel/organización/estancia, plantilla, personas/direcciones, fechas previstas o confirmadas, origen, captura y actor autorizado.

Una corrección crea una revisión inmutable con referencia a la anterior y motivo. La aceptación contractual conserva evidencia propia; no se fabrica desde el registro.

El guardado necesita idempotencia y control de versión. La atomicidad y las restricciones de organización/hotel/estancia deben demostrarse con una base local real cuando exista el esquema.

El módulo puro propone `resolveHotelGuestRegisterApplicability(scope, resolvedStay)`, `planHotelGuestRegisterRevision({ scope, stay, command, history, actor, recordedAt, retention? })` y `exportHotelGuestRegisterCsv(savedSnapshot)`. El contrato exige `jurisdictionCode: "US-PR"` resuelto desde la configuración confiable del hotel y admite una vinculación `hotelBinding` explícita o ausente; conserva fechas locales con calidad `SCHEDULED`/`CONFIRMED`, zona horaria y cantidad. Los comandos solo aceptan `requestId`, `expectedVersion`, `guests[{ fullName, residentialAddress }]` y `correctionReason`.

Sus resultados `APPEND`, `REPLAY` o `NOT_APPLICABLE` y copias congeladas son planes en memoria. No equivalen a inserciones atómicas, autorización HTTP o archivo persistente; faltan transacciones/CAS y restricciones reales. La función CSV tampoco crea un endpoint autorizado.

La consulta se limita al ámbito autorizado. En Dashboard, integrar un panel ES/EN en `HotelDetail` con estilos actuales; la navegación hotel-only admite hoy `/hotels` y `/hotels/:id`.

Cada exportación debe autorizarse y representar la revisión correcta. Tabla estructurada y documento imprimible son formatos propuestos, no formatos legales únicos. Escapar fórmulas en hojas de cálculo; evitar enlaces públicos permanentes, caché compartida y trazas con datos personales o tokens.

## 8. Conservación y suspensión de borrado

El mínimo básico no autoriza borrar todo el expediente al año. Contarlo desde la salida confirmada es una **propuesta de implementación**, no redacción literal de la sección 8 enmendada. Una salida prevista no inicia ese cómputo. [1][2]

La clasificación fiscal permanece pendiente: aplicar la regla correspondiente al uso del documento. La Ley 272-2003 prevé diez años desde la tasación y extensión durante revisiones o auditorías. [5]

Una suspensión por auditoría, reclamación u otra obligación impide borrar mientras corresponda. No implementar borrado automático ni presumir clasificación fiscal por datos ausentes. Primero resolver documentos, evento inicial, suspensiones y autoridad para levantarlas.

## 9. Matriz de aceptación

| Caso | Resultado esperado | Verificación necesaria |
|---|---|---|
| Datos mínimos de cada huésped | Solo se marca completo cuando cada entrada satisface el contrato documental. | Pruebas puras de valores válidos, vacíos y límites. |
| Persona adicional | Se exige entrada individual; el total no sustituye los datos. | Pruebas de cardinalidad y captura futura. |
| Jurisdicción sin configurar | No se infiere una plantilla legal desde un texto libre. | Prueba pura y validación de configuración futura. |
| Organización `MIXED` sin vinculación | No atribuye reservas a un hotel por compartir organización. | Pruebas del contrato y de integración con relaciones persistentes. |
| Hotel o estancia de otro ámbito | Lectura, escritura y exportación rechazadas. | Pruebas de autorización y restricciones de base de datos. |
| Habitación de preparación eliminada | El expediente ya creado permanece accesible conforme a sus reglas. | Prueba de persistencia/retención después de implementar el esquema. |
| Reserva OTA | Captura documental sin Identity Check ni requisito de pago Direct Booking heredado. | Pruebas de integración por canal con proveedores simulados. |
| Fechas previstas | No se presentan como confirmadas ni inician borrado. | Pruebas puras y de integración con eventos confiables. |
| Corrección o reintento | Conserva historial; no duplica ni sobrescribe silenciosamente. | Pruebas de idempotencia, concurrencia y transacciones. |
| Exportación | Autorización vigente, datos de la revisión correcta y formato seguro. | Pruebas de contenido, tenant y fórmulas/escape. |
| Cambio de cuenta o hotel en UI | Elimina inmediatamente los datos anteriores y cancela peticiones obsoletas. | Prueba de interacción y navegador local. |
| Registro completo | No equivale a identidad verificada ni activa accesos. | Prueba de separación de estados y regresión del flujo validado. |
| Retención sin resolver o con suspensión | No calcula elegibilidad automática de eliminación. | Pruebas puras y, posteriormente, de persistencia. |

Las filas relativas a persistencia, portal, Dashboard y proveedores son **criterios de la integración futura**. No se consideran satisfechas por las pruebas de un módulo puro.

## 10. Siguiente integración, en orden

1. **Cerrar la vinculación explícita.** Hotel/estancia estable, reservas, cardinalidad de habitaciones y organizaciones mixtas.
2. **Implementar persistencia.** Revisiones, idempotencia, restricciones tenant, conservación y migración comprobada en base local aislada.
3. **Añadir servicios autorizados.** Lectura, guardado y exportación sin llamadas a Stripe, Identity Check, TTLock o Channex.
4. **Integrar el formulario existente.** Solo estancias vinculadas con plantilla habilitada; probar Direct Booking y OTA separadamente, sin trasladar requisitos de pago/identidad.
5. **Añadir panel ES/EN y configuración interna.** Versiones y capacidades confirmadas por backend.
6. **Validar localmente.** Matriz, regresión del check-in de propiedades, permisos, exportación y móvil con datos sintéticos.
7. **Preparar activación concreta.** Resolver revisión legal, vínculo operativo, conservación y responsabilidades del establecimiento antes del piloto; las pruebas no activan hoteles automáticamente.

## 11. Validación local disponible

La suite de preservación existente se ejecutó con:

```sh
node --import tsx --test src/services/guest-registration-channel.policy.test.ts src/services/guest-registration-channel.integration.test.ts
```

Resultado: **8 pruebas aprobadas, 0 fallidas y 0 omitidas**. Los GET/POST de Channex conservan su redirección sin escrituras de acuerdo/identidad, y Direct Booking pendiente de verificación mantiene el bloqueo de programación previo. Esta evidencia es regresión local de código; no prueba la futura integración hotelera ni producción.

El contrato documental se verificó mediante:

```sh
node --import tsx --test src/services/hotel-guest-register.policy.test.ts
./node_modules/.bin/tsc -p tsconfig.hotel-guest-register.json
```

Resultado: **36 pruebas documentales aprobadas**, sin fallos ni omisiones; comprobación estricta de TypeScript aprobada. La revisión detectó y corrigió la falta de una jurisdicción explícita y la restricción indebida sobre estancias de entrada/salida en el mismo día.

En conjunto son **44 pruebas locales aprobadas**: 36 del contrato nuevo y 8 de preservación del flujo existente. El workflow independiente `Hotel Guest Register Contract` verifica las pruebas y tipos del módulo sin base de datos ni credenciales de proveedores. La comparación de alcance se realiza contra `d5390e8caa6ed7f6d71c6dbee902ebc8156e7f35`; los archivos de ejecución existentes, esquema, migraciones y controles previos no forman parte de este cambio.

## 12. Fuentes primarias consultadas

Revisión de fuentes: **30 de noviembre de 2026**. Las compilaciones son herramientas de consulta gubernamental; deben comprobarse los requisitos particulares y cambios aplicables al establecimiento antes de activación. No utilizar el texto original de 1956 como si incorporara la enmienda de 2010.

1. [Ley 126-2010: sustitución de la sección 8](https://bvirtualogp.pr.gov/ogp/Bvirtual/leyesreferencia/PDF/2/0126-2010.pdf).
2. [Ley 85-1956: compilación gubernamental](https://bvirtualogp.pr.gov/ogp/Bvirtual/leyesreferencia/PDF/85-1956.pdf).
3. [Reglamento de Hospederías 8856, aprobado en 2016](https://tourism.pr.gov/wp-content/uploads/2019/06/Reglamento-de-Hospederi%CC%81as-Aprobado-22-de-noviembre-de-2016-1.pdf), capítulo II, artículo 2(A).
4. [Ley 148-2006: documentos electrónicos](https://bvirtualogp.pr.gov/ogp/Bvirtual/leyesreferencia/PDF/Tecnolog%C3%ADas/148-2006/148-2006.pdf), artículo 11.
5. [Ley 272-2003: impuesto sobre el canon de ocupación](https://tourism.pr.gov/wp-content/uploads/2024/11/Ley-272-2003-con-todas-las-enmiendas.pdf), artículo 53.
