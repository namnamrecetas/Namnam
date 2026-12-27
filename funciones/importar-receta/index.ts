// supabase/functions/importar-receta/index.ts
// Edge Function de Ñam Ñam: importación AUTOMÁTICA de un enlace (TikTok,
// YouTube, Instagram, Facebook o web/blog). La usuaria pega el enlace y la
// función trae sola título, autor, ingredientes, pasos, foto y vídeo; ella
// solo revisa y guarda. Ingredientes/pasos salen de la descripción parseada
// o del JSON-LD; si la descripción no trae pasos, se proponen segmentando la
// transcripción de subtítulos (fiel a lo escuchado, marcados para revisar).
// Instagram (2026-12-18): la página pública completa del reel trae
// `video_versions` con el MP4 del CDN sin sesión; se devuelve la URL menor
// en `video_mp4_url` para que la APP lea el texto en pantalla en el móvil
// (OCR) cuando la descripción no trae pasos/ingredientes. Esta función no
// descarga el vídeo. Respaldo saveapi.org (2026-12-19, decisión de Yani):
// SOLO si Instagram no sirvió el MP4 (throttling de IP de datacenter) y
// faltan pasos o ingredientes, se pide la URL directa del CDN a saveapi
// con la clave del secreto SAVEAPI_KEY de Supabase (nunca en la app ni en
// el chat); solo sale la URL pública del reel. Caché en memoria por
// shortcode y tope diario por instancia (ver aplicarRespaldoSaveapi).
// El pegado manual es solo el último recurso honesto
// cuando la plataforma no deja leer nada. NO inventa ingredientes,
// cantidades ni pasos: lo que la fuente no dice, queda vacío y se avisa.
//
// Uso:  POST { "url": "https://..." }   o   GET ?url=https://...
// Respuesta: { ok:true, plataforma, titulo, autor, descripcion, ingredientes,
//   pasos, foto, video_url, video_mp4_url, fuente_url, texto_fuente,
//   transcripcion, estado:'listo'|'falta-algo'|'solo-enlace', avisos:[] }
// Fallos de extracción: { ok:false, error, plataforma, fuente_url } con 200
// (la app muestra el aviso honesto); 400 solo si falta la url o es inválida.
//
// Sin dependencias externas. Testeable en Node 24: las funciones puras se
// exportan y Deno.serve solo arranca si existe el global Deno.

export type Plataforma = 'tiktok' | 'youtube' | 'instagram' | 'facebook' | 'web';
export type Estado = 'listo' | 'falta-algo' | 'solo-enlace';

export interface Borrador {
  ok: true;
  plataforma: Plataforma;
  titulo: string;
  autor: string;
  descripcion: string;
  ingredientes: string[];
  pasos: string[];
  foto: string;
  video_url: string;
  // MP4 directo del CDN (solo Instagram, si la página pública lo trae o si
  // lo resolvió el respaldo saveapi): la app lo descarga en el navegador y
  // lee el texto en pantalla (OCR).
  video_mp4_url: string;
  // De dónde salió el MP4 ('' si no hay). La app puede ignorarlo; sirve
  // para diagnosticar si el respaldo está entrando.
  video_mp4_fuente?: 'instagram' | 'saveapi' | '';
  // 'copyright' si Instagram marca copyright_blocked y no sirve el
  // MP4 por ninguna via publica (motivo honesto en la app).
  video_bloqueado?: string;
  // Créditos de saveapi si su respuesta los trae (solo cuando se usó el
  // respaldo). Nunca contiene la clave.
  saveapi_creditos_usados?: number;
  saveapi_creditos_restantes?: number;
  fuente_url: string;
  texto_fuente: string;
  transcripcion: string;
  estado: Estado;
  avisos: string[];
  // v190: de donde salio el titulo (descripcion literal, hashtag de la
  // fuente, descriptivo de lo visto o sin titulo). La app solo pisa el
  // titulo de cache con descripcion/hashtag, nunca con un descriptivo.
  titulo_fuente?: 'descripcion' | 'hashtag' | 'descriptivo' | 'sin-titulo';
}

export interface ErrorImportacion {
  ok: false;
  error: string;
  plataforma: Plataforma;
  fuente_url: string;
}

export interface DescripcionParseada {
  titulo: string;
  ingredientes: string[];
  pasos: string[];
  texto_fuente: string;
  // true si los pasos salieron de partir texto corrido (no de una sección
  // explícita de pasos): la app debe pedir revisión.
  pasos_propuestos: boolean;
}

// Resultado parcial de un extractor puro. `subtitulo_url` es interno (puede
// ser una URL firmada): importarReceta la usa y NO la incluye en la respuesta.
export interface Parcial {
  plataforma: Plataforma;
  titulo: string;
  autor: string;
  descripcion: string;
  ingredientes: string[];
  pasos: string[];
  pasos_propuestos: boolean;
  pasos_desde_transcripcion: boolean;
  ingredientes_desde_transcripcion: boolean;
  foto: string;
  video_url: string;
  video_mp4_url: string;
  video_mp4_fuente: 'instagram' | 'saveapi' | '';
  video_bloqueado?: string;
  // '' = respaldo no intentado; el resto evita duplicar el aviso honesto
  // en parcialABorrador (el aviso concreto ya lo puso el respaldo).
  respaldo_video_estado: '' | 'ok' | 'sin-clave' | 'tope' | 'fallo';
  saveapi_creditos_usados?: number;
  saveapi_creditos_restantes?: number;
  fuente_url: string;
  texto_fuente: string;
  subtitulo_url: string;
  subtitulo_idioma: string;
  avisos: string[];
}

const UA_NAVEGADOR =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Agente de vista previa de enlaces de Meta: Instagram/Facebook le sirven los
// metadatos Open Graph públicos (título, descripción completa y foto) que al
// navegador sin sesión le esconden tras el muro de login. Es la vía pública
// pensada para compartir enlaces, sin token ni sesión.
const UA_VISTA_PREVIA_META = 'facebookexternalhit/1.1';
const UA_MOVIL =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const TIMEOUT_MS = 12000;
const LIMITE_BYTES = 2_000_000; // ~2 MB por respuesta
const MAX_REDIRECCIONES = 5;

const CABECERAS_CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'content-type, authorization, apikey, x-client-info, x-namnam-modo',
  'Access-Control-Max-Age': '86400',
};

// ---------------------------------------------------------------------------
// Texto: entidades, limpieza, emojis/hashtags
// ---------------------------------------------------------------------------

export function decodificarEntidades(s: string): string {
  if (!s) return '';
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_m, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ''; }
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

// Quita caracteres invisibles que meten TikTok/Instagram (word joiner, ZWSP…).
function quitarInvisibles(s: string): string {
  return s.replace(/[​-‏⁠﻿­]/g, '');
}

export function limpiarTexto(s: unknown): string {
  if (typeof s !== 'string') return '';
  return quitarInvisibles(decodificarEntidades(s.replace(/<[^>]*>/g, ' ')))
    .replace(/\s+/g, ' ')
    .trim();
}

function quitarHashtags(s: string): string {
  return s.replace(/#[\p{L}\p{N}_]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function quitarEmojis(s: string): string {
  return s
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .replace(/[️‍]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// v191: concordancia del nombre del plato. «Tostado en Air fryer»
// (visto en el movil de Yani) es «Tostada en Airfryer»: tostada es el
// sustantivo femenino del plato. Solo al principio del titulo (con
// articulo opcional); «Pan tostado» no se toca.
export function normalizarTituloPlato(titulo: string): string {
  return (titulo || '')
    .replace(/^((?:una?|la|el|las|los)\s+)?tostados\b/i,
      (_m, art) => `${art || ''}Tostadas`)
    .replace(/^((?:una?|la|el|las|los)\s+)?tostado\b/i,
      (_m, art) => `${art || ''}Tostada`)
    .replace(/\bair\s+fryer\b/gi, 'Airfryer')
    .replace(/\s+/g, ' ')
    .trim();
}

// Título desde la descripción: primera línea/frase, sin emojis ni hashtags,
// máx ~80 caracteres cortando por palabra. Nada inventado: es texto literal.
export function tituloDesdeDescripcion(desc: string): string {
  const texto = quitarInvisibles(desc || '').trim();
  if (!texto) return '';
  let candidato = '';
  // Caso "🍽️ Duelos y quebrantos 😮‍💨 Siguiendo con la serie…": si la
  // descripción empieza con emoji y hay otro emoji pronto, el título es lo
  // que va entre ambos.
  const sandwich = texto.match(
    /^\s*(?:\p{Extended_Pictographic}[️‍\p{Extended_Pictographic}\s]*?)([^\n.!?…]{3,80}?)\s*\p{Extended_Pictographic}/u,
  );
  if (sandwich) candidato = sandwich[1];
  if (!candidato) {
    const primeraLinea = texto.split('\n').map((l) => l.trim()).find(Boolean) || '';
    // Primera frase de la primera línea (corta en . ! ? …).
    const frase = primeraLinea.match(/^[^.!?…]+/)?.[0] || primeraLinea;
    candidato = frase;
  }
  candidato = candidato.replace(/^\S+\s+(?:el|on)\s+\w+\s+\d{1,2},?\s+\d{4}:\s*["“]?/i,'').replace(/["”]$/,'');
  // v189: «Kinder bueno Gigante, mi segundo gran viral y la receta...»
  // el plato va antes de la coma y lo demas es relato del creador.
  const coma = candidato.indexOf(',');
  if (coma > 0) {
    const antes = candidato.slice(0, coma).trim();
    const despues = candidato.slice(coma + 1).trim().toLowerCase();
    if (antes.split(/\s+/).length >= 2 && antes.split(/\s+/).length <= 6 &&
        /^(mi|la receta|el plato|una receta|un plato|os |te |se |es |fue|viral)/.test(despues)) {
      candidato = antes;
    }
  }
  candidato = quitarHashtags(quitarEmojis(candidato))
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:;,.·•|]+|[\s\-–—:;,.·•|]+$/g, '')
    .trim();
  if (/^(ingredientes|ingredients|pasos|preparación|elaboración)$/i.test(candidato)) return '';
  if (candidato.length > 80) {
    candidato = candidato.slice(0, 80).replace(/\s+\S*$/, '').trim();
  }
  return candidato.length >= 3 ? normalizarTituloPlato(candidato) : '';
}

// ¿Parece nombre de plato o es una frase/broma de la descripción?
// «Raro sería que me dijera otra cosa» no es un plato; «Patatas y
// salchichas en freidora de aire» sí, aunque sea largo. Señales de frase:
// pronombres, verbos conjugados de charla, preguntas y muletillas.
const PALABRAS_FRASE = new Set([
  'me', 'te', 'se', 'nos', 'os', 'le', 'les', 'lo', 'yo', 'tu', 'tú', 'él',
  'ella', 'esto', 'eso', 'que', 'qué', 'como', 'cómo', 'cuando', 'cuándo',
  'donde', 'dónde', 'porque', 'si', 'ya', 'no', 'es', 'son', 'está', 'estan',
  'están', 'sería', 'seria', 'dijera', 'dijese', 'quiero', 'quieres', 'puedes',
  'puedo', 'tienes', 'tengo', 'mira', 'mirad', 'prueba', 'probad', 'haz',
  'haced', 'queda', 'quedan', 'sale', 'salen', 'gusta', 'encanta', 'apetece',
  'traigo', 'enseño', 'cuento', 'digo', 'dice', 'dicen', 'hoy', 'ayer',
  'mañana', 'siempre', 'nunca', 'otra', 'otro', 'cosa', 'cosas', 'raro',
  'raros', 'guarda', 'guardad', 'comparte', 'compartid', 'sígueme', 'sigueme',
  'comenta', 'comentad', 'increíble', 'increible', 'riquísima', 'riquísima',
  'buenísima', 'buenisima', 'deliciosa', 'delicioso',
]);

// v156: gancho generico de red social («IDEA DE CENA RAPIDA Y
// SALUDABLE EN 10 MINUTOS», DasE5lYM-2r): no nombra el plato.
// Descripcion, hashtags, OCR y audio de ese reel tampoco lo nombran;
// el titulo sale despues de lo visto hacer, nunca del gancho.
export function esTituloGanchoGenerico(titulo: string): boolean {
  const t = (titulo || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (/^(idea|receta|plato|cena|comida|desayuno|merienda|almuerzo)\b/.test(t) &&
      !/\b(de|con)\s+(pollo|queso|jamon|huevo|huevos|patata|patatas|pasta|arroz|atun|salmon|ternera|cerdo|chocolate|limon|manzana|verduras?)\b/.test(t)) return true;
  if (/\ben \d+ minutos?\b/.test(t) && /\b(cena|comida|desayuno|merienda|receta|idea)\b/.test(t)) return true;
  if (/^(cena|comida|desayuno|merienda|receta) (rapida|facil|saludable|sana|nutritiva|express|viral)\b/.test(t)) return true;
  return false;
}

// Titulo descriptivo de lo leido/visto (forma + relleno principal +
// aparato si consta). No inventa nombre propio: describe el plato.
export function tituloDescriptivo(ingredientes: string[], pasos: string[], texto = ''): string {
  const ing = (ingredientes || []).join(' ').toLowerCase();
  const todo = `${ing} ${(pasos || []).join(' ')} ${texto}`.toLowerCase();
  const rellenos: string[] = [];
  for (const r of ['pulled pork', 'carne de cerdo', 'jamón', 'queso', 'pollo', 'atún', 'huevo', 'tomate', 'chorizo', 'bacon', 'espinacas', 'champiñones']) {
    const clave = r.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (ing.normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes(clave)) rellenos.push(r);
  }
  let forma = '';
  if (/teque/.test(todo)) forma = 'Tequeños';
  else if (/tostad[oa]s?\b/.test(todo) || (/rebanada de pan|pan brioche/.test(todo) && /huevo/.test(todo) && !/plieg|dobla|cierra/.test(todo))) forma = 'Tostada';
  else if (/🥪|s[aá]ndwich|pan de molde/.test(todo) && /plieg|dobla|cierra|pan de molde/.test(todo)) forma = 'Sándwiches de pan de molde';
  else if (/enroll|rollito/.test(todo)) forma = 'Rollitos';
  else if (/tapas? de empanada|empanadilla/.test(todo)) forma = 'Empanadillas';
  else if (/tortilla/.test(todo)) forma = 'Tortilla';
  else if (/\bpur[eé]\b/.test(todo) && /patata/.test(todo)) forma = 'Puré de patatas';
  else if (/patata/.test(ing)) forma = 'Patatas';
  else if (/pasta|macarr|espagueti/.test(ing)) forma = 'Pasta';
  else if (/arroz/.test(ing)) forma = 'Arroz';
  if (!forma) return '';
  const principales = rellenos.filter((r) => forma === 'Tostada' ? r !== 'tomate' : !['huevo', 'tomate'].includes(r)).slice(0, 2);
  let titulo = forma + (principales.length ? ` con ${principales.join(' y ')}` : '');
  if (/freidora de aire|air ?fryer/.test(todo)) titulo += ' en freidora de aire';
  return titulo;
}

export function pareceNombrePlato(titulo: string): boolean {
  const t = (titulo || '').trim();
  if (esTituloGanchoGenerico(t)) return false;
  if (t.length < 3) return false;
  if (/[?¿]/.test(t)) return false;
  const palabras = t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/).filter(Boolean);
  if (!palabras.length || palabras.length > 9) return false;
  // Una sola palabra de charla basta para sospechar frase, salvo que el
  // título sea muy corto (p. ej. «Noodles» no lleva ninguna).
  const deFrase = palabras.filter((p) => PALABRAS_FRASE.has(p)).length;
  if (deFrase >= 2) return false;
  if (deFrase === 1 && palabras.length >= 4) return false;
  return true;
}

// Título desde hashtags de plato: #bolitasdequeso -> «Bolitas de queso».
// Segmentación con vocabulario de cocina; nada inventado: son las palabras
// del propio hashtag de la fuente.
const VOCAB_PLATO = [
  'bolitas', 'bolita', 'croquetas', 'croqueta', 'albóndigas', 'albondigas',
  'tortilla', 'patatas', 'patata', 'queso', 'pollo', 'ternera', 'cerdo',
  'pescado', 'merluza', 'salmón', 'salmon', 'atún', 'atun', 'gambas',
  'huevos', 'huevo', 'natillas', 'flan', 'bizcocho', 'tarta', 'pastel',
  'galletas', 'galleta', 'pan', 'pizza', 'pasta', 'arroz', 'ensalada',
  'sopa', 'crema', 'puré', 'pure', 'lentejas', 'garbanzos', 'judías',
  'judias', 'fabada', 'cocido', 'paella', 'fideuá', 'fideua', 'empanadas',
  'empanada', 'empanadillas', 'buñuelos', 'bunuelos', 'churros', 'magdalenas',
  'muffins', 'brownie', 'brownies', 'cheesecake', 'tiramisú', 'tiramisu',
  'mousse', 'helado', 'kinder', 'bueno', 'gigante', 'tostadas', 'tostada', 'brioche', 'mozzarella', 'postre', 'postres', 'dulce', 'dulces', 'chocolate',
  'fresa', 'fresas', 'limón', 'limon', 'naranja', 'manzana', 'plátano',
  'platano', 'yogur', 'leche', 'nata', 'mantequilla', 'ajo', 'cebolla',
  'tomate', 'tomates', 'pimiento', 'pimientos', 'zanahoria', 'calabacín',
  'calabacin', 'berenjena', 'espinacas', 'brócoli', 'brocoli', 'coliflor',
  'champiñones', 'champinones', 'setas', 'jamón', 'jamon', 'chorizo',
  'tocino', 'bacon', 'salchichas', 'salchicha', 'carne', 'costillas',
  'alitas', 'muslos', 'pechuga', 'lomo', 'solomillo', 'bacalao', 'pulpo',
  'calamares', 'mejillones', 'almejas', 'marisco', 'verduras', 'verdura',
  'fruta', 'casero', 'casera', 'caseros', 'caseras', 'frito', 'frita',
  'fritos', 'fritas', 'horno', 'plancha', 'salsa', 'relleno', 'rellena',
  'rellenos', 'rellenas', 'gratinado', 'gratinada', 'crujiente',
  'crujientes', 'cremoso', 'cremosa', 'jugoso', 'jugosa', 'fácil', 'facil',
  'rápido', 'rapido', 'rápida', 'rapida', 'saludable', 'ligero', 'ligera',
  'de', 'con', 'y', 'en', 'a', 'al', 'la', 'el', 'los', 'las',
];
const HASHTAGS_GENERICOS = new Set([
  'receta', 'recetas', 'cocina', 'cocinando', 'food', 'foodie', 'foodporn',
  'instafood', 'viral', 'fyp', 'parati', 'foryou', 'comida', 'comidas',
  'chef', 'cocinar', 'recetasfaciles', 'recetafacil', 'cocinafacil',
  'comidacasera', 'hechoencasa', 'yummy', 'delicious', 'tasty', 'reels',
  'instagram', 'tiktok', 'españa', 'espana', 'madrid', 'saludable',
]);

function segmentarHashtag(tag: string): string[] | null {
  const s = tag.toLowerCase();
  const memo = new Map<number, string[] | null>();
  const buscar = (i: number): string[] | null => {
    if (i === s.length) return [];
    if (memo.has(i)) return memo.get(i) ?? null;
    let mejor: string[] | null = null;
    for (const w of VOCAB_PLATO) {
      if (s.startsWith(w, i)) {
        const resto = buscar(i + w.length);
        if (resto !== null) {
          const cand = [w, ...resto];
          if (!mejor || cand.length < mejor.length) mejor = cand;
        }
      }
    }
    memo.set(i, mejor);
    return mejor;
  };
  return buscar(0);
}

export function tituloDesdeHashtags(texto: string): string {
  const tags = [...(texto || '').matchAll(/#([\p{L}\p{N}_]+)/gu)]
    .map((m) => m[1].replace(/_/g, '').toLowerCase());
  let mejor: { titulo: string; puntos: number } | null = null;
  for (const tag of tags) {
    if (HASHTAGS_GENERICOS.has(tag) || tag.length < 4) continue;
    const partes = segmentarHashtag(tag);
    if (!partes || !partes.length) continue;
    const sustantivos = partes.filter((p) => !['de', 'con', 'y', 'en', 'a', 'al', 'la', 'el', 'los', 'las'].includes(p));
    if (!sustantivos.length) continue;
    // Compuesto con conector (bolitas de queso) > dos palabras > una.
    const puntos = (partes.length >= 3 ? 30 : partes.length === 2 ? 20 : 10) +
      sustantivos.length;
    if (!mejor || puntos > mejor.puntos) {
      const titulo = partes.join(' ');
      mejor = { titulo: titulo.charAt(0).toUpperCase() + titulo.slice(1), puntos };
    }
  }
  return mejor?.titulo || '';
}

// ---------------------------------------------------------------------------
// Seguridad SSRF: solo http/https públicos
// ---------------------------------------------------------------------------

function esIpv4Privada(host: string): boolean | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([a, b, Number(m[3]), Number(m[4])].some((n) => n > 255)) return true;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||               // link-local / metadata cloud
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||  // benchmarking
    a >= 224                                  // multicast / reservado
  );
}

export function esHostPrivado(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' || host.endsWith('.localhost') ||
    host.endsWith('.local') || host.endsWith('.internal') ||
    host.endsWith('.intranet') || host.endsWith('.home') ||
    host === 'metadata.google.internal' || host === 'instance-data' ||
    !host.includes('.') // nombre suelto de intranet, no un dominio público
  ) return true;
  const v4 = esIpv4Privada(host);
  if (v4 !== null) return v4;
  if (host.includes(':')) { // IPv6
    if (host === '::1' || host === '::') return true;
    if (/^fe[89ab]/.test(host)) return true;        // link-local fe80::/10
    if (/^f[cd]/.test(host)) return true;           // unique-local fc00::/7
    const mapeada = host.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapeada) return esIpv4Privada(mapeada[1]) === true;
    return false;
  }
  return false;
}

// Devuelve la URL si es http/https pública y sin credenciales; si no, null.
export function validarUrlSegura(entrada: unknown): URL | null {
  if (typeof entrada !== 'string' || !entrada.trim()) return null;
  let url: URL;
  try {
    url = new URL(entrada.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (esHostPrivado(url.hostname)) return null;
  return url;
}

export function detectarPlataforma(url: URL | string): Plataforma {
  let host = '';
  try {
    host = (typeof url === 'string' ? new URL(url) : url).hostname.toLowerCase();
  } catch {
    return 'web';
  }
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) return 'tiktok';
  if (
    host === 'youtube.com' || host.endsWith('.youtube.com') ||
    host === 'youtu.be' || host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube-nocookie.com')
  ) return 'youtube';
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
  if (
    host === 'facebook.com' || host.endsWith('.facebook.com') ||
    host === 'fb.watch' || host === 'fb.com' || host.endsWith('.fb.com')
  ) return 'facebook';
  return 'web';
}

// ---------------------------------------------------------------------------
// Fetch seguro: timeout, límite de tamaño, redirecciones validadas una a una
// ---------------------------------------------------------------------------

export interface RespuestaSegura {
  urlFinal: string;
  status: number;
  texto: string;
  truncado: boolean;
}

type FetchImpl = typeof fetch;

async function leerConLimite(res: Response, limite: number): Promise<{ texto: string; truncado: boolean }> {
  const cuerpo = res.body as ReadableStream<Uint8Array> | null;
  if (!cuerpo || typeof cuerpo.getReader !== 'function') {
    const texto = await res.text();
    return { texto: texto.slice(0, limite), truncado: texto.length > limite };
  }
  const lector = cuerpo.getReader();
  const decodificador = new TextDecoder('utf-8', { fatal: false });
  // Partes + join final: concatenar en cada chunk copia todo lo leído
  // una y otra vez (CPU, la causa probable del HTTP 546).
  const partes: string[] = [];
  let bytes = 0;
  let truncado = false;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    if (!value) continue;
    bytes += value.byteLength;
    if (bytes > limite) {
      const permitido = value.byteLength - (bytes - limite);
      if (permitido > 0) partes.push(decodificador.decode(value.subarray(0, permitido), { stream: true }));
      truncado = true;
      try { await lector.cancel(); } catch { /* ya cerrado */ }
      break;
    }
    partes.push(decodificador.decode(value, { stream: true }));
  }
  partes.push(decodificador.decode());
  return { texto: partes.join(''), truncado };
}

export async function fetchSeguro(
  entrada: string,
  opciones: { fetchImpl?: FetchImpl; timeoutMs?: number; limiteBytes?: number; accept?: string; userAgent?: string } = {},
): Promise<RespuestaSegura> {
  const fetchImpl = opciones.fetchImpl || fetch;
  const limite = opciones.limiteBytes ?? LIMITE_BYTES;
  let actual = validarUrlSegura(entrada);
  if (!actual) throw new Error('Esa dirección no es válida o no es pública.');
  for (let salto = 0; salto <= MAX_REDIRECCIONES; salto++) {
    const control = new AbortController();
    const temporizador = setTimeout(() => control.abort(), opciones.timeoutMs ?? TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchImpl(actual.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: control.signal,
        headers: {
          'User-Agent': opciones.userAgent || UA_NAVEGADOR,
          'Accept-Language': 'es-ES,es;q=0.9,en;q=0.5',
          'Accept': opciones.accept ||
            'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
        },
      });
    } catch (e) {
      const nombre = (e as Error)?.name;
      throw new Error(
        nombre === 'AbortError'
          ? 'La página tardó demasiado en responder (más de 12 segundos).'
          : 'No se pudo conectar con esa página.',
      );
    } finally {
      clearTimeout(temporizador);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const destino = res.headers.get('location');
      try { await res.body?.cancel(); } catch { /* sin cuerpo */ }
      if (!destino) throw new Error('La página redirige a un sitio sin dirección.');
      if (salto === MAX_REDIRECCIONES) throw new Error('Ese enlace redirige demasiadas veces.');
      let siguiente: URL;
      try {
        siguiente = new URL(destino, actual);
      } catch {
        throw new Error('La página redirige a una dirección no válida.');
      }
      // Cada salto se valida igual que la URL inicial (anti-SSRF).
      if (!validarUrlSegura(siguiente.toString())) {
        throw new Error('Ese enlace redirige a una dirección no pública y no se ha seguido.');
      }
      actual = siguiente;
      continue;
    }
    const { texto, truncado } = await leerConLimite(res, limite);
    return { urlFinal: actual.toString(), status: res.status, texto, truncado };
  }
  throw new Error('Ese enlace redirige demasiadas veces.');
}

// ---------------------------------------------------------------------------
// Parser de descripción (fidelidad: solo lo que dice la fuente)
// ---------------------------------------------------------------------------

// Raíces de verbos de cocina (es + algo de en) para reconocer preparación.
const VERBOS_COCINA = [
  'pel', 'cort', 'añad', 'anad', 'mezcl', 'cocin', 'freí', 'frei', 'horne',
  'bat', 'herv', 'calent', 'ech', 'vert', 'remov', 'salte', 'dor', 'tap',
  'repos', 'serv', 'emplat', 'troce', 'pic', 'rall', 'sazon', 'salpiment',
  'escurr', 'rehog', 'sofr', 'sud', 'tir', 'guis', 'gratin', 'amas',
  'pon', 'dej', 'volte', 'asa', 'cog', 'agreg', 'junt', 'llev', 'coloc',
  'desmenuz', 'coron', 'aplast', 'unt', 'extend', 'repart', 'sumerg',
  'dar la vuelta', 'damos la vuelta', 'vuelta y vuelta', 'cuaj', 'fund',
  'derret', 'incorpor', 'precalent', 'engras', 'enharin', 'reboz', 'marin',
  'add', 'mix', 'cook', 'bake', 'fry', 'stir', 'pour', 'heat', 'chop',
  'whisk', 'boil', 'simmer', 'season', 'serve',
];

function contarVerbosCocina(texto: string): number {
  // Raíces a principio de palabra: "pel" casa pelando/pelamos, pero no
  // debe casar dentro de otra palabra ("españolas", "hecho"…).
  const palabras = texto.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  const t = ' ' + texto.toLowerCase() + ' ';
  let n = 0;
  for (const v of VERBOS_COCINA) {
    if (v.includes(' ')) { if (t.includes(v)) n++; }
    else if (palabras.some((p) => p.startsWith(v))) n++;
  }
  return n;
}

// ¿Este texto corrido parece preparación (y no charla / publicidad)?
export function parecePreparacion(texto: string): boolean {
  const verbos = contarVerbosCocina(texto);
  if (verbos >= 2) return true;
  if (verbos >= 1 && /(\d+\s*(min|hora|seg)|°|grados|fuego|horno|sartén|freidora)/i.test(texto)) return true;
  return false;
}

const CAB_INGREDIENTES = ['ingredientes', 'ingredients', 'ingrediente'];
const CAB_PASOS = [
  'paso a paso', 'modo de preparación', 'modo de preparacion', 'cómo se hace',
  'como se hace', 'preparación', 'preparacion', 'elaboración', 'elaboracion',
  'instrucciones', 'instructions', 'directions', 'preparation', 'method',
  'pasos', 'steps', 'para hacerlos', 'para hacerlo', 'para hacerlas',
  'para hacerla', 'cómo hacerlo', 'como hacerlo', 'cómo hacerlos',
  'como hacerlos',
];

// Busca una cabecera de sección ("Ingredientes:", "Ingredientes para 2
// personas:", "PREPARACIÓN" en su línea, "Cómo se hace:"…) a partir de `desde`.
// Devuelve dónde empieza la cabecera y dónde empieza el contenido.
function buscarCabecera(
  texto: string,
  nombres: string[],
  desde = 0,
): { inicio: number; contenido: number } | null {
  const patron = new RegExp(
    // Tras salto, fin de frase, emoji o simple espacio ("😍 Ingredientes:").
    '(?:^|[\\s\\p{Extended_Pictographic}])(' +
      nombres.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') +
      ')\\b([^\\n:]{0,40})?:',
    'iu',
  );
  const resto = texto.slice(desde);
  const m = resto.match(patron);
  if (m && m.index !== undefined) {
    return { inicio: desde + m.index, contenido: desde + m.index + m[0].length };
  }
  // Cabecera sin dos puntos, sola en su línea.
  const patronLinea = new RegExp(
    '(?:^|\\n)\\s*(' +
      nombres.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') +
      ')\\s*(?:\\([^)\\n]{0,40}\\))?\\s*(?=\\n|$)',
    'i',
  );
  const m2 = resto.match(patronLinea);
  if (m2 && m2.index !== undefined) {
    return { inicio: desde + m2.index, contenido: desde + m2.index + m2[0].length };
  }
  return null;
}

// Frases que suelen cerrar una descripción (no son pasos ni ingredientes).
const ES_CIERRE = /^(sígueme|sigueme|seguime|guarda|guárdate|guardate|guárdala|guardala|comparte|mándaselo|mandaselo|mándasela|mandasela|suscríbete|suscribete|follow|save this|link en|enlace en|más recetas|mas recetas|espero que|que aproveche|¡?buen provecho|a disfrutar|disfruta|¡?tach|\*?publi|y a ti\b|✄)/i;

// v107: gancho social en CUALQUIER posicion de la frase (pregunta,
// imperativo social, llamada a comentar/seguir). Nunca es ingrediente
// ni paso, aunque venga tras la lista sin cabecera de pasos:
// «Guardate la receta porque te va a flipar», «Contame con que
// salsita los acompanarias, te leo», «dime en comentarios...».
const ES_GANCHO =
  /(gu[aá]rdate|gu[aá]rdala|guardate|guardala|guarda (esta|la) receta|s[ií]gueme|seguime|suscr[ií]bete|m[aá]ndaselo|m[aá]ndasela|mandaselo|mandasela|comparte|contame|cu[eé]ntame|dime en (los )?comentarios|en los comentarios|te leo|os leo|te va a flipar|vas a flipar|flipar|dale (a )?me gusta|link en|enlace en|los precios est[aá]n en el v[ií]deo|puede(n)? variar seg[uú]n la zona|estoy usando mi nueva|no te pierdas|para no perderte|etiqueta a|menciona a)/i;
export function esGanchoSocial(s: string): boolean {
  return ES_CIERRE.test((s || '').trim()) || ES_GANCHO.test(s || '');
}
// Paso numerado con ordinal o numero: «1o 14 minutos...», «2a ...»,
// «1. ...», «Paso 1: ...». Cierra el bloque de ingredientes.
const RE_PASO_NUMERADO =
  /^(?:paso\s*)?\d{1,2}\s*(?:º|ª|°|[.)\-:])\s+\S/i;
export function esPasoNumerado(s: string): boolean {
  return RE_PASO_NUMERADO.test((s || '').trim());
}
function quitarNumeroPaso(s: string): string {
  return s.replace(/^(?:paso\s*)?\d{1,2}\s*(?:º|ª|°|[.)\-:])\s+/i, '')
    .trim();
}


// v181 (DQ2GWfuDaQP 2026-12-27): lineas cortas de preparacion tras
// la lista, sin cabecera de pasos («Mezclamos el pollo con los
// quesos y la cebolla», «Rellenamos», «Cerramos y moldeamos
// haciendolo mas fino»), entraban como ingredientes y la puerta
// pedia sus cantidades. Verbo de cocina al principio = paso,
// nunca ingrediente. «Mezcla de quesos» (sustantivo + de) no.
const RE_VERBO_INICIO =
  /^(mezcl|rellen|cerr|molde|añad|anad|pon|ech|vert|cocin|horne|fre|bat|pel|cort|pic|troce|rall|calent|herv|remov|salte|dor|tap|repos|serv|emplat|escurr|rehog|sofr|amas|extend|unt|repart|incorpor|precalent|engras|enharin|reboz|marin|gratin|cuaj|fund|derret|aplast|desmenuz|coloc|agreg|junt|llev|volte|enroll|dobla|forma|haz|deja|mete|saca|retira|reserva|prueba|ajusta)(amos|áis|ais|ando|iendo|ar|er|ir|ad|ed|id|an|en|a|e)?$/i;
// v184 (salsas): cabecera sin dos puntos («Paso a paso en el
// video») cierra la lista, nunca es ingrediente; fragmento de
// titulo OCR en mayusculas («Be SALSA BRAV») tampoco.
export function esCabeceraSeccion(s: string): boolean {
  const x = (s || '').toLowerCase().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').trim();
  return /^(paso a paso|modo de preparacion|como se hace|preparacion|elaboracion|instrucciones|ingredientes)\b/.test(x) &&
    !/\d/.test(x);
}
export function esFragmentoTitulo(s: string): boolean {
  const x = s || '';
  if (/\d/.test(x)) return false;
  const palabras = x.split(/\s+/).filter(Boolean);
  if (palabras.length < 2) return false;
  const letras = x.replace(/[^A-Za-zÀ-ÿ]/g, '');
  const mayus = x.replace(/[^A-ZÀ-Þ]/g, '');
  return letras.length >= 4 && mayus.length / letras.length >= 0.6 &&
    palabras.some((w) => {
      const y = w.replace(/[^A-Za-zÀ-ÿ]/g, '');
      return y.length >= 4 && y === y.toUpperCase();
    });
}
export function esLineaPreparacion(s: string): boolean {
  const limpio = limpiarLineaIngrediente(s || '');
  const palabras = limpio.split(/\s+/).filter(Boolean);
  if (!palabras.length) return false;
  const primera = palabras[0].toLowerCase().replace(/[^\p{L}]/gu, '');
  if (!RE_VERBO_INICIO.test(primera)) return false;
  if (palabras.length >= 2 && /^(de|con|para)$/i.test(palabras[1])) return false;
  // 1a persona plural («Rellenamos») es paso aunque vaya sola;
  // imperativo/infinitivo exige frase (>=3 palabras).
  if (/(amos|áis|ais)$/i.test(primera)) return true;
  return palabras.length >= 3;
}

function limpiarLineaIngrediente(s: string): string {
  return quitarHashtags(quitarInvisibles(s))
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s;,.]+$/g, '')
    .trim();
}

// Inicios típicos de frase de preparación pegados tras el último ingrediente
// sin punto: "🔸Aceite Empezamos pelando y cortando las patatas. …"
const INICIO_PASO_PEGADO =
  /\s(Empezamos|Comenzamos|Primero|Ahora|Luego|Después|Despues|Seguidamente|A continuación|Por último|Por ultimo|Finalmente|Mezclamos|Añadimos|Anadimos|Ponemos|Cocinamos|Pelamos|Cortamos|Echamos|Vertemos|Calentamos|Batimos|Freímos|Freimos|Horneamos|Servimos|Emplatamos)\b/;

// Separa de un candidato a ingrediente un texto de preparación pegado.
// Devuelve [ingrediente, restoPreparacion].
function separarPreparacionPegada(candidato: string): [string, string] {
  const texto = candidato.trim();
  // "Aceite Empezamos pelando…" (sin punto): cabeza corta + inicio de paso.
  // Va primero: si no, el corte por el primer punto se tragaría la primera
  // frase de preparación dentro del ingrediente.
  const pegado = texto.match(INICIO_PASO_PEGADO);
  if (pegado && pegado.index !== undefined && pegado.index > 0) {
    const cabeza = texto.slice(0, pegado.index).trim();
    const resto = texto.slice(pegado.index + 1).trim();
    if (cabeza.split(/\s+/).length <= 5 && resto.length > 30 && parecePreparacion(resto)) {
      return [cabeza, resto];
    }
  }
  // "Aceite. Empezamos pelando…" (con punto): la cabeza no debe contener ya
  // verbos de cocina (sería la primera frase de preparación, no ingrediente).
  const conPunto = texto.match(/^([^.!?]{1,60})[.!?]\s+(.+)$/s);
  if (
    conPunto && parecePreparacion(conPunto[2]) && conPunto[2].length > 25 &&
    contarVerbosCocina(conPunto[1]) === 0
  ) {
    return [conPunto[1].trim(), conPunto[2].trim()];
  }
  return [texto, ''];
}

const VIÑETAS_INLINE = /[🔸🔹▪▸►✓✔✅👉➡⚡☑]/u;

// v107: linea compuesta de ingredientes: «Patatas con aove, sal, ajo
// en polvo, pimienta negra y pimenton dulce» -> 6 ingredientes. Solo
// si hay >=3 segmentos por comas, cortos y sin verbos de cocina (una
// coletilla «, rallado» no parte nada).
function partirIngredienteCompuesto(candidato: string): string[] {
  if (!candidato.includes(',')) return [candidato];
  const trozos = candidato.split(',').map((t) => t.trim())
    .filter(Boolean);
  if (trozos.length < 3) return [candidato];
  if (!trozos.every((t) => t.split(/\s+/).length <= 5 &&
      contarVerbosCocina(t) === 0 && !/[.!?]$/.test(t))) {
    return [candidato];
  }
  const salida: string[] = [];
  trozos.forEach((t, i) => {
    let partes = [t];
    if (i === 0 && /\s+con\s+/i.test(t)) {
      const con = t.split(/\s+con\s+/i).map((x) => x.trim())
        .filter(Boolean);
      if (con.length === 2 &&
          con.every((x) => x.split(/\s+/).length <= 4)) partes = con;
    }
    if (i === trozos.length - 1 && /\s+y\s+/i.test(t)) {
      const y = t.split(/\s+y\s+/i).map((x) => x.trim()).filter(Boolean);
      if (y.length === 2 &&
          y.every((x) => x.split(/\s+/).length <= 4)) partes = y;
    }
    partes.forEach((p) => salida.push(p));
  });
  return salida.length >= 3 ? salida : [candidato];
}

// Extrae ingredientes de un bloque. Devuelve también el texto corrido que
// sobra tras la lista (posible preparación) y los pasos numerados que
// cierran el bloque (v107: «1o ... 2o ...» sin cabecera de pasos).
function extraerIngredientesDeBloque(bloque: string): { ingredientes: string[]; sobrante: string; pasos: string[] } {
  const ingredientes: string[] = [];
  const sobrantes: string[] = [];
  const pasos: string[] = [];
  const texto = quitarInvisibles(bloque).trim();
  if (!texto) return { ingredientes, sobrante: '', pasos };

  const hayViñetas =
    VIÑETAS_INLINE.test(texto) || /(?:^|\n)\s*[•·\-–—*]\s+\S/.test(texto) ||
    /\s[•·]\s+\S/.test(texto);

  let candidatos: string[] = [];
  if (hayViñetas) {
    candidatos = texto
      .replace(/[🔸🔹▪▸►✓✔✅👉➡⚡☑]️?/gu, '\n')
      .replace(/(?:^|\n)\s*[•·\-–—*]\s+/g, '\n')
      .replace(/\s[•·]\s+/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } else {
    const lineas = texto.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lineas.length === 1 && lineas[0].includes(',') && !/[.!?]/.test(lineas[0])) {
      const trozos = lineas[0].split(',').map((t) => t.trim()).filter(Boolean);
      if (trozos.length >= 2 && trozos.every((t) => t.length <= 45)) candidatos = trozos;
      else candidatos = lineas;
    } else {
      candidatos = lineas;
    }
  }

  // v107: una vez cerrado el bloque (preparacion/gancho), solo se
  // rescatan pasos numerados o de coccion con tiempo/temperatura;
  // el resto (tips largos, promos, preguntas) no entra en la receta.
  let cerrado = false;
  for (const bruto of candidatos) {
    let candidato = bruto.trim();
    if (/^(#[\p{L}\p{N}_]+\s*)+$/u.test(candidato)) break;
    if (esPasoNumerado(candidato)) {
      cerrado = true;
      const paso = quitarNumeroPaso(
        limpiarLineaIngrediente(candidato));
      if (paso && !esGanchoSocial(paso)) pasos.push(paso);
      continue;
    }
    if (esGanchoSocial(candidato) || candidato.endsWith('?')) {
      cerrado = true;
      continue;
    }
    const limpioPrevio = limpiarLineaIngrediente(candidato);
    const esCoccion = limpioPrevio.split(/\s+/).length >= 4 &&
      /(horno|air\s?fryer|freidora|microondas|sartén|sarten|cazuela|fuego)/i
        .test(limpioPrevio) &&
      /(\d+\s*(min|°|grados|horas?)|llevar al|meter|hornear|cocinar)/i
        .test(limpioPrevio);
    if (esCoccion) {
      cerrado = true;
      if (!pasos.includes(limpioPrevio)) pasos.push(limpioPrevio);
      continue;
    }
    if (esCabeceraSeccion(candidato) ||
        esFragmentoTitulo(candidato)) {
      cerrado = true;
      continue;
    }
    if (esLineaPreparacion(candidato)) {
      cerrado = true;
      const paso = limpiarLineaIngrediente(candidato);
      if (paso && !pasos.includes(paso)) pasos.push(paso);
      continue;
    }
    if (cerrado) continue;
    const [ing, resto] = separarPreparacionPegada(candidato);
    candidato = limpiarLineaIngrediente(ing);
    if (resto) { sobrantes.push(resto); cerrado = true; }
    if (!candidato) continue;
    if (candidato.length > 90 && /[.!?]/.test(candidato)) {
      // Parrafo (tip/promo): cierra la lista, no es ingrediente ni
      // paso propuesto (el texto queda en texto_fuente).
      cerrado = true;
      continue;
    }
    if (candidato.length > 140) { cerrado = true; continue; }
    partirIngredienteCompuesto(candidato).forEach((p) => {
      const limpio = limpiarLineaIngrediente(p);
      if (limpio && !esGanchoSocial(limpio)) ingredientes.push(limpio);
    });
  }
  return { ingredientes, sobrante: sobrantes.join(' ').trim(), pasos };
}

// Parte un texto en frases (pasos propuestos desde texto corrido).
function partirEnFrases(texto: string): string[] {
  const limpio = quitarHashtags(quitarInvisibles(texto))
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!limpio) return [];
  const frases = limpio.match(/[^.!?…]+(?:[.!?…]+|$)/g) || [limpio];
  return frases
    .map((f) => f.trim())
    .filter((f) => f.length >= 4 && !f.endsWith('?') &&
      !esGanchoSocial(f));
}

// Pasos desde un bloque: numerados ("1. … 2. …"), por líneas o por frases.
export function parsePasos(bloque: string): string[] {
  let texto = quitarInvisibles(bloque || '').trim();
  if (!texto) return [];
  // Cortar en el bloque final de hashtags.
  texto = texto.replace(/\n\s*(#[\p{L}\p{N}_]+\s*)+$/u, '').trim();
  // Cortar párrafos finales de cierre social tras línea en blanco.
  const parrafos = texto.split(/\n\s*\n/);
  while (parrafos.length > 1 && ES_CIERRE.test(parrafos[parrafos.length - 1].trim())) {
    parrafos.pop();
  }
  texto = parrafos.join('\n\n').trim();

  // Numerados: "1. …", "1) …", "1o …", "2a …", "Paso 1: …".
  const numerados = texto
    .split(/(?:^|\n)\s*(?:paso\s*)?\d{1,2}\s*(?:º|ª|°|[.)\-:])\s+/i)
    .map((p) => p.trim()).filter(Boolean);
  const hayNumeracion =
    /(?:^|\n)\s*(?:paso\s*)?1\s*(?:º|ª|°|[.)\-:])\s+/i.test(texto) &&
    /(?:^|\n)\s*(?:paso\s*)?2\s*(?:º|ª|°|[.)\-:])\s+/i.test(texto);
  let pasos: string[];
  if (hayNumeracion && numerados.length >= 2) {
    pasos = numerados;
  } else {
    const lineas = texto.split('\n').map((l) => l.trim()).filter(Boolean)
      .filter((l) => !/^(#[\p{L}\p{N}_]+\s*)+$/u.test(l) &&
        !esGanchoSocial(l));
    if (lineas.length >= 2 && lineas.every((l) => l.length <= 400)) {
      pasos = lineas;
    } else {
      pasos = partirEnFrases(texto);
    }
  }
  return pasos
    .map((p) => quitarHashtags(p).replace(/^[\s🔸🔹▪▸►•·\-–—*✓✔✅👉➡]+/u, '')
      .replace(/\s+/g, ' ').replace(/[\s;]+$/g, '').trim())
    .filter((p) => p.length >= 4 && !esGanchoSocial(p) &&
      !/\?\s*[^\p{L}\p{N}]*$/u.test(p) && !p.startsWith('¿'));
}

// Parser principal de descripciones (TikTok/YouTube/Instagram/web OG).
// Solo recoge lo que la fuente dice: sin sección de ingredientes no se
// inventa la lista, y el texto corrido solo se propone como pasos si parece
// preparación; si no, pasos=[] y todo queda en texto_fuente para revisar.
export function parseDescripcion(desc: string): DescripcionParseada {
  const textoFuente = quitarInvisibles(desc || '').trim();
  const resultado: DescripcionParseada = {
    titulo: tituloDesdeDescripcion(textoFuente),
    ingredientes: [],
    pasos: [],
    texto_fuente: textoFuente,
    pasos_propuestos: false,
  };
  if (!textoFuente) return resultado;

  const cabIng = buscarCabecera(textoFuente, CAB_INGREDIENTES);
  const cabPasos = buscarCabecera(textoFuente, CAB_PASOS);

  if (cabIng) {
    const finIng = cabPasos && cabPasos.inicio > cabIng.inicio
      ? cabPasos.inicio
      : textoFuente.length;
    const bloqueIng = textoFuente.slice(cabIng.contenido, finIng);
    const { ingredientes, sobrante, pasos: pasosBloque } =
      extraerIngredientesDeBloque(bloqueIng);
    resultado.ingredientes = ingredientes;
    if (cabPasos && cabPasos.inicio > cabIng.inicio) {
      resultado.pasos = parsePasos(textoFuente.slice(cabPasos.contenido));
    } else if (pasosBloque.length) {
      resultado.pasos = pasosBloque;
    } else if (sobrante && parecePreparacion(sobrante)) {
      resultado.pasos = partirEnFrases(sobrante);
      resultado.pasos_propuestos = resultado.pasos.length > 0;
    }
    return resultado;
  }

  // Sin cabecera de ingredientes: lista de viñetas cortas y sin verbos de
  // cocina al principio puede ser la lista (conservador: ≥3 y cortas).
  const lineasViñeta = textoFuente.split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[🔸🔹▪▸►•·\-–—*✓✔✅👉➡]\s*\S/u.test(l));
  if (lineasViñeta.length >= 3) {
    const limpias = lineasViñeta.map(limpiarLineaIngrediente)
      .filter((l) => l && !esGanchoSocial(l));
    const cortas = limpias.filter((l) => l.length <= 70 && !/[.!?]$/.test(l));
    if (cortas.length >= 3 && cortas.length >= limpias.length - 1) {
      resultado.ingredientes = cortas;
    }
  }

  if (cabPasos) {
    resultado.pasos = parsePasos(textoFuente.slice(cabPasos.contenido));
  } else {
    // Lista numerada suelta (1. … 2. …) sin cabecera: son pasos declarados.
    const numerados = textoFuente
      .match(/(?:^|\n)\s*\d{1,2}\s*(?:º|ª|°|[.)])\s+\S/g);
    if (numerados && numerados.length >= 2) {
      const inicio = textoFuente
        .search(/(?:^|\n)\s*1\s*(?:º|ª|°|[.)])\s+\S/);
      if (inicio >= 0) resultado.pasos = parsePasos(textoFuente.slice(inicio));
    }
  }
  return resultado;
}

// ---------------------------------------------------------------------------
// Subtítulos: VTT / SRT / timedtext json3 / timedtext XML -> texto corrido
// ---------------------------------------------------------------------------

export function limpiarSubtitulos(bruto: string): string {
  const texto = (bruto || '').trim();
  if (!texto) return '';
  // timedtext fmt=json3: { events: [{ segs: [{ utf8 }] }] }
  if (texto.startsWith('{')) {
    try {
      const datos = JSON.parse(texto) as { events?: { segs?: { utf8?: string }[] }[] };
      if (Array.isArray(datos.events)) {
        const partes: string[] = [];
        for (const ev of datos.events) {
          for (const seg of ev.segs || []) {
            if (seg.utf8) partes.push(seg.utf8);
          }
        }
        return decodificarEntidades(partes.join(''))
          .replace(/\s+/g, ' ').trim();
      }
    } catch { /* sigue como VTT/XML */ }
  }
  // timedtext XML: <text start=".." dur="..">…</text>
  if (texto.includes('<text')) {
    const partes = [...texto.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)]
      .map((m) => decodificarEntidades(m[1].replace(/<[^>]*>/g, '')));
    if (partes.length) return partes.join(' ').replace(/\s+/g, ' ').trim();
  }
  // WebVTT / SRT
  const lineas: string[] = [];
  for (const lineaCruda of texto.split(/\r?\n/)) {
    const linea = lineaCruda.trim();
    if (!linea) continue;
    if (/^WEBVTT/i.test(linea) || /^NOTE\b/.test(linea) || /^STYLE\b/.test(linea)) continue;
    if (linea.includes('-->')) continue;
    if (/^\d+$/.test(linea)) continue; // id de cue / número SRT
    const limpia = decodificarEntidades(linea.replace(/<[^>]*>/g, ''))
      .replace(/\s+/g, ' ').trim();
    if (!limpia) continue;
    // Subtítulos automáticos "rodantes": no repetir la línea anterior ni
    // una línea contenida en la anterior.
    const anterior = lineas[lineas.length - 1];
    if (anterior && (anterior === limpia || anterior.endsWith(limpia))) continue;
    lineas.push(limpia);
  }
  return lineas.join(' ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Pasos propuestos desde la transcripción de subtítulos
// ---------------------------------------------------------------------------
// Cuando la descripción no trae pasos, la importación automática los propone
// segmentando lo escuchado: frases/cláusulas de preparación, tal cual se
// dijeron (sin corregir errores del subtítulo automático ni inventar nada),
// quitando intro, preguntas y llamadas a seguir/comentar. Van marcados como
// propuestos para que la usuaria los revise antes de guardar.

const ES_CTA_O_INTRO =
  /(sígueme|sigueme|seguime|suscríbete|suscribete|guarda (esta|la) receta|gu[aá]rdate|guardate|comparte|m[aá]ndaselo|m[aá]ndasela|contame|cu[eé]ntame|dime en (los )?comentarios|en los comentarios|ponerme en los comentarios|qué receta (hacemos|queréis|quereis)|te leo|os leo|te va a flipar|vas a flipar|link en (la )?bio|enlace en|dale a me gusta|bienvenid|en este vídeo|en este video|si te gustan|quédate|quedate)/i;

// Frases que hablan de lo que NO se hizo / se suele hacer: no son pasos de
// esta receta (p. ej. "se suele echar sesos, pero no había en la carnicería").
const ES_NO_PASO =
  /(se suele|no había|no habia|no tenía|no tenia|no me apetecía|no me apetecia|la próxima vez|la proxima vez|otro día|otro dia)/i;

function esClausulaUtil(clausula: string): boolean {
  const c = clausula.trim();
  if (c.length < 4) return false;
  if (ES_CTA_O_INTRO.test(c) || ES_NO_PASO.test(c)) return false;
  if (c.endsWith('?')) return false;
  // Útil si parece preparación o si es continuación temporal de un paso
  // ("cuando esté todo bien sudadito y bien hecho").
  return parecePreparacion(c) || contarVerbosCocina(c) >= 1 ||
    /^(cuando|mientras|una vez|hasta que|después de|antes de)\b/i.test(c);
}

// Conteo en voz alta al echar algo: "agregas 1 2 3 cucharadas" = 3 cucharadas.
export function normalizarConteo(texto: string): string {
  return texto.replace(
    /\b1\s+2\s+3\s+(?=(?:cucharadas?|cucharaditas?|vasos?|tazas?|unidades?)\b)/gi,
    '3 ',
  ).replace(
    /\b1\s+2\s+(?=(?:cucharadas?|cucharaditas?|vasos?|tazas?|unidades?)\b)/gi,
    '2 ',
  );
}

const ES_RESULTADO_O_CHARLA =
  /(tienes este|tienes esta|sabe a |superfácil|superfacil|etiqueta a|así de cremos|asi de cremos|qué pinta|que pinta|mira qué|mira que|para desayunar esta semana|con solo \d+ ingredientes)/i;

function limpiarClausulaPaso(c: string): string {
  let t = c.replace(/\s+/g, ' ').replace(/^[\s,;:.¿?¡!]+|[\s,;:]+$/g, '').trim();
  // Intro hablada: "Sabías que si coges…" -> "Coges…" (solo se quita la
  // muletilla; la acción y las cantidades quedan tal cual se escucharon).
  t = t.replace(/^(sabías que si|sabias que si|si quieres|fíjate que|fijate que)\s+/i, '');
  t = t.replace(/^y\s+(?=(?:agreg|añad|anad|ech|pon|mezcl|remov|tap|llev|cog|coloc|junt))/i, '');
  if (!t) return '';
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (!/[.!?]$/.test(t)) t += '.';
  return t;
}

export function pasosDesdeTranscripcion(transcripcion: string): string[] {
  let texto = normalizarConteo(
    quitarInvisibles(transcripcion || '').replace(/\s+/g, ' ').trim(),
  );
  if (!texto) return [];
  // Segmentar también dentro de la frase: cada acción nueva es un paso.
  // "coges 1 yogur y agregas…, después agregas…, lo tapas y te lo llevas…"
  texto = texto
    .replace(/\s+(después|despues|luego|seguidamente|a continuación|por último|por ultimo|finalmente|aparte)\s+/gi, '. $1 ')
    .replace(/\s+y\s+(?=(?:agregas|añades|anades|echas|pones|mezclas|remueves|colocas|juntas|agregamos|añadimos|anadimos|echamos|ponemos|mezclamos|removemos|colocamos|juntamos)\b)/gi, '. ')
    .replace(/\s+(lo juntas|lo juntamos|a los cuencos|a un bol|al horno|a la sartén|a la sarten|la leche al cazo)\b/gi, '. $1')
    .replace(/[,\s]+¿?(lo tapas|lo tapamos|tápalo|tapalo)\b/gi, '. $1')
    .replace(/\s+(así de|asi de|sígueme|sigueme|etiqueta a|tienes este|tienes esta)\b/gi, '. $1')
    .replace(/\s+(ahora|cuando|mientras)\s+/gi, '. $1 ');
  const frases = texto.match(/[^.!?…]+(?:[.!?…]+|$)/g) || [texto];
  const pasos: string[] = [];
  for (const fraseCruda of frases) {
    const frase = fraseCruda.trim();
    if (frase.length < 10) continue;
    if (ES_CTA_O_INTRO.test(frase) || ES_RESULTADO_O_CHARLA.test(frase)) continue;
    if (ES_NO_PASO.test(frase)) continue;
    const sinSignos = frase.replace(/[.!?…]+$/, '').trim();
    const esPreguntaCharla = frase.endsWith('?') && contarVerbosCocina(sinSignos) === 0;
    if (esPreguntaCharla) continue;
    const util = esClausulaUtil(sinSignos) ||
      /\b(al cazo|a los cuencos|al horno|a la sartén|a la sarten|a la nevera|al frigorífico|al frigorifico)\b/i.test(sinSignos) ||
      /^(aparte|después|despues|luego|ahora)\b/i.test(sinSignos);
    if (!util) continue;
    const paso = limpiarClausulaPaso(sinSignos);
    if (paso.length >= 8) pasos.push(paso);
  }
  return pasos;
}

// Ingredientes desde lo escuchado/leído en texto corrido, cuando no hay
// lista: cantidades tal cual se dicen ("1 yogur", "3 cucharadas de
// mermelada de fresa", "7 galletas María", "piel de 1 limón", "1
// cucharadita de maicena") y menciones sin cantidad en contexto de receta
// ("con leche, huevos y azúcar", "con canela", "las yemas", "pon sal y
// especias"), que en la app se verán como «al gusto». Nada inventado: si la
// fuente no lo nombra en una acción o lista, no entra.
const UNIDADES_INGREDIENTE =
  'cucharadas?|cucharaditas?|cdtas?\\.?|cda\\.?|gramos?|gr|g|kilos?|kg|ml|mililitros?|litros?|l|tazas?|vasos?|pizcas?|dientes?|latas?|paquetes?|sobres?|ramitas?|hojas?|lonchas?|filetes?|piezas?|unidades?';
const NO_INGREDIENTE = new Set([
  'ingrediente', 'ingredientes', 'minuto', 'minutos', 'hora', 'horas',
  'horita', 'horitas', 'segundo', 'segundos', 'grado', 'grados', 'bol',
  'cazo', 'cuenco', 'cuencos', 'sartén', 'sarten', 'horno', 'nevera',
  'frigorífico', 'frigorifico', 'plato', 'vaso', 'taza', 'círculo', 'circulo',
  'hueco', 'medio', 'fuego', 'vez', 'veces', 'persona', 'personas',
]);
const PALABRAS_CORTE_INGREDIENTE = new Set([
  'y', 'con', 'en', 'a', 'al', 'para', 'hasta', 'sin', 'encima', 'después',
  'despues', 'luego', 'aparte', 'ahora', 'cuando', 'mientras', 'que', 'por',
  'se', 'lo', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'todo',
  'toda', 'bien', 'muy', 'más', 'mas', 'poco', 'poca', 'medio', 'media',
]);

function claveIngrediente(s: string): string {
  return s.toLowerCase()
    .replace(/^\d+(?:[.,]\d+)?\s+/, '')
    .replace(/^(?:un|una|unos|unas|el|la|los|las)\s+/, '')
    .replace(new RegExp(`^(?:${UNIDADES_INGREDIENTE})\\s+de\\s+`, 'i'), '')
    .trim();
}

export function ingredientesDesdeTextoHablado(textoEntrada: string): string[] {
  const texto = normalizarConteo(
    quitarHashtags(quitarInvisibles(textoEntrada || ''))
      .replace(/\s+/g, ' ').trim(),
  );
  if (!texto) return [];
  const encontrados: string[] = [];
  const vistos = new Set<string>();
  const añadir = (bruto: string) => {
    const limpio = bruto.replace(/\s+/g, ' ')
      .replace(/^[\s,;:.\-–—•·]+|[\s,;:.\-–—•·]+$/g, '').trim();
    if (limpio.length < 3 || limpio.length > 60) return;
    const clave = claveIngrediente(limpio);
    if (!clave || NO_INGREDIENTE.has(clave) || vistos.has(clave)) return;
    // "azúcar" ya visto no se repite aunque luego venga con cantidad; si la
    // primera mención no tenía cantidad y otra sí, manda la con cantidad.
    vistos.add(clave);
    encontrados.push(limpio.charAt(0).toUpperCase() + limpio.slice(1));
  };

  // 1) Lista tras "con": "con leche, huevos y azúcar:" / "con leche huevos
  //    y azúcar las natillas…" (sin comas, al principio).
  const listaCon = texto.match(
    /\bcon\s+([\p{L}áéíóúñ]+(?:\s*,\s*[\p{L}áéíóúñ]+)*\s+y\s+[\p{L}áéíóúñ]+)\s*(?::|\blas?\b|\blos\b|\bpara\b)/iu,
  ) || texto.match(
    // Sin comas al principio: "con leche huevos y azúcar las natillas…"
    /^con\s+([\p{L}áéíóúñ]+\s+[\p{L}áéíóúñ]+\s+y\s+[\p{L}áéíóúñ]+)\s+(?:las?|los)\b/iu,
  );
  if (listaCon) {
    for (const parte of listaCon[1].split(/\s*,\s*|\s+y\s+|\s+/)) añadir(parte);
  }

  // 2) Cantidades explícitas, con o sin unidad.
  const patronCantidad = new RegExp(
    '(?:(piel|zumo|ralladura)\\s+de\\s+)?' +
    '(\\d+(?:[.,]\\d+)?(?:\\s*\\/\\s*\\d+)?|un|una|unos|unas|medio|media|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\\s+' +
    `(?:(${UNIDADES_INGREDIENTE})\\s+(?:de\\s+)?)?` +
    '([\\p{L}áéíóúñ][\\p{L}áéíóúñ-]*)' +
    '(?:\\s+(de|del)\\s+([\\p{L}áéíóúñ][\\p{L}áéíóúñ-]*))?' +
    '(?:\\s+([A-ZÁÉÍÓÚÑ][\\p{L}áéíóúñ-]*))?',
    'giu',
  );
  for (const m of texto.matchAll(patronCantidad)) {
    const [, prefijo, cantidad, unidad, nombre, de, complemento, apellido] = m;
    const nombreMin = (nombre || '').toLowerCase();
    if (!nombre || NO_INGREDIENTE.has(nombreMin)) continue;
    if (PALABRAS_CORTE_INGREDIENTE.has(nombreMin)) continue;
    // Sin unidad, el nombre debe ser comida plausible: se exige que la
    // cantidad sea número o que haya unidad; "una tortilla" sí, "una vez" no.
    if (!unidad && !/^\d/.test(cantidad) &&
      !['tortilla', 'huevo', 'huevos', 'galleta', 'galletas', 'limón', 'limon',
        'cebolla', 'patata', 'patatas', 'yogur'].includes(nombreMin)) continue;
    let ingrediente = `${cantidad} ${unidad ? unidad + ' de ' : ''}${nombre}`;
    if (de && complemento && !PALABRAS_CORTE_INGREDIENTE.has(complemento.toLowerCase())) {
      ingrediente += ` ${de} ${complemento}`;
    }
    if (apellido && !de && /^[A-ZÁÉÍÓÚÑ]/.test(apellido) &&
      !PALABRAS_CORTE_INGREDIENTE.has(apellido.toLowerCase())) {
      ingrediente += ` ${apellido}`;
    }
    if (prefijo) ingrediente = `${prefijo} de ${ingrediente}`;
    añadir(ingrediente);
  }

  // 3) Menciones sin cantidad en acción: "con canela", "y canela",
  //    "las yemas", "la leche al cazo", "pon sal y especias",
  //    "un poco de aguacate aplastado", "un poco de rúcula",
  //    "un toque de cilantro".
  const patronMencion = new RegExp(
    '(?:\\bcon\\s+(?:el\\s+|la\\s+|los\\s+|las\\s+)?|\\by\\s+|\\bpon(?:es|emos)?\\s+|' +
    '\\b(?:el|la|los|las)\\s+|\\bun\\s+(?:poco|toque|chorrito)\\s+de\\s+)' +
    '([\\p{L}áéíóúñ][\\p{L}áéíóúñ-]{2,})',
    'giu',
  );
  const comidasConocidas = new Set([
    'leche', 'huevo', 'huevos', 'yemas', 'azúcar', 'azucar', 'canela',
    'limón', 'limon', 'maicena', 'harina', 'sal', 'especias', 'aceite',
    'mantequilla', 'queso', 'patata', 'patatas', 'cebolla', 'ajo', 'tomate',
    'pollo', 'carne', 'arroz', 'pasta', 'nata', 'chocolate', 'vainilla',
    'levadura', 'agua', 'pimienta', 'perejil', 'orégano', 'oregano',
    'pimentón', 'pimenton', 'romero', 'aguacate', 'rúcula', 'rucula',
    'cilantro', 'tortilla', 'yogur', 'mermelada', 'galleta', 'galletas',
    'vinagre', 'miel', 'pan', 'jamón', 'jamon',
  ]);
  for (const m of texto.matchAll(patronMencion)) {
    const nombre = (m[1] || '').toLowerCase();
    if (comidasConocidas.has(nombre)) añadir(m[1]);
  }
  return encontrados;
}

// ---------------------------------------------------------------------------
// Meta / Open Graph
// ---------------------------------------------------------------------------

function atributosEtiqueta(etiqueta: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of etiqueta.matchAll(/([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1].toLowerCase()] = decodificarEntidades(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

export function extraerMeta(html: string, clave: string): string {
  const texto = (html || '').slice(0, 100000);
  // Instagram mete la descripción entera en og:title/og:description con
  // comillas y saltos de línea dentro del atributo: el parseo por etiqueta
  // truncaría en la primera comilla interna. Se busca el atributo completo
  // hasta el cierre de la etiqueta.
  const claveEscapada = clave.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patron = new RegExp(
    '<meta[^>]*(?:property|name)="' + claveEscapada +
      '"[^>]*?content="([\\s\\S]*?)"\\s*/?>',
    'i',
  );
  const directo = texto.match(patron);
  if (directo) return decodificarEntidades(directo[1]).trim();
  const patronInverso = new RegExp(
    '<meta[^>]*content="([\\s\\S]*?)"[^>]*(?:property|name)="' +
      claveEscapada + '"[^>]*/?>',
    'i',
  );
  const inverso = texto.match(patronInverso);
  if (inverso) return decodificarEntidades(inverso[1]).trim();
  for (const m of texto.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = atributosEtiqueta(m[0]);
    if (attrs.property === clave || attrs.name === clave) {
      return (attrs.content || '').trim();
    }
  }
  return '';
}

export function extraerOpenGraph(html: string): { titulo: string; descripcion: string; foto: string } {
  let titulo = extraerMeta(html, 'og:title') || extraerMeta(html, 'twitter:title');
  if (!titulo) {
    const t = (html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (t) titulo = limpiarTexto(t[1]);
  }
  return {
    titulo: limpiarTexto(titulo),
    descripcion: (extraerMeta(html, 'og:description') ||
      extraerMeta(html, 'twitter:description') ||
      extraerMeta(html, 'description')).trim(),
    foto: extraerMeta(html, 'og:image') || extraerMeta(html, 'twitter:image'),
  };
}

// ---------------------------------------------------------------------------
// Extractores puros por plataforma (reciben HTML ya descargado; no hacen fetch)
// ---------------------------------------------------------------------------

function parcialVacio(plataforma: Plataforma, fuenteUrl: string): Parcial {
  return {
    plataforma, titulo: '', autor: '', descripcion: '', ingredientes: [],
    pasos: [], pasos_propuestos: false, pasos_desde_transcripcion: false,
    ingredientes_desde_transcripcion: false,
    foto: '', video_url: '', video_mp4_url: '', video_mp4_fuente: '',
    video_bloqueado: '', respaldo_video_estado: '',
    fuente_url: fuenteUrl, texto_fuente: '', subtitulo_url: '',
    subtitulo_idioma: '', avisos: [],
  };
}

function rellenarDesdeDescripcion(p: Parcial, desc: string): void {
  p.descripcion = desc;
  const parseada = parseDescripcion(desc);
  if (!p.titulo) p.titulo = parseada.titulo;
  p.ingredientes = parseada.ingredientes;
  p.pasos = parseada.pasos;
  p.pasos_propuestos = parseada.pasos_propuestos;
  p.texto_fuente = parseada.texto_fuente;
}

// --- TikTok -----------------------------------------------------------------
// La página del vídeo trae script#__UNIVERSAL_DATA_FOR_REHYDRATION__ con
// __DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct (desc completa,
// author, video.cover, video.subtitleInfos[] WebVTT). El oEmbed de TikTok ya
// no da título/autor, así que no se usa.
export function extraerTikTok(html: string, urlFinal: string): Parcial {
  const p = parcialVacio('tiktok', urlFinal);
  p.video_url = urlFinal;
  // Autor desde la URL como red de seguridad: /@usuario/video/123
  const enUrl = urlFinal.match(/tiktok\.com\/@([^/?#]+)/i);
  if (enUrl) p.autor = '@' + decodeURIComponent(enUrl[1]);

  // Bloqueo por región: no hace falta parsear el JSON enorme de la página.
  if ((html || '').includes('cross_border_violation')) {
    p.avisos.push(
      'TikTok no sirve este vídeo a la región desde la que pregunta el ' +
      'servidor; se ha guardado el enlace y el autor.',
    );
    return p;
  }
  const script = (html || '').match(
    /<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i,
  );
  let item: Record<string, unknown> | null = null;
  let tituloShareMeta = '';
  if (script) {
    try {
      const datos = JSON.parse(script[1]) as Record<string, unknown>;
      const scope = (datos['__DEFAULT_SCOPE__'] || {}) as Record<string, unknown>;
      const detalle = (scope['webapp.video-detail'] ||
        scope['webapp.reflow.video.detail'] || {}) as Record<string, unknown>;
      // 10231 cross_border_violation: TikTok no sirve el vídeo a la región
      // desde la que pregunta el servidor (p. ej. vídeo europeo leído desde
      // EE. UU.). Se marca para reintentar desde una región europea.
      if (Number(detalle['statusCode']) === 10231) {
        p.avisos.push('TIKTOK_REGION');
      }
      const itemInfo = (detalle['itemInfo'] || {}) as Record<string, unknown>;
      item = (itemInfo['itemStruct'] || null) as Record<string, unknown> | null;
      const shareMeta = (detalle['shareMeta'] || {}) as Record<string, unknown>;
      if (typeof shareMeta['title'] === 'string') {
        // shareMeta suele ser genérico ("usuario en TikTok"): solo es
        // reserva si la descripción no da título.
        const t = tituloDesdeDescripcion(shareMeta['title'] as string);
        if (t && !/en TikTok$/i.test(t)) tituloShareMeta = t;
      }
    } catch {
      item = null;
    }
  }

  if (!item) {
    const og = extraerOpenGraph(html);
    if (og.foto) p.foto = og.foto;
    if (og.descripcion) rellenarDesdeDescripcion(p, og.descripcion);
    else if (og.titulo && !/tiktok/i.test(og.titulo)) p.titulo = tituloDesdeDescripcion(og.titulo);
    if (p.avisos.includes('TIKTOK_REGION')) {
      p.avisos = p.avisos.filter((a) => a !== 'TIKTOK_REGION');
      p.avisos.push(
        'TikTok no sirve este vídeo a la región desde la que pregunta el ' +
        'servidor; se ha guardado el enlace y el autor.',
      );
    } else {
      p.avisos.push(
        'TikTok no dejó leer los datos completos del vídeo en esta ocasión; ' +
        'se ha guardado lo que se pudo ver del enlace.',
      );
    }
    return p;
  }

  const autor = (item['author'] || {}) as Record<string, unknown>;
  if (typeof autor['uniqueId'] === 'string' && autor['uniqueId']) {
    p.autor = '@' + (autor['uniqueId'] as string);
  } else if (typeof autor['nickname'] === 'string') {
    p.autor = autor['nickname'] as string;
  }
  const video = (item['video'] || {}) as Record<string, unknown>;
  p.foto = (typeof video['cover'] === 'string' && video['cover']) ||
    (typeof video['originCover'] === 'string' ? video['originCover'] as string : '');
  const idVideo = typeof item['id'] === 'string' ? item['id'] as string : '';
  if (idVideo && p.autor.startsWith('@')) {
    p.video_url = `https://www.tiktok.com/${p.autor}/video/${idVideo}`;
    p.fuente_url = p.video_url;
  }
  // Subtítulos: preferir spa-ES, luego cualquier es*, luego el primero WebVTT.
  const subs = Array.isArray(video['subtitleInfos'])
    ? video['subtitleInfos'] as Record<string, unknown>[]
    : [];
  const conUrl = subs.filter((s) => typeof s['Url'] === 'string' && s['Url']);
  const elegido =
    conUrl.find((s) => String(s['LanguageCodeName'] || '').toLowerCase() === 'spa-es') ||
    conUrl.find((s) => /^(spa|es)/i.test(String(s['LanguageCodeName'] || ''))) ||
    conUrl[0];
  if (elegido) {
    p.subtitulo_url = elegido['Url'] as string;
    p.subtitulo_idioma = String(elegido['LanguageCodeName'] || '');
  }
  const desc = typeof item['desc'] === 'string' ? item['desc'] as string : '';
  if (desc) rellenarDesdeDescripcion(p, desc);
  if (!p.titulo) p.titulo = tituloShareMeta;
  return p;
}

// --- YouTube ----------------------------------------------------------------
// oEmbed da título/autor/miniatura; la página watch trae shortDescription y
// captionTracks (baseUrl timedtext). Shorts igual que watch.
export function idVideoYouTube(url: URL): string {
  const host = url.hostname.toLowerCase();
  if (host === 'youtu.be') return url.pathname.split('/').filter(Boolean)[0] || '';
  const v = url.searchParams.get('v');
  if (v) return v;
  const m = url.pathname.match(/\/(?:shorts|live|embed|v)\/([^/?#]+)/);
  return m ? m[1] : '';
}

// Lee un array JSON que empieza en `inicio` (el '[') respetando cadenas.
function leerArrayJson(texto: string, inicio: number): unknown[] | null {
  let profundidad = 0;
  let enCadena = false;
  let escape = false;
  for (let i = inicio; i < texto.length; i++) {
    const c = texto[i];
    if (enCadena) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') enCadena = false;
      continue;
    }
    if (c === '"') enCadena = true;
    else if (c === '[' || c === '{') profundidad++;
    else if (c === ']' || c === '}') {
      profundidad--;
      if (profundidad === 0) {
        try { return JSON.parse(texto.slice(inicio, i + 1)) as unknown[]; }
        catch { return null; }
      }
    }
  }
  return null;
}

export function extraerYouTube(
  html: string,
  urlFinal: string,
  oembed?: Record<string, unknown> | null,
): Parcial {
  const p = parcialVacio('youtube', urlFinal);
  let id = '';
  try { id = idVideoYouTube(new URL(urlFinal)); } catch { id = ''; }
  if (id) {
    const esShort = /\/shorts\//.test(urlFinal);
    p.video_url = esShort
      ? `https://www.youtube.com/shorts/${id}`
      : `https://www.youtube.com/watch?v=${id}`;
    p.fuente_url = p.video_url;
  } else {
    p.video_url = urlFinal;
  }
  if (oembed) {
    if (typeof oembed['title'] === 'string') p.titulo = limpiarTexto(oembed['title'] as string);
    if (typeof oembed['author_name'] === 'string') p.autor = limpiarTexto(oembed['author_name'] as string);
    if (typeof oembed['thumbnail_url'] === 'string') p.foto = oembed['thumbnail_url'] as string;
  }
  const og = extraerOpenGraph(html || '');
  if (!p.titulo && og.titulo) p.titulo = og.titulo.replace(/\s*-\s*YouTube\s*$/i, '').trim();
  if (!p.foto && og.foto) p.foto = og.foto;
  if (!p.autor) {
    const canal = (html || '').match(/"ownerChannelName":"((?:[^"\\]|\\.)*)"/);
    if (canal) {
      try { p.autor = JSON.parse(`"${canal[1]}"`) as string; } catch { /* sin autor */ }
    }
  }
  // Descripción completa de la página watch.
  let desc = '';
  const sd = (html || '').match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
  if (sd) {
    try { desc = JSON.parse(`"${sd[1]}"`) as string; } catch { desc = ''; }
  }
  if (!desc && og.descripcion) desc = og.descripcion;
  if (desc) {
    const tituloOembed = p.titulo;
    rellenarDesdeDescripcion(p, desc);
    if (tituloOembed) p.titulo = tituloOembed; // el título oficial manda
  }
  // Pistas de subtítulos: es manual > es automática (asr) > en manual > 1ª.
  const idx = (html || '').indexOf('"captionTracks":');
  if (idx >= 0) {
    const inicioArray = (html || '').indexOf('[', idx);
    const pistas = inicioArray >= 0 ? leerArrayJson(html, inicioArray) : null;
    if (pistas) {
      const lista = (pistas as Record<string, unknown>[])
        .filter((t) => typeof t['baseUrl'] === 'string' && t['baseUrl']);
      const esEs = (t: Record<string, unknown>) =>
        /^es($|-)/i.test(String(t['languageCode'] || ''));
      const elegida =
        lista.find((t) => esEs(t) && t['kind'] !== 'asr') ||
        lista.find((t) => esEs(t)) ||
        lista.find((t) => /^en($|-)/i.test(String(t['languageCode'] || '')) && t['kind'] !== 'asr') ||
        lista[0];
      if (elegida) {
        let base = elegida['baseUrl'] as string;
        if (!/[?&]fmt=/.test(base)) base += (base.includes('?') ? '&' : '?') + 'fmt=json3';
        p.subtitulo_url = base;
        p.subtitulo_idioma = String(elegida['languageCode'] || '') +
          (elegida['kind'] === 'asr' ? ' (automáticos)' : '');
      }
    }
  }
  return p;
}

// --- Web/blog: JSON-LD Schema.org Recipe ------------------------------------

function textoDeValor(v: unknown): string {
  if (typeof v === 'string') return limpiarTexto(v);
  if (Array.isArray(v)) {
    for (const x of v) { const t = textoDeValor(x); if (t) return t; }
    return '';
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return textoDeValor(o['name'] ?? o['url'] ?? o['text'] ?? '');
  }
  return '';
}

function fotoDeValor(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    for (const x of v) { const f = fotoDeValor(x); if (f) return f; }
    return '';
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o['url'] === 'string') return o['url'] as string;
    if (typeof o['contentUrl'] === 'string') return o['contentUrl'] as string;
  }
  return '';
}

function pasosDeInstrucciones(v: unknown, seccion = ''): string[] {
  if (typeof v === 'string') return parsePasos(v);
  if (!Array.isArray(v)) return [];
  const pasos: string[] = [];
  for (const item of v) {
    if (typeof item === 'string') {
      const t = limpiarTexto(item);
      if (t) pasos.push(seccion ? `${seccion}: ${t}` : t);
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const tipo = String(o['@type'] || '');
      if (tipo === 'HowToSection' || Array.isArray(o['itemListElement'])) {
        const nombre = limpiarTexto(o['name']);
        pasos.push(...pasosDeInstrucciones(o['itemListElement'], nombre));
      } else {
        const t = limpiarTexto(o['text'] ?? o['name'] ?? '');
        if (t) pasos.push(seccion ? `${seccion}: ${t}` : t);
      }
    }
  }
  return pasos;
}

function buscarRecetaJsonLd(nodo: unknown, profundidad = 0): Record<string, unknown> | null {
  if (!nodo || profundidad > 6) return null;
  if (Array.isArray(nodo)) {
    for (const x of nodo) {
      const r = buscarRecetaJsonLd(x, profundidad + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof nodo === 'object') {
    const o = nodo as Record<string, unknown>;
    const tipos = Array.isArray(o['@type']) ? o['@type'] : [o['@type']];
    if (tipos.some((t) => String(t).toLowerCase() === 'recipe')) return o;
    for (const clave of ['@graph', 'mainEntity', 'itemListElement']) {
      const r = buscarRecetaJsonLd(o[clave], profundidad + 1);
      if (r) return r;
    }
  }
  return null;
}

export interface RecetaJsonLd {
  titulo: string;
  autor: string;
  descripcion: string;
  ingredientes: string[];
  pasos: string[];
  foto: string;
  raciones: string;
  tiempo_total: string;
}

export function extraerJsonLd(html: string): RecetaJsonLd | null {
  const scripts = (html || '').matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const s of scripts) {
    let datos: unknown;
    try {
      datos = JSON.parse(decodificarEntidades(s[1].trim()));
    } catch {
      continue;
    }
    const receta = buscarRecetaJsonLd(datos);
    if (!receta) continue;
    const ingCrudos = receta['recipeIngredient'];
    const ingredientes = (Array.isArray(ingCrudos)
      ? ingCrudos.map((x) => limpiarTexto(x))
      : typeof ingCrudos === 'string'
        ? ingCrudos.split('\n').map((x) => limpiarTexto(x))
        : []).filter(Boolean);
    return {
      titulo: textoDeValor(receta['name']),
      autor: textoDeValor(receta['author']),
      descripcion: limpiarTexto(receta['description']),
      ingredientes,
      pasos: pasosDeInstrucciones(receta['recipeInstructions']),
      foto: fotoDeValor(receta['image']),
      raciones: textoDeValor(receta['recipeYield']),
      tiempo_total: typeof receta['totalTime'] === 'string' ? receta['totalTime'] as string : '',
    };
  }
  return null;
}

// "PT1H30M" -> "1 h 30 min" (solo para el aviso; no se inventa nada).
function tiempoLegible(iso: string): string {
  const m = iso.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!m) return iso;
  const partes: string[] = [];
  if (m[1]) partes.push(`${m[1]} d`);
  if (m[2]) partes.push(`${m[2]} h`);
  if (m[3]) partes.push(`${m[3]} min`);
  if (m[4] && !partes.length) partes.push(`${m[4]} s`);
  return partes.join(' ') || iso;
}

export function extraerWeb(html: string, urlFinal: string): Parcial {
  const p = parcialVacio('web', urlFinal);
  const receta = extraerJsonLd(html);
  if (receta && (receta.titulo || receta.ingredientes.length || receta.pasos.length)) {
    p.titulo = receta.titulo;
    p.autor = receta.autor;
    p.descripcion = receta.descripcion;
    p.ingredientes = receta.ingredientes;
    p.pasos = receta.pasos;
    p.foto = receta.foto;
    p.texto_fuente = [receta.descripcion, ...receta.ingredientes].filter(Boolean).join('\n');
    if (receta.raciones) p.avisos.push(`Raciones según la fuente: ${receta.raciones}.`);
    if (receta.tiempo_total) {
      p.avisos.push(`Tiempo total según la fuente: ${tiempoLegible(receta.tiempo_total)}.`);
    }
    return p;
  }
  const og = extraerOpenGraph(html);
  p.foto = og.foto;
  if (og.descripcion) rellenarDesdeDescripcion(p, og.descripcion);
  if (og.titulo) p.titulo = og.titulo;
  p.avisos.push(
    'Esta página no publica la receta en formato estructurado (JSON-LD); ' +
    'solo se ha podido leer su título y resumen, que pueden venir cortados.',
  );
  return p;
}

// --- Instagram / Facebook ----------------------------------------------------
// Sin token de oEmbed: se intenta la página y sus og:tags. A menudo hay muro
// de login; entonces se avisa con honestidad y queda solo el enlace (y el
// autor si la URL lo lleva).
export function autorDesdeUrlSocial(urlFinal: string, plataforma: Plataforma): string {
  let ruta: string[] = [];
  try {
    ruta = new URL(urlFinal).pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return '';
  }
  const reservadas = new Set([
    'reel', 'reels', 'p', 'tv', 'explore', 'stories', 'share', 'watch',
    'videos', 'video', 'photo', 'photos', 'profile.php', 'groups', 'events',
    'login', 'accounts', 'direct', 'about', 'legal', 'privacy',
  ]);
  if (ruta.length && !reservadas.has(ruta[0].toLowerCase())) {
    return plataforma === 'instagram' ? '@' + ruta[0] : ruta[0];
  }
  return '';
}

// MP4 del reel desde `video_versions` incrustado en la página pública
// completa (sin sesión; verificado 2026-12-18 con @deliciousmartha: 3
// versiones, la menor 720×1280). Se elige la de menor superficie para
// gastar pocos datos en el móvil. Solo se aceptan hosts del CDN de Meta.
export function extraerVideoMp4Instagram(html: string): string {
  if (!html) return '';
  const versiones: { url: string; superficie: number }[] = [];
  const aceptar = (url: string, ancho: number, alto: number) => {
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch { return; }
    if (!/(^|\.)cdninstagram\.com$|(^|\.)fbcdn\.net$/.test(host)) return;
    if (!/^https:\/\//i.test(url)) return;
    versiones.push({ url, superficie: (ancho || 720) * (alto || 1280) });
  };
  // Dirigido: localizar "video_versions" con indexOf y parsear solo su
  // ventana (~20 KB), sin regex global sobre toda la página (1,6 MB).
  let desde = 0;
  while (versiones.length < 12) {
    const i = html.indexOf('"video_versions"', desde);
    if (i === -1) break;
    const ventana = html.slice(i, i + 20000);
    const cierre = ventana.indexOf(']');
    const bloque = cierre === -1 ? ventana : ventana.slice(0, cierre);
    for (const trozo of bloque.split(/\{\s*"type"/)) {
      const mu = trozo.match(/"url"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (!mu) continue;
      let url = '';
      try { url = JSON.parse(`"${mu[1]}"`); } catch { continue; }
      const ancho = Number((trozo.match(/"width"\s*:\s*(\d+)/) || [])[1] || 0);
      const alto = Number((trozo.match(/"height"\s*:\s*(\d+)/) || [])[1] || 0);
      aceptar(url, ancho, alto);
    }
    if (versiones.length) break; // el primer vídeo de la página es el reel
    desde = i + 16;
  }
  if (!versiones.length) {
    // Respaldo dirigido: ventanas alrededor de cada ".mp4", desescapando
    // solo la ventana, sin 4 pasadas replace sobre toda la página.
    let pos = 0;
    while (versiones.length < 12) {
      const i = html.indexOf('.mp4', pos);
      if (i === -1) break;
      pos = i + 4;
      const ventana = html.slice(Math.max(0, i - 600), i + 600)
        .replace(/\\\//g, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/&amp;/g, '&')
        .replace(/\\"/g, '"');
      const m = ventana.match(/https:\/\/[^\s"'<>\\]+?\.mp4[^\s"'<>\\]*/);
      if (!m) continue;
      const ancho = Number((ventana.match(/"?width"?\s*:\s*(\d+)/) || [])[1] || 0);
      const alto = Number((ventana.match(/"?height"?\s*:\s*(\d+)/) || [])[1] || 0);
      aceptar(m[0], ancho, alto);
    }
  }
  if (!versiones.length) return '';
  versiones.sort((a, b) => a.superficie - b.superficie);
  return versiones[0].url;
}

export function extraerInstagramFacebook(
  html: string,
  urlFinal: string,
  plataforma: 'instagram' | 'facebook',
): Parcial {
  const p = parcialVacio(plataforma, urlFinal);
  p.video_url = urlFinal;
  if (/copyright_blocked["']?\s*[:=]\s*true/i.test(html || '')) {
    p.video_bloqueado = 'copyright';
  }
  if (plataforma === 'instagram') {
    p.video_mp4_url = extraerVideoMp4Instagram(html || '');
    if (p.video_mp4_url) p.video_mp4_fuente = 'instagram';
  }
  p.autor = autorDesdeUrlSocial(urlFinal, plataforma);
  const og = extraerOpenGraph(html || '');
  const nombrePlataforma = plataforma === 'instagram' ? 'Instagram' : 'Facebook';
  // Autor: og:url de Instagram lleva el usuario (/tictacyummy/reel/…/) y
  // twitter:title lo trae como (@usuario). Crédito siempre que se pueda.
  const ogUrl = extraerMeta(html || '', 'og:url');
  if (!p.autor && ogUrl) p.autor = autorDesdeUrlSocial(ogUrl, plataforma);
  if (!p.autor) {
    const enTwitter = extraerMeta(html || '', 'twitter:title')
      .match(/\(@([\w.]+)\)/);
    if (enTwitter) p.autor = '@' + enTwitter[1];
  }
  const muroLogin =
    !og.descripcion && !og.foto &&
    (!og.titulo || new RegExp(`^${nombrePlataforma}$`, 'i').test(og.titulo) ||
      /log in|inicia sesión|iniciar sesión/i.test(og.titulo));
  if (muroLogin) {
    p.avisos.push(
      `${nombrePlataforma} no dejó leer la publicación sin iniciar sesión. ` +
      'El enlace sí está localizado y se guarda como borrador para que ' +
      'puedas abrirlo y completar la receta a mano.',
    );
    return p;
  }
  p.foto = og.foto;
  // Descripción: og:description trae prefijo de likes/comentarios y la
  // descripción citada; og:title trae "Nombre en Instagram: "descripción"".
  let desc = og.descripcion;
  const citadoDesc = desc.match(
    /likes?,\s*[\d.,]+\s*comments?\s*-\s*([\w.]+)\b[^:]*:\s*["“]([\s\S]+)["”]\s*\.?\s*$/i,
  );
  if (citadoDesc) {
    if (!p.autor) p.autor = '@' + citadoDesc[1];
    desc = citadoDesc[2].trim();
  }
  const citadoTitulo = og.titulo.match(/:\s*["“]([\s\S]+)["”]\s*$/);
  if (citadoTitulo && citadoTitulo[1].trim().length > desc.length) {
    desc = citadoTitulo[1].trim();
  }
  if (desc) rellenarDesdeDescripcion(p, desc);
  // Sin lista de ingredientes en la descripción, se sacan de lo que la
  // propia descripción nombra en los pasos (cantidades tal cual; sin
  // cantidad = «al gusto»). Nada inventado.
  if (!p.ingredientes.length && desc) {
    const desdeTexto = ingredientesDesdeTextoHablado(desc);
    if (desdeTexto.length) {
      p.ingredientes = desdeTexto;
      p.ingredientes_desde_transcripcion = true;
    }
  }
  if (!p.titulo && og.titulo && !citadoTitulo) {
    p.titulo = tituloDesdeDescripcion(og.titulo) || og.titulo;
  }
  if (!desc) {
    p.avisos.push(
      `${nombrePlataforma} solo dejó ver el título y la foto; el texto de la ` +
      'publicación no se pudo leer sin iniciar sesión.',
    );
  }
  return p;
}

// ---------------------------------------------------------------------------
// Respaldo saveapi.org para el MP4 de Instagram (2026-12-19)
// ---------------------------------------------------------------------------
// Desde Supabase (IP de datacenter) Instagram sirve la descripción pero a
// menudo NO `video_versions`, así que sin MP4 la app no puede leer el texto
// en pantalla. Respaldo aprobado por Yani tras evaluar terceros
// (ocr-prototipo/RESPALDO-TERCERO.md): saveapi devuelve la URL directa del
// CDN (`medias[].url`) y el OCR sigue haciéndose en el móvil; el vídeo no
// pasa por saveapi ni por esta función. Solo sale la URL pública del reel.
//
// Condiciones estrictas (todas): plataforma Instagram, sin video_mp4_url
// de la vía propia y faltan pasos o ingredientes. Si la receta ya está
// completa o Instagram sirvió el MP4, no se llama y no se gastan créditos.
//
// Caché y tope: en memoria del isolate (Map global). Es viable y evita
// pagar dos veces el mismo reel en importaciones seguidas, pero NO es un
// almacén compartido: se pierde al reciclar la instancia y cada región/
// isolate tiene la suya. No se crea tabla en Supabase: el conector solo
// puede desplegar funciones (no crear tablas ni revisar RLS) y una tabla
// escribible con la clave pública sería un riesgo mayor que el ahorro;
// si algún día hace falta un tope global duro, toca tabla con RLS y
// escritura solo desde la función, con autorización de Yani.
// Tope: 30 intentos/día (UTC) y 8/minuto por isolate. A 1,5 créditos por
// reel son máx. 45 créditos/día por isolate; el límite de saveapi es
// 10/min. No es un tope global (varios isolates multiplican), pero con
// créditos gratuitos sin tarjeta el peor caso es quedarse sin créditos,
// nunca un cargo: entonces degrada al aviso honesto de siempre.

const SAVEAPI_URL = 'https://api.saveapi.org/v1/download';
const SAVEAPI_TOPE_DIA = 200;
const SAVEAPI_TOPE_MINUTO = 9;
const SAVEAPI_CACHE_MAX = 100;
const SAVEAPI_CACHE_OK_MS = 30 * 60_000; // URL del CDN firmada: TTL corto
const SAVEAPI_CACHE_FALLO_MS = 5 * 60_000;

interface EntradaCacheSaveapi {
  video_mp4_url: string; // '' = fallo reciente (no reintentar aún)
  caduca: number;
}
const cacheSaveapi = new Map<string, EntradaCacheSaveapi>();
let saveapiDiaUtc = '';
let saveapiIntentosHoy = 0;
let saveapiIntentosMinuto: number[] = [];

// Shortcode + URL canónica del reel/post. Solo instagram.com y rutas
// reel/p/tv con shortcode saneado: es lo único que se manda a saveapi.
export function canonicaInstagram(
  entrada: string,
): { shortcode: string; url: string } | null {
  let url: URL;
  try {
    url = new URL(entrada);
  } catch {
    return null;
  }
  if (detectarPlataforma(url) !== 'instagram') return null;
  const m = url.pathname.match(
    /^(?:\/[^/?#]+)?\/(reel|reels|p|tv)\/([A-Za-z0-9_-]{5,30})\/?$/,
  );
  if (!m) return null;
  const tipo = m[1] === 'reels' ? 'reel' : m[1];
  return {
    shortcode: m[2],
    url: `https://www.instagram.com/${tipo}/${m[2]}/`,
  };
}

// Elige el MP4 de la respuesta de saveapi: `medias[]` (o `formats[]`, o
// anidado en data/result) con `url` directa del CDN. Solo https público;
// se descartan miniaturas (imagen) y se prefiere el vídeo más pequeño que
// aún se lea bien en OCR (ancho ≥540 si trae dimensiones; si no, el
// primero de vídeo). Nada de seguir redirecciones con la clave puesta.
export function elegirMp4Saveapi(datos: unknown): string {
  const listas: unknown[] = [];
  const recoger = (nodo: unknown, profundidad: number) => {
    if (!nodo || typeof nodo !== 'object' || profundidad > 3) return;
    const obj = nodo as Record<string, unknown>;
    for (const clave of ['medias', 'formats', 'media']) {
      if (Array.isArray(obj[clave])) listas.push(...obj[clave]);
    }
    for (const clave of ['data', 'result']) recoger(obj[clave], profundidad + 1);
  };
  recoger(datos, 0);
  interface Candidato { url: string; superficie: number; esVideo: boolean; esCdnMeta: boolean }
  const candidatos: Candidato[] = [];
  for (const item of listas) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const urlCruda = [o['url'], o['download_url'], o['video_url']]
      .find((v) => typeof v === 'string' && v) as string | undefined;
    if (!urlCruda) continue;
    const segura = validarUrlSegura(urlCruda);
    if (!segura || segura.protocol !== 'https:') continue;
    const tipo = String(o['type'] || o['media_type'] || o['extension'] || '')
      .toLowerCase();
    const esImagen = /image|photo|jpg|jpeg|png|webp/.test(tipo) ||
      /\.(jpe?g|png|webp)(\?|$)/i.test(segura.pathname);
    if (esImagen) continue;
    const esVideo = /video|mp4/.test(tipo) || /\.mp4(\?|$)/i.test(segura.pathname);
    const ancho = Number(o['width'] || 0);
    const alto = Number(o['height'] || 0);
    candidatos.push({
      url: segura.toString(),
      superficie: ancho > 0 && alto > 0 ? ancho * alto : 0,
      esVideo,
      esCdnMeta: /(^|\.)cdninstagram\.com$|(^|\.)fbcdn\.net$/
        .test(segura.hostname.toLowerCase()),
    });
  }
  if (!candidatos.length) return '';
  // Vídeo antes que no-vídeo; CDN de Meta antes que otro host.
  candidatos.sort((a, b) =>
    Number(b.esVideo) - Number(a.esVideo) ||
    Number(b.esCdnMeta) - Number(a.esCdnMeta));
  const mejores = candidatos.filter((c) =>
    c.esVideo === candidatos[0].esVideo && c.esCdnMeta === candidatos[0].esCdnMeta);
  const conDimensiones = mejores.filter((c) => c.superficie > 0);
  if (conDimensiones.length) {
    // El menor que conserve legibilidad OCR (~540×960); si todos son
    // menores, el mayor de ellos.
    const legibles = conDimensiones
      .filter((c) => c.superficie >= 540 * 960)
      .sort((a, b) => a.superficie - b.superficie);
    if (legibles.length) return legibles[0].url;
    return conDimensiones.sort((a, b) => b.superficie - a.superficie)[0].url;
  }
  return mejores[0].url;
}

// Créditos si la respuesta los trae (nombres variables según la API).
// Solo números; jamás se devuelve ni se registra la clave.
function creditosSaveapi(
  datos: unknown,
): { usados?: number; restantes?: number } {
  const salida: { usados?: number; restantes?: number } = {};
  const visitar = (nodo: unknown, profundidad: number) => {
    if (!nodo || typeof nodo !== 'object' || profundidad > 3) return;
    for (const [clave, valor] of Object.entries(nodo as Record<string, unknown>)) {
      const k = clave.toLowerCase();
      if (typeof valor === 'number' && Number.isFinite(valor)) {
        if (salida.usados === undefined &&
          /(credit.*(used|charged|cost)|cost|charged)/.test(k)) {
          salida.usados = valor;
        }
        if (salida.restantes === undefined &&
          /(credit.*(remaining|left|balance)|balance|remaining)/.test(k)) {
          salida.restantes = valor;
        }
      } else if (valor && typeof valor === 'object') {
        visitar(valor, profundidad + 1);
      }
    }
  };
  visitar(datos, 0);
  return salida;
}

function claveSaveapi(opciones: { saveapiKey?: string }): string {
  // En producción SOLO del secreto de Supabase. `saveapiKey` existe para
  // pruebas locales con fetch simulado; manejarPeticion nunca lo pasa y
  // jamás se acepta una clave venida en la petición ni en el chat.
  if (opciones.saveapiKey !== undefined) return opciones.saveapiKey.trim();
  if (typeof Deno !== 'undefined') {
    return (Deno.env.get('SAVEAPI_KEY') || '').trim();
  }
  return '';
}

// v107: ¿hace falta el vídeo para completar? Pasos insuficientes
// (<3: la puerta de calidad de la app), sin ingredientes, o algún
// ingrediente sin cantidad textual (hay que contar el gesto en el
// vídeo, regla v106). Antes bastaba 1 paso + 1 ingrediente para no
// buscar MP4 y la receta quedaba a medias.
export function faltaVideoDescripcion(p: Parcial): boolean {
  if (p.pasos.length < 3 || !p.ingredientes.length) return true;
  return p.ingredientes.some((l) =>
    !/\d/.test(l) &&
    !/\b(un|una|uno|dos|tres|cuatro|cinco|seis|media|medio|chorrito|chorro|pizca|puñado|punado|lonchas?|hasta casi cubrir|al gusto|aprox)/i
      .test(l));
}

const UA_GOOGLEBOT =
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

// v107: MP4 desde video_versions de la página pública ANTES de
// saveapi. El embed de algunos reels no trae video_url pero la
// página pública sí trae video_versions (medido DfPsxayR0GX con UA
// Googlebot). Solo si falta algo; lectura acotada a 1,6 MB y
// extraccion dirigida por indexOf (sin regex global). Si la página
// marca copyright_blocked y no hay MP4, se deja el motivo honesto
// en p.video_bloqueado (saveapi aún puede intentarlo después).
export async function intentarVideoVersionsPaginaPublica(
  p: Parcial,
  urlInstagram: string,
  opciones: { fetchImpl?: FetchImpl } = {},
): Promise<void> {
  if (p.plataforma !== 'instagram' || p.video_mp4_url) return;
  if (!faltaVideoDescripcion(p)) return;
  try {
    const completa = await fetchSeguro(urlInstagram, {
      fetchImpl: opciones.fetchImpl,
      userAgent: UA_GOOGLEBOT,
      limiteBytes: 1_600_000,
    });
    if (completa.status !== 200) return;
    if (/copyright_blocked["']?\s*[:=]\s*true/i.test(completa.texto)) {
      p.video_bloqueado = 'copyright';
    }
    const mp4 = extraerVideoMp4Instagram(completa.texto);
    if (mp4) {
      p.video_mp4_url = mp4;
      p.video_mp4_fuente = 'instagram';
      p.respaldo_video_estado = '';
      p.video_bloqueado = '';
    } else if (!p.descripcion) {
      const pCompleta = extraerInstagramFacebook(
        completa.texto, urlInstagram, 'instagram');
      if (pCompleta.descripcion || pCompleta.titulo) {
        const avisos = p.avisos;
        const bloqueado = p.video_bloqueado;
        Object.assign(p, pCompleta);
        p.avisos = [...avisos, ...pCompleta.avisos];
        if (bloqueado) p.video_bloqueado = bloqueado;
      }
    }
  } catch { /* se sigue con saveapi / aviso honesto */ }
}

// Intenta rellenar p.video_mp4_url vía saveapi si se cumplen las
// condiciones. Nunca lanza: si falla, deja el aviso honesto y la
// importación por descripción sigue como estaba.
export async function aplicarRespaldoSaveapi(
  p: Parcial,
  urlInstagram: string,
  opciones: { fetchImpl?: FetchImpl; saveapiKey?: string } = {},
): Promise<void> {
  if (p.plataforma !== 'instagram') return;
  if (p.video_mp4_url) return; // la vía propia ya lo trajo: cero gasto
  if (!faltaVideoDescripcion(p)) return; // completo: no hace falta
  const canonica = canonicaInstagram(urlInstagram) ||
    canonicaInstagram(p.fuente_url);
  if (!canonica) return; // sin shortcode no se puede cachear ni validar

  const ahora = Date.now();
  const enCache = cacheSaveapi.get(canonica.shortcode);
  if (enCache && enCache.caduca > ahora) {
    if (enCache.video_mp4_url) {
      p.video_mp4_url = enCache.video_mp4_url;
      p.video_mp4_fuente = 'saveapi';
      p.respaldo_video_estado = 'ok';
    } else {
      p.respaldo_video_estado = 'fallo';
      p.avisos.push(
        'Instagram no ha dejado leer el vídeo esta vez y el respaldo ' +
        'tampoco pudo resolverlo hace un momento, así que no he podido ' +
        'sacar el texto en pantalla. Reinténtalo dentro de un rato o ' +
        'complétalo viendo el vídeo, sin inventar nada.',
      );
    }
    return;
  }
  if (enCache) cacheSaveapi.delete(canonica.shortcode);

  const clave = claveSaveapi(opciones);
  if (!clave) {
    p.respaldo_video_estado = 'sin-clave';
    p.avisos.push(
      'Instagram no ha dejado leer el vídeo esta vez y el respaldo para ' +
      'resolverlo no está configurado (falta el secreto SAVEAPI_KEY en ' +
      'Supabase), así que no he podido sacar el texto en pantalla. ' +
      'Complétalo viendo el vídeo, sin inventar nada.',
    );
    return;
  }

  // Tope por isolate (ver comentario de la sección). El intento cuenta
  // aunque falle: no sabemos si el proveedor cobra los fallos.
  const diaUtc = new Date(ahora).toISOString().slice(0, 10);
  if (diaUtc !== saveapiDiaUtc) {
    saveapiDiaUtc = diaUtc;
    saveapiIntentosHoy = 0;
  }
  saveapiIntentosMinuto = saveapiIntentosMinuto.filter((t) => ahora - t < 60_000);
  if (saveapiIntentosHoy >= SAVEAPI_TOPE_DIA ||
    saveapiIntentosMinuto.length >= SAVEAPI_TOPE_MINUTO) {
    p.respaldo_video_estado = 'tope';
    p.avisos.push(
      'Instagram no ha dejado leer el vídeo esta vez y el respaldo ha ' +
      'llegado a su tope de uso por ahora, así que no he podido sacar el ' +
      'texto en pantalla. Reinténtalo más tarde o complétalo viendo el ' +
      'vídeo, sin inventar nada.',
    );
    return;
  }
  saveapiIntentosHoy++;
  saveapiIntentosMinuto.push(ahora);

  const guardarCache = (videoMp4Url: string) => {
    if (cacheSaveapi.size >= SAVEAPI_CACHE_MAX) {
      // Fuera la entrada más antigua (Map conserva orden de inserción).
      const primera = cacheSaveapi.keys().next().value;
      if (primera !== undefined) cacheSaveapi.delete(primera);
    }
    cacheSaveapi.set(canonica.shortcode, {
      video_mp4_url: videoMp4Url,
      caduca: Date.now() + (videoMp4Url ? SAVEAPI_CACHE_OK_MS : SAVEAPI_CACHE_FALLO_MS),
    });
  };

  try {
    const fetchImpl = opciones.fetchImpl || fetch;
    const control = new AbortController();
    const temporizador = setTimeout(() => control.abort(), 25_000);
    let res: Response;
    try {
      res = await fetchImpl(
        `${SAVEAPI_URL}?url=${encodeURIComponent(canonica.url)}`,
        {
          method: 'GET',
          // Sin seguir redirecciones: la clave solo va a api.saveapi.org.
          redirect: 'manual',
          signal: control.signal,
          headers: {
            'Authorization': `Bearer ${clave}`,
            'Accept': 'application/json',
          },
        },
      );
    } finally {
      clearTimeout(temporizador);
    }
    if (res.status !== 200) {
      try { await res.body?.cancel(); } catch { /* sin cuerpo */ }
      guardarCache('');
      p.respaldo_video_estado = 'fallo';
      p.avisos.push(
        res.status === 401 || res.status === 403
          ? 'Instagram no ha dejado leer el vídeo esta vez y el respaldo ' +
            'ha rechazado su clave, así que no he podido sacar el texto ' +
            'en pantalla. Complétalo viendo el vídeo, sin inventar nada.'
          : res.status === 402 || res.status === 429
            ? 'Instagram no ha dejado leer el vídeo esta vez y el respaldo ' +
              'se ha quedado sin créditos o ha llegado a su límite, así ' +
              'que no he podido sacar el texto en pantalla. Complétalo ' +
              'viendo el vídeo, sin inventar nada.'
            : `Instagram no ha dejado leer el vídeo esta vez y el respaldo ` +
              `falló (${res.status}), así que no he podido sacar el texto ` +
              'en pantalla. Reinténtalo dentro de un rato o complétalo ' +
              'viendo el vídeo, sin inventar nada.',
      );
      console.log(
        `saveapi: fallo HTTP ${res.status} shortcode=${canonica.shortcode}`,
      );
      return;
    }
    const { texto } = await leerConLimite(res, 500_000);
    let datos: unknown = null;
    try { datos = JSON.parse(texto); } catch { datos = null; }
    const creditos = creditosSaveapi(datos);
    if (creditos.usados !== undefined) p.saveapi_creditos_usados = creditos.usados;
    if (creditos.restantes !== undefined) {
      p.saveapi_creditos_restantes = creditos.restantes;
    }
    const mp4 = elegirMp4Saveapi(datos);
    if (!mp4) {
      guardarCache('');
      p.respaldo_video_estado = 'fallo';
      p.avisos.push(
        'Instagram no ha dejado leer el vídeo esta vez y el respaldo no ' +
        'devolvió ningún vídeo, así que no he podido sacar el texto en ' +
        'pantalla. Complétalo viendo el vídeo, sin inventar nada.',
      );
      console.log(`saveapi: sin medias shortcode=${canonica.shortcode}`);
      return;
    }
    guardarCache(mp4);
    p.video_mp4_url = mp4;
    p.video_mp4_fuente = 'saveapi';
    p.respaldo_video_estado = 'ok';
    console.log(
      `saveapi: ok shortcode=${canonica.shortcode}` +
      (creditos.usados !== undefined ? ` creditos_usados=${creditos.usados}` : '') +
      (creditos.restantes !== undefined
        ? ` creditos_restantes=${creditos.restantes}` : ''),
    );
  } catch {
    guardarCache('');
    p.respaldo_video_estado = 'fallo';
    p.avisos.push(
      'Instagram no ha dejado leer el vídeo esta vez y el respaldo no ' +
      'respondió, así que no he podido sacar el texto en pantalla. ' +
      'Reinténtalo dentro de un rato o complétalo viendo el vídeo, sin ' +
      'inventar nada.',
    );
    console.log(`saveapi: sin respuesta shortcode=${canonica.shortcode}`);
  }
}

// ---------------------------------------------------------------------------
// Orquestación: descargar (con seguridad) + extraer + estado/avisos
// ---------------------------------------------------------------------------

function resolverFoto(foto: string, base: string): string {
  if (!foto) return '';
  try {
    const u = new URL(foto, base);
    return validarUrlSegura(u.toString()) ? u.toString() : '';
  } catch {
    return '';
  }
}

function parcialABorrador(p: Parcial, transcripcion: string): Borrador {
  const avisos = [...p.avisos];
  // Título social: si la primera línea es una broma/frase y no el plato,
  // derivarlo del hashtag de plato de la fuente; si no hay, título honesto
  // editable. Nada inventado.
  let tituloPorCompletar = false;
  let tituloFuente: Borrador['titulo_fuente'] =
    p.titulo && pareceNombrePlato(p.titulo) ? 'descripcion' : 'sin-titulo';
  if ((p.plataforma === 'instagram' || p.plataforma === 'tiktok') &&
    !pareceNombrePlato(p.titulo)) {
    const deHashtag = tituloDesdeHashtags(
      `${p.descripcion || ''}\n${p.texto_fuente || ''}`,
    );
    if (deHashtag) {
      const mismo = deHashtag.toLowerCase() === (p.titulo || '').trim().toLowerCase();
      p.titulo = deHashtag;
      tituloFuente = 'hashtag';
      if (!mismo) avisos.push(
        'El título se ha sacado de un hashtag de la publicación porque la ' +
        'primera línea no era el nombre del plato; cámbialo si quieres.',
      );
    } else if (tituloDescriptivo(p.ingredientes, p.pasos, p.descripcion)) {
      p.titulo = tituloDescriptivo(p.ingredientes, p.pasos, p.descripcion);
      tituloFuente = 'descriptivo';
      avisos.push(
        'La publicación no nombra el plato: el título describe lo ' +
        'que se ve hacer; cámbialo si quieres.',
      );
    } else if (p.autor) {
      const autor = p.autor.startsWith('@') ? p.autor : `@${p.autor}`;
      p.titulo = `Receta de ${autor}`;
      tituloPorCompletar = true;
      avisos.push(
        'La publicación no dice el nombre del plato en la primera línea ' +
        'ni en los hashtags; ponle tú el título.',
      );
    }
  }
  if (p.pasos_desde_transcripcion && p.pasos.length) {
    avisos.push(
      'La descripción no traía los pasos: se han propuesto desde la ' +
      'transcripción de los subtítulos, tal cual se escuchan (los ' +
      'automáticos pueden tener errores). Revísalos antes de guardar.',
    );
  } else if (p.pasos_propuestos && p.pasos.length) {
    avisos.push(
      'Los pasos se han propuesto partiendo el texto corrido de la ' +
      'descripción; revísalos antes de guardar.',
    );
  }
  if (p.ingredientes_desde_transcripcion && p.ingredientes.length) {
    avisos.push(
      'La descripción no traía la lista de ingredientes: se han sacado de ' +
      'lo que nombra la fuente, con las cantidades tal cual se dicen ' +
      '(sin cantidad = «al gusto»). Revísalos antes de guardar.',
    );
  }
  if (!p.ingredientes.length) {
    avisos.push(p.plataforma === 'instagram' && p.video_mp4_url
      ? 'La descripción no trae la lista de ingredientes: la app va a ' +
        'buscarlos en el texto escrito en pantalla del vídeo.'
      : 'No se encontró una lista de ingredientes en la fuente; añádela tú si la sabes.');
  }
  if (!p.pasos.length) {
    // Instagram: si la página trajo el MP4, la app lee el texto escrito en
    // pantalla en el móvil (OCR) y fusiona; si Instagram sirvió la página
    // capada (throttling por IP, verificado 2026-12-18) no hay MP4 y se
    // avisa con honestidad. Facebook sigue sin vía de vídeo sin sesión.
    // Si el respaldo ya dejó su aviso concreto (sin clave / tope / fallo),
    // no duplicarlo con el genérico de Instagram.
    const respaldoYaAvisado = p.plataforma === 'instagram' &&
      !p.video_mp4_url && p.respaldo_video_estado !== '' &&
      p.respaldo_video_estado !== 'ok';
    if (!respaldoYaAvisado) avisos.push(transcripcion
      ? 'No se pudieron proponer pasos ni desde la descripción ni desde la ' +
        'transcripción; tienes la transcripción completa para revisarla.'
      : p.plataforma === 'instagram' && p.video_mp4_url
        ? 'La descripción no trae los pasos: la app va a leer el texto ' +
          'escrito en pantalla del vídeo en tu móvil' +
          (p.video_mp4_fuente === 'saveapi'
            ? ' (el vídeo se ha conseguido mediante el respaldo porque ' +
              'Instagram no lo sirvió al servidor)'
            : '') +
          '. Lo que se ve hacer pero no está escrito no se inventa.'
        : p.plataforma === 'instagram'
          ? 'Instagram no ha dejado leer el vídeo esta vez (a veces limita ' +
            'las lecturas seguidas), así que no he podido sacar los pasos ' +
            'del texto en pantalla. Reinténtalo dentro de un rato o ' +
            'complétalos viendo el vídeo, sin inventar nada.'
          : p.plataforma === 'facebook'
            ? 'La descripción no trae los pasos y el audio del vídeo no se ' +
              'puede leer sin iniciar sesión; mira el vídeo y complétalos ' +
              'tú, sin inventar nada.'
            : 'No se encontraron los pasos en la fuente; complétalos tú si los sabes.');
  }
  if (transcripcion) {
    avisos.push('Transcripción de subtítulos incluida tal cual, para que puedas contrastarla.');
  }
  if (!p.titulo) avisos.push('No se encontró un título en la fuente; ponle uno tú.');
  if (!p.foto) avisos.push('No se encontró foto en la fuente.');

  const estado: Estado =
    p.titulo && !tituloPorCompletar && p.ingredientes.length && p.pasos.length
      ? 'listo'
      : !p.ingredientes.length && !p.pasos.length && !p.descripcion && !transcripcion
        ? 'solo-enlace'
        : 'falta-algo';

  return {
    ok: true,
    plataforma: p.plataforma,
    titulo: normalizarTituloPlato(p.titulo),
    autor: p.autor,
    descripcion: p.descripcion,
    ingredientes: p.ingredientes,
    pasos: p.pasos,
    foto: resolverFoto(p.foto, p.fuente_url),
    video_url: p.video_url,
    video_mp4_url: p.video_mp4_url || '',
    video_mp4_fuente: p.video_mp4_url ? p.video_mp4_fuente : '',
    ...(p.video_bloqueado
      ? { video_bloqueado: p.video_bloqueado } : {}),
    ...(p.saveapi_creditos_usados !== undefined
      ? { saveapi_creditos_usados: p.saveapi_creditos_usados } : {}),
    ...(p.saveapi_creditos_restantes !== undefined
      ? { saveapi_creditos_restantes: p.saveapi_creditos_restantes } : {}),
    fuente_url: p.fuente_url,
    texto_fuente: p.texto_fuente,
    transcripcion,
    estado,
    avisos,
    titulo_fuente: tituloFuente,
  };
}

async function traerTranscripcion(
  p: Parcial,
  fetchImpl?: FetchImpl,
): Promise<string> {
  if (!p.subtitulo_url) return '';
  const intentar = async (url: string): Promise<string> => {
    const res = await fetchSeguro(url, {
      fetchImpl,
      limiteBytes: 1_000_000,
      accept: 'text/vtt,text/plain,application/json,*/*;q=0.5',
    });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return limpiarSubtitulos(res.texto);
  };
  try {
    let texto = await intentar(p.subtitulo_url);
    if (!texto && /[?&]fmt=json3/.test(p.subtitulo_url)) {
      // YouTube a veces devuelve vacío en json3: reintentar en VTT.
      texto = await intentar(p.subtitulo_url.replace('fmt=json3', 'fmt=vtt'));
    }
    if (texto && p.subtitulo_idioma && !/^(spa|es)/i.test(p.subtitulo_idioma)) {
      p.avisos.push(`Los subtítulos disponibles están en otro idioma (${p.subtitulo_idioma}).`);
    }
    if (!texto) {
      p.avisos.push(p.plataforma === 'youtube'
        ? 'YouTube anuncia subtítulos para este vídeo pero devolvió la ' +
          'transcripción vacía; no se ha podido traer.'
        : 'Había subtítulos pero no se pudieron leer.');
    }
    return texto;
  } catch {
    p.avisos.push('No se pudieron descargar los subtítulos del vídeo.');
    return '';
  }
}

// Trae la transcripción y, si la descripción no traía pasos, los propone
// segmentándola (automático; la usuaria solo revisa).
async function completarConTranscripcion(
  p: Parcial,
  fetchImpl?: FetchImpl,
): Promise<string> {
  const transcripcion = await traerTranscripcion(p, fetchImpl);
  if (transcripcion) {
    if (!p.ingredientes.length) {
      const desdeAudio = ingredientesDesdeTextoHablado(transcripcion);
      if (desdeAudio.length) {
        p.ingredientes = desdeAudio;
        p.ingredientes_desde_transcripcion = true;
      }
    }
    // Pasos: si no hay, o si quedó una sola frase larga con varias
    // acciones (la receta entera en un paso), se segmenta lo escuchado.
    const unSoloPasoLargo = p.pasos.length === 1 && p.pasos[0].length > 90;
    if (!p.pasos.length || unSoloPasoLargo) {
      const propuestos = pasosDesdeTranscripcion(transcripcion);
      if (propuestos.length > p.pasos.length) {
        p.pasos = propuestos;
        p.pasos_propuestos = true;
        p.pasos_desde_transcripcion = true;
      }
    }
  }
  return transcripcion;
}

// Borrador mínimo "solo-enlace" cuando la plataforma no deja leer nada pero
// el enlace (y a veces el autor) sí se puede guardar.
function borradorSoloEnlace(
  plataforma: Plataforma,
  url: string,
  aviso: string,
): Borrador {
  const p = parcialVacio(plataforma, url);
  p.video_url = plataforma === 'web' ? '' : url;
  if (plataforma === 'instagram' || plataforma === 'facebook') {
    p.autor = autorDesdeUrlSocial(url, plataforma);
  }
  if (plataforma === 'tiktok') {
    const m = url.match(/tiktok\.com\/@([^/?#]+)/i);
    if (m) p.autor = '@' + decodeURIComponent(m[1]);
  }
  p.avisos.push(aviso);
  return parcialABorrador(p, '');
}

export async function importarReceta(
  urlEntrada: string,
  // saveapiKey: solo pruebas locales; en producción va del secreto.
  opciones: { fetchImpl?: FetchImpl; saveapiKey?: string;
    // v190: relectura ligera de descripcion para corregir el titulo
    // de un acierto de cache completa. Sin video_versions, sin
    // saveapi, sin transcripcion y sin reintentos caros.
    soloTitulo?: boolean } = {},
): Promise<Borrador | ErrorImportacion> {
  const fetchImpl = opciones.fetchImpl;
  const url = validarUrlSegura(urlEntrada);
  if (!url) {
    return {
      ok: false,
      error: 'Esa dirección no es válida: tiene que ser un enlace http o https público.',
      plataforma: detectarPlataforma(String(urlEntrada || '')),
      fuente_url: typeof urlEntrada === 'string' ? urlEntrada.trim() : '',
    };
  }
  const plataformaInicial = detectarPlataforma(url);

  try {
    // --- YouTube: oEmbed + página watch (también para Shorts/youtu.be) ---
    if (plataformaInicial === 'youtube') {
      const id = idVideoYouTube(url);
      if (!id) {
        return {
          ok: false,
          error: 'No se reconoció ningún vídeo en ese enlace de YouTube.',
          plataforma: 'youtube',
          fuente_url: url.toString(),
        };
      }
      const canonica = /\/shorts\//.test(url.pathname)
        ? `https://www.youtube.com/shorts/${id}`
        : `https://www.youtube.com/watch?v=${id}`;
      const [oembedRes, paginaRes] = await Promise.allSettled([
        fetchSeguro(
          'https://www.youtube.com/oembed?url=' +
            encodeURIComponent(`https://www.youtube.com/watch?v=${id}`) + '&format=json',
          { fetchImpl, limiteBytes: 200_000, accept: 'application/json' },
        ),
        fetchSeguro(`https://www.youtube.com/watch?v=${id}`, { fetchImpl }),
      ]);
      let oembed: Record<string, unknown> | null = null;
      if (oembedRes.status === 'fulfilled' && oembedRes.value.status === 200) {
        try { oembed = JSON.parse(oembedRes.value.texto) as Record<string, unknown>; }
        catch { oembed = null; }
      }
      const html = paginaRes.status === 'fulfilled' && paginaRes.value.status === 200
        ? paginaRes.value.texto
        : '';
      if (!oembed && !html) {
        return {
          ok: false,
          error: 'YouTube no dejó leer ese vídeo (puede ser privado o no existir).',
          plataforma: 'youtube',
          fuente_url: canonica,
        };
      }
      const p = extraerYouTube(html, canonica, oembed);
      if (!html) {
        p.avisos.push('Solo se pudo leer el título y la foto de YouTube, no la descripción.');
      }
      const transcripcion = opciones.soloTitulo ? ''
        : await completarConTranscripcion(p, fetchImpl);
      return parcialABorrador(p, transcripcion);
    }

    // --- Resto: descargar la página siguiendo redirecciones (enlaces
    // cortos vm.tiktok.com, tiktok.com/t/, fb.watch, share…) y despachar
    // según la plataforma de la URL FINAL. ---
    const res = await fetchSeguro(url.toString(), {
      fetchImpl,
      // Instagram: UNA sola lectura de la página pública completa con UA
      // de escritorio (~950 KB): trae OG/descripción y `video_versions`
      // con el MP4. Leerla entera es la clave; con 100 KB no se veía el
      // vídeo. Facebook sigue con el agente de vista previa de Meta.
      // Instagram/Facebook: primero OG ligero con agente de vista
      // previa de Meta (120 KB). La página completa de 1,6 MB solo se
      // lee si hace falta el MP4 y saveapi no lo resolvió (abajo):
      // parsear 1,6 MB por petición agotaba la CPU del isolate (546).
      userAgent: plataformaInicial === 'facebook' ||
          plataformaInicial === 'instagram'
        ? UA_VISTA_PREVIA_META
        : undefined,
      limiteBytes: plataformaInicial === 'instagram'
        ? 120_000
        : plataformaInicial === 'facebook'
          ? 100_000
          : plataformaInicial === 'tiktok'
            ? 700_000
            : undefined,
    });
    const plataforma = detectarPlataforma(res.urlFinal);

    if (res.status >= 400) {
      if (plataforma === 'web') {
        return {
          ok: false,
          error: `Esa página respondió con un error (${res.status}) y no se pudo leer.`,
          plataforma,
          fuente_url: res.urlFinal,
        };
      }
      if (plataforma === 'instagram') {
        // Aunque Instagram responda error, el respaldo puede resolver el
        // MP4 para leer el texto en pantalla en la app.
        const pError = parcialVacio('instagram', res.urlFinal);
        pError.video_url = res.urlFinal;
        pError.autor = autorDesdeUrlSocial(res.urlFinal, 'instagram');
        pError.avisos.push(
          `Instagram respondió con un error (${res.status}) y no dejó leer ` +
          'la publicación; se guarda el enlace.',
        );
        if (!opciones.soloTitulo) {
          await intentarVideoVersionsPaginaPublica(
            pError, res.urlFinal, opciones);
          await aplicarRespaldoSaveapi(pError, res.urlFinal, opciones);
        }
        return parcialABorrador(pError, '');
      }
      return borradorSoloEnlace(
        plataforma,
        res.urlFinal,
        `La plataforma respondió con un error (${res.status}) y no dejó leer ` +
          'la publicación; se guarda solo el enlace.',
      );
    }

    let p: Parcial;
    if (plataforma === 'tiktok') {
      p = extraerTikTok(res.texto, res.urlFinal);
      // Sin datos completos: reintentos legítimos — oEmbed oficial (confirma
      // el vídeo y su id) y la página canónica con agente móvil. El bloqueo
      // por región (10231) lo resuelve manejarPeticion re-invocando la
      // función en una región europea.
      const bloqueoRegion = p.avisos.some((a) =>
        a.includes('región desde la que pregunta'));
      if (!p.descripcion && !p.foto && !bloqueoRegion) {
        const idEnUrl = res.urlFinal.match(/\/video\/(\d+)/);
        if (idEnUrl) {
          try {
            const oe = await fetchSeguro(
              'https://www.tiktok.com/oembed?url=' +
                encodeURIComponent(res.urlFinal.split('?')[0]),
              { fetchImpl, limiteBytes: 200_000, accept: 'application/json' },
            );
            if (oe.status === 200) {
              const datos = JSON.parse(oe.texto) as Record<string, unknown>;
              if (typeof datos['title'] === 'string' && datos['title']) {
                p.titulo = tituloDesdeDescripcion(datos['title'] as string);
              }
              if (typeof datos['author_name'] === 'string' && datos['author_name'] && !p.autor) {
                p.autor = datos['author_name'] as string;
              }
              if (typeof datos['thumbnail_url'] === 'string' && datos['thumbnail_url']) {
                p.foto = datos['thumbnail_url'] as string;
              }
            }
          } catch { /* oEmbed sin datos: se sigue con lo que haya */ }
          try {
            const canonica = res.urlFinal.split('?')[0];
            const movil = await fetchSeguro(canonica, {
              fetchImpl, userAgent: UA_MOVIL,
            });
            if (movil.status === 200) {
              const pMovil = extraerTikTok(movil.texto, movil.urlFinal);
              if (pMovil.descripcion || pMovil.foto) p = pMovil;
            }
          } catch { /* se queda el primer resultado */ }
        }
      }
    } else if (plataforma === 'instagram' || plataforma === 'facebook') {
      p = extraerInstagramFacebook(res.texto, res.urlFinal, plataforma);
      // Sin descripción ni MP4 (página capada por throttling): un único
      // reintento con el agente de vista previa de Meta (OG público) y,
      // si aún nada, la página embed. Con moderación: cada lectura extra
      // acerca el límite de Instagram.
      if (!p.descripcion && !p.video_mp4_url) {
        const intentos = [res.urlFinal];
        const mReel = res.urlFinal.match(
          /instagram\.com\/(?:[^/?#]+\/)?(reel|p|tv)\/([^/?#]+)/i,
        );
        if (plataforma === 'instagram' && mReel) {
          intentos.push(
            `https://www.instagram.com/${mReel[1]}/${mReel[2]}/embed/captioned/`,
          );
        }
        for (const intento of intentos) {
          try {
            const r2 = await fetchSeguro(intento, {
              fetchImpl, userAgent: UA_VISTA_PREVIA_META, limiteBytes: 100_000,
            });
            if (r2.status !== 200) continue;
            const p2 = extraerInstagramFacebook(r2.texto, res.urlFinal, plataforma);
            if (p2.descripcion || p2.foto || p2.titulo || p2.video_mp4_url) {
              if (!p2.video_mp4_url) p2.video_mp4_url = p.video_mp4_url;
              p = p2; break;
            }
          } catch { /* siguiente intento */ }
        }
      }
      // v107: primero video_versions de la página pública (gratis,
      // sin quemar saveapi) y solo si no hay MP4, respaldo saveapi.
      if (plataforma === 'instagram' && !opciones.soloTitulo) {
        await intentarVideoVersionsPaginaPublica(
          p, res.urlFinal, opciones);
        await aplicarRespaldoSaveapi(p, res.urlFinal, opciones);
        if (!p.video_mp4_url && p.video_bloqueado === 'copyright') {
          p.avisos.push(
            'Instagram marca este vídeo como bloqueado por derechos ' +
            '(copyright_blocked) y no sirve el MP4 por la vía ' +
            'pública, así que no he podido leer ni el texto en ' +
            'pantalla ni el audio. Te dejo lo que traía la ' +
            'descripción, sin inventar nada.');
        }
      }
      // Aunque Meta bloquee de verdad, el reel está localizado: borrador
      // solo-enlace con aviso claro, nunca un error de "no localizado".
      // Con MP4 del respaldo ya no es "sin nada": la app leerá la pantalla.
      const sinNada = !p.titulo && !p.descripcion && !p.foto &&
        !p.ingredientes.length && !p.pasos.length && !p.video_mp4_url;
      if (sinNada) {
        const nombre = plataforma === 'instagram' ? 'Instagram' : 'Facebook';
        if (!p.avisos.length) {
          p.avisos.push(
            `${nombre} no dejó leer la publicación sin iniciar sesión. ` +
            'El enlace sí está localizado y se guarda como borrador para ' +
            'que puedas abrirlo y completar la receta a mano.',
          );
        }
        return parcialABorrador(p, '');
      }
    } else if (plataforma === 'youtube') {
      // Enlace acortado de terceros que aterriza en YouTube.
      p = extraerYouTube(res.texto, res.urlFinal, null);
    } else {
      p = extraerWeb(res.texto, res.urlFinal);
      p.video_url = '';
    }
    if (res.truncado && plataforma !== 'instagram' && plataforma !== 'facebook') {
      p.avisos.push('La página era muy grande y solo se leyó una parte; puede faltar texto.');
    }
    const transcripcion = opciones.soloTitulo ? ''
      : await completarConTranscripcion(p, fetchImpl);
    return parcialABorrador(p, transcripcion);
  } catch (e) {
    const mensaje = e instanceof Error ? e.message : 'No se pudo leer ese enlace.';
    // En redes sociales, guardar al menos el enlace (y el autor si la URL
    // lo lleva) es más útil que un error seco.
    if (plataformaInicial === 'instagram') {
      // Instagram ni respondió: el respaldo aún puede dar el MP4.
      const pError = parcialVacio('instagram', url.toString());
      pError.video_url = url.toString();
      pError.autor = autorDesdeUrlSocial(url.toString(), 'instagram');
      pError.avisos.push(`${mensaje} Se guarda el enlace.`);
      if (!opciones.soloTitulo) {
        await intentarVideoVersionsPaginaPublica(
          pError, url.toString(), opciones);
        await aplicarRespaldoSaveapi(pError, url.toString(), opciones);
      }
      return parcialABorrador(pError, '');
    }
    if (plataformaInicial !== 'web' && plataformaInicial !== 'youtube') {
      return borradorSoloEnlace(
        plataformaInicial,
        url.toString(),
        `${mensaje} Se guarda solo el enlace para completarlo a mano.`,
      );
    }
    return {
      ok: false,
      error: mensaje,
      plataforma: plataformaInicial,
      fuente_url: url.toString(),
    };
  }
}

// ---------------------------------------------------------------------------
// HTTP: POST {url} o GET ?url= · CORS abierto para la app
// ---------------------------------------------------------------------------

function respuestaJson(cuerpo: unknown, status: number): Response {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { ...CABECERAS_CORS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// Puerta Premium de importación Ñam Ñam (preparada 2026-12-23, sin desplegar).
//
// Reglas de Yani: importación masiva (varios enlaces) y de colección solo
// Premium y admin; registrado gratuito de una en una; visitante sin
// importar; Yani admin (yanih85@gmail.com) acceso total, nunca bloqueada.
//
// Cómo verifica: la app manda el token de sesión de Supabase Auth como
// Authorization: Bearer <token> (antes mandaba la clave publicable, que no
// identifica a nadie) y x-namnam-modo: una|masiva|coleccion. Aquí se
// comprueba el token contra /auth/v1/user, se lee el plan en
// public.perfiles con la service role key (solo en el servidor) y se
// registra el uso con la RPC registrar_uso_importacion (ver SQL), que
// pone topes por usuario para que «de una en una» en bucle no sea una
// masiva encubierta. Sin service role o sin RPC se falla cerrado (503):
// el orden de despliegue es SQL -> funciones -> app v101.
//
// La re-invocación interna de importar-receta (región europea) se firma
// con la service role key + x-namnam-interno: sin esa clave nadie puede
// fingirla desde fuera, y no cuenta uso dos veces por la misma receta.

const ADMIN_IMPORTACION = "yanih85@gmail.com";

function envDe(deps, nombre) {
  if (deps && deps.env) return deps.env[nombre] || "";
  if (typeof Deno !== "undefined" && Deno.env) return Deno.env.get(nombre) || "";
  return "";
}

function modoDe(req, modoExplicito) {
  const m = String(modoExplicito ||
    (req.headers && req.headers.get("x-namnam-modo")) || "una")
    .toLowerCase();
  return m === "masiva" || m === "coleccion" ? m : "una";
}

async function verificarPuertaPremium(req, funcion, deps) {
  deps = deps || {};
  const hacerFetch = deps.fetchImpl || fetch;
  const modo = modoDe(req, deps.modo);
  const base = String(envDe(deps, "SUPABASE_URL") || "").replace(/\/+$/, "");
  const claveAnon = envDe(deps, "SUPABASE_ANON_KEY");
  const claveServicio = envDe(deps, "SUPABASE_SERVICE_ROLE_KEY");
  const auth = (req.headers && req.headers.get("authorization")) || "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();

  if (!base || !claveServicio) {
    return { ok: false, estadoHttp: 503, error: "puerta-sin-configurar",
      detalle: "Falta configuración del servidor para comprobar el plan.",
      modo };
  }

  // Re-invocación interna firmada con la service role key.
  if (token && token === claveServicio &&
      req.headers.get("x-namnam-interno") === "1") {
    const email = String(req.headers.get("x-namnam-email") || "")
      .toLowerCase();
    const esAdmin = email === ADMIN_IMPORTACION ||
      req.headers.get("x-namnam-admin") === "1";
    const esPremium = esAdmin ||
      req.headers.get("x-namnam-premium") === "1";
    if (modo !== "una" && !esPremium) {
      return { ok: false, estadoHttp: 403, error: "premium-masiva",
        detalle: "La importación masiva y de colecciones es Premium.",
        modo, email, esPremium, esAdmin };
    }
    return { ok: true, modo, email, esPremium, esAdmin, interno: true };
  }

  if (!token || token === claveAnon ||
      token === envDe(deps, "SUPABASE_PUBLISHABLE_KEY")) {
    return { ok: false, estadoHttp: 401, error: "sin-sesion",
      detalle: "Para importar necesitas tu cuenta ÑamÑam.", modo };
  }

  let usuario = null;
  try {
    const r = await hacerFetch(base + "/auth/v1/user", {
      headers: {
        apikey: claveAnon || req.headers.get("apikey") || "",
        Authorization: "Bearer " + token,
      },
    });
    if (r.ok) usuario = await r.json().catch(() => null);
  } catch { /* usuario sigue null: sesión no válida */ }
  const email = String((usuario && usuario.email) || "").toLowerCase();
  if (!email) {
    return { ok: false, estadoHttp: 401, error: "sesion-no-valida",
      detalle: "Tu sesión no se ha podido comprobar. Entra otra vez " +
        "en tu cuenta ÑamÑam.", modo };
  }

  let esAdmin = email === ADMIN_IMPORTACION;
  let esPremium = esAdmin;
  let plan = esPremium ? "Premium" : "Gratuito";
  if (!esAdmin) {
    let fila = null;
    try {
      const r = await hacerFetch(base +
        "/rest/v1/perfiles?email=eq." + encodeURIComponent(email) +
        "&select=plan,es_admin,es_premium", {
          headers: {
            apikey: claveServicio,
            Authorization: "Bearer " + claveServicio,
          },
        });
      if (r.ok) {
        const datos = await r.json().catch(() => null);
        fila = Array.isArray(datos) ? datos[0] : null;
      }
    } catch { /* sin fila: se trata como gratuito, nunca Premium */ }
    esAdmin = !!(fila && fila.es_admin);
    esPremium = esAdmin || !!(fila &&
      (fila.es_premium || fila.plan === "Premium"));
    plan = esPremium ? "Premium" : "Gratuito";
  }

  if (modo !== "una" && !esPremium) {
    return { ok: false, estadoHttp: 403, error: "premium-masiva",
      detalle: "Esto es Premium 👑 La importación masiva y de " +
        "colecciones es para cuentas Premium. Con tu cuenta puedes " +
        "importar de una en una, dentro de tus 5 ÑAMs.",
      modo, email, plan, esPremium, esAdmin };
  }

  // v190: deps.sinUso (relectura solo-titulo de un acierto de cache)
  // salta el registro de uso; sesion/plan/modo intactos, como cache.
  if (!esAdmin && !deps.sinUso) {
    let uso = null;
    try {
      const r = await hacerFetch(base +
        "/rest/v1/rpc/registrar_uso_importacion", {
          method: "POST",
          headers: {
            apikey: claveServicio,
            Authorization: "Bearer " + claveServicio,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            p_email: email,
            p_funcion: funcion,
            p_modo: modo,
            p_es_premium: esPremium,
          }),
        });
      if (r.ok) {
        const datos = await r.json().catch(() => null);
        uso = Array.isArray(datos) ? datos[0] : datos;
      }
    } catch { /* uso sigue null: falla cerrado abajo */ }
    if (!uso || typeof uso.permitido !== "boolean") {
      return { ok: false, estadoHttp: 503, error: "uso-no-disponible",
        detalle: "No he podido comprobar el uso de importación en " +
          "el servidor. Reinténtalo dentro de un rato.",
        modo, email, plan, esPremium, esAdmin };
    }
    if (!uso.permitido) {
      return { ok: false, estadoHttp: 429, error: "tope-uso",
        detalle: "Has llegado al tope de importación de este rato " +
          "para tu cuenta. Reinténtalo más tarde.",
        modo, email, plan, esPremium, esAdmin, uso };
    }
  }

  return { ok: true, modo, email, plan, esPremium, esAdmin };
}


export async function manejarPeticion(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CABECERAS_CORS });
  }
  let urlEntrada = '';
  let modoEntrada = req.headers.get('x-namnam-modo') || 'una';
  let soloTitulo = false;
  if (req.method === 'GET') {
    try {
      urlEntrada = new URL(req.url).searchParams.get('url') || '';
    } catch {
      urlEntrada = '';
    }
  } else if (req.method === 'POST') {
    try {
      const cuerpo = await req.json() as Record<string, unknown>;
      urlEntrada = typeof cuerpo?.url === 'string' ? cuerpo.url : '';
      if (typeof cuerpo?.modo === 'string') modoEntrada = cuerpo.modo;
      soloTitulo = cuerpo?.solo_titulo === true;
    } catch {
      urlEntrada = '';
    }
  } else {
    return respuestaJson(
      {
        ok: false,
        error: 'Método no permitido: usa POST con {"url": "…"} o GET con ?url=…',
        plataforma: 'web',
        fuente_url: '',
      } satisfies ErrorImportacion,
      405,
    );
  }
  const puerta = await verificarPuertaPremium(req, 'importar-receta',
    { modo: modoEntrada, sinUso: soloTitulo });
  if (!puerta.ok) {
    return respuestaJson(
      {
        ok: false,
        error: puerta.detalle || puerta.error,
        codigo: puerta.error,
        plataforma: detectarPlataforma(urlEntrada),
        fuente_url: urlEntrada.trim(),
      } satisfies ErrorImportacion,
      puerta.estadoHttp || 403,
    );
  }
  if (!validarUrlSegura(urlEntrada)) {
    return respuestaJson(
      {
        ok: false,
        error: urlEntrada
          ? 'Esa dirección no es válida: tiene que ser un enlace http o https público.'
          : 'Falta la dirección a importar: envía {"url": "https://…"} o ?url=https://…',
        plataforma: detectarPlataforma(urlEntrada),
        fuente_url: urlEntrada.trim(),
      } satisfies ErrorImportacion,
      400,
    );
  }
  // Fallos de extracción: 200 con ok:false para que la app enseñe el aviso.
  const resultado = await importarReceta(urlEntrada,
    { soloTitulo });
  // TikTok bloquea algunos vídeos por región (10231 cross_border): si esta
  // ejecución cayó fuera de Europa y solo se pudo guardar el enlace, la
  // función se re-invoca a sí misma en una región europea (x-region), donde
  // TikTok sí sirve el vídeo. Una sola vez, con la misma autorización que
  // trajo la app; si el reintento no mejora, se devuelve el primer resultado.
  if (
    resultado.ok && resultado.plataforma === 'tiktok' &&
    resultado.estado === 'solo-enlace' && !soloTitulo &&
    !req.headers.get('x-namnam-reintento-region')
  ) {
    try {
      const cabeceras: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-region': 'eu-west-3',
        'x-namnam-reintento-region': '1',
      };
      // La pasarela puede no reenviar las cabeceras de la app: la clave
      // pública del proyecto está en el entorno de la función.
      const clavePublica = typeof Deno !== 'undefined'
        ? Deno.env.get('SUPABASE_ANON_KEY') || ''
        : '';
      const claveServicio = typeof Deno !== 'undefined'
        ? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
        : '';
      if (claveServicio) {
        cabeceras['Authorization'] = `Bearer ${claveServicio}`;
        cabeceras['apikey'] = claveServicio;
        cabeceras['x-namnam-interno'] = '1';
        cabeceras['x-namnam-email'] = puerta.email || '';
        cabeceras['x-namnam-premium'] = puerta.esPremium ? '1' : '0';
        cabeceras['x-namnam-admin'] = puerta.esAdmin ? '1' : '0';
        cabeceras['x-namnam-modo'] = puerta.modo || 'una';
      } else {
        const auth = req.headers.get('authorization') ||
          (clavePublica ? `Bearer ${clavePublica}` : '');
        const apikey = req.headers.get('apikey') || clavePublica;
        if (auth) cabeceras['Authorization'] = auth;
        if (apikey) cabeceras['apikey'] = apikey;
      }
      // req.url dentro de la función es interna (/importar-receta): la
      // dirección pública es https://<proyecto>.supabase.co/functions/v1/…
      const baseProyecto = typeof Deno !== 'undefined'
        ? Deno.env.get('SUPABASE_URL') || ''
        : '';
      if (!baseProyecto) throw new Error('Sin SUPABASE_URL en el entorno.');
      const destino = new URL(
        `${baseProyecto.replace(/\/$/, '')}/functions/v1/importar-receta?forceFunctionRegion=eu-west-3`,
      );
      const reintento = await fetch(destino.toString(), {
        method: 'POST',
        headers: cabeceras,
        body: JSON.stringify({ url: urlEntrada, modo: puerta.modo }),
        signal: AbortSignal.timeout(30000),
      });
      if (reintento.ok) {
        const mejor = await reintento.json() as Borrador;
        if (
          mejor && mejor.ok &&
          (mejor.titulo || mejor.ingredientes?.length ||
            mejor.pasos?.length || mejor.foto || mejor.transcripcion)
        ) {
          return respuestaJson(mejor, 200);
        }
      }
    } catch { /* se devuelve el resultado original */ }
  }
  if (soloTitulo && resultado.ok) {
    // v190: solo titulo/autor de la descripcion fresca; nada de
    // ingredientes/pasos/foto que pisen lo completo de la cache.
    return respuestaJson({
      ok: true,
      plataforma: resultado.plataforma,
      titulo: resultado.titulo,
      titulo_fuente: resultado.titulo_fuente || 'sin-titulo',
      autor: resultado.autor,
      fuente_url: resultado.fuente_url,
    }, 200);
  }
  return respuestaJson(resultado, 200);
}

// Solo en Deno (Supabase Edge Functions) se arranca el servidor; en Node el
// módulo se importa para probar las funciones puras sin servir nada.
declare const Deno: {
  serve: (h: (req: Request) => Promise<Response>) => unknown;
  env: { get: (nombre: string) => string | undefined };
} | undefined;
if (typeof Deno !== 'undefined') {
  Deno.serve(manejarPeticion);
}
