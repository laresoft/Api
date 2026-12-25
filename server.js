const express = require('express');
const pg = require('pg');
const { Pool } = pg;
const cors = require('cors');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} = require('@simplewebauthn/server');
const { promisify } = require('util');

require('dotenv').config();

const app = express();
// En la nube (Render) el puerto lo asigna la plataforma; en local usamos 3000
const port = process.env.PORT || 3000;

const CATEGORIAS_FIJAS = ['Vivienda', 'Seguros', 'Electricidad', 'Agua', 'Internet', 'Celular'];
const CATEGORIAS_SEMIFIJAS = ['Alimentación', 'Auto', 'Transporte', 'Salud', 'Higiene'];
const CATEGORIAS_OCASIONALES = ['Salidas', 'Entretenimiento', 'Ahorro', 'Fondo Emergencia', 'Ropa', 'Zapatos', 'Otros'];
const CATEGORIAS_GASTOS = [...CATEGORIAS_FIJAS, ...CATEGORIAS_SEMIFIJAS, ...CATEGORIAS_OCASIONALES];

// middlewares
app.use(cors());
app.use(express.json());

// Nunca servir archivos sensibles ni el código del servidor
app.use((req, res, next) => {
  const ruta = req.path.toLowerCase();
  const sensible =
    ruta.startsWith('/.env') ||
    ruta.startsWith('/.git') ||
    ruta.startsWith('/android/') ||
    ruta.endsWith('.apk') ||
    ruta === '/qr-cuentas.png' ||
    ['/server.js', '/package.json', '/package-lock.json', '/readme.md', '/render.yaml'].includes(ruta);

  if (sensible) return res.status(404).end();
  next();
});

// La pantalla de restablecer usa el mismo index.html; el frontend decide qué mostrar
app.get('/restablecer', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Asociación web ↔ APK para que WebView pueda usar passkeys del dominio.
// Google y Android descargan este archivo desde el RP ID (dominio de Render).
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.json([{
    relation: [
      'delegate_permission/common.handle_all_urls',
      'delegate_permission/common.get_login_creds'
    ],
    target: {
      namespace: 'android_app',
      package_name: PAQUETE_ANDROID,
      sha256_cert_fingerprints: HUELLAS_APK.map(bytes =>
        bytes.toString('hex').toUpperCase().match(/.{2}/g).join(':')
      )
    }
  }]);
});

// Servir el frontend (index.html, style.css, script.js) desde este mismo servidor
app.use(express.static(__dirname));

// Base de datos PostgreSQL (Supabase). La URL se lee del archivo .env / variable de entorno.
if (!process.env.DATABASE_URL) {
  console.error('ERROR: falta DATABASE_URL. Poné la cadena de Supabase en el archivo .env');
  process.exit(1);
}

// Clave para firmar los tokens de sesión (nunca se sube a GitHub)
const CLAVE_SESION = process.env.JWT_SECRET;
if (!CLAVE_SESION) {
  console.error('ERROR: falta JWT_SECRET. Generá una clave con: openssl rand -hex 32');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Postgres devuelve las columnas NUMERIC como string. Las convertimos a número
// para que el frontend pueda sumar y formatear montos con decimales normalmente.
pg.types.setTypeParser(1700, Number);

// Envío de correos para recuperar la contraseña.
// Render Free bloquea los puertos SMTP (25/465/587), así que en producción se usa
// la API HTTPS de Brevo. Gmail SMTP queda como alternativa para uso local.
const URL_APP = process.env.APP_URL || 'https://cuentas-k956.onrender.com';
// WebAuthn exige coincidir exactamente el origen y el dominio (RP ID) de la app.
const ORIGEN_APP = new URL(URL_APP).origin;
const RP_ID = new URL(URL_APP).hostname;
const DURACION_CHALLENGE = 5 * 60 * 1000;

// Certificado con el que se firma la APK (huella pública; no es un secreto).
// Generada con keytool el 2026-11-27; se publica en /.well-known/assetlinks.json.
const HUELLA_APK = process.env.APK_SHA256 ||
  '8F:DA:6F:A3:55:09:2A:59:4F:AD:D0:22:49:FA:B5:68:27:2B:15:5B:92:05:FC:FE:DE:7B:37:B7:D6:92:91:31';
const PAQUETE_ANDROID = 'com.cuentas.app';

function bytesHuellaAPK(valor) {
  const texto = String(valor || '').trim();
  if (/^[0-9a-f:]+$/i.test(texto)) {
    const hex = texto.replace(/:/g, '');
    return /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
  }
  if (/^[A-Za-z0-9_-]{43}$/.test(texto)) return Buffer.from(texto, 'base64url');
  return null;
}

const HUELLAS_APK = [HUELLA_APK].map(bytesHuellaAPK).filter(Boolean);
// En WebView, Android no envía el origen HTTPS sino android:apk-key-hash:<sha256 base64url>.
const ORIGENES_APP = [
  ORIGEN_APP,
  ...HUELLAS_APK.map(bytes => `android:apk-key-hash:${bytes.toString('base64url')}`)
];
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const EMAIL_REMITENTE = process.env.EMAIL_USER || 'laresoftuy@gmail.com';

const transportista = (process.env.EMAIL_USER && process.env.EMAIL_APP_PASSWORD)
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_APP_PASSWORD
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 10000
    })
  : null;

async function enviarCorreoRecuperacion({ para, nombre, enlace }) {
  const asunto = 'Restablecé tu contraseña de Cuentas';
  const texto = `Hola ${nombre}:\n\nRecibimos un pedido para cambiar tu contraseña.\n\nAbrí este enlace (válido 30 minutos):\n${enlace}\n\nSi no lo pediste, ignorá este correo.\n`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto">
    <h2>Restablecé tu contraseña</h2>
    <p>Hola ${nombre}, recibimos un pedido para cambiar tu contraseña en Cuentas.</p>
    <p style="margin:24px 0">
      <a href="${enlace}" style="background:#27ae60;color:#fff;padding:12px 18px;border-radius:6px;text-decoration:none;display:inline-block">Nueva contraseña</a>
    </p>
    <p>El enlace vence en 30 minutos y solo se puede usar una vez.</p>
    <p>Si no lo pediste, podés ignorar este correo.</p>
  </div>`;

  if (BREVO_API_KEY) {
    const respuesta = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': BREVO_API_KEY
      },
      body: JSON.stringify({
        sender: { name: 'Cuentas', email: EMAIL_REMITENTE },
        to: [{ email: para, name: nombre }],
        subject: asunto,
        textContent: texto,
        htmlContent: html
      })
    });

    if (!respuesta.ok) {
      const detalle = (await respuesta.text()).slice(0, 200);
      throw new Error(`Brevo HTTP ${respuesta.status}: ${detalle}`);
    }
    return;
  }

  if (!transportista) {
    throw new Error('No hay proveedor de email configurado');
  }

  await transportista.sendMail({
    from: `"Cuentas" <${EMAIL_REMITENTE}>`,
    to: para,
    subject: asunto,
    text: texto,
    html: html
  });
}

const scrypt = promisify(crypto.scrypt);
const DURACION_SESION = 60 * 60 * 24 * 30; // 30 días, en segundos
const DURACION_RECUPERACION = 30 * 60 * 1000; // 30 minutos, en milisegundos

// Límite simple: máximo 3 pedidos por email cada 10 minutos
const intentosRecuperacion = new Map();

function permiteRecuperar(email) {
  const ahora = Date.now();
  const recientes = (intentosRecuperacion.get(email) || [])
    .filter(instante => ahora - instante < 10 * 60 * 1000);

  if (recientes.length >= 3) {
    intentosRecuperacion.set(email, recientes);
    return false;
  }

  recientes.push(ahora);
  intentosRecuperacion.set(email, recientes);
  return true;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// --- Contraseñas y tokens (usamos solo crypto, sin dependencias extra) ---

async function hashearContrasena(contrasena) {
  const sal = crypto.randomBytes(16).toString('hex');
  const derivada = await scrypt(contrasena, sal, 64);
  return `${sal}:${derivada.toString('hex')}`;
}

async function verificarContrasena(contrasena, guardada) {
  const [sal, hex] = String(guardada).split(':');
  if (!sal || !hex) return false;
  const derivada = await scrypt(contrasena, sal, 64);
  const esperada = Buffer.from(hex, 'hex');
  return derivada.length === esperada.length && crypto.timingSafeEqual(derivada, esperada);
}

function crearToken(usuario) {
  const ahora = Math.floor(Date.now() / 1000);
  const cuerpo = Buffer.from(JSON.stringify({
    sub: usuario.id,
    email: usuario.email,
    iat: ahora,
    exp: ahora + DURACION_SESION
  })).toString('base64url');

  const firma = crypto.createHmac('sha256', CLAVE_SESION).update(cuerpo).digest('base64url');
  return `${cuerpo}.${firma}`;
}

function leerToken(token) {
  if (typeof token !== 'string') return null;
  const partes = token.split('.');
  if (partes.length !== 2) return null;

  const [cuerpo, firma] = partes;
  const esperada = crypto.createHmac('sha256', CLAVE_SESION).update(cuerpo).digest('base64url');
  const recibida = Buffer.from(firma);
  const correcta = Buffer.from(esperada);

  if (recibida.length !== correcta.length || !crypto.timingSafeEqual(recibida, correcta)) return null;

  try {
    const datos = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf8'));
    if (!datos.sub || !datos.exp || datos.exp < Math.floor(Date.now() / 1000)) return null;
    return datos;
  } catch (error) {
    return null;
  }
}

// Middleware: exige un token válido en todas las rutas de datos
function requerirAuth(req, res, next) {
  const cabecera = req.headers.authorization || '';
  const token = cabecera.startsWith('Bearer ') ? cabecera.slice(7) : null;
  const datos = leerToken(token);

  if (!datos) {
    return res.status(401).json({ error: 'Sesión expirada o no válida. Iniciá sesión nuevamente.' });
  }

  req.usuario = { id: datos.sub, email: datos.email };
  next();
}

// Inicializar la base de datos (crea las tablas si no existen)
async function inicializarDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      nombre TEXT,
      password_hash TEXT NOT NULL,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Las tablas ya existían sin usuario: agregamos la columna sin borrar los registros.
  // Los registros sin usuario se asignan a la primera cuenta que se cree (ver /registro).
  await pool.query(`
    ALTER TABLE gastos
    ADD COLUMN IF NOT EXISTS usuario_id INTEGER REFERENCES usuarios(id) ON DELETE CASCADE
  `);
  await pool.query(`
    ALTER TABLE ingresos
    ADD COLUMN IF NOT EXISTS usuario_id INTEGER REFERENCES usuarios(id) ON DELETE CASCADE
  `);

  await pool.query('CREATE INDEX IF NOT EXISTS idx_gastos_usuario ON gastos(usuario_id)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_ingresos_usuario ON ingresos(usuario_id)');

  // Reversión de la separación temporal: si quedó la tabla ahorros, devolver sus filas
  // a gastos para que se comporten como cualquier otro gasto (lista, PDF y borrado).
  const tablaAhorros = await pool.query(`SELECT to_regclass('public.ahorros') AS nombre`);
  if (tablaAhorros.rows[0].nombre) {
    const conId = await pool.query(`
      INSERT INTO gastos (id, fecha, categoria, descripcion, monto, tipo, usuario_id)
      SELECT a.origen_id, a.fecha, a.categoria, a.descripcion, a.monto, 'ocasional', a.usuario_id
      FROM ahorros a
      WHERE a.origen_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM gastos g WHERE g.id = a.origen_id)
    `);
    const conColision = await pool.query(`
      INSERT INTO gastos (fecha, categoria, descripcion, monto, tipo, usuario_id)
      SELECT a.fecha, a.categoria, a.descripcion, a.monto, 'ocasional', a.usuario_id
      FROM ahorros a
      WHERE a.origen_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM gastos g WHERE g.id = a.origen_id)
        AND NOT EXISTS (
          SELECT 1 FROM gastos g
          WHERE g.categoria = a.categoria AND g.fecha = a.fecha
            AND g.descripcion = a.descripcion AND g.monto = a.monto
            AND g.usuario_id IS NOT DISTINCT FROM a.usuario_id
        )
    `);
    const sinId = await pool.query(`
      INSERT INTO gastos (fecha, categoria, descripcion, monto, tipo, usuario_id)
      SELECT a.fecha, a.categoria, a.descripcion, a.monto, 'ocasional', a.usuario_id
      FROM ahorros a
      WHERE a.origen_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM gastos g
          WHERE g.categoria = a.categoria AND g.fecha = a.fecha
            AND g.descripcion = a.descripcion AND g.monto = a.monto
            AND g.usuario_id IS NOT DISTINCT FROM a.usuario_id
        )
    `);
    await pool.query(`
      SELECT setval(pg_get_serial_sequence('gastos', 'id'), COALESCE((SELECT MAX(id) FROM gastos), 1))
    `);
    await pool.query('DROP TABLE ahorros');
    const total = conId.rowCount + conColision.rowCount + sinId.rowCount;
    if (total) {
      console.log(`  Devueltos ${total} registros de Ahorro/Fondo Emergencia a gastos`);
    }
  }

  // Los montos permiten decimales: si alguna columna quedó como entero, la convertimos.
  // Se ejecuta en cada arranque; si ya es NUMERIC no hace nada.
  for (const tabla of ['gastos', 'ingresos']) {
    const columna = await pool.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'monto'`,
      [tabla]
    );
    if (columna.rowCount && ['integer', 'bigint', 'smallint'].includes(columna.rows[0].data_type)) {
      await pool.query(`ALTER TABLE ${tabla} ALTER COLUMN monto TYPE NUMERIC(12,2) USING monto::numeric`);
      console.log(`  Migrado ${tabla}.monto a NUMERIC(12,2)`);
    }
  }

  // Tokens de un solo uso para recuperar la contraseña
  await pool.query(`
    CREATE TABLE IF NOT EXISTS recuperaciones (
      id SERIAL PRIMARY KEY,
      usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL,
      expira_en TIMESTAMPTZ NOT NULL,
      usado BOOLEAN NOT NULL DEFAULT FALSE,
      creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_recuperaciones_token ON recuperaciones(token_hash)');

  // Una sola fila de actividad: permite mantener despierto el proyecto Free de
  // Supabase sin inventar gastos ni ingresos. La actualiza GET /api/heartbeat.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_actividad (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ultima_actividad TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query('INSERT INTO app_actividad (id) VALUES (1) ON CONFLICT (id) DO NOTHING');

  // Passkeys: solo se guarda la clave pública. La huella nunca sale del dispositivo.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS passkey_credenciales (
      id SERIAL PRIMARY KEY,
      usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key BYTEA NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      dispositivo TEXT NOT NULL DEFAULT 'Este dispositivo',
      transports TEXT[] NOT NULL DEFAULT '{}',
      creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ultimo_uso TIMESTAMPTZ
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_passkey_credenciales_usuario
    ON passkey_credenciales(usuario_id)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS passkey_challenges (
      challenge TEXT PRIMARY KEY,
      tipo TEXT NOT NULL CHECK (tipo IN ('registro', 'autenticacion')),
      usuario_id INTEGER REFERENCES usuarios(id) ON DELETE CASCADE,
      expira_en TIMESTAMPTZ NOT NULL
    )
  `);
}

// Validación de fecha compartida (local, nunca UTC; sin fechas futuras, pero se
// permiten fechas pasadas para poder completar el dashboard anual)
function validarFecha(fecha, res) {
  const coincidencia = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(fecha));
  if (!coincidencia) {
    res.status(400).json({ error: 'Formato de fecha no válido' });
    return false;
  }

  const anio = Number(coincidencia[1]);
  const mes = Number(coincidencia[2]);
  const dia = Number(coincidencia[3]);
  const fechaObj = new Date(anio, mes - 1, dia);

  // new Date corrige fechas imposibles (ej. 31/02), así que verificamos que coincida
  if (fechaObj.getFullYear() !== anio || fechaObj.getMonth() !== mes - 1 || fechaObj.getDate() !== dia) {
    res.status(400).json({ error: 'La fecha no es válida' });
    return false;
  }

  const hoy = new Date();
  const fechaHoy = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());

  if (fechaObj > fechaHoy) {
    res.status(400).json({ error: 'No se puede ingresar una fecha posterior a la actual' });
    return false;
  }

  return true;
}

// --- Cuentas de usuario ---

// Registrar una cuenta nueva
app.post('/registro', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const contrasena = String(req.body.password || '');
  const nombre = String(req.body.nombre || '').trim();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Ingresá un email válido' });
  }
  if (contrasena.length < 6) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres' });
  }

  try {
    const hash = await hashearContrasena(contrasena);
    const resultado = await pool.query(
      `INSERT INTO usuarios (email, nombre, password_hash)
       VALUES ($1, $2, $3) RETURNING id, email, nombre`,
      [email, nombre || null, hash]
    );
    const usuario = resultado.rows[0];

    // Si es la primera cuenta, heredan los registros de prueba que ya estaban en la BD
    const total = await pool.query('SELECT COUNT(*)::int AS n FROM usuarios');
    if (total.rows[0].n === 1) {
      await pool.query('UPDATE gastos SET usuario_id = $1 WHERE usuario_id IS NULL', [usuario.id]);
      await pool.query('UPDATE ingresos SET usuario_id = $1 WHERE usuario_id IS NULL', [usuario.id]);
    }

    res.status(201).json({
      token: crearToken(usuario),
      usuario,
      mensaje: 'Cuenta creada correctamente'
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Ya existe una cuenta con ese email' });
    }
    console.error('Error al registrar usuario:', error.message);
    res.status(500).json({ error: 'No se pudo crear la cuenta' });
  }
});

// Iniciar sesión
app.post('/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const contrasena = String(req.body.password || '');

  try {
    const resultado = await pool.query(
      'SELECT id, email, nombre, password_hash FROM usuarios WHERE email = $1',
      [email]
    );

    if (resultado.rowCount === 0 || !await verificarContrasena(contrasena, resultado.rows[0].password_hash)) {
      return res.status(401).json({ error: 'Email o contraseña incorrectos' });
    }

    const usuario = resultado.rows[0];
    res.json({
      token: crearToken(usuario),
      usuario: { id: usuario.id, email: usuario.email, nombre: usuario.nombre },
      mensaje: 'Sesión iniciada'
    });
  } catch (error) {
    console.error('Error al iniciar sesión:', error.message);
    res.status(500).json({ error: 'No se pudo iniciar sesión' });
  }
});

// Datos del usuario de la sesión actual
app.get('/api/me', requerirAuth, async (req, res) => {
  try {
    const resultado = await pool.query(
      'SELECT id, email, nombre FROM usuarios WHERE id = $1',
      [req.usuario.id]
    );
    if (resultado.rowCount === 0) {
      return res.status(401).json({ error: 'Usuario no encontrado. Iniciá sesión nuevamente.' });
    }
    res.json(resultado.rows[0]);
  } catch (error) {
    console.error('Error leyendo usuario:', error.message);
    res.status(500).json({ error: 'No se pudo leer el usuario' });
  }
});

// Latido para mantener activo el proyecto Free de Supabase.
// No requiere sesión: solo actualiza una fila, sin datos personales ni montos.
app.get('/api/heartbeat', async (req, res) => {
  try {
    const resultado = await pool.query(`
      INSERT INTO app_actividad (id, ultima_actividad)
      VALUES (1, NOW())
      ON CONFLICT (id) DO UPDATE SET ultima_actividad = NOW()
      RETURNING ultima_actividad
    `);
    res.json({ ok: true, ultima_actividad: resultado.rows[0].ultima_actividad });
  } catch (error) {
    console.error('Error en heartbeat:', error.message);
    res.status(500).json({ ok: false, error: 'No se pudo registrar la actividad' });
  }
});

// --- Ingreso con huella (passkeys WebAuthn) ---

async function guardarChallenge(challenge, tipo, usuarioId = null) {
  await pool.query('DELETE FROM passkey_challenges WHERE expira_en < NOW()');
  await pool.query(
    `INSERT INTO passkey_challenges (challenge, tipo, usuario_id, expira_en)
     VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 millisecond'))`,
    [challenge, tipo, usuarioId, DURACION_CHALLENGE]
  );
}

// Los challenges son de un solo uso: se consumen aunque la verificación falle.
async function consumirChallenge(challenge, tipo, usuarioId = null) {
  const condicionUsuario = usuarioId === null ? 'usuario_id IS NULL' : 'usuario_id = $3';
  const valores = usuarioId === null ? [challenge, tipo] : [challenge, tipo, usuarioId];
  const resultado = await pool.query(
    `DELETE FROM passkey_challenges
     WHERE challenge = $1 AND tipo = $2 AND expira_en > NOW() AND ${condicionUsuario}
     RETURNING challenge`,
    valores
  );
  return resultado.rowCount > 0 ? resultado.rows[0] : null;
}

async function listarCredenciales(usuarioId) {
  const resultado = await pool.query(
    `SELECT id, dispositivo, creado_en, ultimo_uso
     FROM passkey_credenciales WHERE usuario_id = $1 ORDER BY id`,
    [usuarioId]
  );
  return resultado.rows;
}

// Paso 1 de registro: el servidor entrega las opciones y recuerda el challenge.
app.post('/api/passkey/registro/opciones', requerirAuth, async (req, res) => {
  try {
    const usuario = await pool.query(
      'SELECT id, email, nombre FROM usuarios WHERE id = $1',
      [req.usuario.id]
    );
    if (usuario.rowCount === 0) {
      return res.status(401).json({ error: 'Usuario no encontrado. Iniciá sesión nuevamente.' });
    }

    const existentes = await pool.query(
      'SELECT credential_id, transports FROM passkey_credenciales WHERE usuario_id = $1',
      [req.usuario.id]
    );
    const datos = usuario.rows[0];
    const opciones = await generateRegistrationOptions({
      rpName: 'Cuentas',
      rpID: RP_ID,
      userName: datos.email,
      userDisplayName: datos.nombre || datos.email,
      userID: new Uint8Array(Buffer.from(String(datos.id), 'utf8')),
      attestationType: 'none',
      excludeCredentials: existentes.rows.map(cred => ({
        id: cred.credential_id,
        transports: cred.transports || undefined
      })),
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        // Necesitamos credenciales descubribles: el ingreso no pide email ni lista de llaves.
        residentKey: 'required',
        userVerification: 'required'
      }
    });

    await guardarChallenge(opciones.challenge, 'registro', datos.id);
    res.json(opciones);
  } catch (error) {
    console.error('Error generando opciones de passkey:', error.message);
    res.status(500).json({ error: 'No se pudo iniciar el registro de la huella' });
  }
});

// Paso 2 de registro: validamos la firma y guardamos SOLO la clave pública.
app.post('/api/passkey/registro/verificar', requerirAuth, async (req, res) => {
  const challenge = String(req.body.challenge || '');
  const respuesta = req.body.response;
  if (!challenge || !respuesta || typeof respuesta !== 'object') {
    return res.status(400).json({ error: 'Faltan datos del registro de huella' });
  }

  try {
    const reto = await consumirChallenge(challenge, 'registro', req.usuario.id);
    if (!reto) {
      return res.status(400).json({ error: 'El registro venció. Probá de nuevo.' });
    }

    const verificacion = await verifyRegistrationResponse({
      response: respuesta,
      expectedChallenge: reto.challenge,
      expectedOrigin: ORIGENES_APP,
      expectedRPID: RP_ID,
      requireUserVerification: true
    });

    if (!verificacion.verified || !verificacion.registrationInfo) {
      return res.status(400).json({ error: 'No se pudo verificar la huella' });
    }

    const credencial = verificacion.registrationInfo.credential;
    if (!credencial || !credencial.id || !credencial.publicKey) {
      return res.status(400).json({ error: 'La huella devuelta no es válida' });
    }

    const transports = Array.isArray(respuesta.response && respuesta.response.transports)
      ? respuesta.response.transports.filter(t => typeof t === 'string').slice(0, 10)
      : [];
    const dispositivo = String(req.body.dispositivo || '').trim().slice(0, 60) || 'Este dispositivo';

    await pool.query(
      `INSERT INTO passkey_credenciales
        (usuario_id, credential_id, public_key, counter, dispositivo, transports)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        req.usuario.id,
        credencial.id,
        Buffer.from(credencial.publicKey),
        credencial.counter || 0,
        dispositivo,
        transports
      ]
    );

    res.json({
      ok: true,
      mensaje: 'Huella registrada correctamente',
      credenciales: await listarCredenciales(req.usuario.id)
    });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Esta huella ya está registrada en otra cuenta' });
    }
    console.error('Error verificando registro de passkey:', error.message);
    res.status(400).json({ error: 'No se pudo verificar la huella. Probá de nuevo.' });
  }
});

// Ingreso sin contraseña: el usuario se identifica con una credencial descubirable.
app.post('/api/passkey/autenticar/opciones', async (req, res) => {
  try {
    const opciones = await generateAuthenticationOptions({
      rpID: RP_ID,
      timeout: 60000,
      userVerification: 'required',
      allowCredentials: []
    });
    await guardarChallenge(opciones.challenge, 'autenticacion', null);
    res.json(opciones);
  } catch (error) {
    console.error('Error generando opciones de autenticación:', error.message);
    res.status(500).json({ error: 'No se pudo iniciar el ingreso con huella' });
  }
});

app.post('/api/passkey/autenticar/verificar', async (req, res) => {
  const challenge = String(req.body.challenge || '');
  const respuesta = req.body.response;
  if (!challenge || !respuesta || typeof respuesta !== 'object' || !respuesta.id) {
    return res.status(400).json({ error: 'Faltan datos de la huella' });
  }

  try {
    const reto = await consumirChallenge(challenge, 'autenticacion', null);
    if (!reto) {
      return res.status(400).json({ error: 'El ingreso con huella venció. Probá de nuevo.' });
    }

    const fila = await pool.query(
      `SELECT c.id AS credencial_id_db, c.credential_id, c.public_key, c.counter, c.transports,
              u.id, u.email, u.nombre
       FROM passkey_credenciales c
       JOIN usuarios u ON u.id = c.usuario_id
       WHERE c.credential_id = $1`,
      [respuesta.id]
    );
    if (fila.rowCount === 0) {
      return res.status(401).json({ error: 'Huella no reconocida. Registrala desde Perfil.' });
    }

    const registro = fila.rows[0];
    const verificacion = await verifyAuthenticationResponse({
      response: respuesta,
      expectedChallenge: reto.challenge,
      expectedOrigin: ORIGENES_APP,
      expectedRPID: RP_ID,
      credential: {
        id: registro.credential_id,
        publicKey: registro.public_key,
        counter: registro.counter,
        transports: registro.transports || []
      },
      requireUserVerification: true
    });

    if (!verificacion.verified) {
      return res.status(401).json({ error: 'No se pudo verificar la huella' });
    }

    await pool.query(
      'UPDATE passkey_credenciales SET counter = $1, ultimo_uso = NOW() WHERE id = $2',
      [Math.max(registro.counter, verificacion.authenticationInfo.newCounter), registro.credencial_id_db]
    );

    const usuario = { id: registro.id, email: registro.email, nombre: registro.nombre };
    res.json({
      token: crearToken(usuario),
      usuario,
      mensaje: 'Sesión iniciada con huella'
    });
  } catch (error) {
    console.error('Error verificando autenticación con passkey:', error.message);
    res.status(401).json({ error: 'No se pudo ingresar con la huella. Probá con tu contraseña.' });
  }
});

// Administrar las huellas registradas por la cuenta actual
app.get('/api/passkey', requerirAuth, async (req, res) => {
  try {
    res.json({ credenciales: await listarCredenciales(req.usuario.id) });
  } catch (error) {
    console.error('Error listando passkeys:', error.message);
    res.status(500).json({ error: 'No se pudieron leer tus huellas registradas' });
  }
});

app.delete('/api/passkey/:id', requerirAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Identificador de huella no válido' });
  }
  try {
    const resultado = await pool.query(
      'DELETE FROM passkey_credenciales WHERE id = $1 AND usuario_id = $2 RETURNING id',
      [id, req.usuario.id]
    );
    if (resultado.rowCount === 0) {
      return res.status(404).json({ error: 'Huella no encontrada en esta cuenta' });
    }
    res.json({ ok: true, mensaje: 'Huella quitada de esta cuenta' });
  } catch (error) {
    console.error('Error borrando passkey:', error.message);
    res.status(500).json({ error: 'No se pudo quitar la huella' });
  }
});

// Cambiar la contraseña del usuario actual
app.post('/cambiar-contrasena', requerirAuth, async (req, res) => {
  const actual = String(req.body.contrasenaActual || '');
  const nueva = String(req.body.contrasenaNueva || '');

  if (!actual || nueva.length < 6) {
    return res.status(400).json({ error: 'Completá la contraseña actual y la nueva (mínimo 6 caracteres)' });
  }
  if (actual === nueva) {
    return res.status(400).json({ error: 'La nueva contraseña debe ser diferente de la actual' });
  }

  try {
    const resultado = await pool.query(
      'SELECT password_hash FROM usuarios WHERE id = $1',
      [req.usuario.id]
    );
    if (resultado.rowCount === 0) {
      return res.status(401).json({ error: 'Usuario no encontrado. Iniciá sesión nuevamente.' });
    }

    // Usamos 400 (no 401) para que el frontend no cierre la sesión por un error de tipeo
    if (!await verificarContrasena(actual, resultado.rows[0].password_hash)) {
      return res.status(400).json({ error: 'La contraseña actual es incorrecta' });
    }

    const hash = await hashearContrasena(nueva);
    await pool.query('UPDATE usuarios SET password_hash = $1 WHERE id = $2', [hash, req.usuario.id]);

    res.json({ mensaje: 'Contraseña actualizada correctamente' });
  } catch (error) {
    console.error('Error al cambiar contraseña:', error.message);
    res.status(500).json({ error: 'No se pudo actualizar la contraseña' });
  }
});

// --- Recuperación de contraseña ---

const MENSAJE_GENERAL_RECUPERACION =
  'Si existe una cuenta con ese email, enviamos un enlace para restablecer la contraseña. Revisá también la carpeta de Spam.';

// Pedir el enlace de recuperación
app.post('/recuperar', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();

  // Siempre la misma respuesta: así no se revela qué emails están registrados
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !permiteRecuperar(email)) {
    return res.json({ mensaje: MENSAJE_GENERAL_RECUPERACION });
  }

  try {
    const usuario = await pool.query(
      'SELECT id, email, nombre FROM usuarios WHERE email = $1',
      [email]
    );

    if (usuario.rowCount > 0) {
      const u = usuario.rows[0];
      const token = crypto.randomBytes(32).toString('hex');

      // Invalidamos los enlaces anteriores de este usuario
      await pool.query(
        'UPDATE recuperaciones SET usado = TRUE WHERE usuario_id = $1 AND usado = FALSE',
        [u.id]
      );
      await pool.query(
        `INSERT INTO recuperaciones (usuario_id, token_hash, expira_en)
         VALUES ($1, $2, $3)`,
        [u.id, hashToken(token), new Date(Date.now() + DURACION_RECUPERACION)]
      );

      await enviarCorreoRecuperacion({
        para: u.email,
        nombre: u.nombre || 'usuario',
        enlace: `${URL_APP}/restablecer?token=${token}`
      });
    }
  } catch (error) {
    // No mostramos el error al usuario para no revelar si el email existe
    console.error('Error en recuperación:', error.message);
  }

  res.json({ mensaje: MENSAJE_GENERAL_RECUPERACION });
});

// Confirmar que el enlace sigue siendo válido (lo usa la pantalla de restablecer)
app.get('/api/restablecer/validar', async (req, res) => {
  const token = String(req.query.token || '');

  try {
    const resultado = await pool.query(
      `SELECT id FROM recuperaciones
       WHERE token_hash = $1 AND usado = FALSE AND expira_en > NOW()`,
      [hashToken(token)]
    );
    res.json({ valido: resultado.rowCount > 0 });
  } catch (error) {
    console.error('Error validando enlace:', error.message);
    res.status(500).json({ error: 'No se pudo validar el enlace' });
  }
});

// Guardar la nueva contraseña usando el token del correo
app.post('/restablecer', async (req, res) => {
  const token = String(req.body.token || '');
  const contrasena = String(req.body.password || '');

  if (contrasena.length < 6) {
    return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres' });
  }

  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');

    const recuperacion = await cliente.query(
      `SELECT id, usuario_id FROM recuperaciones
       WHERE token_hash = $1 AND usado = FALSE AND expira_en > NOW()
       FOR UPDATE`,
      [hashToken(token)]
    );

    if (recuperacion.rowCount === 0) {
      await cliente.query('ROLLBACK');
      return res.status(400).json({ error: 'El enlace venció o no es válido. Solicitá uno nuevo.' });
    }

    const hash = await hashearContrasena(contrasena);
    await cliente.query('UPDATE usuarios SET password_hash = $1 WHERE id = $2',
      [hash, recuperacion.rows[0].usuario_id]);
    await cliente.query('UPDATE recuperaciones SET usado = TRUE WHERE usuario_id = $1',
      [recuperacion.rows[0].usuario_id]);

    await cliente.query('COMMIT');
    res.json({ mensaje: 'Contraseña actualizada correctamente. Ya podés iniciar sesión.' });
  } catch (error) {
    await cliente.query('ROLLBACK');
    console.error('Error al restablecer contraseña:', error.message);
    res.status(500).json({ error: 'No se pudo actualizar la contraseña' });
  } finally {
    cliente.release();
  }
});

// --- Gastos ---

// Registrar un nuevo gasto
app.post('/gastos', requerirAuth, async (req, res) => {
  const { fecha, categoria, descripcion } = req.body;
  const monto = Number(req.body.monto);

  if (!fecha || !categoria || !descripcion || !Number.isFinite(monto) || monto <= 0 ||
      !/^\d+(\.\d{1,2})?$/.test(String(req.body.monto))) {
    return res.status(400).json({ error: 'Todos los campos son obligatorios y el monto debe ser mayor a 0 (hasta 2 decimales)' });
  }

  if (!validarFecha(fecha, res)) return;

  let tipo;
  if (CATEGORIAS_FIJAS.includes(categoria)) {
    tipo = 'fijo';
  } else if (CATEGORIAS_SEMIFIJAS.includes(categoria)) {
    tipo = 'semifijo';
  } else if (CATEGORIAS_OCASIONALES.includes(categoria)) {
    tipo = 'ocasional';
  } else {
    return res.status(400).json({ error: 'Categoría no válida' });
  }

  try {
    const resultado = await pool.query(
      `INSERT INTO gastos (fecha, categoria, descripcion, monto, tipo, usuario_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [fecha, categoria, descripcion, monto, tipo, req.usuario.id]
    );

    res.json({ id: resultado.rows[0].id, mensaje: 'Gasto registrado correctamente' });
  } catch (error) {
    console.error('Error al registrar gasto:', error.message);
    res.status(500).json({ error: 'No se pudo registrar el gasto' });
  }
});

// Eliminar un gasto (solo del usuario actual)
app.delete('/gastos/:id', requerirAuth, async (req, res) => {
  try {
    const resultado = await pool.query(
      'DELETE FROM gastos WHERE id = $1 AND usuario_id = $2 RETURNING id',
      [req.params.id, req.usuario.id]
    );

    if (resultado.rowCount === 0) {
      return res.status(404).json({ error: 'Gasto no encontrado' });
    }

    res.json({ mensaje: 'Gasto eliminado correctamente' });
  } catch (error) {
    console.error('Error al eliminar gasto:', error.message);
    res.status(500).json({ error: 'No se pudo eliminar el gasto' });
  }
});

// Listar gastos del usuario por fecha o mes
app.get('/gastos', requerirAuth, async (req, res) => {
  const { fecha, mes } = req.query;
  const params = [req.usuario.id];
  let sql = 'SELECT id, fecha, categoria, descripcion, monto, tipo FROM gastos WHERE usuario_id = $1';

  if (fecha) {
    params.push(fecha);
    sql += ` AND fecha = $${params.length}`;
  }

  if (mes) {
    params.push(`${mes}%`);
    sql += ` AND fecha LIKE $${params.length}`;
  }

  sql += ' ORDER BY fecha DESC, id DESC';

  try {
    const resultado = await pool.query(sql, params);
    res.json(resultado.rows);
  } catch (error) {
    console.error('Error al listar gastos:', error.message);
    res.status(500).json({ error: 'No se pudieron listar los gastos' });
  }
});

// --- Ingresos ---

// Registrar un nuevo ingreso
app.post('/ingresos', requerirAuth, async (req, res) => {
  const { fecha, descripcion } = req.body;
  const monto = Number(req.body.monto);

  if (!fecha || !descripcion || !Number.isFinite(monto) || monto <= 0 ||
      !/^\d+(\.\d{1,2})?$/.test(String(req.body.monto))) {
    return res.status(400).json({ error: 'Todos los campos son obligatorios y el monto debe ser mayor a 0 (hasta 2 decimales)' });
  }

  if (!validarFecha(fecha, res)) return;

  try {
    const resultado = await pool.query(
      `INSERT INTO ingresos (fecha, descripcion, monto, usuario_id)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [fecha, descripcion, monto, req.usuario.id]
    );

    res.json({ id: resultado.rows[0].id, mensaje: 'Ingreso registrado correctamente' });
  } catch (error) {
    console.error('Error al registrar ingreso:', error.message);
    res.status(500).json({ error: 'No se pudo registrar el ingreso' });
  }
});

// Listar ingresos del usuario por fecha o mes
app.get('/ingresos', requerirAuth, async (req, res) => {
  const { fecha, mes } = req.query;
  const params = [req.usuario.id];
  let sql = 'SELECT id, fecha, descripcion, monto FROM ingresos WHERE usuario_id = $1';

  if (fecha) {
    params.push(fecha);
    sql += ` AND fecha = $${params.length}`;
  }

  if (mes) {
    params.push(`${mes}%`);
    sql += ` AND fecha LIKE $${params.length}`;
  }

  sql += ' ORDER BY fecha DESC, id DESC';

  try {
    const resultado = await pool.query(sql, params);
    res.json(resultado.rows);
  } catch (error) {
    console.error('Error al listar ingresos:', error.message);
    res.status(500).json({ error: 'No se pudieron listar los ingresos' });
  }
});

// Eliminar un ingreso (solo del usuario actual)
app.delete('/ingresos/:id', requerirAuth, async (req, res) => {
  try {
    const resultado = await pool.query(
      'DELETE FROM ingresos WHERE id = $1 AND usuario_id = $2 RETURNING id',
      [req.params.id, req.usuario.id]
    );

    if (resultado.rowCount === 0) {
      return res.status(404).json({ error: 'Ingreso no encontrado' });
    }

    res.json({ mensaje: 'Ingreso eliminado correctamente' });
  } catch (error) {
    console.error('Error al eliminar ingreso:', error.message);
    res.status(500).json({ error: 'No se pudo eliminar el ingreso' });
  }
});

// Balance del mes, solo de los datos del usuario
app.get('/balance', requerirAuth, async (req, res) => {
  const { mes } = req.query;
  const params = [req.usuario.id];
  let where = ' WHERE usuario_id = $1';

  if (mes) {
    params.push(`${mes}%`);
    where += ` AND fecha LIKE $${params.length}`;
  }

  try {
    // Los alias van entre comillas para que Postgres respete mayúsculas/minúsculas
    const [resultadoGastos, resultadoIngresos, resultadoAhorros] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(monto), 0) AS "totalGastos" FROM gastos${where}`, params),
      pool.query(`SELECT COALESCE(SUM(monto), 0) AS "totalIngresos" FROM ingresos${where}`, params),
      pool.query(`SELECT categoria, COALESCE(SUM(monto), 0) AS total FROM gastos${where} AND categoria IN ('Ahorro', 'Fondo Emergencia') GROUP BY categoria`, params)
    ]);

    const totalGastos = Number(resultadoGastos.rows[0].totalGastos);
    const totalIngresos = Number(resultadoIngresos.rows[0].totalIngresos);
    const balance = totalIngresos - totalGastos;

    const ahorros = { Ahorro: 0, 'Fondo Emergencia': 0 };
    resultadoAhorros.rows.forEach(fila => {
      ahorros[fila.categoria] = Number(fila.total);
    });

    res.json({
      mes,
      totalIngresos,
      totalGastos,
      balance,
      ahorro: ahorros.Ahorro,
      fondoEmergencia: ahorros['Fondo Emergencia']
    });
  } catch (error) {
    console.error('Error calculando balance:', error.message);
    res.status(500).json({ error: 'No se pudo calcular el balance' });
  }
});

// Balance de los 12 meses de un año, para el dashboard anual del inicio.
app.get('/balance/anual', requerirAuth, async (req, res) => {
  const anio = String(req.query.anio || '');
  if (!/^\d{4}$/.test(anio)) {
    return res.status(400).json({ error: 'Año no válido' });
  }

  const patron = `${anio}-%`;
  try {
    const [resultadoGastos, resultadoIngresos, resultadoAhorros] = await Promise.all([
      pool.query(
        `SELECT LEFT(fecha, 7) AS mes, COALESCE(SUM(monto), 0) AS total
         FROM gastos WHERE usuario_id = $1 AND fecha LIKE $2
         GROUP BY LEFT(fecha, 7)`,
        [req.usuario.id, patron]
      ),
      pool.query(
        `SELECT LEFT(fecha, 7) AS mes, COALESCE(SUM(monto), 0) AS total
         FROM ingresos WHERE usuario_id = $1 AND fecha LIKE $2
         GROUP BY LEFT(fecha, 7)`,
        [req.usuario.id, patron]
      ),
      pool.query(
        `SELECT LEFT(fecha, 7) AS mes, categoria, COALESCE(SUM(monto), 0) AS total
         FROM gastos
         WHERE usuario_id = $1 AND fecha LIKE $2 AND categoria IN ('Ahorro', 'Fondo Emergencia')
         GROUP BY LEFT(fecha, 7), categoria`,
        [req.usuario.id, patron]
      )
    ]);

    const meses = Array.from({ length: 12 }, (_, indice) => ({
      mes: `${anio}-${String(indice + 1).padStart(2, '0')}`,
      totalIngresos: 0,
      totalGastos: 0,
      balance: 0,
      ahorro: 0,
      fondoEmergencia: 0
    }));
    const porMes = new Map(meses.map(mes => [mes.mes, mes]));

    resultadoGastos.rows.forEach(fila => {
      const mes = porMes.get(fila.mes);
      if (mes) mes.totalGastos = Number(fila.total);
    });
    resultadoIngresos.rows.forEach(fila => {
      const mes = porMes.get(fila.mes);
      if (mes) mes.totalIngresos = Number(fila.total);
    });
    resultadoAhorros.rows.forEach(fila => {
      const mes = porMes.get(fila.mes);
      if (!mes) return;
      if (fila.categoria === 'Ahorro') mes.ahorro = Number(fila.total);
      else if (fila.categoria === 'Fondo Emergencia') mes.fondoEmergencia = Number(fila.total);
    });

    meses.forEach(mes => {
      mes.balance = mes.totalIngresos - mes.totalGastos;
    });

    res.json({ anio, meses });
  } catch (error) {
    console.error('Error calculando balance anual:', error.message);
    res.status(500).json({ error: 'No se pudo calcular el balance anual' });
  }
});

// Validar los parámetros que comparten las dos rutas de reportes
function parametrosReporte(req, res) {
  const { tipo, modo, valor, categoria } = req.query;
  const formatoValor = modo === 'fecha' ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{4}-\d{2}$/;

  if (!['gastos', 'ingresos'].includes(tipo) || !['fecha', 'mes'].includes(modo) ||
      typeof valor !== 'string' || !formatoValor.test(valor)) {
    res.status(400).json({ error: 'Parámetros del reporte no válidos' });
    return null;
  }

  if (categoria && (tipo !== 'gastos' || modo !== 'mes' || !CATEGORIAS_GASTOS.includes(categoria))) {
    res.status(400).json({ error: 'Categoría no válida para el reporte' });
    return null;
  }
  return { tipo, modo, valor, categoria: categoria || '' };
}

// Lectura breve del período, con tono de análisis económico
function resumenEconomico(tipo, filas, ingresos, gastos) {
  const balance = ingresos - gastos;

  if (ingresos === 0 && gastos === 0) {
    return 'El mes no registra ingresos ni gastos, por lo que no hay movimientos para analizar.';
  }

  let texto;

  if (ingresos === 0) {
    texto = `El mes no registró ingresos frente a $${gastos.toFixed(2)} de gastos, por lo que el resultado fue negativo. Sin entradas que compensen los egresos, el flujo del período fue deficitario.`;
  } else if (gastos === 0) {
    texto = `El mes no registró gastos: los ingresos ($${ingresos.toFixed(2)}) se conservaron íntegramente como superávit. Al no haber egresos, la tasa de ahorro del período no es representativa.`;
  } else if (balance >= 0) {
    const absorcion = (gastos / ingresos) * 100;
    const margen = (balance / ingresos) * 100;
    texto = `Los gastos absorbieron el ${absorcion.toFixed(1)}% de los ingresos y dejaron un superávit de $${balance.toFixed(2)}, equivalente a un margen del ${margen.toFixed(1)}% sobre los ingresos. El flujo del mes fue positivo.`;
  } else {
    const deficit = -balance;
    texto = `Los gastos superaron a los ingresos en un ${((deficit / ingresos) * 100).toFixed(1)}%, con un déficit de $${deficit.toFixed(2)}. El mes cerró con un flujo negativo.`;
  }

  if (tipo === 'gastos' && filas.length) {
    const porCategoria = {};
    filas.forEach(fila => {
      const categoria = fila.categoria || 'Sin categoría';
      porCategoria[categoria] = (porCategoria[categoria] || 0) + Number(fila.monto);
    });

    const [principal, montoPrincipal] = Object.entries(porCategoria)
      .sort((a, b) => b[1] - a[1])[0];
    const participacion = gastos > 0 ? (montoPrincipal / gastos) * 100 : 0;
    texto += ` La partida de mayor peso fue ${principal} ($${montoPrincipal.toFixed(2)}, ${participacion.toFixed(1)}% del total).`;
  }

  return texto;
}

function formatearMesLargo(mes) {
  const [anio, numero] = String(mes || '').split('-').map(Number);
  if (!anio || !numero) return String(mes || '');
  const nombres = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const nombre = nombres[numero - 1] || String(mes);
  return `${nombre.charAt(0).toUpperCase() + nombre.slice(1)} ${anio}`;
}

function resumenFinancieroSimple({ mes, ingresos, gastos, balance, ahorro, fondoEmergencia, gastosPorTipo, gastosPorCategoria }) {
  if (ingresos === 0 && gastos === 0) {
    return 'Este mes todavía no tiene movimientos registrados. Cuando cargues ingresos y gastos, este resumen te va a mostrar cómo estuvo tu mes de forma simple.';
  }

  const partes = [];
  partes.push(`En ${formatearMesLargo(mes).toLowerCase()} ingresaron $${ingresos.toFixed(2)} y salieron $${gastos.toFixed(2)} en gastos.`);

  if (ingresos === 0) {
    partes.push(`Como no hubo ingresos registrados, el mes quedó con un saldo negativo de $${Math.abs(balance).toFixed(2)}.`);
  } else if (balance >= 0) {
    const margen = (balance / ingresos) * 100;
    partes.push(`Te quedó un saldo a favor de $${balance.toFixed(2)}, que representa el ${margen.toFixed(1)}% de lo que ingresó.`);
  } else {
    partes.push(`Gastaste más de lo que ingresó, por eso el mes cerró con un faltante de $${Math.abs(balance).toFixed(2)}.`);
  }

  if (ahorro > 0 || fondoEmergencia > 0) {
    const detalles = [];
    if (ahorro > 0) detalles.push(`$${ahorro.toFixed(2)} para ahorro`);
    if (fondoEmergencia > 0) detalles.push(`$${fondoEmergencia.toFixed(2)} para fondo de emergencia`);
    partes.push(`Además separaste ${detalles.join(' y ')}. Estos montos ya están incluidos dentro de tus gastos.`);
  } else {
    partes.push('Este mes no se registraron montos en ahorro ni en fondo de emergencia.');
  }

  if (gastosPorCategoria.length > 0) {
    const principal = gastosPorCategoria[0];
    const participacion = gastos > 0 ? (principal.total / gastos) * 100 : 0;
    partes.push(`La categoría donde más dinero se fue fue ${principal.nombre} ($${principal.total.toFixed(2)}, ${participacion.toFixed(1)}% del gasto total).`);
  }

  if (gastosPorTipo.length > 0) {
    const tipoPrincipal = gastosPorTipo[0];
    partes.push(`Por tipo de gasto, lo que más pesó fue ${tipoPrincipal.nombre}.`);
  }

  if (balance < 0 && gastosPorCategoria.length > 0) {
    partes.push(`Sugerencia: revisá primero ${gastosPorCategoria[0].nombre}, porque es donde hubo más salida de dinero este mes.`);
  } else if (balance >= 0 && (ahorro > 0 || fondoEmergencia > 0)) {
    partes.push('Sugerencia: vas bien. Mantener este hábito de separar ahorro o fondo de emergencia ayuda a tener más respaldo.');
  } else if (balance >= 0) {
    partes.push('Sugerencia: si podés, separar aunque sea un monto chico para ahorro o fondo de emergencia puede ayudarte más adelante.');
  } else {
    partes.push('Sugerencia: para el próximo mes, intentá ajustar los gastos más grandes para que no superen lo que ingresa.');
  }

  return partes.join(' ');
}

function agruparPorNombre(filas, obtenerNombre, obtenerMonto = fila => Number(fila.monto) || 0) {
  const mapa = new Map();
  filas.forEach(fila => {
    const nombre = obtenerNombre(fila) || 'Sin dato';
    mapa.set(nombre, (mapa.get(nombre) || 0) + obtenerMonto(fila));
  });
  return Array.from(mapa, ([nombre, total]) => ({ nombre, total }))
    .sort((a, b) => b.total - a.total);
}

function asegurarEspacioPDF(doc, y, altoNecesario) {
  const limite = doc.page.height - doc.page.margins.bottom;
  if (y + altoNecesario <= limite) return y;
  doc.addPage();
  return doc.page.margins.top;
}

function dibujarLineaPDF(doc, x, y, ancho) {
  doc.moveTo(x, y).lineTo(x + ancho, y).strokeColor('#d7e1ea').lineWidth(1).stroke();
  return y;
}

function dibujarTituloSeccionPDF(doc, titulo, x, y, ancho) {
  const alto = 22;
  y = asegurarEspacioPDF(doc, y, alto);
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#203546').text(titulo, x, y, { width: ancho });
  return y + alto;
}

function dibujarTablaPDF(doc, { x, y, ancho, columnas, filas, vacio }) {
  const altoEncabezado = 18;
  y = asegurarEspacioPDF(doc, y, altoEncabezado + 20);
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#203546');
  columnas.forEach(col => {
    doc.text(col.titulo, col.x, y, { width: col.ancho, align: col.align || 'left' });
  });
  y += 14;
  dibujarLineaPDF(doc, x, y, ancho);
  y += 8;

  doc.font('Helvetica').fontSize(9).fillColor('#333333');
  if (!filas.length) {
    y = asegurarEspacioPDF(doc, y, 18);
    doc.text(vacio, x, y, { width: ancho });
    return y + 18;
  }

  filas.forEach(fila => {
    const alto = Math.max(...columnas.map(col => {
      const valor = String(fila[col.clave] ?? '');
      return doc.heightOfString(valor, { width: col.ancho, align: col.align || 'left' });
    })) + 8;

    if (y + alto > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      y = doc.page.margins.top;
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#203546');
      columnas.forEach(col => {
        doc.text(col.titulo, col.x, y, { width: col.ancho, align: col.align || 'left' });
      });
      y += 14;
      dibujarLineaPDF(doc, x, y, ancho);
      y += 8;
      doc.font('Helvetica').fontSize(9).fillColor('#333333');
    }

    columnas.forEach(col => {
      const valor = String(fila[col.clave] ?? '');
      doc.text(valor, col.x, y, { width: col.ancho, align: col.align || 'left' });
    });
    y += alto;
  });

  return y;
}

function dibujarTarjetaPDF(doc, { x, y, ancho, alto, titulo, valor, detalle, color }) {
  doc.save();
  doc.roundedRect(x, y, ancho, alto, 8).lineWidth(1).strokeColor('#d7e1ea').fillAndStroke('#f8fbfd', '#d7e1ea');
  doc.fillColor('#5d6d7a').font('Helvetica').fontSize(8).text(titulo, x + 10, y + 10, { width: ancho - 20 });
  doc.fillColor(color).font('Helvetica-Bold').fontSize(14).text(valor, x + 10, y + 24, { width: ancho - 20 });
  if (detalle) {
    doc.fillColor('#5d6d7a').font('Helvetica').fontSize(8).text(detalle, x + 10, y + 44, { width: ancho - 20 });
  }
  doc.restore();
}

// Generar el PDF del resumen financiero mensual
async function generarPDFResumenBalance({ mes, usuarioId, email }) {
  const patron = `${mes}%`;
  const [resultadoIngresos, resultadoGastos] = await Promise.all([
    pool.query(
      `SELECT fecha, descripcion, monto
       FROM ingresos WHERE usuario_id = $1 AND fecha LIKE $2
       ORDER BY fecha DESC, id DESC`,
      [usuarioId, patron]
    ),
    pool.query(
      `SELECT fecha, categoria, descripcion, monto, tipo
       FROM gastos WHERE usuario_id = $1 AND fecha LIKE $2
       ORDER BY fecha DESC, id DESC`,
      [usuarioId, patron]
    )
  ]);

  const ingresosFilas = resultadoIngresos.rows;
  const gastosFilas = resultadoGastos.rows;
  const totalIngresos = ingresosFilas.reduce((suma, fila) => suma + Number(fila.monto), 0);
  const totalGastos = gastosFilas.reduce((suma, fila) => suma + Number(fila.monto), 0);
  const balance = totalIngresos - totalGastos;
  const ahorro = gastosFilas
    .filter(fila => fila.categoria === 'Ahorro')
    .reduce((suma, fila) => suma + Number(fila.monto), 0);
  const fondoEmergencia = gastosFilas
    .filter(fila => fila.categoria === 'Fondo Emergencia')
    .reduce((suma, fila) => suma + Number(fila.monto), 0);

  const gastosPorTipo = agruparPorNombre(gastosFilas, fila => fila.tipo || 'Sin tipo');
  const gastosPorCategoria = agruparPorNombre(gastosFilas, fila => fila.categoria || 'Sin categoría');
  const comentario = resumenFinancieroSimple({
    mes,
    ingresos: totalIngresos,
    gastos: totalGastos,
    balance,
    ahorro,
    fondoEmergencia,
    gastosPorTipo,
    gastosPorCategoria
  });

  const emision = new Date().toISOString().slice(0, 10);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 45 });
    const partes = [];

    doc.on('data', parte => partes.push(parte));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    const x = doc.page.margins.left;
    const ancho = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    let y = doc.y;

    doc.font('Helvetica-Bold').fontSize(20).fillColor('#203546').text('Cuentas', x, y, { align: 'center', width: ancho });
    y = doc.y + 4;
    doc.font('Helvetica-Bold').fontSize(13).fillColor('#2c5f7c').text('Resumen financiero mensual', x, y, { align: 'center', width: ancho });
    y = doc.y + 6;
    doc.font('Helvetica').fontSize(10).fillColor('#5d6d7a')
      .text(`${formatearMesLargo(mes)}  |  Emitido: ${emision}  |  Usuario: ${email || '-'}`, x, y, { align: 'center', width: ancho });
    y = doc.y + 16;

    const espacioTarjeta = 10;
    const anchoTarjeta = (ancho - espacioTarjeta * 2) / 3;
    const altoTarjeta = 62;
    const tarjetas = [
      { titulo: 'Ingresos', valor: `$${totalIngresos.toFixed(2)}`, detalle: 'Todo lo que entró en el mes', color: '#1f8f5f' },
      { titulo: 'Gastos', valor: `$${totalGastos.toFixed(2)}`, detalle: 'Todo lo que salió en el mes', color: '#c94b4b' },
      { titulo: 'Balance', valor: `$${balance.toFixed(2)}`, detalle: balance >= 0 ? 'Te quedó saldo a favor' : 'Salió más de lo que entró', color: balance >= 0 ? '#1a6f8a' : '#c94b4b' }
    ];
    tarjetas.forEach((tarjeta, indice) => {
      dibujarTarjetaPDF(doc, {
        x: x + indice * (anchoTarjeta + espacioTarjeta),
        y,
        ancho: anchoTarjeta,
        alto: altoTarjeta,
        ...tarjeta
      });
    });
    y += altoTarjeta + 10;

    const anchoTarjetaPequena = (ancho - espacioTarjeta) / 2;
    [
      { titulo: 'Ahorro', valor: `$${ahorro.toFixed(2)}`, detalle: 'Parte guardada dentro de tus gastos', color: '#2c8a5b' },
      { titulo: 'Fondo de emergencia', valor: `$${fondoEmergencia.toFixed(2)}`, detalle: 'Respaldo para imprevistos', color: '#2f6fb0' }
    ].forEach((tarjeta, indice) => {
      dibujarTarjetaPDF(doc, {
        x: x + indice * (anchoTarjetaPequena + espacioTarjeta),
        y,
        ancho: anchoTarjetaPequena,
        alto: altoTarjeta,
        ...tarjeta
      });
    });
    y += altoTarjeta + 18;

    y = dibujarTituloSeccionPDF(doc, 'En palabras simples', x, y, ancho);
    doc.font('Helvetica').fontSize(9.5).fillColor('#333333');
    const altoComentario = doc.heightOfString(comentario, { width: ancho, lineGap: 2 });
    y = asegurarEspacioPDF(doc, y, altoComentario + 10);
    doc.text(comentario, x, y, { width: ancho, lineGap: 2 });
    y = doc.y + 14;

    const columnasIngresos = [
      { clave: 'fecha', titulo: 'Fecha', x: x, ancho: 70 },
      { clave: 'descripcion', titulo: 'Descripción', x: x + 75, ancho: ancho - 160 },
      { clave: 'monto', titulo: 'Monto', x: x + ancho - 80, ancho: 80, align: 'right' }
    ];
    y = dibujarTituloSeccionPDF(doc, 'Ingresos del mes', x, y, ancho);
    y = dibujarTablaPDF(doc, {
      x,
      y,
      ancho,
      columnas: columnasIngresos,
      filas: ingresosFilas.map(fila => ({
        fecha: fila.fecha,
        descripcion: fila.descripcion,
        monto: `$${Number(fila.monto).toFixed(2)}`
      })),
      vacio: 'No hubo ingresos registrados en este mes.'
    });
    y = asegurarEspacioPDF(doc, y, 20);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#203546')
      .text(`Total de ingresos: $${totalIngresos.toFixed(2)}`, x, y + 4, { width: ancho, align: 'right' });
    y = doc.y + 14;

    const columnasTipo = [
      { clave: 'nombre', titulo: 'Tipo de gasto', x: x, ancho: ancho - 180 },
      { clave: 'monto', titulo: 'Monto', x: x + ancho - 170, ancho: 80, align: 'right' },
      { clave: 'porcentaje', titulo: '% del gasto', x: x + ancho - 80, ancho: 80, align: 'right' }
    ];
    y = dibujarTituloSeccionPDF(doc, 'Gastos por tipo', x, y, ancho);
    y = dibujarTablaPDF(doc, {
      x,
      y,
      ancho,
      columnas: columnasTipo,
      filas: gastosPorTipo.map(item => ({
        nombre: item.nombre,
        monto: `$${item.total.toFixed(2)}`,
        porcentaje: `${(totalGastos > 0 ? (item.total / totalGastos) * 100 : 0).toFixed(1)}%`
      })),
      vacio: 'No hubo gastos registrados en este mes.'
    });
    y += 10;

    const columnasCategoria = [
      { clave: 'nombre', titulo: 'Categoría', x: x, ancho: ancho - 180 },
      { clave: 'monto', titulo: 'Monto', x: x + ancho - 170, ancho: 80, align: 'right' },
      { clave: 'porcentaje', titulo: '% del gasto', x: x + ancho - 80, ancho: 80, align: 'right' }
    ];
    y = dibujarTituloSeccionPDF(doc, 'Gastos por categoría', x, y, ancho);
    y = dibujarTablaPDF(doc, {
      x,
      y,
      ancho,
      columnas: columnasCategoria,
      filas: gastosPorCategoria.map(item => ({
        nombre: item.nombre,
        monto: `$${item.total.toFixed(2)}`,
        porcentaje: `${(totalGastos > 0 ? (item.total / totalGastos) * 100 : 0).toFixed(1)}%`
      })),
      vacio: 'No hubo gastos registrados en este mes.'
    });
    y += 10;

    y = asegurarEspacioPDF(doc, y, 40);
    doc.font('Helvetica').fontSize(8.5).fillColor('#5d6d7a')
      .text('Nota: Ahorro y Fondo de emergencia son categorías de gasto que te ayudan a separar dinero. Por eso también aparecen dentro de los gastos del mes.', x, y, { width: ancho });

    doc.end();
  });
}

// Generar el PDF en memoria: sirve tanto para descargarlo como para adjuntarlo
async function generarPDFReporte({ tipo, modo, valor, categoria = '', usuarioId, email }) {
  const columnas = tipo === 'gastos'
    ? 'id, fecha, categoria, descripcion, monto, tipo'
    : 'id, fecha, descripcion, monto';
  const params = [usuarioId];
  let where = ' WHERE usuario_id = $1';

  if (modo === 'fecha') {
    params.push(valor);
    where += ` AND fecha = $${params.length}`;
  } else {
    params.push(`${valor}%`);
    where += ` AND fecha LIKE $${params.length}`;
  }

  // El filtro por categoría se aplica solo al listado de gastos; la tabla opuesta
  // (ingresos, para el balance) conserva el período completo.
  const filtrarCategoria = tipo === 'gastos' && modo === 'mes' && categoria;
  const filasParams = [...params];
  let filasWhere = where;
  if (filtrarCategoria) {
    filasParams.push(categoria);
    filasWhere += ` AND categoria = $${filasParams.length}`;
  }

  const consultas = [pool.query(
    `SELECT ${columnas} FROM ${tipo}${filasWhere} ORDER BY fecha DESC, id DESC`, filasParams
  )];

  if (modo === 'mes') {
    const otraTabla = tipo === 'gastos' ? 'ingresos' : 'gastos';
    consultas.push(pool.query(
      `SELECT COALESCE(SUM(monto), 0) AS total FROM ${otraTabla}${where}`, params
    ));
  }

  const resultados = await Promise.all(consultas);
  const filas = resultados[0].rows;
  const total = filas.reduce((suma, fila) => suma + Number(fila.monto), 0);
  const sumarCategoria = categoria => filas
    .filter(fila => fila.categoria === categoria)
    .reduce((suma, fila) => suma + Number(fila.monto), 0);
  const ahorro = tipo === 'gastos' ? sumarCategoria('Ahorro') : 0;
  const fondoEmergencia = tipo === 'gastos' ? sumarCategoria('Fondo Emergencia') : 0;
  const periodo = `${modo === 'mes' ? `Mes ${valor}` : `Día ${valor}`}${filtrarCategoria ? `  |  Categoría: ${categoria}` : ''}`;
  const emision = new Date().toISOString().slice(0, 10);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 45 });
    const partes = [];

    doc.on('data', parte => partes.push(parte));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    const ancho = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const xFecha = 45;
    const xDescripcion = 130;
    const xMonto = 45 + ancho - 85;
    const anchoDescripcion = xMonto - xDescripcion - 10;

    doc.font('Helvetica-Bold').fontSize(18).text('Cuentas', { align: 'center' });
    doc.fontSize(12).text(`Reporte de ${tipo}`, { align: 'center' });
    doc.font('Helvetica').fontSize(10)
      .text(`${periodo}  |  Emitido: ${emision}  |  Usuario: ${email || '-'}`, { align: 'center' });

    let y = doc.y + 16;
    doc.font('Helvetica-Bold').fontSize(9);
    doc.text('Fecha', xFecha, y, { width: 80 });
    doc.text('Descripción', xDescripcion, y, { width: anchoDescripcion });
    doc.text('Monto', xMonto, y, { width: 85, align: 'right' });
    y += 16;
    doc.moveTo(xFecha, y - 4).lineTo(xFecha + ancho, y - 4).stroke();
    doc.font('Helvetica').fontSize(9);

    filas.forEach((fila) => {
      const descripcion = tipo === 'gastos'
        ? `${fila.categoria}: ${fila.descripcion} (${fila.tipo})`
        : fila.descripcion;
      const altura = doc.heightOfString(descripcion, { width: anchoDescripcion }) + 8;

      if (y + altura > doc.page.height - doc.page.margins.bottom - 70) {
        doc.addPage();
        y = doc.page.margins.top;
      }

      doc.text(fila.fecha, xFecha, y, { width: 80 });
      doc.text(descripcion, xDescripcion, y, { width: anchoDescripcion });
      doc.text(`$${Number(fila.monto).toFixed(2)}`, xMonto, y, { width: 85, align: 'right' });
      y += altura;
    });

    y += 6;
    doc.moveTo(xFecha, y).lineTo(xFecha + ancho, y).stroke();
    y += 12;
    doc.font('Helvetica-Bold').fontSize(10);
    doc.text(`${filas.length} ${tipo === 'gastos' ? 'gasto' : 'ingreso'}${filas.length === 1 ? '' : 's'} registrado${filas.length === 1 ? '' : 's'}`, xFecha, y);
    doc.text(`Total: $${total.toFixed(2)}`, xMonto - 60, y, { width: 145, align: 'right' });
    y += 20;

    if (tipo === 'gastos' && modo === 'mes' && !filtrarCategoria) {
      if (y + 40 > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        y = doc.page.margins.top;
      }
      doc.font('Helvetica-Bold').fontSize(10);
      doc.text(`Ahorro: $${ahorro.toFixed(2)}`, xFecha, y); y += 16;
      doc.text(`Fondo Emergencia: $${fondoEmergencia.toFixed(2)}`, xFecha, y); y += 16;
    }

    if (filas.length === 0) {
      doc.font('Helvetica').fontSize(10)
        .text('No hay registros para el período seleccionado.', xFecha, y);
      y += 16;
    }

    if (modo === 'mes') {
      if (y + 60 > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        y = doc.page.margins.top;
      }
      const otroTotal = Number(resultados[1].rows[0].total);
      const ingresos = tipo === 'gastos' ? otroTotal : total;
      const gastos = tipo === 'gastos' ? total : otroTotal;

      doc.font('Helvetica-Bold').fontSize(10);
      if (filtrarCategoria) {
        doc.text('Resumen del mes completo', xFecha, y); y += 16;
      }
      doc.text(`Ingresos: $${ingresos.toFixed(2)}`, xFecha, y); y += 16;
      doc.text(`Gastos: $${gastos.toFixed(2)}`, xFecha, y); y += 16;
      doc.text(`Balance: $${(ingresos - gastos).toFixed(2)}`, xFecha, y);

      if (!filtrarCategoria) {
        y += 26;
        doc.moveTo(xFecha, y - 12).lineTo(xFecha + ancho, y - 12).stroke();

        const comentario = resumenEconomico(tipo, filas, ingresos, gastos);
        doc.font('Helvetica').fontSize(9);
        const alturaComentario = doc.heightOfString(comentario, { width: ancho });

        if (y + alturaComentario + 20 > doc.page.height - doc.page.margins.bottom) {
          doc.addPage();
          y = doc.page.margins.top;
        }

        doc.font('Helvetica-Bold').fontSize(10).text('Comentario', xFecha, y);
        doc.font('Helvetica').fontSize(9).text(comentario, xFecha, y + 16, { width: ancho });
      }
    }

    doc.end();
  });
}

// Enviar el PDF por correo: Brevo en producción, Gmail como alternativa local
async function enviarReportePorCorreo({ para, nombreArchivo, buffer }) {
  const asunto = `Reporte de Cuentas: ${nombreArchivo}`;
  const texto = `Hola:\n\nTe adjuntamos el reporte ${nombreArchivo} solicitado desde la app.\n\nSaludos,\nCuentas`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto">
    <h2>Tu reporte de Cuentas</h2>
    <p>Hola, te adjuntamos el reporte <strong>${nombreArchivo}</strong> solicitado desde la app.</p>
    <p>Si no lo pediste, podés ignorar este correo.</p>
  </div>`;

  if (BREVO_API_KEY) {
    const respuesta = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': BREVO_API_KEY
      },
      body: JSON.stringify({
        sender: { name: 'Cuentas', email: EMAIL_REMITENTE },
        to: [{ email: para }],
        subject: asunto,
        textContent: texto,
        htmlContent: html,
        attachment: [{ name: nombreArchivo, content: buffer.toString('base64') }]
      })
    });

    if (!respuesta.ok) {
      const detalle = (await respuesta.text()).slice(0, 200);
      throw new Error(`Brevo HTTP ${respuesta.status}: ${detalle}`);
    }
    return;
  }

  if (!transportista) {
    throw new Error('No hay proveedor de email configurado');
  }

  await transportista.sendMail({
    from: `"Cuentas" <${EMAIL_REMITENTE}>`,
    to: para,
    subject: asunto,
    text: texto,
    html: html,
    attachments: [{ filename: nombreArchivo, content: buffer }]
  });
}

// Descargar el PDF del reporte (navegadores)
app.get('/reporte', requerirAuth, async (req, res) => {
  const parametros = parametrosReporte(req, res);
  if (!parametros) return;

  try {
    const buffer = await generarPDFReporte({
      ...parametros,
      usuarioId: req.usuario.id,
      email: req.usuario.email
    });

    const sufijo = parametros.categoria
      ? `-${parametros.categoria.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')}`
      : '';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `attachment; filename="reporte-${parametros.tipo}-${parametros.valor}${sufijo}.pdf"`);
    res.send(buffer);
  } catch (error) {
    console.error('Error al generar reporte:', error.message);
    res.status(500).json({ error: 'No se pudo generar el reporte' });
  }
});

// Enviar el PDF al correo de la cuenta (WebView de la APK)
app.post('/reporte/email', requerirAuth, async (req, res) => {
  const parametros = parametrosReporte(req, res);
  if (!parametros) return;

  if (!req.usuario.email) {
    return res.status(400).json({ error: 'La cuenta no tiene un correo asociado' });
  }

  try {
    const sufijo = parametros.categoria
      ? `-${parametros.categoria.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '')}`
      : '';
    const nombreArchivo = `reporte-${parametros.tipo}-${parametros.valor}${sufijo}.pdf`;
    const buffer = await generarPDFReporte({
      ...parametros,
      usuarioId: req.usuario.id,
      email: req.usuario.email
    });

    await enviarReportePorCorreo({
      para: req.usuario.email,
      nombreArchivo,
      buffer
    });

    res.json({ mensaje: `Te enviamos el reporte a ${req.usuario.email}` });
  } catch (error) {
    console.error('Error al enviar reporte por correo:', error.message);
    res.status(500).json({ error: 'No se pudo enviar el reporte por correo' });
  }
});

function parametrosResumenBalance(req, res) {
  const mes = String(req.query.mes || '');
  if (!/^\d{4}-\d{2}$/.test(mes)) {
    res.status(400).json({ error: 'Mes no válido para el resumen' });
    return null;
  }
  return { mes };
}

// Descargar el PDF del resumen financiero mensual (navegadores)
app.get('/reporte/balance', requerirAuth, async (req, res) => {
  const parametros = parametrosResumenBalance(req, res);
  if (!parametros) return;

  try {
    const buffer = await generarPDFResumenBalance({
      ...parametros,
      usuarioId: req.usuario.id,
      email: req.usuario.email
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="resumen-financiero-${parametros.mes}.pdf"`);
    res.send(buffer);
  } catch (error) {
    console.error('Error al generar resumen financiero:', error.message);
    res.status(500).json({ error: 'No se pudo generar el resumen financiero' });
  }
});

// Enviar el PDF del resumen financiero al correo de la cuenta (WebView de la APK)
app.post('/reporte/balance/email', requerirAuth, async (req, res) => {
  const parametros = parametrosResumenBalance(req, res);
  if (!parametros) return;

  if (!req.usuario.email) {
    return res.status(400).json({ error: 'La cuenta no tiene un correo asociado' });
  }

  try {
    const nombreArchivo = `resumen-financiero-${parametros.mes}.pdf`;
    const buffer = await generarPDFResumenBalance({
      ...parametros,
      usuarioId: req.usuario.id,
      email: req.usuario.email
    });

    await enviarReportePorCorreo({
      para: req.usuario.email,
      nombreArchivo,
      buffer
    });

    res.json({ mensaje: `Te enviamos el resumen financiero a ${req.usuario.email}` });
  } catch (error) {
    console.error('Error al enviar resumen financiero por correo:', error.message);
    res.status(500).json({ error: 'No se pudo enviar el resumen financiero por correo' });
  }
});

// Obtener las direcciones IP locales de la computadora
function obtenerIPsLocales() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const nombre of Object.keys(interfaces)) {
    for (const iface of interfaces[nombre]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

// Inicializar y empezar el servidor
inicializarDB()
  .then(() => {
    app.listen(port, '0.0.0.0', () => {
      console.log('=============================================');
      console.log('  CUENTAS - API y frontend funcionando');
      console.log('=============================================');
      console.log('  Base de datos: PostgreSQL (Supabase)');
      console.log('  Autenticación: usuario + contraseña');

      if (process.env.RENDER) {
        console.log('  Modo nube: accesible desde la URL que te da Render');
      } else {
        console.log(`  En esta computadora: http://localhost:${port}`);
        const ips = obtenerIPsLocales();
        if (ips.length > 0) {
          ips.forEach(ip => {
            console.log(`  En el celular (mismo WiFi): http://${ip}:${port}`);
          });
        }
      }
      console.log('=============================================');
    });
  })
  .catch((error) => {
    console.error('No se pudo conectar a la base de datos:', error.message);
    console.error('Revisá la DATABASE_URL en tu archivo .env');
    process.exit(1);
  });
