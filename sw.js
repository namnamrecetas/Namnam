const CACHE = 'namnam-v72';
const CORE = ['/', '/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(CORE.map(u=>c.add(new Request(u,{cache:'reload'})))).catch(()=>{})).then(()=>self.skipWaiting()));
});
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
    e.respondWith(fetch(req).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put('/index.html', copy));
      return res;
    }).catch(() => caches.match('/index.html')));
    return;
  }
  // Código y assets de Cuchara: red primero, caché solo si no hay red.
  if (/\.(?:html|js|json|txt)$/.test(url.pathname)) {
    e.respondWith(fetch(req,{cache:'no-store'}).then(res => {
      if (res.ok) { const copy=res.clone(); caches.open(CACHE).then(c=>c.put(req,copy)); }
      return res;
    }).catch(() => caches.match(req,{ignoreSearch:true})));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    const copy = res.clone();
    caches.open(CACHE).then(c => c.put(req, copy));
    return res;
  }).catch(() => caches.match(req))));
});
