// Script principal para la aplicación de control de gastos e ingresos
// Incluye inicio de sesión: cada usuario ve solamente sus propios datos.

// Detección automática de la dirección de la API:
// - Si abres la página desde el servidor (http://localhost:3000, la URL de Render
//   o la APK), usamos rutas relativas: siempre apunta al servidor correcto.
// - Si abres index.html directamente (file://), usamos localhost por defecto.
const API_BASE = (() => {
  const esServidor = window.location.protocol === 'http:' || window.location.protocol === 'https:';
  return esServidor ? '' : 'http://localhost:3000';
})();

const CLAVE_TOKEN = 'cuentas-token';
const CLAVE_EMAIL = 'cuentas-email';
const CLAVE_PASSWORD = 'cuentas-password';
const CLAVE_RECORDAR = 'cuentas-recordar'; // '1' por defecto, '0' si el usuario desmarca la casilla
const CLAVE_HUELLA_REGISTRADA = 'cuentas-huella-registrada';
const CLAVE_INTENTOS_HUELLA = 'cuentas-huella-intentos';
const MAX_INTENTOS_HUELLA = 3;
const TIEMPO_INTENTOS_HUELLA = 15 * 60 * 1000;

// --- Sesión y llamadas a la API ---

function obtenerToken() {
  return localStorage.getItem(CLAVE_TOKEN);
}

function guardarToken(token) {
  localStorage.setItem(CLAVE_TOKEN, token);
}

async function apiJSON(ruta, opciones = {}) {
  const headers = { ...(opciones.headers || {}) };
  const token = obtenerToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opciones.body !== undefined) headers['Content-Type'] = 'application/json';

  let respuesta;
  try {
    respuesta = await fetch(`${API_BASE}${ruta}`, { ...opciones, headers });
  } catch (error) {
    throw new Error('No se pudo conectar con el servidor. Revisá tu conexión.');
  }

  let datos = {};
  try {
    datos = await respuesta.json();
  } catch (error) {
    // Una respuesta sin JSON también es un error
  }

  if (!respuesta.ok) {
    if (respuesta.status === 401 && ruta !== '/login' && ruta !== '/registro') {
      cerrarSesion('Tu sesión venció. Iniciá sesión nuevamente.');
    }
    throw new Error(datos.error || 'Ocurrió un error en la solicitud');
  }

  return datos;
}

// Igual que apiJSON, pero para respuestas binarias (PDF)
async function apiBlob(ruta) {
  const headers = {};
  const token = obtenerToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  let respuesta;
  try {
    respuesta = await fetch(`${API_BASE}${ruta}`, { headers });
  } catch (error) {
    throw new Error('No se pudo conectar con el servidor. Revisá tu conexión.');
  }

  if (!respuesta.ok) {
    if (respuesta.status === 401) cerrarSesion('Tu sesión venció. Iniciá sesión nuevamente.');
    let datos = {};
    try { datos = await respuesta.json(); } catch (error) { /* sin JSON */ }
    throw new Error(datos.error || 'No se pudo generar el reporte');
  }

  return respuesta.blob();
}

// --- Passkeys (huella) ---
// El navegador hace la biometría; el servidor solo recibe una firma y guarda la clave pública.
// Android WebView no expone PublicKeyCredential hasta que la APK nativa habilita WebAuthn,
// así que la detección de capacidades decide sola cuándo mostrar los botones.

function diagnosticoHuella() {
  return {
    seguro: !!window.isSecureContext,
    publicKeyCredential: !!window.PublicKeyCredential,
    crear: !!(navigator.credentials && navigator.credentials.create),
    obtener: !!(navigator.credentials && navigator.credentials.get),
    protocolo: location.protocol,
    webViewAndroid: esWebViewAndroid()
  };
}

function passkeysDisponibles() {
  const d = diagnosticoHuella();
  return d.seguro && d.publicKeyCredential && d.crear && d.obtener && d.protocolo !== 'file:';
}

// Si el WebView no expone WebAuthn, dejar una explicación visible en lugar de
// ocultar la sección sin más. Con ?diag=1 se muestran las causas exactas.
function mostrarEstadoHuella() {
  const estado = document.getElementById('estado-huella');
  if (!estado) return;
  if (passkeysDisponibles()) {
    estado.classList.add('oculto');
    return;
  }
  const d = diagnosticoHuella();
  let texto = 'Huella no disponible en este dispositivo. Actualizá Android System WebView o seguí usando tu contraseña.';
  if (new URLSearchParams(location.search).has('diag')) {
    texto += ' Diagnóstico: ' + JSON.stringify(d);
  }
  estado.textContent = texto;
  estado.classList.remove('oculto');
}

function base64urlABuffer(texto) {
  const limpio = String(texto || '').replace(/-/g, '+').replace(/_/g, '/');
  const relleno = '='.repeat((4 - limpio.length % 4) % 4);
  const binario = atob(limpio + relleno);
  return Uint8Array.from(binario, caracter => caracter.charCodeAt(0)).buffer;
}

function bufferABase64url(buffer) {
  if (buffer == null) return undefined;
  const bytes = new Uint8Array(buffer);
  let binario = '';
  for (const byte of bytes) binario += String.fromCharCode(byte);
  return btoa(binario).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function prepararOpcionesRegistro(opciones) {
  return {
    ...opciones,
    challenge: base64urlABuffer(opciones.challenge),
    user: { ...opciones.user, id: base64urlABuffer(opciones.user.id) },
    excludeCredentials: (opciones.excludeCredentials || []).map(cred => ({
      ...cred,
      id: base64urlABuffer(cred.id)
    }))
  };
}

function prepararOpcionesAutenticacion(opciones) {
  return {
    ...opciones,
    challenge: base64urlABuffer(opciones.challenge),
    allowCredentials: (opciones.allowCredentials || []).map(cred => ({
      ...cred,
      id: base64urlABuffer(cred.id)
    }))
  };
}

function credencialRegistroJSON(credencial) {
  const transports = typeof credencial.response.getTransports === 'function'
    ? credencial.response.getTransports()
    : [];
  return {
    id: credencial.id,
    rawId: bufferABase64url(credencial.rawId),
    type: credencial.type,
    authenticatorAttachment: credencial.authenticatorAttachment || undefined,
    response: {
      clientDataJSON: bufferABase64url(credencial.response.clientDataJSON),
      attestationObject: bufferABase64url(credencial.response.attestationObject),
      transports
    },
    clientExtensionResults: typeof credencial.getClientExtensionResults === 'function'
      ? credencial.getClientExtensionResults()
      : {}
  };
}

function credencialAutenticacionJSON(credencial) {
  return {
    id: credencial.id,
    rawId: bufferABase64url(credencial.rawId),
    type: credencial.type,
    response: {
      authenticatorData: bufferABase64url(credencial.response.authenticatorData),
      clientDataJSON: bufferABase64url(credencial.response.clientDataJSON),
      signature: bufferABase64url(credencial.response.signature),
      userHandle: credencial.response.userHandle
        ? bufferABase64url(credencial.response.userHandle)
        : undefined
    },
    clientExtensionResults: typeof credencial.getClientExtensionResults === 'function'
      ? credencial.getClientExtensionResults()
      : {}
  };
}

function nombreDispositivo() {
  const agente = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(agente)) return 'iPhone/iPad';
  if (/Android/.test(agente)) return 'Android';
  if (/Macintosh/.test(agente)) return 'Mac';
  if (/Windows/.test(agente)) return 'Windows';
  return 'Este dispositivo';
}

function mostrarMensajeHuella(texto, esOk = false) {
  mensajeHuella.textContent = texto;
  mensajeHuella.classList.toggle('ok', esOk);
}

// La passkey puede existir en la cuenta pero no en este dispositivo. Este flag
// evita pedir huella al abrir en equipos donde nunca se registró.
function huellaRegistradaEnEsteDispositivo() {
  return localStorage.getItem(CLAVE_HUELLA_REGISTRADA) === '1';
}

function marcarHuellaRegistrada(registrada) {
  if (registrada) localStorage.setItem(CLAVE_HUELLA_REGISTRADA, '1');
  else localStorage.removeItem(CLAVE_HUELLA_REGISTRADA);
}

function intentosHuella() {
  let dato;
  try {
    dato = JSON.parse(localStorage.getItem(CLAVE_INTENTOS_HUELLA) || '{}');
  } catch (error) {
    dato = {};
  }
  if (!dato.fecha || Date.now() - Number(dato.fecha) > TIEMPO_INTENTOS_HUELLA) {
    localStorage.removeItem(CLAVE_INTENTOS_HUELLA);
    return 0;
  }
  return Math.max(0, Number(dato.intentos) || 0);
}

function sumarIntentoHuella() {
  const intentos = intentosHuella() + 1;
  localStorage.setItem(CLAVE_INTENTOS_HUELLA, JSON.stringify({ intentos, fecha: Date.now() }));
  return intentos;
}

function reiniciarIntentosHuella() {
  localStorage.removeItem(CLAVE_INTENTOS_HUELLA);
}

function huellaBloqueada() {
  return intentosHuella() >= MAX_INTENTOS_HUELLA;
}

function actualizarBotonHuella() {
  const disponible = passkeysDisponibles() && !huellaBloqueada();
  btnLoginHuella.classList.toggle('oculto', !disponible);
}

// --- Pantalla de acceso ---

const auth = document.getElementById('auth');
const app = document.getElementById('app');
const tituloHeader = document.getElementById('titulo-header');
const pantallaCargando = document.getElementById('cargando');
const barraFooter = document.getElementById('barra-footer');
const btnFooterInicio = document.getElementById('btn-footer-inicio');
const btnFooterServicios = document.getElementById('btn-footer-servicios');
const btnAjustes = document.getElementById('btn-ajustes');
const btnCerrar = document.getElementById('btn-cerrar');
const authTitulo = document.getElementById('auth-titulo');
const authMensaje = document.getElementById('auth-mensaje');
const formLogin = document.getElementById('form-login');
const formRegistro = document.getElementById('form-registro');
const btnLogin = document.getElementById('btn-login');
const btnLoginHuella = document.getElementById('btn-login-huella');
const btnRegistro = document.getElementById('btn-registro');
const btnAlternarAuth = document.getElementById('btn-alternar-auth');
const loginEmail = document.getElementById('login-email');
const loginPassword = document.getElementById('login-password');
const recordarPassword = document.getElementById('recordar-password');
const registroNombre = document.getElementById('registro-nombre');
const registroEmail = document.getElementById('registro-email');
const registroPassword = document.getElementById('registro-password');
const registroConfirmar = document.getElementById('registro-confirmar');
const modalBienvenida = document.getElementById('modal-bienvenida');
const bienvenidaTitulo = document.getElementById('bienvenida-titulo');
const bienvenidaMensaje = document.getElementById('bienvenida-mensaje');
const btnBienvenidaContinuar = document.getElementById('btn-bienvenida-continuar');
const modalConfirmarCierre = document.getElementById('modal-confirmar-cierre');
const confirmarCierreMensaje = document.getElementById('confirmar-cierre-mensaje');
const btnConfirmarCierre = document.getElementById('btn-confirmar-cierre');
const btnCancelarCierre = document.getElementById('btn-cancelar-cierre');
const perfilNombre = document.getElementById('perfil-nombre');
const perfilEmail = document.getElementById('perfil-email');
const seccionHuella = document.getElementById('seccion-huella');
const btnRegistrarHuella = document.getElementById('btn-registrar-huella');
const listaHuellas = document.getElementById('lista-huellas');
const mensajeHuella = document.getElementById('mensaje-huella');
const vistaInicio = document.getElementById('inicio');
const vistaServicios = document.getElementById('servicios');
let vistaActual = 'inicio';
const pilaVistas = [];
const dashboardAnio = document.getElementById('dashboard-anio');
const dashboardResumen = document.getElementById('dashboard-resumen');
const dashboardAhorro = document.getElementById('dashboard-ahorro');
const detalleResumen = document.getElementById('detalle-resumen');
const detalleAhorro = document.getElementById('detalle-ahorro');
const dashboardMensaje = document.getElementById('dashboard-mensaje');
let hayHuellasRegistradas = false;

// Cada acceso del inicio abre un grupo de secciones; el resto queda oculto.
const VISTAS = {
  gastos: ['registrar-gasto', 'lista-gastos'],
  ingresos: ['registrar-ingreso', 'lista-ingresos'],
  balance: ['balance'],
  'balance-anual': ['balance-anual'],
  ajustes: ['ajustes']
};

// El encabezado fijo muestra el nombre de la vista activa; al salir vuelve al título original.
const TITULOS_HEADER = {
  inicio: '💰 Control de Gastos e Ingresos',
  servicios: 'Servicios',
  gastos: 'Gastos',
  ingresos: 'Ingresos',
  balance: 'Balance Financiero',
  'balance-anual': 'Balance Anual',
  ajustes: 'Ajustes'
};

function actualizarTituloHeader(nombre = 'inicio') {
  tituloHeader.textContent = TITULOS_HEADER[nombre] || TITULOS_HEADER.inicio;
}

// Pantallas de recuperación de contraseña
const olvide = document.getElementById('olvide');
const restablecer = document.getElementById('restablecer');
const btnOlvide = document.getElementById('btn-olvide');
const formRecuperar = document.getElementById('form-recuperar');
const btnRecuperar = document.getElementById('btn-recuperar');
const recuperarEmail = document.getElementById('recuperar-email');
const mensajeRecuperar = document.getElementById('mensaje-recuperar');
const formRestablecer = document.getElementById('form-restablecer');
const btnRestablecer = document.getElementById('btn-restablecer');
const restablecerPassword = document.getElementById('restablecer-password');
const restablecerConfirmar = document.getElementById('restablecer-confirmar');
const mensajeRestablecer = document.getElementById('mensaje-restablecer');
const mensajeToken = document.getElementById('mensaje-token');

let mostrandoRegistro = false;
let usuarioNombre = '';
let usuarioCorreo = '';

// Botones "Ver / Ocultar" para poder corregir la contraseña antes de enviar
function ocultarContrasenas() {
  document.querySelectorAll('.btn-ver-contra').forEach(boton => {
    const campo = document.getElementById(boton.dataset.ver);
    campo.type = 'password';
    boton.textContent = '👁️ Ver';
    boton.setAttribute('aria-label', 'Ver contraseña');
  });
}

// El email siempre se recuerda; la contraseña solo si la casilla sigue activa.
function recordarContrasenaActiva() {
  return localStorage.getItem(CLAVE_RECORDAR) !== '0';
}

function restaurarCredenciales() {
  loginEmail.value = localStorage.getItem(CLAVE_EMAIL) || '';
  recordarPassword.checked = recordarContrasenaActiva();
  loginPassword.value = recordarContrasenaActiva()
    ? (localStorage.getItem(CLAVE_PASSWORD) || '')
    : '';
}

function guardarCredenciales(email, password) {
  localStorage.setItem(CLAVE_EMAIL, email);
  if (recordarPassword.checked) {
    localStorage.setItem(CLAVE_RECORDAR, '1');
    localStorage.setItem(CLAVE_PASSWORD, password);
  } else {
    localStorage.setItem(CLAVE_RECORDAR, '0');
    localStorage.removeItem(CLAVE_PASSWORD);
  }
}

recordarPassword.addEventListener('change', () => {
  localStorage.setItem(CLAVE_RECORDAR, recordarPassword.checked ? '1' : '0');
  if (!recordarPassword.checked) localStorage.removeItem(CLAVE_PASSWORD);
});

document.querySelectorAll('.btn-ver-contra').forEach(boton => {
  boton.addEventListener('click', () => {
    const campo = document.getElementById(boton.dataset.ver);
    const estabaVisible = campo.type === 'text';
    campo.type = estabaVisible ? 'password' : 'text';
    boton.textContent = estabaVisible ? '👁️ Ver' : '🙈 Ocultar';
    boton.setAttribute('aria-label', estabaVisible ? 'Ver contraseña' : 'Ocultar contraseña');
    campo.focus();
  });
});

function ocultarCargando() {
  pantallaCargando.classList.add('oculto');
}

function mostrarAuth(mensaje = '') {
  app.classList.add('oculto');
  barraFooter.classList.add('oculto');
  olvide.classList.add('oculto');
  restablecer.classList.add('oculto');
  auth.classList.remove('oculto');
  authMensaje.textContent = mensaje;
  actualizarTituloHeader();
  ocultarCargando();
  actualizarBotonHuella();
}

function mostrarOlvide() {
  app.classList.add('oculto');
  barraFooter.classList.add('oculto');
  auth.classList.add('oculto');
  restablecer.classList.add('oculto');
  olvide.classList.remove('oculto');
  mensajeRecuperar.textContent = '';
  mensajeRecuperar.classList.remove('ok');
  recuperarEmail.value = loginEmail.value.trim();
  actualizarTituloHeader();
  ocultarCargando();
  recuperarEmail.focus();
}

function mostrarRestablecer() {
  app.classList.add('oculto');
  barraFooter.classList.add('oculto');
  auth.classList.add('oculto');
  olvide.classList.add('oculto');
  restablecer.classList.remove('oculto');
  actualizarTituloHeader();
  ocultarCargando();
}

function mostrarApp(usuario) {
  auth.classList.add('oculto');
  app.classList.remove('oculto');
  barraFooter.classList.remove('oculto');
  usuarioNombre = String(usuario.nombre || '').trim();
  usuarioCorreo = String(usuario.email || '').trim();
  // Sincroniza el flag local: así un dispositivo que ya tenía huella registrada
  // también la pide al abrir, aunque haya entrado con contraseña.
  cargarHuellas();
  mostrarVista('inicio', { registrar: false });
}

// Vistas: el inicio muestra el dashboard y los accesos están en Servicios.
// Cada cambio del usuario se apila para que Atrás vuelva al paso anterior.
function mostrarVista(nombre = 'inicio', opciones = {}) {
  const { registrar = true } = opciones;
  if (registrar && nombre !== vistaActual) pilaVistas.push(vistaActual);
  const visibles = VISTAS[nombre] || [];
  vistaInicio.classList.toggle('oculto', nombre !== 'inicio');
  vistaServicios.classList.toggle('oculto', nombre !== 'servicios');
  Object.keys(VISTAS).forEach(clave => {
    VISTAS[clave].forEach(id => {
      document.getElementById(id).classList.toggle('oculto', visibles.indexOf(id) === -1);
    });
  });
  actualizarTituloHeader(nombre);
  vistaActual = nombre;
  window.scrollTo(0, 0);
  if (nombre === 'balance-anual') cargarBalanceAnual();
}

function refrescarBalanceAnual() {
  if (vistaActual === 'balance-anual') cargarBalanceAnual();
}

// Atrás dentro de la app: vuelve al paso anterior; en Inicio se queda ahí.
function volverVistaAnterior() {
  if (!obtenerToken() || app.classList.contains('oculto') || vistaActual === 'inicio') return;
  const anterior = pilaVistas.pop() || 'inicio';
  mostrarVista(anterior, { registrar: false });
  if (anterior === 'inicio') cargarDashboard();
}

document.querySelectorAll('.tarjeta-inicio').forEach(tarjeta => {
  tarjeta.addEventListener('click', (e) => {
    e.preventDefault();
    mostrarVista(tarjeta.dataset.vista);
  });
});

btnFooterInicio.addEventListener('click', () => {
  mostrarVista('inicio');
  cargarDashboard();
});
btnFooterServicios.addEventListener('click', () => mostrarVista('servicios'));

function limpiarAjustes() {
  formContrasena.reset();
  mensajeContrasena.textContent = '';
  mensajeContrasena.classList.remove('ok');
  mostrarMensajeHuella('');
  ocultarContrasenas();
}

function abrirAjustes() {
  limpiarAjustes();
  perfilNombre.textContent = usuarioNombre || usuarioCorreo || 'Usuario';
  perfilEmail.textContent = usuarioCorreo || '—';
  // El teclado debe abrirse al tocar un cuadro, no apenas se abre Ajustes.
  mostrarEstadoHuella();
  if (passkeysDisponibles()) {
    btnRegistrarHuella.classList.remove('oculto');
    cargarHuellas();
  } else {
    btnRegistrarHuella.classList.add('oculto');
  }
  mostrarVista('ajustes');
}

async function cargarHuellas() {
  try {
    const datos = await apiJSON('/api/passkey');
    renderizarHuellas(datos.credenciales || []);
  } catch (error) {
    mostrarMensajeHuella(error.message);
  }
}

function renderizarHuellas(credenciales) {
  listaHuellas.replaceChildren();
  hayHuellasRegistradas = credenciales.length > 0;
  marcarHuellaRegistrada(hayHuellasRegistradas);
  btnRegistrarHuella.textContent = hayHuellasRegistradas ? 'Registrado' : '👆 Registrar huella';
  btnRegistrarHuella.disabled = hayHuellasRegistradas;

  if (!credenciales.length) {
    const aviso = document.createElement('p');
    aviso.className = 'huella-vacia';
    aviso.textContent = 'Todavía no registraste ninguna huella en esta cuenta.';
    listaHuellas.appendChild(aviso);
    return;
  }

  credenciales.forEach(credencial => {
    const fila = document.createElement('div');
    fila.className = 'huella-item';

    const boton = document.createElement('button');
    boton.type = 'button';
    boton.className = 'btn-quitar-huella';
    boton.dataset.quitarHuella = String(credencial.id);
    boton.textContent = 'Quitar';

    fila.appendChild(boton);
    listaHuellas.appendChild(fila);
  });
}

// Al registrar la primera passkey dejamos de guardar la contraseña en el dispositivo.
function dejarDeGuardarPassword() {
  recordarPassword.checked = false;
  localStorage.setItem(CLAVE_RECORDAR, '0');
  localStorage.removeItem(CLAVE_PASSWORD);
}

function cerrarSesion(mensaje = '') {
  localStorage.removeItem(CLAVE_TOKEN);
  usuarioNombre = '';
  usuarioCorreo = '';
  pilaVistas.length = 0;
  vistaActual = 'inicio';
  modalBienvenida.classList.add('oculto');
  modalConfirmarCierre.classList.add('oculto');
  limpiarAjustes();
  olvide.classList.add('oculto');
  restablecer.classList.add('oculto');
  formLogin.reset();
  formRegistro.reset();
  ocultarContrasenas();
  restaurarCredenciales();
  mostrarAuth(mensaje);
}

// Nombre a mostrar en el saludo (si no cargó nombre, usamos el email)
function nombreParaSaludo(usuario) {
  let nombre = String(usuario.nombre || '').trim();
  if (!nombre) nombre = String(usuario.email || '').split('@')[0] || 'usuario';
  return nombre.charAt(0).toUpperCase() + nombre.slice(1);
}

function abrirBienvenida(usuario, esRegistro) {
  const nombre = nombreParaSaludo(usuario);

  // Armamos el título con nodos para que el nombre vaya en negrita sin HTML crudo
  bienvenidaTitulo.textContent = esRegistro ? '¡Bienvenido, ' : '¡Hola de nuevo, ';
  const nombreResaltado = document.createElement('strong');
  nombreResaltado.textContent = nombre;
  bienvenidaTitulo.appendChild(nombreResaltado);
  bienvenidaTitulo.appendChild(document.createTextNode('!'));

  bienvenidaMensaje.textContent = esRegistro
    ? 'Tu cuenta ya está lista. Desde ahora podés registrar tus gastos e ingresos.'
    : 'Qué gusto verte otra vez. Todo sigue donde lo dejaste.';
  modalBienvenida.classList.remove('oculto');
  ocultarCargando();
  btnBienvenidaContinuar.focus();
}

btnBienvenidaContinuar.addEventListener('click', () => {
  modalBienvenida.classList.add('oculto');
  const usuario = sesionPendiente;
  sesionPendiente = null;
  if (usuario) {
    mostrarApp(usuario);
    cargarDatos();
  }
});

let sesionPendiente = null;

function abrirConfirmarCierre() {
  const nombre = usuarioNombre || usuarioCorreo || 'Usuario';

  // Armamos el texto con nodos para que el nombre vaya en negrita sin HTML crudo
  confirmarCierreMensaje.textContent = '¿Seguro deseas salir de Cuentas, ';
  const nombreResaltado = document.createElement('strong');
  nombreResaltado.textContent = nombre;
  confirmarCierreMensaje.appendChild(nombreResaltado);
  confirmarCierreMensaje.appendChild(document.createTextNode('?'));

  modalConfirmarCierre.classList.remove('oculto');
  btnCancelarCierre.focus();
}

function cerrarConfirmarCierre() {
  modalConfirmarCierre.classList.add('oculto');
}

btnConfirmarCierre.addEventListener('click', async () => {
  cerrarConfirmarCierre();
  cerrarSesion('Sesión cerrada. Ingresá para continuar.');
  // Si la APK ya tiene el plugin nativo, se cierra; si no, queda el login.
  await salirDeLaApp();
});

btnCancelarCierre.addEventListener('click', cerrarConfirmarCierre);
modalConfirmarCierre.addEventListener('click', (e) => {
  if (e.target === modalConfirmarCierre) cerrarConfirmarCierre();
});

btnAlternarAuth.addEventListener('click', () => {
  mostrandoRegistro = !mostrandoRegistro;
  formLogin.classList.toggle('oculto', mostrandoRegistro);
  formRegistro.classList.toggle('oculto', !mostrandoRegistro);
  authTitulo.textContent = mostrandoRegistro ? 'Crear cuenta' : 'Iniciar sesión';
  btnAlternarAuth.textContent = mostrandoRegistro
    ? '¿Ya tenés cuenta? Iniciá sesión'
    : '¿No tenés cuenta? Registrate';
  authMensaje.textContent = '';
});

btnOlvide.addEventListener('click', mostrarOlvide);

document.querySelectorAll('[data-volver-login]').forEach(boton => {
  boton.addEventListener('click', () => {
    window.history.replaceState({}, '', '/');
    mostrarAuth();
  });
});

formRecuperar.addEventListener('submit', async (e) => {
  e.preventDefault();
  btnRecuperar.disabled = true;
  mensajeRecuperar.textContent = 'Enviando…';
  mensajeRecuperar.classList.remove('ok');

  try {
    const datos = await apiJSON('/recuperar', {
      method: 'POST',
      body: JSON.stringify({ email: recuperarEmail.value.trim() })
    });
    mensajeRecuperar.textContent = datos.mensaje;
    mensajeRecuperar.classList.add('ok');
  } catch (error) {
    mensajeRecuperar.textContent = error.message;
  } finally {
    btnRecuperar.disabled = false;
  }
});

formRestablecer.addEventListener('submit', async (e) => {
  e.preventDefault();
  mensajeRestablecer.textContent = '';
  mensajeRestablecer.classList.remove('ok');

  if (restablecerPassword.value !== restablecerConfirmar.value) {
    mensajeRestablecer.textContent = 'Las contraseñas no coinciden';
    return;
  }
  if (restablecerPassword.value.length < 6) {
    mensajeRestablecer.textContent = 'La contraseña debe tener al menos 6 caracteres';
    return;
  }

  const token = new URLSearchParams(window.location.search).get('token') || '';
  btnRestablecer.disabled = true;
  try {
    const datos = await apiJSON('/restablecer', {
      method: 'POST',
      body: JSON.stringify({ token, password: restablecerPassword.value })
    });
    formRestablecer.classList.add('oculto');
    mensajeToken.textContent = '✅ Todo listo';
    mensajeRestablecer.textContent = datos.mensaje;
    mensajeRestablecer.classList.add('ok');
    localStorage.removeItem(CLAVE_TOKEN);
    // La contraseña anterior ya no sirve: que no se vuelva a completar.
    localStorage.removeItem(CLAVE_PASSWORD);
    setTimeout(() => { window.location.href = '/'; }, 2500);
  } catch (error) {
    mensajeRestablecer.textContent = error.message;
  } finally {
    btnRestablecer.disabled = false;
  }
});

async function verificarEnlaceRestablecer() {
  mostrarRestablecer();
  const token = new URLSearchParams(window.location.search).get('token') || '';

  if (!token) {
    mensajeToken.textContent = 'El enlace no es válido. Pedí uno nuevo desde el inicio de sesión.';
    return;
  }

  mensajeToken.textContent = 'Verificando el enlace…';
  try {
    const datos = await apiJSON(`/api/restablecer/validar?token=${encodeURIComponent(token)}`);
    if (datos.valido) {
      mensajeToken.textContent = 'Elegí una contraseña nueva para tu cuenta.';
      formRestablecer.classList.remove('oculto');
      restablecerPassword.focus();
    } else {
      mensajeToken.textContent = 'El enlace venció o ya se usó. Pedí uno nuevo desde el inicio de sesión.';
    }
  } catch (error) {
    mensajeToken.textContent = error.message;
  }
}

formLogin.addEventListener('submit', async (e) => {
  e.preventDefault();
  btnLogin.disabled = true;
  authMensaje.textContent = 'Ingresando…';

  try {
    const email = loginEmail.value.trim();
    const password = loginPassword.value;
    const datos = await apiJSON('/login', {
      method: 'POST',
      body: JSON.stringify({ email, password })
    });
    guardarToken(datos.token);
    guardarCredenciales(email, password);
    reiniciarIntentosHuella();
    loginPassword.value = '';
    await entrarApp(datos.usuario, { bienvenida: true, esRegistro: false });
  } catch (error) {
    authMensaje.textContent = error.message;
  } finally {
    btnLogin.disabled = false;
  }
});

formRegistro.addEventListener('submit', async (e) => {
  e.preventDefault();

  if (registroPassword.value !== registroConfirmar.value) {
    authMensaje.textContent = 'Las contraseñas no coinciden';
    return;
  }

  btnRegistro.disabled = true;
  authMensaje.textContent = 'Creando cuenta…';

  try {
    const datos = await apiJSON('/registro', {
      method: 'POST',
      body: JSON.stringify({
        nombre: registroNombre.value.trim(),
        email: registroEmail.value.trim(),
        password: registroPassword.value
      })
    });
    guardarToken(datos.token);
    guardarCredenciales(registroEmail.value.trim(), registroPassword.value);
    registroPassword.value = '';
    registroConfirmar.value = '';
    await entrarApp(datos.usuario, { bienvenida: true, esRegistro: true });
  } catch (error) {
    authMensaje.textContent = error.message;
  } finally {
    btnRegistro.disabled = false;
  }
});

btnCerrar.addEventListener('click', abrirConfirmarCierre);

btnAjustes.addEventListener('click', abrirAjustes);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !modalConfirmarCierre.classList.contains('oculto')) cerrarConfirmarCierre();
});

// Las opciones de autenticación se piden apenas arranca la app (prefetch) para
// que el prompt de huella no espere el viaje al servidor. El challenge sigue
// siendo de un solo uso: se consume una sola vez y, si falla, se descarta.
let opcionesHuellaPromesa = null;

function precargarOpcionesHuella() {
  if (!opcionesHuellaPromesa) {
    opcionesHuellaPromesa = apiJSON('/api/passkey/autenticar/opciones', { method: 'POST' })
      .catch(() => null);
  }
  return opcionesHuellaPromesa;
}

async function obtenerOpcionesHuella() {
  if (opcionesHuellaPromesa) {
    const precargadas = await opcionesHuellaPromesa;
    opcionesHuellaPromesa = null;
    if (precargadas) return precargadas;
  }
  return apiJSON('/api/passkey/autenticar/opciones', { method: 'POST' });
}

// Ingresar con huella: al abrir la app se llama con automatico=true; el botón
// del login permite reintentar después de un intento fallido.
async function ingresarConHuella(automatico = false) {
  if (huellaBloqueada()) {
    mostrarAuth('Ingresá con tu usuario y contraseña.');
    return false;
  }

  btnLoginHuella.disabled = true;
  authMensaje.textContent = automatico
    ? 'Confirmá con tu huella para abrir la app…'
    : 'Confirmá con tu huella…';

  let opciones;
  try {
    opciones = await obtenerOpcionesHuella();
  } catch (error) {
    authMensaje.textContent = error.message;
    btnLoginHuella.disabled = false;
    return false;
  }

  try {
    const credencial = await navigator.credentials.get({
      publicKey: prepararOpcionesAutenticacion(opciones)
    });
    if (!credencial) throw new Error('No se completó el ingreso con huella');

    const datos = await apiJSON('/api/passkey/autenticar/verificar', {
      method: 'POST',
      body: JSON.stringify({
        challenge: opciones.challenge,
        response: credencialAutenticacionJSON(credencial)
      })
    });
    reiniciarIntentosHuella();
    guardarToken(datos.token);
    loginPassword.value = '';
    actualizarBotonHuella();
    await entrarApp(datos.usuario, { bienvenida: true, esRegistro: false });
    return true;
  } catch (error) {
    const intentos = sumarIntentoHuella();
    if (intentos >= MAX_INTENTOS_HUELLA) {
      cerrarSesion('No se reconoció la huella en 3 intentos. Ingresá con tu usuario y contraseña.');
      return false;
    }

    // Dejamos listo el challenge del próximo intento manual.
    precargarOpcionesHuella();

    let detalle;
    if (error.name === 'NotAllowedError') {
      detalle = 'No se reconoció la huella o cancelaste.';
    } else if (error.name === 'NotReadableError') {
      detalle = 'El gestor de credenciales no respondió.';
    } else {
      detalle = error.message || 'No se pudo ingresar con la huella';
    }
    const restantes = MAX_INTENTOS_HUELLA - intentos;
    mostrarAuth(`${detalle} Te ${restantes === 1 ? 'queda 1 intento' : `quedan ${restantes} intentos`} antes de usar tu contraseña.`);
    return false;
  } finally {
    btnLoginHuella.disabled = false;
  }
}

btnLoginHuella.addEventListener('click', () => { ingresarConHuella(false); });

// Registrar una huella desde Perfil.
btnRegistrarHuella.addEventListener('click', async () => {
  btnRegistrarHuella.disabled = true;
  mostrarMensajeHuella('Confirmá con tu huella para registrar este dispositivo…');
  try {
    const opciones = await apiJSON('/api/passkey/registro/opciones', { method: 'POST' });
    const credencial = await navigator.credentials.create({
      publicKey: prepararOpcionesRegistro(opciones)
    });
    if (!credencial) throw new Error('No se completó el registro de la huella');

    const datos = await apiJSON('/api/passkey/registro/verificar', {
      method: 'POST',
      body: JSON.stringify({
        challenge: opciones.challenge,
        response: credencialRegistroJSON(credencial),
        dispositivo: nombreDispositivo()
      })
    });
    dejarDeGuardarPassword();
    mostrarMensajeHuella(datos.mensaje, true);
    renderizarHuellas(datos.credenciales || []);
  } catch (error) {
    if (error.name === 'NotAllowedError') {
      mostrarMensajeHuella('Cancelaste o no se permitió usar la huella.');
    } else if (error.name === 'NotReadableError') {
      mostrarMensajeHuella('El gestor de credenciales no respondió. Actualizá Google Play Services y verificá que tengas pantalla de bloqueo (PIN, patrón o huella).');
    } else {
      mostrarMensajeHuella(error.message || 'No se pudo registrar la huella');
    }
  } finally {
    btnRegistrarHuella.disabled = hayHuellasRegistradas;
  }
});

listaHuellas.addEventListener('click', async (evento) => {
  const boton = evento.target.closest('button[data-quitar-huella]');
  if (!boton) return;

  const id = Number(boton.dataset.quitarHuella);
  boton.disabled = true;
  try {
    await apiJSON(`/api/passkey/${id}`, { method: 'DELETE' });
    await cargarHuellas();
    mostrarMensajeHuella('Huella quitada de esta cuenta.', true);
  } catch (error) {
    mostrarMensajeHuella(error.message);
    boton.disabled = false;
  }
});

async function entrarApp(usuario, opciones = {}) {
  const { bienvenida = false, esRegistro = false } = opciones;

  if (bienvenida) {
    sesionPendiente = usuario;
    abrirBienvenida(usuario, esRegistro);
    return;
  }

  mostrarApp(usuario);
  await cargarDatos();
  ocultarCargando();
}

async function cargarDatos() {
  await Promise.all([cargarGastos(), cargarIngresos(), calcularBalance(), cargarDashboard()]);
}

async function verificarSesion() {
  // Si llegamos desde el correo, mostramos la pantalla de nueva contraseña
  if (window.location.pathname === '/restablecer') {
    await verificarEnlaceRestablecer();
    return;
  }

  if (!obtenerToken()) {
    const debePedirHuella = huellaRegistradaEnEsteDispositivo()
      && passkeysDisponibles()
      && !huellaBloqueada();
    // Adelantamos la generación del challenge para que el prompt de huella
    // aparezca sin esperar la respuesta del servidor.
    if (debePedirHuella) precargarOpcionesHuella();
    mostrarAuth(huellaBloqueada() ? 'Ingresá con tu usuario y contraseña.' : '');
    if (debePedirHuella) await ingresarConHuella(true);
    return;
  }

  authMensaje.textContent = 'Verificando sesión…';
  try {
    const usuario = await apiJSON('/api/me');
    await entrarApp(usuario);
  } catch (error) {
    // Si era una sesión vencida, apiJSON ya borró el token
    authMensaje.textContent = obtenerToken()
      ? `${error.message}. Probá recargar la página.`
      : '';
    ocultarCargando();
  }
}

// --- Elementos del DOM para Gastos ---

const formGasto = document.getElementById('form-gasto');
const categoriaGasto = document.getElementById('categoria-gasto');
const descripcionGasto = document.getElementById('descripcion-gasto');
const montoGasto = document.getElementById('monto-gasto');
const modoFecha = document.getElementById('modo-fecha');
const modoMes = document.getElementById('modo-mes');
const campoFecha = document.getElementById('campo-fecha');
const campoMes = document.getElementById('campo-mes');
const fechaLista = document.getElementById('fecha-lista');
const mesLista = document.getElementById('mes-lista');
const resultadoGastos = document.getElementById('resultado-gastos');
const btnPdfGastos = document.getElementById('btn-pdf-gastos');

// Elementos del DOM para Ingresos
const formIngreso = document.getElementById('form-ingreso');
const fechaIngreso = document.getElementById('fecha-ingreso');
const descripcionIngreso = document.getElementById('descripcion-ingreso');
const montoIngreso = document.getElementById('monto-ingreso');
const modoIngresoFecha = document.getElementById('modo-ingreso-fecha');
const modoIngresoMes = document.getElementById('modo-ingreso-mes');
const campoIngresoFecha = document.getElementById('campo-ingreso-fecha');
const campoIngresoMes = document.getElementById('campo-ingreso-mes');
const fechaListaIngreso = document.getElementById('fecha-lista-ingreso');
const mesListaIngreso = document.getElementById('mes-lista-ingreso');
const resultadoIngresos = document.getElementById('resultado-ingresos');
const btnPdfIngresos = document.getElementById('btn-pdf-ingresos');
const mesBalance = document.getElementById('mes-balance');
const resultadoBalance = document.getElementById('resultado-balance');
const resultadoBalanceAnual = document.getElementById('resultado-balance-anual');
const balanceAnualSubtitulo = document.getElementById('balance-anual-subtitulo');
const btnPdfBalance = document.getElementById('btn-pdf-balance');
const mensajePdfBalance = document.getElementById('mensaje-pdf-balance');

// Elementos del DOM para cambiar contraseña
const formContrasena = document.getElementById('form-contrasena');
const btnCambiarContrasena = document.getElementById('btn-cambiar-contrasena');
const contraActual = document.getElementById('contra-actual');
const contraNueva = document.getElementById('contra-nueva');
const contraConfirmar = document.getElementById('contra-confirmar');
const mensajeContrasena = document.getElementById('mensaje-contrasena');

// Funciones de fecha LOCAL (nunca UTC)
function fechaLocalISO(fecha = new Date()) {
  const anio = fecha.getFullYear();
  const mes = String(fecha.getMonth() + 1).padStart(2, '0');
  const dia = String(fecha.getDate()).padStart(2, '0');
  return `${anio}-${mes}-${dia}`;
}

function mesLocalISO(fecha = new Date()) {
  return fechaLocalISO(fecha).substring(0, 7);
}

// Mapeo de categorías a descripciones predeterminadas para gastos
const descripcionesPorCategoria = {
  Vivienda: 'Pago de vivienda',
  Seguros: 'Prima de seguro',
  Electricidad: 'Factura de electricidad',
  Agua: 'Factura de agua',
  Internet: 'Suscripción de internet',
  Celular: 'Recarga o plan de celular',
  Alimentación: 'Compra de alimentos',
  Auto: 'Combustible',
  Transporte: 'Pasaje',
  Salud: 'Consulta o medicamento',
  Higiene: 'Productos de higiene',
  Salidas: 'Salida con amigos',
  Entretenimiento: 'Cine, juegos, etc.',
  Ahorro: 'Ahorro mensual',
  'Fondo Emergencia': 'Aporte al fondo de emergencia',
  Ropa: 'Prenda de vestir',
  Zapatos: 'Par de zapatos',
  Otros: 'Otro gasto'
};

// Sugerir una descripción al cambiar de categoría (el usuario puede editarla)
categoriaGasto.addEventListener('change', (e) => {
  const seleccion = e.target.value;
  const sugerencia = descripcionesPorCategoria[seleccion] || '';
  const valorActual = descripcionGasto.value.trim();
  const eraSugerencia = Object.values(descripcionesPorCategoria).includes(valorActual);

  if (!valorActual || eraSugerencia) {
    descripcionGasto.value = sugerencia;
  }
});

// Campos de monto: en el celular se abre un teclado numérico propio dentro de la
// app, porque el WebView de Android y algunos teclados del sistema ignoran
// inputmode/type y muestran QWERTY aunque el input sea numérico.
function sanearMonto(valor) {
  let texto = String(valor || '').replace(',', '.').replace(/[^\d.]/g, '');
  const punto = texto.indexOf('.');
  if (punto !== -1) {
    texto = texto.slice(0, punto + 1) + texto.slice(punto + 1).replace(/\./g, '');
  }
  const partes = texto.split('.');
  if (partes.length === 2 && partes[1].length > 2) {
    texto = `${partes[0]}.${partes[1].slice(0, 2)}`;
  }
  if (texto.startsWith('.')) texto = `0${texto}`;
  return texto;
}

function leerMontoValido(input) {
  const texto = sanearMonto(input.value).replace(/\.$/, '');
  input.value = texto;
  return /^\d+(\.\d{1,2})?$/.test(texto) && Number(texto) > 0 ? Number(texto) : null;
}

const tecladoMonto = document.getElementById('teclado-monto');
const tecladoMontoEntrada = document.getElementById('teclado-monto-entrada');
const tecladoMontoEtiqueta = document.getElementById('teclado-monto-etiqueta');
const tecladoMontoListo = document.getElementById('teclado-monto-listo');
let campoMontoActivo = null;
let campoMontoLugar = null;
let tecladoMontoAbiertoEn = 0;
let pendienteAperturaMonto = false;

function esCelular() {
  if (esWebViewAndroid()) return true;
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
  if (navigator.maxTouchPoints > 0 && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) return true;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

function actualizarValorTecladoMonto() {
  if (!campoMontoActivo) return;
  campoMontoActivo.value = sanearMonto(campoMontoActivo.value);
}

// Si el foco estaba en otro campo editable (por ejemplo Descripción), el teclado
// alfabético del sistema se queda abierto aunque el input de monto no haya recibido
// el foco (el toque se cancela con preventDefault). Lo cerramos explícitamente.
function ocultarTecladoSistema() {
  let activo = document.activeElement;
  while (activo && activo !== document.body && typeof activo.blur === 'function') {
    activo.blur();
    if (document.activeElement === activo) break;
    activo = document.activeElement;
  }
}

function abrirTecladoMonto(input) {
  ocultarTecladoSistema();
  if (campoMontoActivo && campoMontoActivo !== input) cerrarTecladoMonto();
  if (campoMontoActivo === input && !tecladoMonto.classList.contains('oculto')) {
    // Tocar el campo visible arriba del teclado: seguimos en modo numérico, sin QWERTY.
    ocultarTecladoSistema();
    tecladoMontoListo.focus({ preventScroll: true });
    return;
  }
  campoMontoActivo = input;
  campoMontoLugar = { padre: input.parentElement, siguiente: input.nextSibling };
  tecladoMontoEtiqueta.textContent = input === montoGasto ? 'Monto del gasto' : 'Monto del ingreso';
  tecladoMontoEtiqueta.htmlFor = input.id;
  tecladoMontoEntrada.appendChild(input);
  input.blur();
  actualizarValorTecladoMonto();
  tecladoMonto.classList.remove('oculto');
  tecladoMontoAbiertoEn = Date.now();
  // Enfocar un botón (no editable) fuerza al WebView a retirar el IME alfabético.
  tecladoMontoListo.focus({ preventScroll: true });
}

function cerrarTecladoMonto() {
  if (campoMontoActivo) {
    campoMontoActivo.value = sanearMonto(campoMontoActivo.value).replace(/\.$/, '');
    if (campoMontoLugar && campoMontoLugar.padre) {
      campoMontoLugar.padre.insertBefore(campoMontoActivo, campoMontoLugar.siguiente);
    }
  }
  tecladoMonto.classList.add('oculto');
  tecladoMontoAbiertoEn = 0;
  campoMontoActivo = null;
  campoMontoLugar = null;
}

// Se llama en fase de captura al tocar un campo de monto. Cancelar el gesto acá
// impide que el editable activo (Descripción) o su IME alfabético lo consuman,
// y abrir el panel en el frame siguiente evita que un click residual del mismo
// toque caiga sobre el fondo y cierre el panel recién abierto.
function solicitarAperturaMonto(input, e) {
  if (!esCelular()) return;
  e.preventDefault();
  e.stopPropagation();
  if (campoMontoActivo === input && !tecladoMonto.classList.contains('oculto')) {
    abrirTecladoMonto(input);
    return;
  }
  if (pendienteAperturaMonto) return;
  pendienteAperturaMonto = true;
  ocultarTecladoSistema();
  requestAnimationFrame(() => {
    pendienteAperturaMonto = false;
    abrirTecladoMonto(input);
  });
}

function pulsarTeclaMonto(tecla) {
  if (!campoMontoActivo) return;
  let valor = sanearMonto(campoMontoActivo.value);

  if (tecla === 'borrar') {
    valor = valor.slice(0, -1);
  } else if (tecla === '.') {
    if (!valor.includes('.')) valor = `${valor || '0'}.`;
  } else if (/^\d$/.test(tecla)) {
    const partes = valor.split('.');
    if (partes.length === 2 && partes[1].length >= 2) return;
    if (valor === '0') valor = tecla;
    else if (partes[0].length < 12) valor += tecla;
  }

  campoMontoActivo.value = sanearMonto(valor);
  actualizarValorTecladoMonto();
}

tecladoMonto.addEventListener('click', (e) => {
  const boton = e.target.closest('button[data-tecla]');
  if (boton) pulsarTeclaMonto(boton.dataset.tecla);
});
tecladoMontoListo.addEventListener('click', cerrarTecladoMonto);
tecladoMonto.addEventListener('pointerdown', (e) => {
  // Ignoramos toques inmediatos al abrir (click/pointer residual del mismo gesto).
  if (e.target === tecladoMonto && Date.now() - tecladoMontoAbiertoEn > 400) {
    cerrarTecladoMonto();
  }
});

function configurarCampoMonto(input) {
  input.addEventListener('input', () => {
    const anterior = input.value;
    const saneado = sanearMonto(anterior);
    if (saneado === anterior) return;
    const posicion = input.selectionStart ?? saneado.length;
    const permitidosAntes = sanearMonto(anterior.slice(0, posicion)).length;
    input.value = saneado;
    const nuevaPosicion = Math.min(permitidosAntes, saneado.length);
    input.setSelectionRange(nuevaPosicion, nuevaPosicion);
  });
  input.addEventListener('blur', () => {
    input.value = sanearMonto(input.value).replace(/\.$/, '');
  });

  if (!esCelular()) return;

  // Evita que el teclado del sistema se abra nunca en el celular/APK.
  input.readOnly = true;
  input.setAttribute('inputmode', 'none');
}

configurarCampoMonto(montoGasto);
configurarCampoMonto(montoIngreso);

// Interceptamos el toque en captura (antes del IME y del input) para que abrir el
// numérico funcione también cuando se venía escribiendo en otro campo.
['pointerdown', 'click'].forEach((evento) => {
  document.addEventListener(evento, (e) => {
    const destino = e.target;
    const input = destino && destino.closest
      ? destino.closest('#monto-gasto, #monto-ingreso')
      : null;
    if (input) solicitarAperturaMonto(input, e);
  }, true);
});

// Manejar formulario de gasto
formGasto.addEventListener('submit', async (e) => {
  e.preventDefault();
  cerrarTecladoMonto();

  const fecha = document.getElementById('fecha-gasto').value;
  const categoria = categoriaGasto.value;
  const descripcion = descripcionGasto.value;
  const monto = leerMontoValido(montoGasto);

  if (!fecha || !categoria || !descripcion || monto === null) {
    alert('Por favor complete todos los campos correctamente (el monto debe ser mayor a 0, hasta 2 decimales)');
    return;
  }

  try {
    const data = await apiJSON('/gastos', {
      method: 'POST',
      body: JSON.stringify({ fecha, categoria, descripcion, monto })
    });
    alert(data.mensaje || 'Gasto guardado correctamente');
    formGasto.reset();
    descripcionGasto.value = '';
    categoriaGasto.selectedIndex = 0;
    document.getElementById('fecha-gasto').value = fechaLocalISO();
    cargarGastos();
    calcularBalance();
    refrescarBalanceAnual();
  } catch (error) {
    alert(error.message);
  }
});

// Devuelve el modo activo: 'fecha' o 'mes'
function modoSeleccionado() {
  return modoMes.checked ? 'mes' : 'fecha';
}

let categoriaFiltroGastos = '';

// Muestra u oculta el calendario según el modo elegido, y recarga la lista
function actualizarCampos() {
  const modo = modoSeleccionado();
  campoFecha.classList.toggle('oculto', modo !== 'fecha');
  campoMes.classList.toggle('oculto', modo !== 'mes');
  if (modo !== 'mes') categoriaFiltroGastos = '';
  cargarGastos();
}

modoFecha.addEventListener('change', actualizarCampos);
modoMes.addEventListener('change', actualizarCampos);
fechaLista.addEventListener('change', cargarGastos);
mesLista.addEventListener('change', () => {
  categoriaFiltroGastos = '';
  cargarGastos();
});

// Dibuja solo los gastos del mes que corresponden a la categoría elegida
function renderizarListaGastos(data, categoria = '') {
  const contenedor = resultadoGastos.querySelector('#lista-gastos-filtrada') || resultadoGastos;
  const filtrados = categoria ? data.filter(gasto => gasto.categoria === categoria) : data;
  let html = '';

  if (categoria) {
    const totalCategoria = filtrados.reduce((suma, gasto) => suma + gasto.monto, 0);
    html += `<p class="filtro-categoria-total">${categoria}: $${totalCategoria.toFixed(2)} · ${filtrados.length} gasto${filtrados.length === 1 ? '' : 's'}</p>`;
  }

  if (filtrados.length === 0) {
    html += '<p>No hay gastos registrados para el criterio seleccionado.</p>';
  } else {
    filtrados.forEach(gasto => {
      html += `<div class="item-gasto">
        <div>
          <strong>${gasto.categoria}: ${gasto.descripcion}</strong>
          <br><small>$${gasto.monto.toFixed(2)} - ${gasto.fecha} - ${gasto.tipo}</small>
        </div>
        <button type="button" class="btn-eliminar" onclick="eliminarGasto(${gasto.id})">🗑️ Eliminar</button>
      </div>`;
    });
  }

  contenedor.innerHTML = html;
}

// Cargar lista de gastos según el modo elegido
async function cargarGastos() {
  if (!obtenerToken() || app.classList.contains('oculto')) return;

  const modo = modoSeleccionado();
  const valor = modo === 'mes' ? mesLista.value : fechaLista.value;

  if (!valor) {
    resultadoGastos.innerHTML = '<p>Elige una fecha o un mes para ver los gastos.</p>';
    return;
  }

  const consulta = modo === 'mes' ? `mes=${valor}` : `fecha=${valor}`;

  try {
    const data = await apiJSON(`/gastos?${consulta}`);
    resultadoGastos.replaceChildren();

    if (modo === 'mes') {
      const total = data.reduce((suma, gasto) => suma + gasto.monto, 0);
      const resumen = document.createElement('div');
      resumen.className = 'resumen-mes';
      resumen.innerHTML = `<strong>Total del mes: $${total.toFixed(2)}</strong>
        <br><small>${data.length} gasto${data.length === 1 ? '' : 's'} registrado${data.length === 1 ? '' : 's'}</small>`;
      resultadoGastos.appendChild(resumen);

      const filtro = document.createElement('div');
      filtro.className = 'campo filtro-categoria';
      const etiqueta = document.createElement('label');
      etiqueta.htmlFor = 'categoria-filtro-gastos';
      etiqueta.textContent = 'Filtrar por categoría:';
      const selector = document.createElement('select');
      selector.id = 'categoria-filtro-gastos';

      const todas = document.createElement('option');
      todas.value = '';
      todas.textContent = 'Todas las categorías';
      selector.appendChild(todas);

      const categorias = [...new Set(data.map(gasto => gasto.categoria))]
        .sort((a, b) => String(a).localeCompare(String(b), 'es'));
      categorias.forEach(categoria => {
        const opcion = document.createElement('option');
        opcion.value = categoria;
        opcion.textContent = categoria;
        selector.appendChild(opcion);
      });
      if (!categorias.includes(categoriaFiltroGastos)) categoriaFiltroGastos = '';
      selector.value = categoriaFiltroGastos;

      selector.addEventListener('change', () => {
        categoriaFiltroGastos = selector.value;
        renderizarListaGastos(data, categoriaFiltroGastos);
      });

      filtro.appendChild(etiqueta);
      filtro.appendChild(selector);
      resultadoGastos.appendChild(filtro);

      const lista = document.createElement('div');
      lista.id = 'lista-gastos-filtrada';
      resultadoGastos.appendChild(lista);
      renderizarListaGastos(data, categoriaFiltroGastos);
    } else {
      renderizarListaGastos(data);
    }
  } catch (error) {
    resultadoGastos.innerHTML = `<p>${error.message}</p>`;
  }
}

// Eliminar un gasto (con confirmación) y recargar todo
async function eliminarGasto(id) {
  if (!confirm('¿Eliminar este gasto?')) return;

  try {
    const data = await apiJSON(`/gastos/${id}`, { method: 'DELETE' });
    alert(data.mensaje);
    cargarGastos();
    calcularBalance();
    refrescarBalanceAnual();
  } catch (error) {
    alert(error.message);
  }
}

// --- Lista de ingresos ---

function modoIngresoSeleccionado() {
  return modoIngresoMes.checked ? 'mes' : 'fecha';
}

function actualizarCamposIngresos() {
  const modo = modoIngresoSeleccionado();
  campoIngresoFecha.classList.toggle('oculto', modo !== 'fecha');
  campoIngresoMes.classList.toggle('oculto', modo !== 'mes');
  cargarIngresos();
}

modoIngresoFecha.addEventListener('change', actualizarCamposIngresos);
modoIngresoMes.addEventListener('change', actualizarCamposIngresos);
fechaListaIngreso.addEventListener('change', cargarIngresos);
mesListaIngreso.addEventListener('change', cargarIngresos);

async function cargarIngresos() {
  if (!obtenerToken() || app.classList.contains('oculto')) return;

  const modo = modoIngresoSeleccionado();
  const valor = modo === 'mes' ? mesListaIngreso.value : fechaListaIngreso.value;

  if (!valor) {
    resultadoIngresos.innerHTML = '<p>Elige una fecha o un mes para ver los ingresos.</p>';
    return;
  }

  const consulta = modo === 'mes' ? `mes=${valor}` : `fecha=${valor}`;

  try {
    const data = await apiJSON(`/ingresos?${consulta}`);
    let html = '';

    if (modo === 'mes') {
      const total = data.reduce((suma, ingreso) => suma + ingreso.monto, 0);
      html += `<div class="resumen-mes">
        <strong>Total del mes: $${total.toFixed(2)}</strong>
        <br><small>${data.length} ingreso${data.length === 1 ? '' : 's'} registrado${data.length === 1 ? '' : 's'}</small>
      </div>`;
    }

    if (data.length === 0) {
      html += '<p>No hay ingresos registrados para el criterio seleccionado.</p>';
    } else {
      data.forEach(ingreso => {
        html += `<div class="item-ingreso">
          <div>
            <strong>${ingreso.descripcion}</strong>
            <br><small>$${ingreso.monto.toFixed(2)} - ${ingreso.fecha}</small>
          </div>
          <button type="button" class="btn-eliminar" onclick="eliminarIngreso(${ingreso.id})">🗑️ Eliminar</button>
        </div>`;
      });
    }

    resultadoIngresos.innerHTML = html;
  } catch (error) {
    resultadoIngresos.innerHTML = `<p>${error.message}</p>`;
  }
}

async function eliminarIngreso(id) {
  if (!confirm('¿Eliminar este ingreso?')) return;

  try {
    const data = await apiJSON(`/ingresos/${id}`, { method: 'DELETE' });
    alert(data.mensaje);
    cargarIngresos();
    calcularBalance();
    refrescarBalanceAnual();
  } catch (error) {
    alert(error.message);
  }
}

// En la APK (WebView de Capacitor) no funciona la descarga con <a download>:
// se usa el diálogo de impresión del sistema para guardar el PDF.
function esWebViewAndroid() {
  if (typeof window.Capacitor !== 'undefined') {
    if (typeof window.Capacitor.getPlatform === 'function') {
      return window.Capacitor.getPlatform() === 'android';
    }
    if (window.Capacitor.platform === 'android') return true;
  }
  // WebView de Android: "Version/4.0 Chrome" o "; wv" en el user agent
  return /Android/.test(navigator.userAgent) && /(Version\/4\.0 Chrome|; wv)/.test(navigator.userAgent);
}

// El plugin @capacitor/app permite cerrar la actividad desde la WebView.
async function salirDeLaApp() {
  const plugins = window.Capacitor && window.Capacitor.Plugins;
  const pluginApp = plugins && plugins.App;
  if (pluginApp && typeof pluginApp.exitApp === 'function') {
    try {
      await pluginApp.exitApp();
      return;
    } catch (error) {
      // Si el plugin falla, seguimos con el cierre web.
    }
  }
  if (typeof window.close === 'function') window.close();
}

// Atrás: vuelve a la vista anterior dentro de la app; en Inicio no minimiza.
async function configurarBotonAtras() {
  const plugins = window.Capacitor && window.Capacitor.Plugins;
  const pluginApp = plugins && plugins.App;
  if (!pluginApp || typeof pluginApp.addListener !== 'function') return;

  await pluginApp.addListener('backButton', () => {
    if (!tecladoMonto.classList.contains('oculto')) {
      cerrarTecladoMonto();
      return;
    }
    if (!modalConfirmarCierre.classList.contains('oculto')) {
      cerrarConfirmarCierre();
      return;
    }
    if (!modalBienvenida.classList.contains('oculto')) {
      modalBienvenida.classList.add('oculto');
      return;
    }
    if (!obtenerToken() || app.classList.contains('oculto')) {
      if (!olvide.classList.contains('oculto') || !restablecer.classList.contains('oculto')) {
        mostrarAuth();
        return;
      }
      salirDeLaApp();
      return;
    }
    volverVistaAnterior();
  });
}

// Si la APK se recompila con @capacitor/filesystem y @capacitor/share,
// los plugins aparecen acá y el botón guarda/comparte el PDF sin pasar por email.
function pluginsGuardadoDisponibles() {
  const plugins = window.Capacitor && window.Capacitor.Plugins;
  return !!(plugins && plugins.Filesystem && plugins.Share);
}

function blobABase64(blob) {
  return new Promise((resolve, reject) => {
    const lector = new FileReader();
    lector.onload = () => resolve(String(lector.result).split(',')[1] || '');
    lector.onerror = () => reject(new Error('No se pudo leer el PDF'));
    lector.readAsDataURL(blob);
  });
}

async function guardarConPluginNativo(blob, nombreArchivo) {
  const plugins = window.Capacitor.Plugins;
  const datos = await blobABase64(blob);
  const archivo = await plugins.Filesystem.writeFile({
    path: nombreArchivo,
    data: datos,
    directory: 'DOCUMENTS'
  });
  await plugins.Share.share({ files: [archivo.uri], title: nombreArchivo });
}

// Descargar el PDF con el mismo modo y período que esté activo en la lista
async function descargarReporte(tipo) {
  const esGasto = tipo === 'gastos';
  const modo = esGasto ? modoSeleccionado() : modoIngresoSeleccionado();
  const valor = esGasto
    ? (modo === 'mes' ? mesLista.value : fechaLista.value)
    : (modo === 'mes' ? mesListaIngreso.value : fechaListaIngreso.value);

  if (!valor) {
    alert(modo === 'mes' ? 'Elegí un mes para generar el PDF.' : 'Elegí una fecha para generar el PDF.');
    return;
  }

  const boton = esGasto ? btnPdfGastos : btnPdfIngresos;
  const textoOriginal = boton.textContent;
  boton.disabled = true;
  boton.textContent = '⏳ Generando...';

  try {
    const categoriaFiltro = esGasto && modo === 'mes' ? categoriaFiltroGastos : '';
    const sufijo = categoriaFiltro
      ? `-${categoriaFiltro.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')}`
      : '';
    const consulta = `tipo=${tipo}&modo=${modo}&valor=${encodeURIComponent(valor)}`
      + (categoriaFiltro ? `&categoria=${encodeURIComponent(categoriaFiltro)}` : '');
    const nombreArchivo = `reporte-${tipo}-${valor}${sufijo}.pdf`;

    if (esWebViewAndroid()) {

      if (pluginsGuardadoDisponibles()) {
        const blob = await apiBlob(`/reporte?${consulta}`);
        await guardarConPluginNativo(blob, nombreArchivo);
      } else {
        const data = await apiJSON(`/reporte/email?${consulta}`, { method: 'POST' });
        alert(`${data.mensaje}. Revisá tu correo: el PDF está adjunto y podés guardarlo en el celular.`);
      }
      return;
    }

    const blob = await apiBlob(`/reporte?${consulta}`);
    const url = URL.createObjectURL(blob);
    const enlace = document.createElement('a');
    enlace.href = url;
    enlace.download = nombreArchivo;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    alert(error.message);
  } finally {
    boton.disabled = false;
    boton.textContent = textoOriginal;
  }
}

btnPdfGastos.addEventListener('click', () => descargarReporte('gastos'));
btnPdfIngresos.addEventListener('click', () => descargarReporte('ingresos'));

async function descargarResumenBalance() {
  const mes = mesBalance.value;
  if (!mes) {
    mensajePdfBalance.textContent = 'Elegí un mes para generar el resumen financiero.';
    mensajePdfBalance.className = 'mensaje-pdf-balance error';
    return;
  }

  const textoOriginal = btnPdfBalance.textContent;
  btnPdfBalance.disabled = true;
  btnPdfBalance.textContent = '⏳ Generando resumen...';
  mensajePdfBalance.textContent = '';
  mensajePdfBalance.className = 'mensaje-pdf-balance';

  try {
    if (esWebViewAndroid()) {
      const nombreArchivo = `resumen-financiero-${mes}.pdf`;

      if (pluginsGuardadoDisponibles()) {
        const blob = await apiBlob(`/reporte/balance?mes=${encodeURIComponent(mes)}`);
        await guardarConPluginNativo(blob, nombreArchivo);
        mensajePdfBalance.textContent = 'Resumen guardado en el celular.';
        mensajePdfBalance.classList.add('ok');
      } else {
        const data = await apiJSON(`/reporte/balance/email?mes=${encodeURIComponent(mes)}`, { method: 'POST' });
        mensajePdfBalance.textContent = `${data.mensaje}. Revisá tu correo: el PDF está adjunto.`;
        mensajePdfBalance.classList.add('ok');
      }
      return;
    }

    const blob = await apiBlob(`/reporte/balance?mes=${encodeURIComponent(mes)}`);
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    mensajePdfBalance.textContent = 'Resumen listo. Se abrió en una nueva pestaña para verlo o descargarlo.';
    mensajePdfBalance.classList.add('ok');
  } catch (error) {
    mensajePdfBalance.textContent = error.message || 'No se pudo generar el resumen financiero.';
    mensajePdfBalance.classList.add('error');
  } finally {
    btnPdfBalance.disabled = false;
    btnPdfBalance.textContent = textoOriginal;
  }
}

btnPdfBalance.addEventListener('click', descargarResumenBalance);

// Manejar formulario de ingreso
formIngreso.addEventListener('submit', async (e) => {
  e.preventDefault();
  cerrarTecladoMonto();

  const fecha = document.getElementById('fecha-ingreso').value;
  const descripcion = descripcionIngreso.value;
  const monto = leerMontoValido(montoIngreso);

  if (!fecha || !descripcion || monto === null) {
    alert('Por favor complete todos los campos correctamente (el monto debe ser mayor a 0, hasta 2 decimales)');
    return;
  }

  try {
    const data = await apiJSON('/ingresos', {
      method: 'POST',
      body: JSON.stringify({ fecha, descripcion, monto })
    });
    alert(data.mensaje || 'Ingreso guardado correctamente');
    formIngreso.reset();
    document.getElementById('fecha-ingreso').value = fechaLocalISO();
    cargarIngresos();
    calcularBalance();
    refrescarBalanceAnual();
  } catch (error) {
    alert(error.message);
  }
});

// En la APK el WebView no siempre abre el teclado al tocar un input del modal:
// forzamos el foco del cuadro elegido sin mostrarlo apenas se abre Ajustes.
formContrasena.querySelectorAll('input').forEach((input) => {
  input.addEventListener('click', () => input.focus());
});

// Cambiar la contraseña de la cuenta actual
formContrasena.addEventListener('submit', async (e) => {
  e.preventDefault();
  mensajeContrasena.textContent = '';
  mensajeContrasena.classList.remove('ok');

  if (contraNueva.value !== contraConfirmar.value) {
    mensajeContrasena.textContent = 'Las contraseñas nuevas no coinciden';
    return;
  }
  if (contraNueva.value.length < 6) {
    mensajeContrasena.textContent = 'La nueva contraseña debe tener al menos 6 caracteres';
    return;
  }

  btnCambiarContrasena.disabled = true;
  try {
    const data = await apiJSON('/cambiar-contrasena', {
      method: 'POST',
      body: JSON.stringify({
        contrasenaActual: contraActual.value,
        contrasenaNueva: contraNueva.value
      })
    });
    // La contraseña guardada en el dispositivo debe dejar de ser la vieja.
    if (recordarPassword.checked) {
      localStorage.setItem(CLAVE_RECORDAR, '1');
      localStorage.setItem(CLAVE_PASSWORD, contraNueva.value);
    } else {
      localStorage.removeItem(CLAVE_PASSWORD);
    }
    formContrasena.reset();
    ocultarContrasenas();
    mensajeContrasena.textContent = `${data.mensaje} Ya podés usarla para entrar.`;
    mensajeContrasena.classList.add('ok');
  } catch (error) {
    mensajeContrasena.textContent = error.message;
  } finally {
    btnCambiarContrasena.disabled = false;
  }
});

// Una sola consulta de balance por mes cuando coinciden dashboard y Balance
let balanceEnCurso = null;

async function obtenerBalance(mes) {
  if (balanceEnCurso && balanceEnCurso.mes === mes) return balanceEnCurso.promesa;
  const promesa = apiJSON(`/balance?mes=${mes}`);
  balanceEnCurso = { mes, promesa };
  try {
    return await promesa;
  } finally {
    if (balanceEnCurso && balanceEnCurso.promesa === promesa) balanceEnCurso = null;
  }
}

function formatearMes(mes) {
  const [anio, numero] = String(mes || '').split('-').map(Number);
  if (!anio || !numero) return String(mes || '');
  const texto = new Date(anio, numero - 1, 1).toLocaleDateString('es-AR', { month: 'long', year: 'numeric' });
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

const MESES_CORTOS = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

function formatearImporte(valor) {
  const numero = Number(valor) || 0;
  return `${numero < 0 ? '-' : ''}$${Math.abs(numero).toFixed(2)}`;
}

// Igual que formatearImporte, pero sin signo menos: el color rojo ya indica
// que la utilidad neta es negativa (pedido del usuario en Balance Anual).
function formatearImporteSinSigno(valor) {
  return `$${Math.abs(Number(valor) || 0).toFixed(2)}`;
}

function formatearImporteCorto(valor) {
  const numero = Number(valor) || 0;
  const signo = numero < 0 ? '-' : '';
  const absoluto = Math.abs(numero);
  if (absoluto === 0) return '$0';
  if (absoluto >= 1000000) {
    return `${signo}$${(absoluto / 1000000).toFixed(absoluto >= 10000000 ? 0 : 1)}M`;
  }
  if (absoluto >= 1000) {
    return `${signo}$${(absoluto / 1000).toFixed(absoluto >= 10000 ? 0 : 1)}k`;
  }
  if (absoluto >= 100) return `${signo}$${absoluto.toFixed(0)}`;
  return `${signo}$${absoluto.toFixed(2)}`;
}

function escalaBonita(maximo) {
  if (!Number.isFinite(maximo) || maximo <= 0) return 1;
  const exponente = Math.floor(Math.log10(maximo));
  const base = 10 ** exponente;
  const fraccion = maximo / base;
  const paso = fraccion <= 1 ? 1 : fraccion <= 2 ? 2 : fraccion <= 5 ? 5 : 10;
  return paso * base;
}

function normalizarMeses(meses, anio) {
  const porMes = new Map((Array.isArray(meses) ? meses : []).map(mes => [mes.mes, mes]));
  return Array.from({ length: 12 }, (_, indice) => {
    const clave = `${anio}-${String(indice + 1).padStart(2, '0')}`;
    return porMes.get(clave) || {
      mes: clave,
      totalIngresos: 0,
      totalGastos: 0,
      balance: 0,
      ahorro: 0,
      fondoEmergencia: 0
    };
  });
}

function mostrarDetalleMes(detalle, mes, series) {
  detalle.replaceChildren();

  const titulo = document.createElement('strong');
  titulo.className = 'detalle-mes-titulo';
  titulo.textContent = formatearMes(mes.mes);

  const items = document.createElement('span');
  items.className = 'detalle-mes-items';

  series.forEach(serie => {
    const valor = Number(mes[serie.clave]) || 0;
    const item = document.createElement('span');
    item.className = 'detalle-mes-item';

    const punto = document.createElement('span');
    punto.className = `leyenda-punto ${serie.clase}`;
    punto.setAttribute('aria-hidden', 'true');

    const texto = document.createElement('span');
    texto.textContent = `${serie.etiqueta} ${formatearImporte(valor)}`;

    item.append(punto, texto);
    items.appendChild(item);
  });

  detalle.append(titulo, items);
}

function renderizarGraficoAnual(contenedor, detalle, meses, series, anio, indiceInicial) {
  contenedor.replaceChildren();

  const valores = [];
  meses.forEach(mes => {
    series.forEach(serie => {
      valores.push(Math.abs(Number(mes[serie.clave]) || 0));
    });
  });
  const maximo = Math.max(...valores, 0);
  const escala = escalaBonita(maximo);

  const eje = document.createElement('div');
  eje.className = 'grafico-eje';
  eje.setAttribute('aria-hidden', 'true');
  const ejeArea = document.createElement('div');
  ejeArea.className = 'grafico-eje-area';
  [0, 25, 50, 75, 100].forEach(porcentaje => {
    const etiqueta = document.createElement('span');
    etiqueta.style.bottom = `${porcentaje}%`;
    etiqueta.textContent = formatearImporteCorto((escala * porcentaje) / 100);
    ejeArea.appendChild(etiqueta);
  });
  eje.appendChild(ejeArea);

  const cuerpo = document.createElement('div');
  cuerpo.className = 'grafico-cuerpo';

  const grilla = document.createElement('div');
  grilla.className = 'grafico-grilla';
  grilla.setAttribute('aria-hidden', 'true');
  [0, 25, 50, 75, 100].forEach(porcentaje => {
    const linea = document.createElement('span');
    linea.style.bottom = `${porcentaje}%`;
    grilla.appendChild(linea);
  });
  cuerpo.appendChild(grilla);

  const mesesEl = document.createElement('div');
  mesesEl.className = 'grafico-meses';

  const mesActual = new Date().getMonth();
  meses.forEach((mes, indice) => {
    const grupo = document.createElement('button');
    grupo.type = 'button';
    grupo.className = 'grupo-mes';
    grupo.dataset.indice = String(indice);
    grupo.setAttribute('aria-pressed', 'false');
    if (indice === mesActual) grupo.classList.add('mes-actual');

    const barras = document.createElement('span');
    barras.className = 'barras-mes';

    series.forEach((serie, indiceSerie) => {
      const valor = Number(mes[serie.clave]) || 0;
      const magnitud = Math.abs(valor);

      const barra = document.createElement('span');
      barra.className = `barra-vertical ${serie.clase}${magnitud === 0 ? ' cero' : ''}`;
      barra.setAttribute('aria-hidden', 'true');
      const altura = escala > 0 ? Number(Math.min(100, (magnitud / escala) * 100).toFixed(2)) : 0;
      barra.style.setProperty('--altura', `${altura}%`);
      barra.style.setProperty('--retraso', `${indice * 26 + indiceSerie * 34}ms`);
      barras.appendChild(barra);
    });

    const etiqueta = document.createElement('span');
    etiqueta.className = 'mes-etiqueta';
    etiqueta.textContent = MESES_CORTOS[indice];

    grupo.append(barras, etiqueta);
    grupo.setAttribute('aria-label', `${formatearMes(mes.mes)}. ${series
      .map(serie => `${serie.etiqueta}: ${formatearImporte(mes[serie.clave])}`)
      .join('. ')}.`);

    mesesEl.appendChild(grupo);
  });

  cuerpo.appendChild(mesesEl);
  contenedor.append(eje, cuerpo);

  if (maximo === 0) {
    const vacio = document.createElement('p');
    vacio.className = 'grafico-vacio';
    vacio.textContent = `Sin movimientos registrados en ${anio}.`;
    cuerpo.appendChild(vacio);
  }

  let indiceActivo = -1;
  const activar = indice => {
    if (!meses[indice] || indice === indiceActivo) return;
    indiceActivo = indice;
    mesesEl.querySelectorAll('.grupo-mes').forEach(grupo => {
      const esActivo = Number(grupo.dataset.indice) === indice;
      grupo.classList.toggle('activo', esActivo);
      grupo.setAttribute('aria-pressed', esActivo ? 'true' : 'false');
    });
    mostrarDetalleMes(detalle, meses[indice], series);
  };

  const indiceSeguro = Math.max(0, Math.min(11, Number(indiceInicial) || 0));
  activar(indiceSeguro);

  contenedor.onclick = evento => {
    const grupo = evento.target.closest('.grupo-mes');
    if (grupo) activar(Number(grupo.dataset.indice));
  };
  contenedor.onfocusin = evento => {
    const grupo = evento.target.closest('.grupo-mes');
    if (grupo) activar(Number(grupo.dataset.indice));
  };
  contenedor.onmouseover = evento => {
    const grupo = evento.target.closest('.grupo-mes');
    if (grupo) activar(Number(grupo.dataset.indice));
  };
  contenedor.onkeydown = evento => {
    if (evento.key !== 'ArrowLeft' && evento.key !== 'ArrowRight') return;
    const grupos = Array.from(mesesEl.querySelectorAll('.grupo-mes'));
    const actual = grupos.findIndex(grupo => grupo.classList.contains('activo'));
    const siguiente = Math.max(0, Math.min(grupos.length - 1, actual + (evento.key === 'ArrowRight' ? 1 : -1)));
    evento.preventDefault();
    grupos[siguiente].focus();
  };
}

let balanceAnualEnCurso = null;

async function obtenerBalanceAnual(anio) {
  if (balanceAnualEnCurso && balanceAnualEnCurso.anio === anio) return balanceAnualEnCurso.promesa;
  const promesa = apiJSON(`/balance/anual?anio=${anio}`);
  balanceAnualEnCurso = { anio, promesa };
  try {
    return await promesa;
  } finally {
    if (balanceAnualEnCurso && balanceAnualEnCurso.promesa === promesa) balanceAnualEnCurso = null;
  }
}

async function cargarDashboard() {
  if (!obtenerToken() || app.classList.contains('oculto')) return;
  const anio = new Date().getFullYear();
  dashboardAnio.textContent = String(anio);

  try {
    const data = await obtenerBalanceAnual(anio);
    const meses = normalizarMeses(data.meses, anio);

    renderizarGraficoAnual(dashboardResumen, detalleResumen, meses, [
      { clave: 'totalIngresos', etiqueta: 'Ingresos', clase: 'ingreso' },
      { clave: 'totalGastos', etiqueta: 'Gastos', clase: 'gasto' },
      { clave: 'balance', etiqueta: 'Balance', clase: 'balance-positivo' }
    ], anio, new Date().getMonth());

    renderizarGraficoAnual(dashboardAhorro, detalleAhorro, meses, [
      { clave: 'ahorro', etiqueta: 'Ahorro', clase: 'ahorro' },
      { clave: 'fondoEmergencia', etiqueta: 'Fondo Emergencia', clase: 'fondo' }
    ], anio, new Date().getMonth());

    dashboardMensaje.textContent = '';
  } catch (error) {
    dashboardResumen.replaceChildren();
    dashboardAhorro.replaceChildren();
    detalleResumen.textContent = '';
    detalleAhorro.textContent = '';
    dashboardMensaje.textContent = error.message || 'No se pudo cargar el dashboard.';
  }
}

// Calcular balance
async function calcularBalance() {
  if (!obtenerToken() || app.classList.contains('oculto')) return;

  const mes = mesBalance.value;

  if (mensajePdfBalance) {
    mensajePdfBalance.textContent = '';
    mensajePdfBalance.className = 'mensaje-pdf-balance';
  }

  if (!mes) {
    resultadoBalance.innerHTML = '<p>Elige un mes para calcular el balance.</p>';
    if (btnPdfBalance) btnPdfBalance.disabled = true;
    return;
  }
  if (btnPdfBalance) btnPdfBalance.disabled = false;

  try {
    const data = await obtenerBalance(mes);
    const esPositivo = data.balance >= 0;
    resultadoBalance.innerHTML = `
      <div class="balance-tarjetas">
        <div class="balance-tarjeta ingreso">
          <span class="etiqueta">Ingresos</span>
          <strong>$${data.totalIngresos.toFixed(2)}</strong>
        </div>
        <div class="balance-tarjeta gasto">
          <span class="etiqueta">Gastos</span>
          <strong>$${data.totalGastos.toFixed(2)}</strong>
        </div>
        <div class="balance-tarjeta total ${esPositivo ? 'positivo' : 'negativo'}">
          <span class="etiqueta">Balance</span>
          <strong>$${Math.abs(data.balance).toFixed(2)}</strong>
          <small>${esPositivo ? '✅ Positivo' : '⚠️ Negativo'}</small>
        </div>
      </div>
      <div class="balance-tarjetas balance-ahorros">
        <div class="balance-tarjeta ahorro">
          <span class="etiqueta">Ahorro</span>
          <strong>$${Number(data.ahorro || 0).toFixed(2)}</strong>
        </div>
        <div class="balance-tarjeta fondo">
          <span class="etiqueta">Fondo Emergencia</span>
          <strong>$${Number(data.fondoEmergencia || 0).toFixed(2)}</strong>
        </div>
      </div>
    `;
  } catch (error) {
    resultadoBalance.innerHTML = `<p>${error.message}</p>`;
  }
}

// Balance Anual: utilidades netas, ahorros y fondo de emergencia mes a mes,
// con acumulados desde enero hasta el mes actual del año en curso.
async function cargarBalanceAnual() {
  if (!obtenerToken() || app.classList.contains('oculto') || !resultadoBalanceAnual) return;

  const anio = new Date().getFullYear();
  const mesActual = new Date().getMonth();

  try {
    const data = await obtenerBalanceAnual(anio);
    if (vistaActual !== 'balance-anual') return;
    const meses = normalizarMeses(data.meses, anio);
    const hastaHoy = meses.slice(0, mesActual + 1);
    const acumuladoUtilidad = hastaHoy.reduce((suma, mes) => suma + mes.balance, 0);
    const acumuladoAhorro = hastaHoy.reduce((suma, mes) => suma + Number(mes.ahorro || 0), 0);
    const acumuladoFondo = hastaHoy.reduce((suma, mes) => suma + Number(mes.fondoEmergencia || 0), 0);

    balanceAnualSubtitulo.textContent =
      `Año ${anio} · acumulado hasta ${formatearMes(`${anio}-${String(mesActual + 1).padStart(2, '0')}`)}`;

    resultadoBalanceAnual.innerHTML = `
      <div class="balance-tarjetas balance-anual-acumulados">
        <div class="balance-tarjeta utilidad${acumuladoUtilidad < 0 ? ' negativo' : ''}">
          <span class="etiqueta">Utilidad neta acumulada</span>
          <strong>${formatearImporteSinSigno(acumuladoUtilidad)}</strong>
        </div>
        <div class="balance-tarjeta ahorro">
          <span class="etiqueta">Ahorro acumulado</span>
          <strong>${formatearImporte(acumuladoAhorro)}</strong>
        </div>
        <div class="balance-tarjeta fondo">
          <span class="etiqueta">Fondo de Emergencia acumulado</span>
          <strong>${formatearImporte(acumuladoFondo)}</strong>
        </div>
      </div>
      <div class="balance-anual-tabla" role="table" aria-label="Detalle mensual del balance anual">
        <div class="balance-anual-fila balance-anual-encabezado" role="row">
          <span role="columnheader">Mes</span>
          <span role="columnheader">Utilidad neta</span>
          <span role="columnheader">Ahorro</span>
          <span role="columnheader">Fondo</span>
          <span role="columnheader">Acumulado</span>
        </div>
      </div>
    `;

    const tabla = resultadoBalanceAnual.querySelector('.balance-anual-tabla');
    let acumuladoCorrido = 0;

    meses.forEach((mes, indice) => {
      const futuro = indice > mesActual;
      if (!futuro) acumuladoCorrido += mes.balance;
      const fila = document.createElement('div');
      fila.className = `balance-anual-fila${futuro ? ' futuro' : ''}`;
      fila.setAttribute('role', 'row');
      const celdas = [
        MESES_CORTOS[indice],
        ...(futuro
          ? ['—', '—', '—', '—']
          : [
              formatearImporteSinSigno(mes.balance),
              formatearImporte(mes.ahorro || 0),
              formatearImporte(mes.fondoEmergencia || 0),
              formatearImporteSinSigno(acumuladoCorrido)
            ])
      ];
      celdas.forEach((texto, columna) => {
        const celda = document.createElement('span');
        celda.setAttribute('role', columna === 0 ? 'rowheader' : 'cell');
        if (columna === 1) celda.className = 'valor-utilidad' + (mes.balance < 0 ? ' negativo' : '');        if (columna === 4) celda.className = 'valor-acumulado' + (acumuladoCorrido < 0 ? ' negativo' : '');
        celda.textContent = texto;
        fila.appendChild(celda);
      });
      tabla.appendChild(fila);
    });
  } catch (error) {
    resultadoBalanceAnual.innerHTML = `<p>${error.message}</p>`;
  }
}

mesBalance.addEventListener('change', calcularBalance);

// Registrar el service worker (solo funciona en HTTPS o localhost)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(err =>
      console.log('Service worker no disponible:', err)
    );
  });
}

// Al iniciar: fechas por defecto y verificación de sesión guardada
document.addEventListener('DOMContentLoaded', () => {
  const hoy = fechaLocalISO();
  const mesActual = mesLocalISO();

  document.getElementById('fecha-gasto').value = hoy;
  document.getElementById('fecha-ingreso').value = hoy;
  fechaLista.value = hoy;
  mesLista.value = mesActual;
  fechaListaIngreso.value = hoy;
  mesListaIngreso.value = mesActual;
  mesBalance.value = mesActual;

  if (esWebViewAndroid()) {
    const texto = pluginsGuardadoDisponibles() ? '💾 Guardar PDF' : '📧 Enviar PDF';
    btnPdfGastos.textContent = texto;
    btnPdfIngresos.textContent = texto;
  }

  seccionHuella.classList.remove('oculto');
  actualizarBotonHuella();
  mostrarEstadoHuella();

  configurarBotonAtras();
  restaurarCredenciales();
  verificarSesion();
  // Si algo falla antes de mostrar una vista, no dejamos la pantalla de carga trabada.
  setTimeout(ocultarCargando, 8000);
});
