// netlify/functions/importar.js - SERVIDOR para importar de RRSS SÍ o SÍ
// La app llama a /api/importar con {url}. El SERVIDOR va a TikTok/Instagram/Facebook.
// Nunca se usa CORS ni embed directo desde el móvil.
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return {statusCode: 405, body: 'Solo POST'};
  const { url } = JSON.parse(event.body || '{}');
  if (!url) return {statusCode: 400, body: JSON.stringify({error: 'Falta url'})};
  try {
    let oembedUrl = '';
    if (url.includes('tiktok.com')) oembedUrl = 'https://www.tiktok.com/oembed?url=' + encodeURIComponent(url);
    else if (url.includes('youtube.com') || url.includes('youtu.be')) oembedUrl = 'https://www.youtube.com/oembed?url=' + encodeURIComponent(url) + '&format=json';
    else if (url.includes('instagram.com')) oembedUrl = 'https://graph.facebook.com/v19.0/instagram_oembed?url=' + encodeURIComponent(url);
    else if (url.includes('facebook.com')) oembedUrl = 'https://graph.facebook.com/v19.0/oembed_video?url=' + encodeURIComponent(url);
    let data = { titulo: '', autora: '', descripcion: '', video_original_url: url };
    if (oembedUrl) {
      const r = await fetch(oembedUrl);
      const j = await r.json();
      data.titulo = j.title || '';
      data.autora = j.author_name || '';
      data.descripcion = j.title || '';
      data.video_original_url = url;
    }
    // La receta (título, ingredientes, pasos) se guarda en ÑamÑam.
    // Si la usuaria borra el vídeo, se borra el vídeo, NO la receta.
    return {statusCode: 200, headers:{'Content-Type':'application/json'}, body: JSON.stringify(data)};
  } catch(e) {
    return {statusCode: 500, body: JSON.stringify({error: 'No se pudo traer del servidor, prueba con el enlace largo'})};
  }
};
