// Service Worker básico: guarda la interfaz en caché para que cargue rápido.
// Los datos siguen viniendo siempre de la API (no se guardan aquí).

const NOMBRE_CACHE = 'cuentas-v66';
const ARCHIVOS = ['/', '/index.html', '/style.css', '/script.js', '/manifest.webmanifest',
                  '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (evento) => {
  evento.waitUntil(
    caches.open(NOMBRE_CACHE).then(cache => cache.addAll(ARCHIVOS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (evento) => {
  evento.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== NOMBRE_CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (evento) => {
  // Solo cacheamos archivos de la interfaz; las llamadas a la API siempre van a la red
  if (evento.request.method !== 'GET') return;
  const url = new URL(evento.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/gastos') ||
      url.pathname.startsWith('/ingresos') || url.pathname.startsWith('/balance') ||
      url.pathname.startsWith('/reporte') || url.pathname.startsWith('/login') ||
      url.pathname.startsWith('/registro')) return;

  // Network-first: siempre trae la versión más nueva de la interfaz cuando hay
  // conexión, y usa la copia cacheada solo si falla la red (offline).
  evento.respondWith(
    fetch(evento.request).then(respuesta => {
      if (respuesta.ok) {
        const copia = respuesta.clone();
        caches.open(NOMBRE_CACHE).then(cache => cache.put(evento.request, copia));
      }
      return respuesta;
    }).catch(() => caches.match(evento.request))
  );
});
