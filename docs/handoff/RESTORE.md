# Backend: recuperar el historial exacto de este chat

Este respaldo conserva los identificadores originales de los commits locales. Es un archivo de recuperación y referencia; el desarrollo nuevo de múltiples habitaciones parte de la rama `lab/multiroom-from-production-fbdd6f6` y del documento de traspaso general.

El bundle es incremental. Sus tres commits prerrequisito (`f4606c4`, `ae6fd90`, `d5390e8`) ya existen en GitHub. La restauración independiente se comprobó descargando de GitHub las dos bases indicadas abajo. El bundle contiene diez referencias; el manifiesto registra catorce referencias totales. Las cuatro restantes se reconstruyen con sus commits publicados.

## Restauración en un directorio nuevo

Sustituye `/ruta/al/respaldo/pin-go-backend-hotel-work.bundle` por la ubicación descargada. No uses un directorio que ya contenga trabajo.

```bash
git init pin-go-backend-chat-archive
git -C pin-go-backend-chat-archive remote add origin https://github.com/freddiefernandezmaysonet-netizen/pin-go-backend.git
git -C pin-go-backend-chat-archive fetch --no-tags origin d5390e8caa6ed7f6d71c6dbee902ebc8156e7f35 fbdd6f64653e0005287748bf468f4a93b8d6e6de
git -C pin-go-backend-chat-archive bundle verify /ruta/al/respaldo/pin-go-backend-hotel-work.bundle
git -C pin-go-backend-chat-archive fetch /ruta/al/respaldo/pin-go-backend-hotel-work.bundle 'refs/heads/*:refs/heads/*'
git -C pin-go-backend-chat-archive branch feat/hotel-commercial-offers ae6fd907b03b7128271d217c325da71c23596d69
git -C pin-go-backend-chat-archive branch fix/hotel-billing-concurrent-webhooks d5390e8caa6ed7f6d71c6dbee902ebc8156e7f35
git -C pin-go-backend-chat-archive branch release/managed-hotel-on-production-06c89bf 4b854ff0fd0af0e0e9f6eb1d8a1e391ef4714ecc
git -C pin-go-backend-chat-archive branch lab/multiroom-from-production-fbdd6f6 fbdd6f64653e0005287748bf468f4a93b8d6e6de
git -C pin-go-backend-chat-archive switch fix/hotel-automation-direction
git -C pin-go-backend-chat-archive rev-parse HEAD
git -C pin-go-backend-chat-archive rev-parse 'HEAD^{tree}'
```

Resultados esperados:

- Commit: `631a711f6098b9d0598e7b6191bb3f6f32404d06`.
- Árbol: `fe14e1bd29a577e294efcbc8cd8b9ea0f89a5648`.
- Catorce ramas del manifiesto recuperables con sus identificadores originales.

La recuperación no arranca el backend ni aplica migraciones. El bundle contiene objetos rastreados por Git; no contiene archivos de variables locales ni dependencias instaladas.

## Verificación realizada

Se restauró este bundle en un repositorio independiente que obtuvo sus bases directamente de GitHub. `git bundle verify` y `git fsck --connectivity-only --no-dangling` terminaron con código 0; no faltó ningún commit de las catorce referencias. Los archivos `backend-archive-manifest.json` y `restore-verification.json` registran el resultado; `SHA256SUMS` permite verificar los archivos del respaldo.
