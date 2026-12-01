# Archivo histórico del trabajo hotelero de Pin&Go

Este archivo conserva el trabajo de este chat para que otro chat pueda revisarlo y recuperarlo. **No representa una versión hotelera completa, aprobada o desplegada.** La continuidad del proyecto se rige por la [guía principal de traspaso](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/blob/lab/multiroom-from-production-fbdd6f6/HANDOFF.md).

## Dónde continuar

El laboratorio nuevo parte del backend que estaba en producción: rama [`lab/multiroom-from-production-fbdd6f6`](https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend/tree/lab/multiroom-from-production-fbdd6f6), código base `fbdd6f64653e0005287748bf468f4a93b8d6e6de`. Los documentos de traspaso pueden añadir commits a esa rama sin cambiar su código de aplicación.

La decisión de producto vigente es adaptar Pin&Go para administrar alojamientos completos o propiedades con varias habitaciones reservables de forma independiente. Se debe reutilizar el onboarding, Add Properties y los flujos existentes de reserva, cobro, check-in, comunicaciones y acceso, modificando lo que exige el inventario de múltiples habitaciones. La operación debe necesitar poca o ninguna intervención rutinaria del anfitrión. El diseño definitivo debe acordarse antes de continuar el desarrollo.

La separación permanente `HOTEL_ONLY`, el alta hotelera administrada exclusivamente por la plataforma y el flujo manual de propuestas/aprobaciones de cambios de estadía pertenecen a etapas anteriores de exploración. No deben interpretarse como requisitos vigentes. La última corrección de dirección conserva el prototipo manual como referencia histórica y lo deja sin montar. No se debe reactivar automáticamente al recuperar este archivo.

El precio comercial de la suscripción que paga cada hotel a Pin&Go, configurable según el acuerdo, es distinto de las tarifas de alojamiento que paga el huésped. Los documentos legales del huésped amplían el check-in existente; este respaldo no certifica requisitos jurídicos por jurisdicción ni la integración física del dispensador SK-AD390.

## Qué contiene esta rama

El código de aplicación de `archive/hotel-work-2026-12-01` reproduce el árbol del último commit local `631a711f6098b9d0598e7b6191bb3f6f32404d06`:

- Árbol original exacto: `fe14e1bd29a577e294efcbc8cd8b9ea0f89a5648`.
- Base publicada utilizada para construir la copia navegable: `b6516fe996f6c9102e3a40917656727c6732a3f8`.
- Diferencia respecto a esa base: 52 archivos de código, pruebas, contratos y documentación.
- Los únicos archivos adicionales a ese árbol están en `docs/handoff/`.

La copia navegable recibe un commit nuevo porque la API de publicación no conserva los autores y fechas originales. El bundle conserva los commits originales y las ramas de trabajo, incluidos los estados anteriores que no son ancestros de la última corrección. Por eso deben conservarse ambos: la rama para revisar fácilmente los archivos y el bundle para recuperar el historial exacto.

| Archivo | Uso |
| --- | --- |
| [backend-archive-manifest.json](./backend-archive-manifest.json) | Inventario de las 14 ramas locales y sus equivalencias publicadas, árboles y commits originales. |
| [pin-go-backend-hotel-work.bundle](./pin-go-backend-hotel-work.bundle) | Historial original recuperable; es incremental y requiere las bases de GitHub indicadas en la guía. |
| [RESTORE.md](./RESTORE.md) | Procedimiento de recuperación en un directorio nuevo. |
| [restore-verification.json](./restore-verification.json) y [bundle-verify.log](./bundle-verify.log) | Resultado de la restauración independiente y comprobación de integridad. |
| [secret-scan.json](./secret-scan.json) | Revisión por patrones de los objetos nuevos incluidos en el bundle; no contiene valores de credenciales. |
| [workflow-review.json](./workflow-review.json) | Revisión de los disparadores `push` del árbol archivado; ninguno coincide con esta rama. |
| [SHA256SUMS](./SHA256SUMS) | Sumas de comprobación de los archivos publicados de recuperación y evidencia. |

## Frontend y evidencia

El frontend correspondiente está conservado en [`pin-go-dashboard`, archivo hotelero](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/tree/archive/hotel-work-2026-12-01), commit [`d9fe61ceff8e17aaa2526fb26692255fa73b1410`](https://github.com/freddiefernandezmaysonet-netizen/pin-go-dashboard/commit/d9fe61ceff8e17aaa2526fb26692255fa73b1410). Su árbol publicado es `e2aaab6f17b0771ea8e85e38468a3c177728e134`. Consulta también su documentación de recuperación; su commit de archivo tampoco sustituye los identificadores originales del bundle.

El [índice de evidencia](./evidence/INDEX.md), el [paquete QA](./evidence/qa-evidence-2026-12-01.zip) y su [manifiesto](./evidence/qa-evidence-manifest.json) conservan pruebas y pantallas del trabajo previo. No es una nueva certificación de la integración completa ni una autorización de despliegue. La guía principal distingue lo que está en producción, lo archivado y lo pendiente; esa distinción tiene prioridad sobre los planes antiguos incluidos en los documentos históricos.

## Integridad y alcance

El bundle tiene 275.629 bytes y SHA-256 `c0db68ae6efbc0ceafc35eae82948dbb70dd64f48f98ac3289ff38bf102ef833`. Se restauró contra bases obtenidas directamente de GitHub en un repositorio independiente; se recuperaron las 14 referencias con sus identificadores originales y el árbol final esperado. `git bundle verify` y `git fsck --connectivity-only --no-dangling` terminaron con código 0.

El bundle contiene únicamente objetos rastreados por Git. No incluye variables locales, dependencias instaladas ni credenciales sin seguimiento. La revisión por patrones de 117 blobs nuevos no encontró candidatos de alta confianza a claves activas; la única asignación genérica señalada era un valor sintético de prueba. Esta comprobación es acotada y no equivale a una auditoría de seguridad completa.

Publicar este archivo no mezcla cambios en `main`, no abre una PR, no aplica migraciones y no inicia un despliegue. Las decisiones de limpieza de infraestructura y su estado están en la guía principal; no se deben inferir instrucciones nuevas de los documentos históricos.
