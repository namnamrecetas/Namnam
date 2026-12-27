// cache-importacion: caché compartida de importación ÑamÑam (v103,
// preparada 2026-12-24, sin desplegar).
//
// POST {accion:'leer'|'guardar', modo:'una'|'masiva'|'coleccion', url,
//       borrador?} con la misma puerta Premium que el resto de
// funciones de importación (visitante 401; masiva/colección solo
// Premium/admin 403; gratuito de una en una), pero SIN registrar uso:
// leer/guardar caché no es importar y no consume tope (deps.sinUso,
// solo en la copia inyectada de esta función).
//
// La clave la deriva SIEMPRE el servidor desde la URL (el cliente no
// puede elegirla): instagram:<shortcode>, tiktok:<id>, youtube:<id>,
// resto web:<sha256 de la URL normalizada>. fuente_url canónica
// reconstruida en el servidor. La tabla importaciones_cache solo se
// toca con service role (RLS sin políticas); guardar pasa por la RPC
// guardar_cache_importacion, que nunca degrada lo guardado.
// Nunca se devuelve creado_por ni ningún email.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-namnam-modo",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(cuerpo: unknown, estado = 200) {
  return new Response(JSON.stringify(cuerpo), {
    status: estado,
    headers: { ...CORS, "Content-Type": "application/json" },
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

  // v103 cache-importacion: deps.sinUso salta el registro de uso
  // (leer/guardar caché no es importar); sesión/plan/modo intactos.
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


// Categorías reales de la app (misma lista que CATEGORIAS en index.html).
const CATEGORIAS_CACHE = ["Salados", "Dulces", "Panes", "Pizzas",
  "Cuchara", "Aperitivos", "Airfryer", "Rápidas", "Fáciles", "Postres",
  "Ensaladas", "Salsas", "Monsieur/Thermomix", "Sushi"];
const MAX_PAYLOAD_BYTES = 320 * 1024; // v165: portada data: hasta 200k
// Throttle por isolate y email (ventana de 1 h): leer es barato,
// guardar escribe. Admin sin tope. Es un freno de abuso, no una cuota
// de producto: al reiniciar el isolate se olvida.
const TOPE_LEER_HORA = 600;
const TOPE_GUARDAR_HORA = 60;
const usosCache = new Map<string, { leer: number[]; guardar: number[] }>();

function textoCache(v: unknown): string {
  return String(v == null ? "" : v).trim();
}
function envCache(nombre: string): string {
  if (typeof Deno !== "undefined" && Deno.env) {
    return Deno.env.get(nombre) || "";
  }
  return "";
}
async function sha256Hex(s: string): Promise<string> {
  const datos = new TextEncoder().encode(s);
  const hash = await crypto.subtle.digest("SHA-256", datos);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}
function normalizarUrlWeb(u: URL): string {
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  let ruta = u.pathname.replace(/\/+$/, "");
  if (!ruta) ruta = "/";
  const params = new URLSearchParams();
  const claves = Array.from(u.searchParams.keys()).sort();
  for (const k of claves) {
    if (/^(utm_|fbclid$|gclid$|igshid$|si$|feature$)/i.test(k)) continue;
    for (const v of u.searchParams.getAll(k)) params.append(k, v);
  }
  const qs = params.toString();
  return "https://" + host + (u.port ? ":" + u.port : "") + ruta +
    (qs ? "?" + qs : "");
}
// Clave + fuente canónica derivadas en el servidor. null si la URL no
// es http(s) aprovechable.
async function claveYFuente(urlCruda: unknown) {
  let u: URL;
  try {
    u = new URL(textoCache(urlCruda));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const ruta = u.pathname;
  if (host === "instagram.com" || host.endsWith(".instagram.com")) {
    const m = ruta.match(/\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
    if (m) {
      return { clave: "instagram:" + m[1], plataforma: "instagram",
        fuente_url: "https://www.instagram.com/reel/" + m[1] + "/" };
    }
  }
  if (host === "tiktok.com" || host.endsWith(".tiktok.com")) {
    const m = ruta.match(/\/video\/(\d+)/);
    if (m) {
      // Sin @autor en la URL no hay canónica con autor que reconstruir;
      // se guarda esta forma estable por id.
      return { clave: "tiktok:" + m[1], plataforma: "tiktok",
        fuente_url: "https://www.tiktok.com/video/" + m[1] };
    }
  }
  if (host === "youtube.com" || host.endsWith(".youtube.com") ||
      host === "youtu.be" || host === "youtube-nocookie.com" ||
      host.endsWith(".youtube-nocookie.com")) {
    let id = "";
    if (host === "youtu.be") {
      id = ruta.split("/").filter(Boolean)[0] || "";
    } else if (ruta.startsWith("/shorts/")) {
      id = ruta.split("/")[2] || "";
    } else {
      id = u.searchParams.get("v") || "";
    }
    if (/^[A-Za-z0-9_-]{6,20}$/.test(id)) {
      return { clave: "youtube:" + id, plataforma: "youtube",
        fuente_url: "https://www.youtube.com/watch?v=" + id };
    }
  }
  const normalizada = normalizarUrlWeb(u);
  return { clave: "web:" + (await sha256Hex(normalizada)),
    plataforma: "web", fuente_url: normalizada };
}
function esTituloInvalido(titulo: string, clave: string): boolean {
  if (titulo.length < 3 || titulo.length > 200) return true;
  const id = clave.split(":").slice(1).join(":");
  if (id && titulo.toLowerCase() === id.toLowerCase()) return true;
  if (/^(receta importada|sin t[ií]tulo|instagram|tiktok|youtube|reel|v[ií]deo|video)$/i
      .test(titulo)) return true;
  // Shortcode suelto como título (un token, mezcla de mayúsculas,
  // minúsculas y dígitos): no es un título de receta.
  if (/^[A-Za-z0-9_-]{9,20}$/.test(titulo) && /[0-9]/.test(titulo) &&
      /[a-z]/.test(titulo) && /[A-Z]/.test(titulo)) return true;
  return false;
}
// v105 puerta de calidad (misma que app y RPC): completa exige
// sustancia; basura 1 ingrediente genérico + 1 paso corto no pasa
// ni mejora una parcial guardada.
const GENERICOS_ING = new Set(["hamburguesas", "hamburguesa", "pizza",
  "pasta", "ensalada", "sopa", "postre", "receta", "ingredientes",
  "preparacion"]);
function ingredienteSustancioso(l: string): boolean {
  // v184: cabecera de seccion / fragmento de titulo OCR, nunca.
  const plano = l.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").trim();
  if (/^(paso a paso|modo de preparacion|como se hace|preparacion|elaboracion|instrucciones|ingredientes)\b/.test(plano) &&
      !/\d/.test(plano)) return false;
  if (!/\d/.test(l)) {
    const palabras = l.split(/\s+/).filter(Boolean);
    const letras0 = l.replace(/[^A-Za-zÀ-ÿ]/g, "");
    const mayus = l.replace(/[^A-ZÀ-Þ]/g, "");
    if (palabras.length >= 2 && letras0.length >= 4 &&
        mayus.length / letras0.length >= 0.6 &&
        palabras.some((w) => {
          const y = w.replace(/[^A-Za-zÀ-ÿ]/g, "");
          return y.length >= 4 && y === y.toUpperCase();
        })) return false;
  }
  const letras = l.replace(/[^A-Za-zÀ-ÿ]/g, "");
  if (letras.length < 3) return false;
  if (!/\d/.test(l) && letras === letras.toUpperCase() &&
      letras.length >= 4) return false;
  const norm = l.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-zñ ]/g, " ")
    .replace(/\s+/g, " ").trim();
  return !GENERICOS_ING.has(norm);
}
function pasoSustancioso(l: string): boolean {
  return l.split(/\s+/).filter(Boolean).length >= 3;
}
function limpiarNotaTecnica(l: string): string {
  return l.replace(
    /\s*\((?:texto literal en pantalla|texto en pantalla|nota técnica|nota:|ocr|visión)[^)]*\)/gi,
    "").replace(/\s+/g, " ").trim();
}
function calidadCache(titulo: string, ingredientes: string[],
    pasos: string[]) {
  const ing = ingredientes.filter(ingredienteSustancioso);
  const pas = pasos.filter(pasoSustancioso);
  const palabras = pas.join(" ").split(/\s+/).filter(Boolean).length;
  const conCantidad = ing.some((l) => /\d/.test(l));
  const ok = !!titulo && (ing.length >= 3 ||
    (ing.length >= 2 && conCantidad)) &&
    (pas.length >= 3 || (pas.length >= 2 && palabras >= 14));
  return { ok, ing: ing.length, pasos: pas.length };
}
function lineasValidas(v: unknown, maxLineas: number, min: number,
    max: number): string[] | null {
  if (!Array.isArray(v)) return null;
  const vistas = new Set<string>();
  const salida: string[] = [];
  for (const cruda of v) {
    const linea = textoCache(cruda).replace(/\s+/g, " ");
    if (!linea) continue;
    if (linea.length < min || linea.length > max) return null;
    if (/https?:\/\/|www\./i.test(linea)) return null;
    if (/<\/?[a-z][^>]*>/i.test(linea)) return null;
    const claveLinea = linea.toLowerCase().normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    if (vistas.has(claveLinea)) continue;
    vistas.add(claveLinea);
    salida.push(linea);
  }
  if (salida.length > maxLineas) return null;
  return salida;
}
// Valida y normaliza el borrador a guardar. {error} si no pasa.

// v188: foto mala ya servida (brava v187, batidora en salsa,
// rechazada por Yani) degradada por hash: nunca vuelve de cache
// ni vuelve a entrar, aunque una ruta vieja la reenvie.
const FOTOS_CACHE_RECHAZADAS = new Set([
  "65cc2463514910c7de1e82eb64adacde066b39bb1cbe1bfa14daac200ceeb658",
]);
async function fotoCacheRechazada(miniatura: string): Promise<boolean> {
  if (!miniatura) return false;
  return FOTOS_CACHE_RECHAZADAS.has(await sha256Hex(miniatura));
}
function validarBorradorCache(datos: any, clave: string) {
  const b = datos && typeof datos === "object" ? datos : {};
  // v191: la cache no puede reintroducir «Tostado en Air fryer».
  const titulo = textoCache(b.titulo).replace(/\s+/g, " ")
    .replace(/^((?:una?|la|el|las|los)\s+)?tostados\b/i,
      (_m: string, art: string) => `${art || ""}Tostadas`)
    .replace(/^((?:una?|la|el|las|los)\s+)?tostado\b/i,
      (_m: string, art: string) => `${art || ""}Tostada`)
    .replace(/\bair\s+fryer\b/gi, "Airfryer");
  if (esTituloInvalido(titulo, clave)) {
    return { error: "titulo-invalido" };
  }
  const ingredientes = lineasValidas(b.ingredientes, 60, 2, 200);
  if (!ingredientes) return { error: "ingredientes-invalidos" };
  const pasosCrudos = lineasValidas(b.pasos, 40, 4, 500);
  const pasos = pasosCrudos
    ? pasosCrudos.map(limpiarNotaTecnica).filter(Boolean) : null;
  if (!pasos) return { error: "pasos-invalidos" };
  if (!ingredientes.length && !pasos.length) {
    return { error: "borrador-vacio" };
  }
  const categoria = CATEGORIAS_CACHE.includes(textoCache(b.categoria))
    ? textoCache(b.categoria) : "Salados";
  const miniaturaCruda = textoCache(b.miniatura);
  // v165: fotograma del plato data: es la foto principal y debe
  // viajar en cache; og https con play/cara no vale.
  const miniatura = /^data:image\//.test(miniaturaCruda) &&
      miniaturaCruda.length <= 200000 ? miniaturaCruda : "";
  return {
    borrador: {
      titulo,
      autor: textoCache(b.autor).slice(0, 80),
      categoria,
      ingredientes,
      pasos,
      miniatura,
      origen: textoCache(b.origen).slice(0, 120),
    },
    // v170: completa exige foto principal data:; sin ella no
    // cortocircuita ni se guarda como completa.
    completa: calidadCache(titulo, ingredientes, pasos).ok &&
      /^data:image\//.test(miniatura),
    calidad: calidadCache(titulo, ingredientes, pasos),
  };
}
function throttleCache(email: string, accion: string,
    esAdmin: boolean): boolean {
  if (esAdmin) return true;
  const ahora = Date.now();
  let u = usosCache.get(email);
  if (!u) {
    u = { leer: [], guardar: [] };
    usosCache.set(email, u);
  }
  const lista = accion === "guardar" ? u.guardar : u.leer;
  while (lista.length && ahora - lista[0] > 3600000) lista.shift();
  const tope = accion === "guardar" ? TOPE_GUARDAR_HORA : TOPE_LEER_HORA;
  if (lista.length >= tope) return false;
  lista.push(ahora);
  return true;
}
function cabecerasServicio(claveServicio: string) {
  // Las claves nuevas sb_secret_ no son JWT: van solo en apikey.
  // La legacy service_role sí es JWT y admite Bearer.
  const h: Record<string, string> = {
    "apikey": claveServicio,
    "Content-Type": "application/json",
  };
  if (!claveServicio.startsWith("sb_secret_")) {
    h["Authorization"] = "Bearer " + claveServicio;
  }
  return h;
}
async function detallePostgrest(r: Response): Promise<string> {
  const datos = await r.json().catch(() => null);
  const d = datos && typeof datos === "object" ? datos : {};
  return "HTTP " + r.status +
    (d.code ? " " + textoCache(d.code) : "") +
    (d.message ? ": " + textoCache(d.message) : "") +
    (d.hint ? " (" + textoCache(d.hint) + ")" : "");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: CORS });
  }
  if (req.method !== "POST") {
    return json({ ok: false, error: "metodo-no-permitido" }, 405);
  }
  const crudo = await req.text().catch(() => "");
  if (new TextEncoder().encode(crudo).length > MAX_PAYLOAD_BYTES) {
    return json({ ok: false, error: "payload-grande" }, 413);
  }
  let datos: any = null;
  try {
    datos = crudo ? JSON.parse(crudo) : null;
  } catch { /* datos sigue null */ }
  const accion = textoCache(datos && datos.accion);
  if (accion !== "leer" && accion !== "guardar") {
    return json({ ok: false, error: "accion-invalida" }, 400);
  }
  const puerta = await verificarPuertaPremium(req, "cache-importacion",
    { modo: datos.modo, sinUso: true });
  if (!puerta.ok) {
    return json({ ok: false, error: puerta.error,
      detalle: puerta.detalle }, puerta.estadoHttp);
  }
  if (!throttleCache(puerta.email, accion, puerta.esAdmin)) {
    return json({ ok: false, error: "tope-cache",
      detalle: "Demasiadas consultas a la caché compartida en esta " +
        "hora para tu cuenta. Reinténtalo más tarde." }, 429);
  }
  const derivada = await claveYFuente(datos.url);
  if (!derivada) {
    return json({ ok: false, error: "url-invalida" }, 400);
  }
  const base = envCache("SUPABASE_URL").replace(/\/+$/, "");
  const claveServicio = envCache("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !claveServicio) {
    return json({ ok: false, error: "cache-sin-configurar" }, 503);
  }

  if (accion === "leer") {
    // v104: leer por RPC security definer. En v103 se leía la tabla
    // directa por PostgREST y una tabla nueva sin GRANT a
    // service_role devuelve 42501: la caché existía pero no se veía.
    let fila: any = null;
    try {
      const r = await fetch(base + "/rest/v1/rpc/leer_cache_importacion", {
        method: "POST",
        headers: cabecerasServicio(claveServicio),
        body: JSON.stringify({ p_clave: derivada.clave }),
      });
      if (!r.ok) {
        return json({ ok: false, error: "cache-no-disponible",
          detalle: await detallePostgrest(r) }, 502);
      }
      const filas = await r.json().catch(() => null);
      fila = Array.isArray(filas) ? filas[0] : filas;
    } catch (e) {
      return json({ ok: false, error: "cache-no-disponible",
        detalle: textoCache(e && (e as Error).message) || "error de red" },
        502);
    }
    if (!fila) return json({ ok: true, hit: false });
    // Completa sin confirmar se sirve como parcial: el borrador va
    // igual, pero completa:false hasta que se confirme (Premium/admin
    // al guardar, o 2 confirmaciones de cuentas distintas).
    const pasosLeidos = (Array.isArray(fila.pasos) ? fila.pasos : [])
      .map((p: unknown) => limpiarNotaTecnica(textoCache(p)))
      .filter(Boolean);
    const ingLeidos = Array.isArray(fila.ingredientes)
      ? fila.ingredientes : [];
    const fotoRechazada = await fotoCacheRechazada(
      textoCache(fila.miniatura));
    return json({
      ok: true,
      hit: true,
      completa: !fotoRechazada &&
        !!(fila.completa && fila.confirmada) &&
        calidadCache(textoCache(fila.titulo), ingLeidos, pasosLeidos).ok &&
        /^data:image\//.test(textoCache(fila.miniatura)),
      confirmada: !!fila.confirmada,
      borrador: {
        titulo: textoCache(fila.titulo),
        autor: textoCache(fila.autor),
        categoria: textoCache(fila.categoria) || "Salados",
        ingredientes: ingLeidos,
        pasos: pasosLeidos,
        miniatura: fotoRechazada ? "" : textoCache(fila.miniatura),
        origen: textoCache(fila.origen),
      },
    });
  }

  // accion === 'guardar'
  const validado = validarBorradorCache(datos.borrador, derivada.clave);
  if (validado.error) {
    return json({ ok: false, error: validado.error }, 400);
  }
  const b = validado.borrador;
  if (await fotoCacheRechazada(b.miniatura)) {
    return json({ ok: true, guardada: false, completa: false,
      motivo: "foto principal rechazada: proceso, no plato final" });
  }
  // v170: sin foto principal data: no entra como completa.
  // v188: era b.completa (undefined en el borrador) y ninguna
  // receta entraba en cache desde v170; manda validado.completa.
  if (!validado.completa) {
    return json({ ok: true, guardada: false, completa: false,
      motivo: "sin foto principal del plato" });
  }
  if (!validado.calidad.ing && !validado.calidad.pasos) {
    return json({ ok: false, error: "sin-sustancia",
      detalle: "Lo leído no tiene ingredientes ni pasos con " +
        "sustancia: no se guarda en la memoria compartida." }, 400);
  }
  try {
    const r = await fetch(
      base + "/rest/v1/rpc/guardar_cache_importacion", {
        method: "POST",
        headers: cabecerasServicio(claveServicio),
        body: JSON.stringify({
          p_clave: derivada.clave,
          p_plataforma: derivada.plataforma,
          p_fuente_url: derivada.fuente_url,
          p_titulo: b.titulo,
          p_autor: b.autor,
          p_categoria: b.categoria,
          p_ingredientes: b.ingredientes,
          p_pasos: b.pasos,
          p_miniatura: b.miniatura,
          p_origen: b.origen,
          p_email: puerta.email,
          p_es_premium: !!puerta.esPremium,
          p_es_admin: !!puerta.esAdmin,
        }),
      });
    if (!r.ok) {
      return json({ ok: false, error: "cache-no-disponible",
        detalle: await detallePostgrest(r) }, 502);
    }
    const filas = await r.json().catch(() => null);
    const fila = Array.isArray(filas) ? filas[0] : filas;
    if (!fila || typeof fila.guardada !== "boolean") {
      return json({ ok: false, error: "cache-no-disponible" }, 502);
    }
    return json({
      ok: true,
      guardada: fila.guardada,
      completa: !!fila.es_completa,
      confirmada: !!fila.es_confirmada,
      confirmaciones: fila.num_confirmaciones || 0,
      motivo: textoCache(fila.motivo),
    });
  } catch {
    return json({ ok: false, error: "cache-no-disponible" }, 502);
  }
});
