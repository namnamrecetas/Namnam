// netlify/functions/importar.js - SERVIDOR para importar de RRSS SÍ o SÍ, HASTA LOS ENLACES CORTOS
// La app llama a /api/importar con {url}. El SERVIDOR va a TikTok/Instagram/Facebook.
// Si es enlace corto vm.tiktok.com, el servidor sigue el redirect y consigue el enlace largo, luego lo lee.
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return {statusCode: 405, body: 'Solo POST'};
  const { url } = JSON.parse(event.body || '{}');
  if (!url) return {statusCode: 400, body: JSON.stringify({error: 'Falta url'})};
  try {
    let finalUrl = url;
    // 1. Si es enlace corto, seguir el redirect hasta el enlace largo
    // vm.tiktok.com, tiktok.com/t/, instagram.com/share, fb.watch, youtu.be son cortos
    if (url.includes('vm.tiktok.com') || url.includes('tiktok.com/t/') || url.includes('youtu.be/') || url.includes('fb.watch') || url.includes('/share/')) {
      try {
        const r = await fetch(url, {method: 'HEAD', redirect: 'follow'});
        if (r.url && r.url !== url) finalUrl = r.url;
      } catch(e) {
        // Si HEAD falla, intentar con GET
        try {
          const r2 = await fetch(url, {redirect: 'follow'});
          if (r2.url && r2.url !== url) finalUrl = r2.url;
        } catch(e2) {}
      }
    }
    // 2. Con el enlace largo, pedir oEmbed
    let oembedUrl = '';
    if (finalUrl.includes('tiktok.com')) oembedUrl = 'https://www.tiktok.com/oembed?url=' + encodeURIComponent(finalUrl);
    else if (finalUrl.includes('youtube.com') || finalUrl.includes('youtu.be')) oembedUrl = 'https://www.youtube.com/oembed?url=' + encodeURIComponent(finalUrl) + '&format=json';
    else if (finalUrl.includes('instagram.com')) oembedUrl = 'https://graph.facebook.com/v19.0/instagram_oembed?url=' + encodeURIComponent(finalUrl);
    else if (finalUrl.includes('facebook.com') || finalUrl.includes('fb.watch')) oembedUrl = 'https://graph.facebook.com/v19.0/oembed_video?url=' + encodeURIComponent(finalUrl);
    let data = { titulo: '', autora: '', descripcion: '', video_original_url: finalUrl, url_corta: url, url_larga: finalUrl };
    if (oembedUrl) {
      const r = await fetch(oembedUrl);
      const j = await r.json();
      data.titulo = j.title || '';
      data.autora = j.author_name || '';
      data.descripcion = j.title || '';
      data.video_original_url = finalUrl;
    }
    // La receta se guarda en ÑamÑam. Si la usuaria borra el vídeo, se borra el vídeo, NO la receta.
    return {statusCode: 200, headers:{'Content-Type':'application/json'}, body: JSON.stringify(data)};
  } catch(e) {
    return {statusCode: 500, body: JSON.stringify({error: 'No se pudo traer del servidor'})};
  }
};
