# Traspaso de Pin&Go: laboratorio de propiedades con múltiples habitaciones

**Fecha de corte:** 1 de diciembre de 2026 (America/Puerto_Rico).  
**Propietario del proyecto:** Freddie. Idioma de trabajo: español.  
**Propósito de esta entrega:** conservar el trabajo de este chat en Git y permitir que otro chat continúe con el contexto correcto.

> **Los candidatos hoteleros archivados no están listos para desplegar completos (`source archive is not deploy-ready`).** Esta entrega conserva una base productiva, candidatos experimentales, pruebas y decisiones que cambiaron durante el trabajo. La presencia de código o de pruebas aprobadas en una rama no significa que la capacidad esté integrada, activada o autorizada para producción.

## 1. Empieza aquí

| Recurso | Entrada duradera |
|---|---|
| Guía canónica de traspaso | [HANDOFF.md](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/lab/multiroom-from-production-fbdd6f6/HANDOFF.md) |
| Archivo de backend y manifiesto de recuperación | [Backend archivado](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/tree/archive/hotel-work-2026-12-01) |
| Archivo de frontend y manifiesto de recuperación | [Frontend archivado](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/tree/archive/hotel-work-2026-12-01) |
| Bundle de historial original del backend | [Bundle del backend](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/archive/hotel-work-2026-12-01/docs/handoff/pin-go-backend-hotel-work.bundle) |
| Bundle de historial original del frontend | [Bundle del frontend](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/blob/archive/hotel-work-2026-12-01/docs/handoff/pin-go-dashboard-hotel-work-2026-12-01.bundle) |
| Índice de evidencia y validación conservada | [Índice de evidencia](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/archive/hotel-work-2026-12-01/docs/handoff/evidence/INDEX.md) |
| Laboratorio nuevo, basado en producción | [lab/multiroom-from-production-fbdd6f6](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/tree/lab/multiroom-from-production-fbdd6f6) |

Los manifiestos de esta entrega identifican los commits originales, los árboles Git, las referencias publicadas y las huellas de los bundles. La publicación mediante la API de GitHub genera identificadores de commit nuevos. Se verificó que el snapshot fuente coincide con el árbol original, antes de añadir los archivos de traspaso; el frontend añade además la protección de Vercel documentada abajo. Por esos añadidos, el árbol del HEAD publicado difiere del árbol fuente original. El bundle conserva el historial y los árboles originales para recuperarlos con sus identificadores exactos.

**La rama del laboratorio nuevo conserva el código de la copia productiva de partida y añade únicamente este `HANDOFF.md`. No incorpora los prototipos hoteleros archivados.** Por esa adición documental, su nuevo HEAD difiere del commit productivo; el código de aplicación sigue siendo exactamente `fbdd6f6`. Los últimos candidatos hoteleros se conservan por separado para seleccionar lo aprovechable.

### Respaldo publicado y recuperación

Las ramas `archive/hotel-work-2026-12-01` de ambos repositorios permiten navegar el último código experimental sin depender del entorno local anterior. Los bundles son archivos Git binarios que conservan los commits y sus relaciones originales; no son volcados de la base de datos.

| Respaldo | Commit original más reciente | Integridad del bundle |
|---|---|---|
| Backend | `631a711f6098b9d0598e7b6191bb3f6f32404d06` | 275.629 bytes; SHA-256 `c0db68ae6efbc0ceafc35eae82948dbb70dd64f48f98ac3289ff38bf102ef833` |
| Frontend | `667555aa28e24711d3f97dbf011db07176e02489` | 159.566 bytes; SHA-256 `c6b6677e55f9acd0ee7c75c86d37f5a3601784714560f5336e83f5b4ef46846a` |

Publicaciones de archivo verificadas:

| Repositorio | Commit de publicación | Árbol de publicación, incluidos los añadidos de respaldo |
|---|---|---|
| Backend | [`86fc391c4194469f09943fb470d03624a5bc8738`](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/commit/86fc391c4194469f09943fb470d03624a5bc8738) | `755bfc4865b99014c093bde5d697de7d87148d75` |
| Frontend | [`d9fe61ceff8e17aaa2526fb26692255fa73b1410`](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/commit/d9fe61ceff8e17aaa2526fb26692255fa73b1410) | `e2aaab6f17b0771ea8e85e38468a3c177728e134` |

Se verificó la restauración en repositorios independientes, usando como prerrequisitos commits ya disponibles en GitHub. El backend recuperó las 14 referencias del manifiesto y el frontend sus cinco ramas originales. La equivalencia del código y los checksums de los bundles descargados de las ramas publicadas se comprobaron después de publicar.

El paquete de evidencia conserva **95 artefactos históricos: 51 capturas PNG y 44 textos, logs o auxiliares**, además de su índice y comprobaciones de publicación. ZIP: 6.693.631 bytes; SHA-256 `e528719d4eb7010cd74f105bbddd60e21f8120d03d9e04dfed59d5d704925f16`. Sus 98 miembros incluyen tres archivos de revisión. Dieciséis copias de auxiliares contienen redacciones expresas de credenciales locales, registradas en el manifiesto; los originales de Git se conservan íntegros en los bundles. Las copias de scripts son referencias históricas que requieren revisión antes de ejecutarse. Los logs antiguos `/tmp/pingo-hotel-inventory-*` no estaban disponibles al preparar esta entrega; sus resultados documentados no se presentan como logs recuperados.

La API genera commits de archivo nuevos. Por eso, para buscar o seleccionar un commit original que antes solo existía localmente, **primero hay que importar el bundle**. No asumir que todos esos SHA originales serán accesibles mediante una URL `/commit/` de GitHub.

- [Recuperación completa del backend](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/archive/hotel-work-2026-12-01/docs/handoff/RESTORE.md).
- [Recuperación completa del frontend](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/blob/archive/hotel-work-2026-12-01/docs/handoff/README.md).

La rama archivada del frontend añade una protección específica en `vercel.json`: `git.deploymentEnabled["archive/hotel-work-2026-12-01"] = false`. Los demás cambios añadidos al snapshot son documentación de respaldo. No se hizo merge a `main`, ni se conectó el laboratorio a Railway, ni se ejecutaron migraciones como parte de este traspaso.

Para abrir la base acordada en otro entorno:

```bash
git clone --branch lab/multiroom-from-production-fbdd6f6 --single-branch https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend.git pin-go-multiroom-lab
cd pin-go-multiroom-lab
```

Leer `HANDOFF.md` antes de adoptar código de los archivos. La recuperación de ramas históricas se hace en otro clon o bajo referencias de recuperación, siguiendo los manifiestos; no reemplaza la base del laboratorio.

## 2. Decisión de producto que prevalece

El usuario corrigió expresamente el enfoque inicial. Quiere **adaptar un solo Pin&Go** para alojamientos completos y para establecimientos que venden habitaciones independientemente, como pequeños hoteles y paradores. La experiencia debe conservar la poca o ninguna intervención rutinaria del host y de los administradores.

El recorrido acordado es:

1. Mantener el onboarding de Pin&Go y el punto de entrada **Add Properties**.
2. Distinguir cómo se vende el alojamiento: **unidad completa** o **habitaciones reservables de forma independiente**. Una villa con varios dormitorios que se reserva completa continúa siendo una unidad completa.
3. Mostrar en la configuración los campos correspondientes: una propiedad ordinaria o un establecimiento con categorías, cantidades y habitaciones físicas.
4. Reutilizar, con el contexto de habitación que corresponda, el dashboard, calendario, reservas, precios, comunicaciones, check-in, accesos, limpieza, portal del huésped y Pin AI.
5. Conservar el trabajo rutinario automático. La configuración inicial y las excepciones justificadas pueden requerir intervención; no debe aparecer una aprobación administrativa para cada reserva, acceso o cambio elegible.
6. Construir y validar las adaptaciones en el laboratorio; después integrar selectivamente lo necesario al producto principal.

**No reiniciar la discusión sobre crear un segundo producto hotelero permanente.** La separación actual es de laboratorio y de conceptos de inventario, no una decisión de duplicar los flujos comerciales y operativos existentes.

### Qué fue rechazado o quedó sustituido

- Se construyó un prototipo en el que el personal creaba solicitudes de cambio, introducía una cotización y la aprobaba. El usuario rechazó que ese fuera el recorrido hotelero habitual.
- El backend dejó de montar `buildHotelStayProposalsRouter` y el dashboard dejó de montar `HotelStayProposalsPanel` en los últimos candidatos archivados.
- Esos archivos y sus pruebas se conservaron como historial; no se deben reconectar automáticamente al producto.
- La preparación inicial gestionada exclusivamente por `PLATFORM_ADMIN`, las entradas independientes `/hotels` y la separación `HOTEL_ONLY` pertenecen al enfoque anterior. Pueden contener piezas útiles, pero no constituyen el diseño de producto aprobado para continuar.
- La asociación manual de una reserva con un expediente hotelero es una limitación del candidato documental. El objetivo es producir ese vínculo automáticamente desde la reserva y sus estadías.

El documento `docs/hotels/automation-direction-2026-12-01.md` recoge la corrección de automatización, pero fue redactado **antes de la última decisión de reutilizar el mismo onboarding y Add Properties**. Debe leerse junto con esta sección; sus referencias a preparación separada no sustituyen la instrucción posterior del usuario.

## 3. Alcance de autorización al cerrar este chat

La instrucción más reciente fue: **dejar todo listo en Git para que otro chat continúe**. Esta entrega respalda código, historial, evidencia disponible y documentación. No autoriza por sí sola nuevas fusiones a `main`, despliegues, migraciones, cobros, envíos de mensajes, operaciones sobre cerraduras ni borrados adicionales de infraestructura.

Antes hubo autorización condicional para eliminar laboratorios cuyo trabajo ya estuviera incorporado en `main` y producción. Se verificó la condición por proyecto y se ejecutó una parte de la limpieza. Una operación posterior fue cancelada por el conector y se pidió una autorización específica adicional; **esa confirmación no se recibió antes del pedido de traspaso**. El estado exacto está en la sección 11. No interpretar este respaldo como autorización renovada para repetir aquel borrado.

El usuario señaló que se estaban repitiendo explicaciones y solicitudes de confirmación. Mantener las decisiones ya acordadas, informar cambios reales y precisar un bloqueo cuando exista; no volver a pedir que decida lo mismo sin una razón nueva y concreta.

## 4. Versiones de referencia verificadas

Estas referencias corresponden a la última lectura realizada en este chat. Volver a consultar el despliegue antes de una futura modificación productiva.

| Componente | Referencia verificada |
|---|---|
| Backend `main` | `9fda0de07308989aea8c449f922d0586b8ef9b69` |
| API realmente desplegada en producción | `fbdd6f64653e0005287748bf468f4a93b8d6e6de` |
| Rama de esa API | `fix/host-calendar-checkout-night` |
| Despliegue Railway de esa API | `f4be2d9c-0d2b-4a34-a2b3-d870fa6f8810`, observado `SUCCESS` y servicio en línea |
| Código de partida del laboratorio | `lab/multiroom-from-production-fbdd6f6`: código de `fbdd6f64653e0005287748bf468f4a93b8d6e6de`; el traspaso añade únicamente `HANDOFF.md` |
| Árbol del commit productivo `fbdd6f6`, antes de añadir `HANDOFF.md` | `6147cf2141adbd0800fdba167e84b71be381d25b` |
| Frontend productivo observado en `app.pin-ngo.com` | `8ff7262f6a6887e962af66d5d0c76fe7630a8ee3`, rama `main` |
| Despliegue Vercel de ese frontend | `dpl_51Dxz3PyQw652nv6prNHMqFqzDr4`, observado `READY` |
| Último candidato hotelero de backend, para archivo | `631a711f6098b9d0598e7b6191bb3f6f32404d06` |
| Árbol de ese candidato backend | `fe14e1bd29a577e294efcbc8cd8b9ea0f89a5648` |
| Último candidato hotelero de frontend, para archivo | `667555aa28e24711d3f97dbf011db07176e02489` |
| Árbol de ese candidato frontend | `8c4610f0e1e6a69ecf760ff818d9682a2c0eb2f8` |

**`main` y producción no eran la misma versión del backend.** No elegir una base por el nombre de la rama solamente. La copia `fbdd6f6` incluye el arreglo del calendario; los candidatos hoteleros antiguos tuvieron que incorporar ese arreglo por separado.

Repositorios:

- Backend: <https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend>.
- Frontend: <https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard>.

## 5. Mapa del trabajo conservado

La columna de publicación describe el estado **antes de este respaldo**. Consultar los manifiestos de esta entrega para las nuevas referencias de archivo. Publicado en una rama no significa fusionado o desplegado.

### Backend

| Rama o etapa original | Commit local original | Estado anterior y significado |
|---|---|---|
| `feat/managed-hotel-setup-foundation` | `e7a7aeae9eed2d24820bb798f236d597b1ac299d` | Publicado. Base del enfoque inicial de preparación gestionada; revisar su UX según la dirección unificada. |
| `release/managed-hotel-on-production-06c89bf` | `4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc` | Publicado. Candidato histórico basado en una versión productiva anterior. No es el backend productivo actual. |
| `feat/hotel-commercial-offers` | `ae6fd907b03b7128271d217c325da71c23596d69` | Publicado. Ofertas y contratación del hotel a Pin&Go. |
| `fix/hotel-billing-concurrent-webhooks` | `d5390e8caa6ed7f6d71c6dbee902ebc8156e7f35` | Publicado. Concurrencia e idempotencia del cobro comercial. |
| `test/hotel-commercial-sandbox-certification` | `53352c2e3b6c5b43cc957d168b2adcb8b67ba4c4` | Publicado. Evidencia de certificación en sandbox. |
| `feat/hotel-guest-register-contract` | `16e3e9c17a0c42ac308ad140e853b99d4a6c8f07` | Contenido publicado como `0fd536cb16522cfeceeecb5f1ef9a3faea247091`; árboles idénticos. |
| `feat/hotel-guest-register-persistence` | `e3d90cd7deb66e62d656eae7406c60a495855691` | Contenido publicado como `b6516fe996f6c9102e3a40917656727c6732a3f8`; árboles idénticos. |
| Arrastre del arreglo del calendario | `31a398f` | Etapa del historial local anterior al laboratorio de acceso. Mantener su relación con la corrección ya productiva. |
| `feat/hotel-room-access-lab` | `a66058ff9b761b3e4b06cb520c76f9e886535eb9` | Solo local antes del respaldo. Laboratorio aislado, cerraduras simuladas. |
| `feat/hotel-inventory-contract` | `3c55de20e2f84433259cf802dc5eb3a994d6025b` | Solo local antes del respaldo. Categorías, unidades, tarifas, estadías e inventario. |
| `feat/hotel-inventory-persistence` | `3b29b86207d68eabafe44650f681db9ae195f9ae` | Solo local antes del respaldo. Persistencia y control transaccional. |
| `feat/hotel-stay-changes` | `2012e4c2c891f3ce8b4596becc935bd7d88f0ba8` | Solo local antes del respaldo. Planes por noches, traslados y extensiones. |
| `feat/hotel-stay-proposals` | `6ea5dde089845fbbc39531261ca6a1c2d8ea6ad2` | Solo local antes del respaldo. Prototipo manual descartado como recorrido normal. |
| `fix/hotel-automation-direction` | `631a711f6098b9d0598e7b6191bb3f6f32404d06` | Solo local antes del respaldo. Retira la entrada del prototipo manual y conserva las bases técnicas. |

### Frontend

| Rama o etapa original | Commit local original | Estado anterior y significado |
|---|---|---|
| `feat/managed-hotel-setup-foundation` | `717a682358afe86f0518af5aee49fb90762fd3d2` | Publicado. Pantallas y acceso hotelero inicial separados. |
| `feat/hotel-commercial-offers` | `d9f76375013a13c673030b3ff7ff612d2565c09a` | Publicado. Revisión de oferta y Checkout comercial. |
| `feat/hotel-guest-register` | `2d77d25d72a1dc9fcf55b9cb326386363cc9ec95` | Contenido publicado como `94485cf2475a00e2da72883ce5bda917fa9a189e`; árbol idéntico `f85948657e812cd880c9354bfbfb6ff5934a1dac`. |
| `feat/hotel-stay-proposals` | `0022e6cb29b2ea9d156229ec6a49f83641d934e8` | Solo local antes del respaldo. Panel del prototipo manual. |
| `fix/hotel-automation-direction` | `667555aa28e24711d3f97dbf011db07176e02489` | Solo local antes del respaldo. Desmonta el panel manual; conserva las guardas de hotel, organización y respuestas tardías. |

Los worktrees revisados estaban limpios al comenzar el respaldo: el código estaba guardado en commits locales. Las capturas y algunos logs estaban fuera de Git. Los bundles conservan el historial de código; el índice de evidencia identifica por separado las capturas, los logs y los auxiliares recuperados.

## 6. Dónde leer el código y las decisiones existentes

Usar rutas relativas al repositorio recuperado. Las rutas absolutas antiguas de la sección 14 sirven únicamente para identificar el origen del material.

### Entrada actual de propiedades y puntos de adaptación

Frontend:

- `src/pages/properties/PropertiesPage.tsx`: Add Property / Create First Property apuntan a `/onboarding/property`.
- `src/pages/onboarding/CreatePropertyPage.tsx`: alta actual de una propiedad; el candidato no tiene todavía el selector operativo completo para habitaciones independientes.
- `src/pages/auth/SignupPage.tsx` y `SignupSuccessPage.tsx`: alta, contratación y navegación inicial.
- `src/pages/LoginPage.tsx`, `src/app/layout/AppShell.tsx`, `src/app/routes/router.tsx`: contienen la entrada y la separación `HOTEL_ONLY` del enfoque previo.
- `src/components/properties/PropertyEditTabs.tsx` y `src/pages/property-detail/PropertyDetailPage.tsx`: superficies existentes que conviene adaptar y reutilizar.
- `src/pages/hotels/HotelsPage.tsx`: candidato hotelero archivado, con el panel manual retirado en el último commit.

Backend:

- `src/routes/properties.create.route.ts` y `src/routes/dashboard.properties.route.ts`: alta y consulta de propiedades existentes.
- `src/services/hotel-setup.service.ts`, `hotel-workspace.service.ts` y `src/routes/admin.hotel-setups.routes.ts`: preparación y separación hotelera inicial; no tomarlas como UX definitiva.
- `prisma/schema.prisma`: `Property` y `Reservation` siguen concentrando autoridades comerciales existentes; `HotelInventoryBooking` no equivale todavía a una reserva comercial completa del huésped.
- `src/services/guest-reservation-modification.service.ts`, `guest-reservation-modification-payment.service.ts`, `guest-reservation-modification-apply.service.ts`: recorrido existente de cotización, consentimiento, pago y aplicación.
- `src/pin-ai/actions/reservation-modification-action-adapter.service.ts`: adaptación existente de ese recorrido a Pin AI.

### Componentes hoteleros archivados aprovechables

- `src/hotel-inventory/`: modelo, configuración, cantidades por categoría/noche y control de estados de reserva.
- `src/hotel-inventory-persistence/`: autoridad de escritura, promoción y transacciones.
- `src/hotel-stay-changes/`: estadías lógicas, segmentos por noches, planificación y persistencia de cambios.
- `src/hotel-room-access-lab/`: laboratorio de asignación, preparación, emisión/revocación e incertidumbre de dispositivos.
- `src/services/hotel-guest-register.service.ts`: captura documental y archivo; su vinculación manual debe automatizarse.
- `src/hotel-stay-proposals/` y `src/routes/hotel-stay-proposals.routes.ts`: prototipo manual conservado pero desmontado.
- Frontend `src/api/hotelStayProposals.ts` y `src/pages/hotels/HotelStayProposalsPanel.*`: prototipo manual histórico, no reactivar como recorrido ordinario.

### Documentación principal en el backend archivado

1. `docs/hotels/automation-direction-2026-12-01.md`: corrección de automatización; completar su lectura con la última decisión de onboarding unificado de esta guía.
2. `docs/hotels/inventory-contract-2026-11-30.md` y `inventory-persistence-2026-11-30.md`.
3. `docs/hotels/stay-changes-2026-12-01.md`.
4. `docs/hotels/room-access-lab-2026-11-30.md`.
5. `docs/hotels/guest-register-pr-v1.md` y `guest-register-integration-2026-11-30.md`.
6. `docs/hotels/commercial-offers.md` y `billing-concurrency-2026-11-30.md`.
7. `docs/hotels/stay-proposals-2026-12-01.md`: historial marcado como sustituido.
8. `docs/hotels/managed-setup.md` y `production-release-2026-11-30.md`: contexto histórico, no prueba del despliegue actual ni de aceptación de aquel recorrido de producto.

## 7. Lo que falta para una experiencia automática completa

Las bases aisladas no completan por sí solas el producto. Quedan, como mínimo:

- Resolver en una misma experiencia la configuración de propiedad completa frente a establecimiento con habitaciones, sin la bifurcación permanente `HOTEL_ONLY` del candidato anterior. No quitar guardas de navegación mientras las pantallas o datos sigan sin adaptar.
- Vincular la reserva comercial y la identidad/token del huésped con sus estadías lógicas; no inferir la autoridad por correo, organización compartida o primera habitación del array.
- Crear automáticamente expediente y trabajo operativo desde esa reserva. No usar una asociación manual por huésped como flujo normal.
- Completar tarifas monetarias por categoría/fecha y políticas de cambio. El `HotelRatePlan` inicial identifica relaciones y ocupación, pero no aporta por sí solo una cotización completa de noches.
- Integrar cotización versionada, consentimiento exacto del huésped, retención temporal de capacidad, Checkout/pago y aplicación idempotente. Una previsualización no retiene capacidad.
- Definir autoridad de ejecución automática acotada a la operación y sus permisos. Los escritores hoteleros del candidato aún exigen un usuario administrativo activo; no inventar un administrador ni omitir sus controles.
- Coordinar habitación, accesos, limpieza, registro, mensajes y distribución con recuperación automática y escalamiento solo de excepciones.
- Conservar las noches consumidas al ampliar una estadía iniciada. Si la extensión requiere traslado, mostrarlo y obtener consentimiento; no mover silenciosamente al huésped.
- Probar el recorrido normal con **cero mutaciones administrativas después de la configuración inicial**, además de verificar dinero, disponibilidad y acceso.

La retirada del panel manual ya se realizó en el candidato. El autoservicio hotelero automático todavía requiere integración; son resultados distintos.

## 8. Channex, inventario y acceso por habitación

El usuario pidió revisar la documentación de Channex porque un hotel no se configura igual que una propiedad completa. El contrato archivado distingue:

| Concepto | Responsabilidad |
|---|---|
| Establecimiento | Hotel o alojamiento operativo y su mapeo externo. |
| Categoría / tipo de habitación | Capacidad vendible por noche y ocupación. |
| Plan de tarifa | Precio y condiciones de una categoría; varios planes no multiplican la capacidad. |
| Habitación física | Número/etiqueta, estado de preparación, bloqueos, cerradura y asignación. |
| Estadía lógica reservada | Identidad estable de la unidad reservada dentro de una reserva, aunque cambie de habitación física. |
| Segmento | Intervalo de noches y habitación física de una estadía cuando corresponda. |

Las reservas sin asignación física siguen consumiendo inventario por categoría. La limpieza gobierna preparación para entrada; no debe restarse automáticamente como si toda la categoría estuviera fuera de venta. Mantenimiento o bloqueo explícito tienen su propia representación.

El adaptador productivo examinado tomaba la primera habitación para identificar un alojamiento. Channex admite listas de Booking Room, y su identificador de tipo no equivale al número físico 101/102. La identidad por posición de array o por categoría no resuelve una reserva multihabitación. La disponibilidad de identificadores de habitación depende del canal; verificar el contrato oficial antes de conectar un canal real.

Fuente revisada durante el trabajo: <https://docs.channex.io/api-v.1-documentation/bookings-collection#booking-room>. La documentación de inventario archivada contiene las demás referencias primarias utilizadas el 30 de noviembre. Refrescar las fuentes para nuevas decisiones de integración.

**Preservar el núcleo certificado de Channex y sus verificadores.** No ampliar excepciones de alcance ni cambiar transportes para hacer pasar una prueba hotelera. Tampoco confundir los laboratorios de Channex existentes con el nuevo laboratorio de múltiples habitaciones.

### Pre-check-in y acceso no son el mismo estado

El huésped puede completar el pre-check-in antes. El acceso se libera por estadía únicamente cuando la asignación física vigente es correcta, la habitación está lista, la ventana de entrada está abierta y la credencial está confirmada. Si reservó dos habitaciones, una puede estar lista y la otra no.

El laboratorio ensaya reasignaciones, cancelaciones, reintentos, resultados tardíos y revocación pendiente. No demuestra esas garantías en TTLock real. La nueva asignación no debe permitir divulgar una credencial anterior ni presentar una habitación como segura mientras queden credenciales pendientes de revocar.

Primer caso sugerido: una reserva directa sintética con dos habitaciones de la misma categoría; una lista y otra en limpieza. Después, reasignación/cancelación y respuestas tardías. Validar multihabitación OTA y dispensador en etapas separadas.

## 9. Contratación y documentación del huésped

### Precio del hotel a Pin&Go

El usuario pidió precios SaaS **configurables según la necesidad de cada hotel**. Mantener separado el contrato hotel → Pin&Go del importe del alojamiento huésped → hotel. El precio de una extensión no se deriva de la suscripción SaaS.

Existe trabajo comercial de oferta versionada, aceptación, Checkout y webhooks. El onboarding estándar actual prepara el Checkout antes de crear la propiedad y cobra cantidades relacionadas con cerraduras. Al reutilizarlo, resolver la modalidad y la oferta aplicable antes de cobrar; no suponer que diez habitaciones equivalen a diez suscripciones estándar ni aplicar automáticamente el precio ordinario a un hotel negociado.

`HotelBillingContract` y el `Subscription` que usa el control común de derechos todavía requieren una integración coherente. No dar por terminada esa convergencia por tener pantallas de oferta y Checkout.

### Documentos y check-in

El usuario aclaró que el check-in existente está validado. La extensión hotelera debe añadir los datos/documentos que correspondan por ley y establecimiento, no reconstruir el check-in entero.

El candidato documental inicial se diseñó para Puerto Rico (`US-PR`), con revisiones inmutables, nombre/dirección y fechas documentales. Las fuentes legales, límites de custodia y pendientes de jurisdicción están en `guest-register-pr-v1.md` y `guest-register-integration-2026-11-30.md`. Esa investigación histórica no certifica cumplimiento universal ni reemplaza verificar normativa y condiciones concretas antes de un piloto real.

No convertir escaneo de documento, selfie, pasaporte o una firma en requisito universal a partir de este archivo. No confundir captura documental con identidad verificada o llegada física. La regla del usuario sigue siendo **Identity Check para Direct Booking**; no extenderla automáticamente a reservas OTA. El candidato no envía datos a autoridades ni establece un borrado automático universal.

## 10. Dispensador NFC SK-AD390: evidencia disponible y pendientes

El usuario proporcionó el enlace de Alibaba <https://www.alibaba.com/x/B2lTmY?ck=pdp>, capturas del fabricante **Shenzhen Synco Technology Co., Ltd.** y una respuesta de **Iris** sobre el **SK-AD390**. El usuario indicó que ya había enviado un correo posterior; su contenido completo no está en este archivo.

### Lo que afirmó el fabricante en el mensaje compartido

- Se puede mover la tarjeta a la posición interna RFID, leer el UID completo y retenerla hasta una orden del host; el tiempo máximo/timeout se configura por software.
- Soporta tarjetas de 13,56 MHz ISO 14443A, incluida MIFARE Classic S50/1K.
- Lectura RFID y dispensación usan una interfaz; la respuesta de Iris indica que **no hay opción PC/SC actualmente**. Esto prevalece sobre la mención genérica de PC/SC opcional en la captura comercial anterior.
- El SDK/protocolo permite consultar presencia/posición, dispensación, retirada, devolución, atascos, compartimento vacío y depósito de retorno lleno. Tras fallo eléctrico o timeout hay órdenes para recuperar la ubicación de la tarjeta.
- La tarjeta no recogida puede recuperarse por software. Iris indicó que no existe depósito de descarte y que la tarjeta puede volver al dispensador.
- Afirmó haber enviado SDK y video de recuperación/reutilización, y solicitó cantidad estimada para cotizar.

La captura técnica mostraba RS232, alimentación DC 24 V ±5 % / 2 A, velocidad predeterminada 9600 bps y capacidad aproximada de 80 tarjetas estándar de 0,76 mm. Son especificaciones aportadas por la ficha, no mediciones realizadas por este equipo.

**No se verificaron aquí los archivos del SDK, el protocolo completo ni el video. No afirmar que estén disponibles en el repositorio o que se hayan probado.** Si el siguiente chat necesita esos archivos y no figuran en el índice real de esta entrega, debe obtenerlos del usuario o de una fuente autorizada.

Pendientes concretos: configuración exacta y modelo de lector; longitud, formato y orden de bytes del UID; coincidencia con TTLock; significado e idempotencia de comandos; estados tras reinicio; programación/asociación de tarjeta; recuperación de tarjeta no recogida; devolución y reutilización; respuesta ante atasco o resultado incierto. Que el lector soporte MIFARE no acredita por sí solo compatibilidad extremo a extremo con TTLock y Pin&Go.

## 11. Infraestructura: lo eliminado y lo que sigue pendiente

### Conservar producción y trabajo todavía abierto

| Recurso | Identidad y razón |
|---|---|
| Railway **Pin&Go Deploy** | Proyecto `ebd61f2e-fffc-4673-a89e-7ee4e6b84348`. Producción; no se eliminó. |
| Entorno productivo | `1443193f-1c65-4f39-ab00-47dfa1db4145`. |
| API productiva | `75c57d28-e6b5-486b-ace7-c0e8d023be80`, dominio `api.pin-ngo.com`. |
| PostgreSQL productivo | `a7ad7773-aec6-44a0-b078-0380ec3876ce`; sigue en línea en la última comprobación. |
| Entornos Channex dentro de Pin&Go Deploy | `staging-channex-certification`: `8a78817b-b161-49c8-9bea-cd519611958f`; `channex-production-parity`: `1719db8f-a9b7-4bff-bcee-36511b389e4d`. Conservar. |
| Vercel **pin-go-dashboard** | Proyecto `prj_ap8cnWeYnTEhDonj4lPTRSulo3v5`, equipo `team_6Gv3BN3hjsSbP2c9vFKoJPlV`. Único proyecto Vercel encontrado; es productivo. |
| **PinGo APMS Preproduccion** | Proyecto `527731f0-b26c-4890-9038-799ab6fb5cce`, entorno `b11e07a0-a316-4296-882d-392c7770fb08`. Conservar: el desplegado `d3e8a2d42199616b586ed4f9f6376443ba75316a` contiene nueve cambios del piloto SMS ausentes de `main` y de la API productiva. |
| **PinGo Guest Journey Lab** | Proyecto `10619a4a-d72c-4997-b08d-4bad1b0fe60b`, entorno `437014cf-52bf-4c3c-a92a-e1738d01d712`. Conservar: su commit `ca836bcb7ce3480740fbd82e94d61c7eecea4a1c` llegó a la rama desplegada pero no a `main`; integración y validación general siguen pendientes. |

El [PR #503](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/503) se observó abierto y Draft; el [PR #537](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/537) abierto y sin fusionar. Las notas del PR no prueban el estado actual de todas las banderas de producción. No afirmar activación general o desactivación general sin leer la configuración autorizada.

### Reviews Staging: limpieza de recursos terminada

- Proyecto **Pin&Go Reviews Staging**: `c325f65b-f4a5-48a9-9270-376961eeba2d`.
- Entorno: `b3cfa9a3-8bbb-4f19-aa2c-407f88a2ed03`, denominado `production` **dentro del proyecto de pruebas**.
- Eliminados: API `17505ebc-d231-4882-a5f0-da56703d0edb`, PostgreSQL `f71da870-cf27-4b49-91ee-5f4a861fde2e` y volumen `0d7bf1bc-0414-4138-9a7a-6702b0d72abf`.
- La lectura final de `describe_environment` devolvió `services: []`, `volumes: []`, `buckets: []` y `staged: null`.
- El registro/contenedor del proyecto puede seguir apareciendo en Railway; no se ejecutó su eliminación completa por el panel.
- La funcionalidad del [PR #95](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/95) se verificó incorporada a `main` y a la API productiva antes del borrado.

### Stay-Time Certification: limpieza parcial y detenida

Proyecto **PinGo Stay-Time Certification**: `84db0f26-4fd1-413b-bcc5-c5b7014f3a9c`. Entorno `certification`: `9833f06b-463f-4551-bda7-a9a1eaaa9aa6`.

**Eliminado:** `stay-time-api`, servicio `a05d7e3e-bf1f-463b-8809-149e62700db9`.

**No eliminados:**

| Servicio o volumen | ID |
|---|---|
| `pin-ai-hybrid-e2e` | `2c020c33-ce17-43e4-ad34-8a708fbd41a0` |
| `pin-ai-hybrid-e2e-db` | `217b16af-ca5a-48fa-ad48-1bb1464787fe` |
| `direct-discounts-certification` | `4cfd2dfd-3664-4bc6-b5cf-7ca765092f7a` |
| `pin-ai-fee-certification-once` | `ab52e2fa-a85c-4457-9cde-a92043a9bf04` |
| `stay-time-postgres` | `75207528-b343-4a70-ae80-664875d4c45f` |
| Volumen `stay-time-data` | `f9c03dd8-6f65-4cb6-ac91-75c77cb4ef12` |

El intento de borrar `pin-ai-hybrid-e2e` devolvió literalmente: **“Cancelled — the user did not approve this action. No changes were made.”** El código detuvo la secuencia, por lo que tampoco se intentaron los otros borrados de ese lote. No atribuir esta respuesta a una falla de la aplicación ni asumir un motivo adicional que el conector no indicó.

La función de certificación de tarifas, al leerse, solo imprimía un resultado `PIN_AI_CERTIFICATION_IDLE`, `status: COMPLETE`, `stripeRequests: 0`; no se ejecutó por esta limpieza.

Se verificó que la funcionalidad de [PR #333](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/333), [PR #407](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/407) y [PR #524](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/pull/524) está en `main` y en la API productiva. Las ramas de certificación conservan pruebas/evidencia; no se encontró funcionalidad exclusiva pendiente que exigiera mantener estos recursos. La condición técnica se comprobó, pero la cancelación del conector sigue siendo un bloqueo para esa operación.

**Borrador residual observado:** el parche antiguo `fcfa715a-2f3a-4990-9c60-024a96a060c1` sigue `STAGED`, con dos ajustes de `RAILPACK_NODE_VERSION`: uno para `pin-ai-hybrid-e2e` y otro referido a la API ya eliminada, que el inventario representa como `staged-create`. No se aplicó ese parche. Un intento de retirar exclusivamente la entrada residual de la API mediante `delete_service(..., staged: true)` respondió `Not found`; no hizo cambios. No pulsar “Apply/Deploy” a ciegas, porque esa configuración antigua puede intentar recrear recursos.

### Otros límites de la limpieza

- **extraordinary-endurance**, proyecto `f3b010ad-f9c0-4149-931d-7c673e6bb365`, se observó vacío. Su registro no se eliminó; el panel requería iniciar sesión.
- No se crearon dumps ni copias Git de las bases de datos. **Los bundles de código no respaldan datos de PostgreSQL, variables ni secretos.**
- Como parte de la revisión previa de los volúmenes de Reviews y Stay-Time se consultaron sus respaldos: no había backups ni calendarios configurados. Solo se eliminó el volumen de Reviews.
- No se calculó una cifra de ahorro mensual ni se acreditó una factura final. Informar recursos retirados y estado observado, no importes inventados.
- La última comprobación mostró API y PostgreSQL de producción en línea y la misma versión de API. PostgreSQL mostraba una advertencia en Railway, sin fallos recientes; no se investigó como parte de esta limpieza ni se debe presentar la revisión como un diagnóstico global de salud.

## 12. Validación existente y lo que demuestra

Los siguientes resultados fueron ejecutados durante el trabajo original y están descritos en sus documentos. **No son una nueva ejecución efectuada para este traspaso.** Son conjuntos de pruebas de etapas distintas; no sumar sus cantidades como una única certificación final.

| Etapa | Evidencia registrada | Límite |
|---|---|---|
| Registro documental | 36 pruebas de contrato, 11 HTTP, 8 regresiones Channex/Direct Booking, 3 guardas Channex; 21 entradas reportadas para transacciones/API/E2E con PostgreSQL y 110 migraciones en base desechable. | Datos sintéticos; vinculación documental manual; no cumplimiento universal ni cobertura operativa de todos los canales. |
| Laboratorio por habitación | 24/24 entradas del runner; 16 escenarios persistentes, 7 controles y contenedora; typecheck aprobado. | Cerraduras simuladas y esquema SQL propio, no proveedor real ni Checkout público. |
| Calendario arrastrado al candidato | 23/23: 8 checkout, 4 calendario y 11 disponibilidad ARI; typecheck focalizado. | Preservación de la corrección específica, no repetición de todas las pruebas históricas. |
| Inventario persistente | 50/50, 111 migraciones en PostgreSQL local desechable, controles de concurrencia. | API/producto completo e integración de canales todavía pendientes. |
| Traslados y extensiones por noches | 75/75 y ambos typechecks. | No demuestra cobro, consentimiento comercial completo, entrega física ni autoservicio del huésped. |
| Prototipo manual histórico | 99/99, 113 migraciones en base desechable, 3 typechecks y 3 guardas Channex. | Prototipo descartado como flujo normal; aprobar sus pruebas no lo convierte en diseño aceptado. |
| Última corrección de automatización, backend | 7 pruebas de aislamiento y 3 del núcleo congelado Channex: 10/10. | Retira la ruta manual; no completa la integración automática. |
| Última corrección de automatización, frontend | 26/26 de interacción; lint de `HotelsPage.tsx`; build; navegador ES/EN a 1280/390/320 px, sin panel manual ni peticiones de propuestas/proveedores. | Respuestas sintéticas; no prueba final en un hotel real. |

El harness frontend vigente es `tests/hotel-automation-boundary.browser.mjs`. El antiguo `tests/hotel-stay-proposals.browser.mjs` fue eliminado/reemplazado en el último candidato; puede recuperarse solo al inspeccionar su commit histórico.

**Limitación de tipos conocida:** ampliar la configuración estricta a todo `HotelsPage.tsx` incorporó nueve errores `TS18047` existentes sobre `item.currentStay` en `HotelGuestRegisterPanel.tsx`. El módulo nuevo pasó su chequeo focalizado y el build normal pasó; no afirmar que se dejó todo el dashboard libre de errores estrictos. Se conservaron avisos de Browserslist y tamaño de bundle.

No se deben ejecutar runners de pruebas con `DATABASE_URL` productiva ni copiar variables reales al laboratorio. Los runners aislados documentados crean bases locales desechables, verifican el destino, evitan cargar `.env` y detienen PostgreSQL al finalizar. Reproducir solamente los controles necesarios sobre el candidato que se vaya a trabajar.

## 13. Secuencia recomendada para el siguiente chat

1. Leer esta guía y los manifiestos de archivo. Verificar la integridad de los bundles antes de depender de ellos y recuperar las referencias en un clon separado. No sobrescribir `main` al restaurar historia.
2. Partir del laboratorio `fbdd6f6` y confirmar si la producción ha cambiado desde la fecha de corte. Conservar la referencia exacta usada para toda comparación posterior.
3. Preparar un recorrido breve de pantallas **reutilizando** onboarding, Add Properties, detalle, calendario y reserva actuales. El selector debe distinguir venta de unidad completa frente a habitaciones independientes. No reconstruir la discusión ya resuelta sobre un segundo producto hotelero.
4. Identificar qué partes de inventario, persistencia, planificación y acceso del archivo se adoptarán. El archivo completo no debe fusionarse automáticamente: contiene migraciones y acoplamientos del enfoque anterior, además de prototipos desconectados.
5. Diseñar el vínculo comercial `Reservation` → estadías y la autoridad de ejecución automática antes de exponer una operación hotelera a huéspedes. Adaptar la secuencia existente de consentimiento/pago y mantener sus límites de identidad y organización.
6. Construir un primer recorrido con un establecimiento sintético y dos habitaciones de una categoría. Comprobar creación de asociaciones sin intervención administrativa, preparación independiente de habitaciones y cambios elegibles automáticos.
7. Probar Channex multihabitación y hardware real con sus autorizaciones y datos de prueba específicos. No usar la preservación de tres huellas del núcleo como certificación completa del nuevo caso hotelero.
8. Tratar la limpieza incompleta de Stay-Time como una tarea administrativa separada y bloqueada por la cancelación indicada. La solicitud de respaldar Git no la reabre automáticamente.

La siguiente decisión de producto pendiente es el recorrido concreto y el modelo de datos mínimo para la adaptación unificada. No faltan nuevas aprobaciones rutinarias del host; falta conectar las autoridades y operaciones existentes con el inventario por habitación.

## 14. Rutas antiguas y recuperación de evidencia

Estas rutas pertenecían al entorno del chat original y no deben ser dependencias del próximo chat:

| Origen anterior | Contenido |
|---|---|
| `/workspace/scratch/a1ae54b35309/pin-go-backend-hotel-stay-proposals` | Worktree del último candidato backend. |
| `/workspace/scratch/a1ae54b35309/pin-go-dashboard-hotel-stay-proposals` | Worktree del último candidato frontend. |
| `/workspace/scratch/a1ae54b35309/pin-go-backend-multiroom-lab` | Clon independiente de la base productiva. |
| `/workspace/scratch/a1ae54b35309/tmp/hotel-automation-correction-qa/` | `interaction.log`, `browser.log` y seis capturas ES/EN en escritorio/móvil, verificadas presentes antes del respaldo. |
| `/tmp/pingo-hotel-inventory-6z69J4` | Referencia histórica de la suite de 99 pruebas y migraciones. Directorio no disponible al preparar el respaldo; se conservan los resultados descritos en la documentación, no esos logs originales. |
| `/tmp/pingo-hotel-inventory-NBeb6M` | Referencia histórica de la etapa de inventario persistente. Directorio no disponible al preparar el respaldo; no se afirma haber recuperado esos logs. |

El [índice de evidencia](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/archive/hotel-work-2026-12-01/docs/handoff/evidence/INDEX.md) distingue los archivos efectivamente conservados de los documentos de resultados y de las rutas históricas que no forman parte del respaldo. No afirmar que se guardó un SDK, una imagen de usuario, un video o un log ausente solo porque fue mencionado en el chat.

## 15. Mensaje breve para iniciar el siguiente chat

> Continúa Pin&Go desde la guía de traspaso https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/lab/multiroom-from-production-fbdd6f6/HANDOFF.md y sus manifiestos. El objetivo es adaptar el mismo onboarding, Add Properties y administración de Pin&Go a propiedades con habitaciones reservables independientemente, manteniendo la operación automática. Usa el laboratorio basado en el backend productivo `fbdd6f6` y revisa selectivamente el trabajo hotelero archivado. El flujo de cotización/aprobación manual fue descartado y desmontado. Primero presenta el recorrido concreto y el siguiente incremento compatible con lo existente. El archivo no está listo para desplegar; no fusiones ni actives todo automáticamente. La limpieza de Stay-Time quedó parcialmente ejecutada y bloqueada por una cancelación del conector; el pedido de traspaso solo autorizó respaldar el trabajo en Git.

