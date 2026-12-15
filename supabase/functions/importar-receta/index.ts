// supabase/functions/importar-receta/index.ts
// Edge Function de Ñam Ñam: importación AUTOMÁTICA de un enlace (TikTok,
// YouTube, Instagram, Facebook o web/blog). La usuaria pega el enlace y la
// función trae sola título, autor, ingredientes, pasos, foto y vídeo; ella
// solo revisa y guarda. Ingredientes/pasos salen de la descripción parseada
// o del JSON-LD; si la descripción no trae pasos, se proponen segmentando la
// transcripción de subtítulos (fiel a lo escuchado, marcados para revisar).
// El pegado manual es solo el último recurso honesto cuando la plataforma no
// deja leer nada sin sesión (Instagram/Facebook). NO descarga vídeos de
// ninguna plataforma y NO inventa ingredientes, cantidades ni pasos: lo que
// la fuente no dice, queda vacío y se avisa en `avisos`.
//
// Uso:  POST { "url": "https://..." }   o   GET ?url=https://...
// Respuesta: { ok:true, plataforma, titulo, autor, descripcion, ingredientes,
//   pasos, foto, video_url, fuente_url, texto_fuente, transcripcion,
//   estado:'listo'|'falta-algo'|'solo-enlace', avisos:[] }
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
  fuente_url: string;
  texto_fuente: string;
  transcripcion: string;
  estado: Estado;
  avisos: string[];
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
  foto: string;
  video_url: string;
  fuente_url: string;
  texto_fuente: string;
  subtitulo_url: string;
  subtitulo_idioma: string;
  avisos: string[];
}

const UA_NAVEGADOR =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TIMEOUT_MS = 12000;
const LIMITE_BYTES = 2_000_000; // ~2 MB por respuesta
const MAX_REDIRECCIONES = 5;

const CABECERAS_CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'content-type, authorization, apikey, x-client-info',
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
  candidato = quitarHashtags(quitarEmojis(candidato))
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—:;,.·•|]+|[\s\-–—:;,.·•|]+$/g, '')
    .trim();
  if (/^(ingredientes|ingredients|pasos|preparación|elaboración)$/i.test(candidato)) return '';
  if (candidato.length > 80) {
    candidato = candidato.slice(0, 80).replace(/\s+\S*$/, '').trim();
  }
  return candidato.length >= 3 ? candidato : '';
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
  let texto = '';
  let bytes = 0;
  let truncado = false;
  for (;;) {
    const { done, value } = await lector.read();
    if (done) break;
    if (!value) continue;
    bytes += value.byteLength;
    if (bytes > limite) {
      const permitido = value.byteLength - (bytes - limite);
      if (permitido > 0) texto += decodificador.decode(value.subarray(0, permitido), { stream: true });
      truncado = true;
      try { await lector.cancel(); } catch { /* ya cerrado */ }
      break;
    }
    texto += decodificador.decode(value, { stream: true });
  }
  texto += decodificador.decode();
  return { texto, truncado };
}

export async function fetchSeguro(
  entrada: string,
  opciones: { fetchImpl?: FetchImpl; timeoutMs?: number; limiteBytes?: number; accept?: string } = {},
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
          'User-Agent': UA_NAVEGADOR,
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
  'pon', 'dej', 'volte', 'asa',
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
  'pasos', 'steps',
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
    '(?:^|\\s)(' +
      nombres.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') +
      ')\\b([^\\n:]{0,40})?:',
    'i',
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
const ES_CIERRE = /^(sígueme|sigueme|guarda|comparte|mándaselo|mandaselo|suscríbete|suscribete|follow|save this|link en|enlace en|más recetas|mas recetas|espero que|que aproveche|¡?buen provecho|a disfrutar|disfruta)/i;

function limpiarLineaIngrediente(s: string): string {
  return quitarHashtags(quitarInvisibles(s))
    .replace(/^[\s🔸🔹▪▸►•·\-–—*✓✔✅👉➡]+/u, '')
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

const VIÑETAS_INLINE = /[🔸🔹▪▸►✓✔✅👉➡]/u;

// Extrae ingredientes de un bloque. Devuelve también el texto corrido que
// sobra tras la lista (posible preparación) para que lo juzgue el llamante.
function extraerIngredientesDeBloque(bloque: string): { ingredientes: string[]; sobrante: string } {
  const ingredientes: string[] = [];
  const sobrantes: string[] = [];
  const texto = quitarInvisibles(bloque).trim();
  if (!texto) return { ingredientes, sobrante: '' };

  const hayViñetas =
    VIÑETAS_INLINE.test(texto) || /(?:^|\n)\s*[•·\-–—*]\s+\S/.test(texto) ||
    /\s[•·]\s+\S/.test(texto);

  let candidatos: string[] = [];
  if (hayViñetas) {
    // Viñetas inline (🔸2 patatas 🔸4 salchichas…) o por líneas (• …).
    candidatos = texto
      .replace(/[🔸🔹▪▸►✓✔✅👉➡]/gu, '\n')
      .replace(/(?:^|\n)\s*[•·\-–—*]\s+/g, '\n')
      .replace(/\s[•·]\s+/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    // Lo que haya antes de la primera viñeta no es ingrediente: si parece
    // preparación va al sobrante; si es charla corta, se descarta de la
    // lista pero queda en texto_fuente.
    // (El primer candidato solo es "antes de viñeta" si el bloque no
    // empezaba por viñeta; en ese caso suele ser resto de la cabecera.)
  } else {
    const lineas = texto.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lineas.length === 1 && lineas[0].includes(',') && !/[.!?]/.test(lineas[0])) {
      // "huevos, patatas, sal" en una línea: lista por comas si cada trozo
      // es corto.
      const trozos = lineas[0].split(',').map((t) => t.trim()).filter(Boolean);
      if (trozos.length >= 2 && trozos.every((t) => t.length <= 45)) candidatos = trozos;
      else candidatos = lineas;
    } else {
      candidatos = lineas;
    }
  }

  for (const bruto of candidatos) {
    let candidato = bruto.trim();
    // Bloque de hashtags / cierre social: fin de la lista.
    if (/^(#[\p{L}\p{N}_]+\s*)+$/u.test(candidato)) break;
    if (ES_CIERRE.test(candidato)) {
      if (parecePreparacion(candidato)) sobrantes.push(candidato);
      break;
    }
    const [ing, resto] = separarPreparacionPegada(candidato);
    candidato = limpiarLineaIngrediente(ing);
    if (resto) sobrantes.push(resto);
    if (!candidato) continue;
    // Línea larga con frases = párrafo, no ingrediente: al sobrante.
    if (candidato.length > 90 && /[.!?]/.test(candidato)) {
      sobrantes.push(bruto.trim());
      continue;
    }
    if (candidato.length > 140) { sobrantes.push(bruto.trim()); continue; }
    ingredientes.push(candidato);
    if (resto) break; // tras la preparación pegada ya no hay más lista
  }
  return { ingredientes, sobrante: sobrantes.join(' ').trim() };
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
    .filter((f) => f.length >= 4 && !f.endsWith('?') && !ES_CIERRE.test(f));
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

  // Numerados: "1. …", "1) …", "Paso 1: …", también inline tras salto.
  const numerados = texto.split(/(?:^|\n)\s*(?:paso\s*)?\d{1,2}\s*[.)\-:]\s+/i)
    .map((p) => p.trim()).filter(Boolean);
  const hayNumeracion = /(?:^|\n)\s*(?:paso\s*)?1\s*[.)\-:]\s+/i.test(texto) &&
    /(?:^|\n)\s*(?:paso\s*)?2\s*[.)\-:]\s+/i.test(texto);
  let pasos: string[];
  if (hayNumeracion && numerados.length >= 2) {
    pasos = numerados;
  } else {
    const lineas = texto.split('\n').map((l) => l.trim()).filter(Boolean)
      .filter((l) => !/^(#[\p{L}\p{N}_]+\s*)+$/u.test(l) && !ES_CIERRE.test(l));
    if (lineas.length >= 2 && lineas.every((l) => l.length <= 400)) {
      pasos = lineas;
    } else {
      pasos = partirEnFrases(texto);
    }
  }
  return pasos
    .map((p) => quitarHashtags(p).replace(/\s+/g, ' ').replace(/[\s;]+$/g, '').trim())
    .filter((p) => p.length >= 4 && !ES_CIERRE.test(p));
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
    const { ingredientes, sobrante } = extraerIngredientesDeBloque(bloqueIng);
    resultado.ingredientes = ingredientes;
    if (cabPasos && cabPasos.inicio > cabIng.inicio) {
      resultado.pasos = parsePasos(textoFuente.slice(cabPasos.contenido));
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
    const limpias = lineasViñeta.map(limpiarLineaIngrediente).filter(Boolean);
    const cortas = limpias.filter((l) => l.length <= 70 && !/[.!?]$/.test(l));
    if (cortas.length >= 3 && cortas.length >= limpias.length - 1) {
      resultado.ingredientes = cortas;
    }
  }

  if (cabPasos) {
    resultado.pasos = parsePasos(textoFuente.slice(cabPasos.contenido));
  } else {
    // Lista numerada suelta (1. … 2. …) sin cabecera: son pasos declarados.
    const numerados = textoFuente.match(/(?:^|\n)\s*\d{1,2}\s*[.)]\s+\S/g);
    if (numerados && numerados.length >= 2) {
      const inicio = textoFuente.search(/(?:^|\n)\s*1\s*[.)]\s+\S/);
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
  /(sígueme|sigueme|suscríbete|suscribete|guarda (esta|la) receta|comparte|en los comentarios|ponerme en los comentarios|qué receta (hacemos|queréis|quereis)|os leo|link en (la )?bio|enlace en|dale a me gusta|bienvenid|en este vídeo|en este video|si te gustan|quédate|quedate)/i;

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

export function pasosDesdeTranscripcion(transcripcion: string): string[] {
  let texto = quitarInvisibles(transcripcion || '').replace(/\s+/g, ' ').trim();
  if (!texto) return [];
  // Transcripción sin apenas puntuación: segmentar por marcadores de orden.
  const puntos = (texto.match(/[.!?]/g) || []).length;
  if (texto.length > 220 && puntos < 2) {
    texto = texto.replace(
      /\s+(ahora|seguidamente|a continuación|por último|finalmente|después|cuando|mientras)\s+/gi,
      '. $1 ',
    );
  }
  const frases = texto.match(/[^.!?…]+(?:[.!?…]+|$)/g) || [texto];
  const pasos: string[] = [];
  for (const fraseCruda of frases) {
    const frase = fraseCruda.trim();
    if (frase.length < 12) continue;
    let util = '';
    if (frase.includes(',') &&
      (frase.length > 120 || ES_CTA_O_INTRO.test(frase) || ES_NO_PASO.test(frase))) {
      // Frase larga mezclada con charla: si alguna cláusula es preparación,
      // se conserva la frase entera salvo cláusulas de intro/CTA o de lo
      // que no se hizo. No se recortan instrucciones por el camino.
      const clausulas = frase.replace(/[.!?…]+$/, '').split(',').map((c) => c.trim());
      if (clausulas.some(esClausulaUtil)) {
        util = clausulas
          .filter((c) => c.length >= 4 && !ES_CTA_O_INTRO.test(c) &&
            !ES_NO_PASO.test(c) && !c.endsWith('?'))
          .join(', ');
      }
    } else if (esClausulaUtil(frase.replace(/[.!?…]+$/, ''))) {
      util = frase.replace(/[.!?…]+$/, '');
    }
    if (!util) continue;
    // Solo formato: mayúscula inicial y punto final. El texto no se toca.
    util = util.charAt(0).toUpperCase() + util.slice(1);
    if (!/[.!?]$/.test(util)) util += '.';
    pasos.push(util);
  }
  return pasos;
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
  for (const m of (html || '').matchAll(/<meta\b[^>]*>/gi)) {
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
    foto: '', video_url: '',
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

  const script = (html || '').match(
    /<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i,
  );
  let item: Record<string, unknown> | null = null;
  let tituloShareMeta = '';
  if (script) {
    try {
      const datos = JSON.parse(script[1]) as Record<string, unknown>;
      const scope = (datos['__DEFAULT_SCOPE__'] || {}) as Record<string, unknown>;
      const detalle = (scope['webapp.video-detail'] || {}) as Record<string, unknown>;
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
    p.avisos.push(
      'TikTok no dejó leer los datos completos del vídeo en esta ocasión; ' +
      'se ha guardado lo que se pudo ver del enlace.',
    );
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

export function extraerInstagramFacebook(
  html: string,
  urlFinal: string,
  plataforma: 'instagram' | 'facebook',
): Parcial {
  const p = parcialVacio(plataforma, urlFinal);
  p.video_url = urlFinal;
  p.autor = autorDesdeUrlSocial(urlFinal, plataforma);
  const og = extraerOpenGraph(html || '');
  const nombrePlataforma = plataforma === 'instagram' ? 'Instagram' : 'Facebook';
  const muroLogin =
    !og.descripcion && !og.foto &&
    (!og.titulo || new RegExp(`^${nombrePlataforma}$`, 'i').test(og.titulo) ||
      /log in|inicia sesión|iniciar sesión/i.test(og.titulo));
  if (muroLogin) {
    p.avisos.push(
      `${nombrePlataforma} no dejó leer la publicación sin iniciar sesión. ` +
      'Se guarda el enlace para que puedas abrirlo y completar la receta a mano.',
    );
    return p;
  }
  p.foto = og.foto;
  let desc = og.descripcion;
  // og:title de Instagram suele ser: Usuario on Instagram: "texto del post"
  const citado = og.titulo.match(/:\s*["“]([\s\S]+)["”]\s*$/);
  if (citado && citado[1].length > desc.length) desc = citado[1].trim();
  if (desc) rellenarDesdeDescripcion(p, desc);
  if (!p.titulo && og.titulo && !citado) {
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
  if (!p.ingredientes.length) {
    avisos.push('No se encontró una lista de ingredientes en la fuente; añádela tú si la sabes.');
  }
  if (!p.pasos.length) {
    avisos.push(transcripcion
      ? 'No se pudieron proponer pasos ni desde la descripción ni desde la ' +
        'transcripción; tienes la transcripción completa para revisarla.'
      : 'No se encontraron los pasos en la fuente; complétalos tú si los sabes.');
  }
  if (transcripcion) {
    avisos.push('Transcripción de subtítulos incluida tal cual, para que puedas contrastarla.');
  }
  if (!p.titulo) avisos.push('No se encontró un título en la fuente; ponle uno tú.');
  if (!p.foto) avisos.push('No se encontró foto en la fuente.');

  const estado: Estado =
    p.titulo && p.ingredientes.length && p.pasos.length
      ? 'listo'
      : !p.ingredientes.length && !p.pasos.length && !p.descripcion && !transcripcion
        ? 'solo-enlace'
        : 'falta-algo';

  return {
    ok: true,
    plataforma: p.plataforma,
    titulo: p.titulo,
    autor: p.autor,
    descripcion: p.descripcion,
    ingredientes: p.ingredientes,
    pasos: p.pasos,
    foto: resolverFoto(p.foto, p.fuente_url),
    video_url: p.video_url,
    fuente_url: p.fuente_url,
    texto_fuente: p.texto_fuente,
    transcripcion,
    estado,
    avisos,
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
  if (!p.pasos.length && transcripcion) {
    const propuestos = pasosDesdeTranscripcion(transcripcion);
    if (propuestos.length) {
      p.pasos = propuestos;
      p.pasos_propuestos = true;
      p.pasos_desde_transcripcion = true;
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
  opciones: { fetchImpl?: FetchImpl } = {},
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
      const transcripcion = await completarConTranscripcion(p, fetchImpl);
      return parcialABorrador(p, transcripcion);
    }

    // --- Resto: descargar la página siguiendo redirecciones (enlaces
    // cortos vm.tiktok.com, tiktok.com/t/, fb.watch, share…) y despachar
    // según la plataforma de la URL FINAL. ---
    const res = await fetchSeguro(url.toString(), { fetchImpl });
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
    } else if (plataforma === 'instagram' || plataforma === 'facebook') {
      p = extraerInstagramFacebook(res.texto, res.urlFinal, plataforma);
      const sinNada = !p.titulo && !p.autor && !p.descripcion && !p.foto &&
        !p.ingredientes.length && !p.pasos.length;
      if (sinNada) {
        const nombre = plataforma === 'instagram' ? 'Instagram' : 'Facebook';
        return {
          ok: false,
          error:
            `${nombre} no dejó leer esa publicación sin iniciar sesión, ` +
            'así que no se ha podido traer ni el título. Puedes guardar el ' +
            'enlace a mano y completar la receta tú.',
          plataforma,
          fuente_url: res.urlFinal,
        };
      }
    } else if (plataforma === 'youtube') {
      // Enlace acortado de terceros que aterriza en YouTube.
      p = extraerYouTube(res.texto, res.urlFinal, null);
    } else {
      p = extraerWeb(res.texto, res.urlFinal);
      p.video_url = '';
    }
    if (res.truncado) {
      p.avisos.push('La página era muy grande y solo se leyó una parte; puede faltar texto.');
    }
    const transcripcion = await completarConTranscripcion(p, fetchImpl);
    return parcialABorrador(p, transcripcion);
  } catch (e) {
    const mensaje = e instanceof Error ? e.message : 'No se pudo leer ese enlace.';
    // En redes sociales, guardar al menos el enlace (y el autor si la URL
    // lo lleva) es más útil que un error seco.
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

export async function manejarPeticion(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CABECERAS_CORS });
  }
  let urlEntrada = '';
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
  const resultado = await importarReceta(urlEntrada);
  return respuestaJson(resultado, 200);
}

// Solo en Deno (Supabase Edge Functions) se arranca el servidor; en Node el
// módulo se importa para probar las funciones puras sin servir nada.
declare const Deno: { serve: (h: (req: Request) => Promise<Response>) => unknown } | undefined;
if (typeof Deno !== 'undefined') {
  Deno.serve(manejarPeticion);
}
