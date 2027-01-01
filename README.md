# Imprenta

Fábrica de contenido: una línea secuencial de puestos que produce y publica el contenido de cada proyecto (una cuenta = un proyecto).

Este repo arranca con la **tubería de publicación** (IMPR-6): Instagram Graph API y YouTube Data API directas.

## Tubería de publicación

```
pendiente ──(director aprueba | modo automático)──▶ aprobada ──▶ publicando ──▶ publicada
                                                                       └──────▶ fallida ──▶ aviso al director
```

- **Modo por proyecto**: `con_aprobacion` (arranque) o `automatico`. Lo fija el director.
- **Freno de emergencia** por proyecto: la cola lo relee antes de cada envío.
- **Registro**: la tabla `pieces` (id de plataforma, URL, hora, error) y la tabla `events` (cada transición).
- **Token inválido** (Graph 190 con cualquier subcódigo, `invalid_grant` o 401 de Google): la pieza vuelve a `aprobada`, el proyecto queda frenado y se avisa. No se reintenta.
- **Tope de publicación** (`content_publishing_limit` de IG, cuota de YouTube): la pieza espera en cola, sin fallar.
- **Interrumpida a mitad de envío**: al arrancar queda `fallida` y se avisa. No se reenvía sola, para no duplicar.
- **Adaptadores** (`src/adapters/`) detrás de una interfaz común: otro adaptador (p. ej. un intermediario) entra sin tocar la cola.

### Instagram (Facebook Login for Business)
Imagen JPEG, carrusel (2–20), Reel y Story. Lee `content_publishing_limit` antes de cada pieza, consulta `status_code` una vez por minuto durante 5 minutos como máximo y borra el medio del storage al terminar. El token de usuario de larga duración (~60 días) se renueva con `fb_exchange_token` cuando faltan 10 días; un token de Página de larga duración (`tokenExpiresAt: null`) no caduca por tiempo.

### YouTube
Subida reanudable (reanuda desde el último byte confirmado), con `privacyStatus`, `selfDeclaredMadeForKids`, `containsSyntheticMedia` y `paidProductPlacementDetails.hasPaidProductPlacement` siempre explícitos. Consulta `videos.list` hasta `processed`, `rejected` o `failed`.

### Storage de medios
Cualquier S3-compatible (R2, S3, Supabase Storage, MinIO). El bucket es privado: se sube con PUT prefirmado y Meta descarga con un GET prefirmado que caduca en 1 h.

## Uso

Node ≥ 22.18 (corre TypeScript directo, sin build). Sin dependencias de runtime.

```sh
npm ci && npm test
cp .env.example .env        # completar; .env está en .gitignore
npm run cli -- project:add <id> "<nombre>"
echo "$TOKEN_IG" | npm run cli -- creds:instagram <id> <ig-user-id> <expira-ISO|never>
echo "$REFRESH_YT" | npm run cli -- creds:youtube <id>
npm run cli -- enqueue <id> pieza.json
npm run cli -- approve <pieza>
npm run cli -- brake <id> on "motivo"   # freno
npm run cli -- run                       # worker: una pasada por minuto
npm run cli -- status <id> ; npm run cli -- log <id>
```

**Secretos**: el repo es público. Tokens y claves van en `.env` o por stdin; la base (`data/*.db`) guarda los tokens de cada proyecto y está fuera de git.
