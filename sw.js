const CACHE = 'namnam-v211';
const CORE = ['/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', e => {
  // v209/v210: reutilizar el index ya guardado de la versión anterior en vez
  // de descargarlo otra vez (2,6 MB) en cada actualización.
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    const previa = await caches.match('/index.html');
    if (previa) await c.put('/index.html', previa.clone());
    await Promise.all(CORE
      .filter(u => u !== '/index.html' || !previa)
      .map(u => c.add(u).catch(()=>{})));
    await self.skipWaiting();
  })());
});
self.addEventListener('message', e => { if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== 'namnam-compartido-v1').map(k => caches.delete(k)))).then(()=>self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  // Web Share Target (2026-12-18): recibir un vídeo compartido a ÑamÑam.
  // El archivo se deja en Cache Storage y la app lo recoge y lo borra;
  // no se sube a ningún servidor. Si comparten solo un enlace, se
  // redirige al flujo de enlaces de siempre.
  if (req.method === 'POST') {
    const urlPost = new URL(req.url);
    if (urlPost.origin === self.location.origin && urlPost.searchParams.get('importar') === 'video') {
      e.respondWith((async () => {
        try {
          const datos = await req.formData();
          const archivo = datos.get('video');
          const enlace = String(datos.get('url') || '');
          const textoCompartido = String(datos.get('text') || '');
          const tituloCompartido = String(datos.get('title') || '');
          if (archivo && typeof archivo === 'object' && archivo.size > 0) {
            const cache = await caches.open('namnam-compartido-v1');
            await cache.put('/__video-compartido', new Response(archivo, {
              headers: {
                'Content-Type': archivo.type || 'video/mp4',
                'X-Namnam-Nombre': encodeURIComponent(archivo.name || 'video-compartido.mp4')
              }
            }));
            await cache.put('/__video-compartido-meta', new Response(JSON.stringify({
              url: enlace, text: textoCompartido, title: tituloCompartido
            }), { headers: { 'Content-Type': 'application/json' } }));
            return Response.redirect(self.location.origin + '/?importar=video&compartido=1', 303);
          }
          const destino = enlace || textoCompartido;
          if (destino) return Response.redirect(self.location.origin + '/?importar=true&url=' + encodeURIComponent(destino), 303);
        } catch (err) {}
        return Response.redirect(self.location.origin + '/', 303);
      })());
    }
    return;
  }
  if (req.method !== 'GET') return;
  // La API (Supabase) y cualquier otro origen: siempre a la red, sin cachear.
  // Antes el service worker guardaba la respuesta de recetas y servía datos viejos.
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    // v210 (Yani 2026-12-28 01:41): ~3 s en blanco al abrir. La v209
    // aún esperaba 900 ms a la red antes de usar la copia guardada.
    // Ahora la copia guardada se sirve al instante y la página nueva
    // se descarga detrás para la siguiente apertura. Sin copia
    // guardada (primera vez), va a la red y la pantalla de arranque
    // del propio index se pinta en cuanto llega el principio.
    e.respondWith((async () => {
      const red = fetch(req).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put('/index.html', copy)).catch(()=>{});
        return res;
      });
      const guardada = await caches.match('/index.html');
      if (!guardada) return red;
      e.waitUntil(red.catch(()=>{}));
      return guardada;
    })());
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    const copy = res.clone();
    caches.open(CACHE).then(c => c.put(req, copy));
    return res;
  }).catch(() => caches.match(req))));
});
