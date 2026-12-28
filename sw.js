const CACHE = 'namnam-v212';
const CORE = ['/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', e => {
  // v212 (Yani 2026-12-28 01:52, "sigue tardando"): el atasco real no
  // era pintar, era descargar. El script de registro era de la v117 y
  // borraba la caché actual en cada apertura, y la navegación v210
  // además re-descargaba el index entero (2,6 MB gzip) en segundo
  // plano en CADA apertura, compitiendo con las recetas.
  // Ahora el index nuevo se descarga UNA sola vez, al instalar la
  // versión nueva (con ?v=212 para saltar la caché del CDN), y las
  // navegaciones se sirven de la copia guardada sin tocar la red.
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    try {
      const res = await fetch('/index.html?v=212', { cache: 'reload' });
      if (res && res.ok) await c.put('/index.html', res.clone());
    } catch (err) {}
    await Promise.all(CORE
      .filter(u => u !== '/index.html')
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
    // v212: copia guardada al instante y SIN re-descargar el index en
    // segundo plano. La actualización llega por el service worker:
    // al publicar una versión nueva, su install descarga el index
    // nuevo una vez y la página se recarga sola una vez.
    e.respondWith((async () => {
      const guardada = await caches.match('/index.html');
      if (guardada) return guardada;
      const res = await fetch(req);
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put('/index.html', copy)).catch(()=>{});
      return res;
    })());
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    const copy = res.clone();
    caches.open(CACHE).then(c => c.put(req, copy));
    return res;
  }).catch(() => caches.match(req))));
});
