# AGENTS.md

Proyecto **Cuentas** (raíz del repo): API Node/Express + frontend vanilla servido por el mismo servidor. No hay build, bundler ni tests automáticos.

## Comandos y verificación
- `npm install`; `npm start` → `node server.js` (puerto `PORT` o 3000).
- `package.json` solo tiene `start`: **no** existe `npm test`, lint ni typecheck. Verificá con `node --check <archivo>` y probando endpoints con la app levantada.
- En este entorno `node` no está en PATH; usá `/mnt/c/Program Files/nodejs/node.exe` para los `--check`.

## Memoria
- Al empezar, lee `MEMORY.md` para conocer el estado del proyecto y las decisiones tomadas.
- Al terminar una tarea, actualízalo: estado actual, decisiones importantes (con su porqué) y errores a evitar.
- Mantenlo breve (máximo ~50 líneas): resume o elimina lo que ya no aporte.
- Si algo se convierte en una regla permanente, propón moverlo a `AGENTS.md` en lugar de dejarlo en la memoria.
- No guardes nunca datos sensibles (claves, tokens, datos personales). 

## Configuración
- Copiar `.env.example` a `.env`. `DATABASE_URL` y `JWT_SECRET` son obligatorios: el servidor llama a `process.exit(1)` si faltan. `.env` está en `.gitignore`, nunca commitearlo.
- Opcionales para recuperación: `BREVO_API_KEY`, `EMAIL_USER`, `EMAIL_APP_PASSWORD`, `APP_URL`. En Render se usa la API HTTPS de Brevo (SMTP bloqueado); Gmail SMTP es solo fallback local.
- `JWT_SECRET` debe coincidir entre local y Render; cambiarlo invalida todas las sesiones.

## Base de datos (Supabase)
- El esquema **no está completo en el repo**: `gastos` e `ingresos` ya existen en Supabase. `inicializarDB()` crea `usuarios`/`recuperaciones`, agrega `usuario_id` con FK, índices y migra `monto` a `NUMERIC(12,2)` si son enteros.
- No eliminar esa migración: es la forma en que producción recibe cambios de esquema sin acceso al dashboard. Es idempotente y corre en cada arranque.
- `pg.types.setTypeParser(1700, Number)` convierte NUMERIC a número; sin esto `toFixed`/sumas del frontend fallan.
- `Ahorro` y `Fondo Emergencia` vuelven a ser gastos normales: `POST /gastos` siempre inserta en `gastos`, así que aparecen en listas, PDF y borrado. `/balance` los suma desde `gastos` como dos totales informativos del mes (no alteran `totalGastos` ni `balance`). Al arrancar, si existe la tabla temporal `ahorros`, sus filas se devuelven a `gastos` (conservando `id` cuando es posible), se ajusta la secuencia y se elimina la tabla.
- Toda consulta de datos debe filtrar por `usuario_id = req.usuario.id` (también DELETE y `/balance`). El aislamiento multiusuario depende de eso.
- Supabase Free pausa proyectos con poca actividad de BD durante 7 días. `app_actividad` tiene una sola fila (`id=1`) que actualiza `GET /api/heartbeat`; un cron externo (cron-job.org) lo llama cada 12 h. No inventar gastos/ingresos para generar actividad. Esto es prevención, no backup: si se pausa igual, hay que reactivarlo desde el dashboard del dueño.

## Frontend / PWA
- `index.html`, `script.js` y `style.css` se sirven tal cual: se editan directo, sin transpilación. Textos y comentarios en español.
- `#app` arranca en `#inicio` (descripción exacta + dashboard anual de enero a diciembre del año actual) y también tiene `#servicios` (las tres tarjetas Gastos/Ingresos/Balance). `mostrarVista()` usa el mapa `VISTAS` para mostrar solo el grupo de secciones elegido. Al agregar una sección nueva, sumarla a `VISTAS` o no será visible desde inicio/servicios. El dashboard usa `GET /balance/anual?anio=YYYY` con el año actual a través de `obtenerBalanceAnual()` (deduplica llamadas simultáneas); `renderizarGraficoAnual()` dibuja barras verticales agrupadas por mes (`Flujo`: Ingresos/Gastos/Balance; `Ahorro`: Ahorro/Fondo), con detalle al tocar o enfocar un mes y flechas del teclado. Se recarga al abrir la app (`cargarDatos()`) y al tocar Inicio en el pie; el balance se muestra siempre en azul y las 12 columnas se ajustan al ancho del celular sin scroll horizontal. La navegación vive en `#barra-footer` (fuera de `#app`), visible solo con sesión; el header no muestra datos del usuario. `#cargando` es un overlay inicial con `z-index: 2000`; `ocultarCargando()` se llama al mostrar login, bienvenida, app con datos o ante un error, con un `setTimeout` de 8 s como respaldo. `#modal-confirmar-cierre` es una tarjeta flotante centrada (`z-index: 1100`, animación `flotar-modal`) con el estilo del modal de bienvenida: lo abre **Cerrar** del pie, muestra `¿Seguro deseas salir de Cuentas, usuario?` con el nombre en `<strong>` creado con nodos (sin `innerHTML`), confirma con `cerrarSesion()` y se cancela con botón, clic fuera o `Esc`; sus dos botones van apilados y del mismo tamaño. Los iconos de los encabezados de lista son SVG en línea con `currentColor` (rojo/verde); no usar emoji porque no se pueden colorear ni partir la balanza. **Registrar Gasto** y **Registrar Ingreso** usan el mismo `titulo-con-icono` con un SVG de lápiz: ambos llevan `icono-registro` como marcador y además `icono-gasto` (rojo) / `icono-ingreso` (verde) para heredar los colores de las listas, también en modo oscuro (pedido del usuario). El título del header se actualiza en `mostrarVista()` desde `TITULOS_HEADER`; `mostrarAuth`/`mostrarOlvide`/`mostrarRestablecer` lo devuelven al valor por defecto. `mostrarVista()` apila la vista anterior en `pilaVistas` salvo `mostrarApp()` (opción `registrar: false`); `volverVistaAnterior()` la desapila y recarga el dashboard si vuelve a Inicio. El botón Atrás nativo se atiende con `@capacitor/app` (`App.addListener('backButton')` en `configurarBotonAtras()`): cancela el modal abierto, vuelve al paso anterior con sesión (en Inicio no hace nada) y en login sale de la app. `salirDeLaApp()` usa `App.exitApp()` y, si no hay plugin, `window.close()`; lo llama la confirmación de cierre. El plugin se agregó a `devDependencies`; el workflow de APK ya recrea `android/` y hace `capacitor sync`, así que el push por `package.json` dispara la rebuild.
- `#ajustes` es una sección normal dentro de `#app` (ya no modal): `VISTAS.ajustes` y `TITULOS_HEADER.ajustes` la integran al header/pie globales; `abrirAjustes()` limpia el formulario, actualiza nombre/correo y huellas, y llama `mostrarVista('ajustes')`. No hay botón Cerrar interno ni cierre con `Esc` (solo el modal de confirmación de cierre atiende `Esc`); `limpiarAjustes()` se usa también al cerrar sesión. `#form-contrasena` y `#seccion-huella` comparten `.seccion-ajustes` (separador + `h3`): **Modificar Contraseña** y **Huella**. El teclado no se abre al entrar: se enfoca el input recién al tocarlo (listener `click` en los 3 inputs, por el WebView). `#btn-cambiar-contrasena` usa `.btn-secundario`, igual que `#btn-registrar-huella`.
- `sw.js` hace caché cache-first de archivos estáticos. Al cambiar `index.html`/`script.js`/`style.css`/iconos, subir `NOMBRE_CACHE` (hoy `cuentas-v55`) o los usuarios ven UI vieja. Las rutas de API están excluidas a propósito (incluidas `/api/passkey/*`).
- Ojo: la fuente real de la versión de caché es `sw.js` (`cuentas-v55`); README y MEMORY se actualizan al mismo tiempo.
- `capacitor.config.json` apunta a la URL de Render: la APK de Android y la PWA del iPhone no requieren recompilar al cambiar la web. En iPhone se agrega con Safari → Compartir → Agregar a pantalla de inicio; las etiquetas `apple-touch-icon`/`apple-mobile-web-app-*` son intencionales.
- El WebView de la APK no descarga `<a download>` con blob, no expone `navigator.share` **y ignora `window.print()`**: en la APK los reportes se envían por correo (`POST /reporte/email`, adjunto vía Brevo) al email del token. En navegadores se descarga el PDF de `GET /reporte`. `generarPDFReporte()` agrega solo en los PDF de Gastos del mes dos líneas con la suma de `Ahorro` y `Fondo Emergencia` calculadas desde las filas del período (misma consulta, sin query extra). Si algún día se recompila con `@capacitor/filesystem` + `@capacitor/share`, `pluginsGuardadoDisponibles()` los detecta y guarda/comparte el PDF sin correo.

## Auth y validaciones
- Tokens propios: `base64url(payload).base64url(HMAC-SHA256)`, 30 días. Contraseñas con `scrypt` + sal y `timingSafeEqual`. No hay dependencias `jsonwebtoken`/`bcrypt`.
- Passkeys (Fase 1): `@simplewebauthn/server` exige Node 22. `APP_URL` debe ser el **origen exacto** (sin barra final); de él se derivan `ORIGEN_APP` y `RP_ID`. `passkey_credenciales` guarda solo clave pública, contador y dispositivo; `passkey_challenges` expira en 5 min y los challenges son de un solo uso (se consumen aunque falle la verificación).
- El frontend convierte base64url ↔ ArrayBuffer a mano (sin `@simplewebauthn/browser` ni build). Los botones de huella aparecen solo si hay WebAuthn; si no, `#estado-huella` explica el motivo y `?diag=1` agrega el detalle. Al abrir sin token y con huella registrada, `precargarOpcionesHuella()` adelanta `POST /api/passkey/autenticar/opciones` para que el prompt no espere la red; `obtenerOpcionesHuella()` consume esa promesa una sola vez y, si falló, pide opciones nuevas. Secreto: no guardar la contraseña al registrar la primera passkey (`dejarDeGuardarPassword()`).
- Fase 2: `scripts/parchear-android.js` habilita WebAuthn en el WebView (modo `WEB_AUTHENTICATION_SUPPORT_FOR_APP`), verifica `getWebAuthenticationSupport()` y fuerza `reload()` porque Capacitor ya empezó a cargar la URL en `super.onCreate()`. Agrega `androidx.credentials`/`androidx.webkit` y la asociación inversa `asset_statements` (strings.xml + meta-data del manifest) apuntando al `assetlinks.json` del `server.url`. `.github/workflows/build-apk.yml` regenera `android/`, aplica el parche, firma con secrets y sube el APK. Android WebView necesita además **versión 131+**, Play Services actualizado y pantalla de bloqueo; con WebView viejo `PublicKeyCredential` no existe aunque el parche esté activo.
- `HUELLA_APK` en `server.js` es la huella SHA-256 pública del certificado de firma. Se publica en `/.well-known/assetlinks.json` con `common.handle_all_urls` y `common.get_login_creds`, y también se convierte a `android:apk-key-hash:<base64url>` para aceptar ese origin en la verificación. Si se regenera el keystore, actualizar la constante y recompilar. La clave privada NO va al repo: está en Secrets de GitHub.
- Recuperación: token de un solo uso guardado como SHA-256 en `recuperaciones`, expira en 30 min; rate limit en memoria (3 por 10 min). La respuesta es genérica a propósito para no revelar emails.
- `validarFecha()` rechaza fechas futuras y fechas imposibles, pero acepta cualquier fecha pasada (para completar el dashboard anual); usa hora local (nunca UTC).
- Montos: > 0 y hasta 2 decimales; inputs `type="tel"` con `inputmode="decimal"` y `pattern="[0-9]*[.,]?[0-9]{0,2}"` para abrir el teclado numérico en el celular (incluida la APK: `type="text"` + `inputmode` solo no basta en algunos WebView). `configurarCampoMonto()` en `script.js` enfoca solo si el toque no lo hizo (un `focus()` redundante hace que el WebView muestre teclado alfabético), sanea caracteres y normaliza `,` a `.`; `leerMontoValido()` valida antes de enviar. El servidor sigue exigiendo `/^\d+(\.\d{1,2})?$/`.
- `Auto` es Gastos Semifijo y debe estar en `categoriasSemifijas` del servidor o el POST falla. Su sugerencia es `Combustible`; `Transporte` sugiere `Pasaje` (sin combustible, pedido del usuario).

## Deploy y Git
- Push a `main` en `https://github.com/laresoft/Api.git` dispara el Blueprint de Render (`render.yaml`, Node 22, plan free). Verificar con la URL pública; no hay credenciales de Render en este entorno.
- GitHub no acepta contraseña para Git: el push necesita un PAT (`ghp_...`) como password; usuario `laresoft`. No hay credenciales guardadas acá.
- No hay identidad global de Git: commitear con `git -C /home/lester/Project/Api -c user.name='Lare' -c user.email='laresoftuy@gmail.com' commit -m "..."`.
- `.gitignore` excluye `.env`, `android/`, `www/` y `*.apk`; no esperarlos en el repo.

## Archivos sensibles
- `server.js` tiene middleware que devuelve 404 para `/.env`, `/.git`, `/android/`, `.apk`, `/server.js`, `/package.json`, etc. Mantenerlo al agregar rutas estáticas.

## Límites
- ✅ Siempre: respetar las reglas de fechas, mantener los textos en español.
- ✅ Siempre: actualizar `MEMORY.md` al terminar cada tarea.
- ✅ Siempre: actualizar `README.md` al terminar cada tarea y actualizarlo en el repositorio de GitHub.
- ⚠️ Pregunta antes: crear archivos nuevos, cambiar el formato de los datos guardados.
- 🚫 Nunca: añadir un paso de build. 