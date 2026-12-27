// ver-pasos: describe SOLO las acciones que se ven en fotogramas de un
// reel de receta, sin inventar cantidades/tiempos/temperaturas que no
// esten en el contexto cerrado (descripcion + texto OCR).
// Claves Cloudflare solo en secretos de Supabase, nunca en la app.
const MODELO = "@cf/google/gemma-4-26b-a4b-it";
// v169: Gemini principal (vision), OpenRouter :free reserva,
// Cloudflare ultima reserva. Claves solo en secretos Supabase:
// GEMINI_API_KEY, OPENROUTER_API_KEY, CLOUDFLARE_*. Sin clave de
// un proveedor, se salta al siguiente; nunca en la app.
// v169: gemini-2.5-flash-lite da 404 a claves/proyectos nuevos
// (retirado para usuarios nuevos); sustituto gratuito actual
// gemini-3.5-flash-lite. Reservas gratuitas si 404/429.
const MODELO_GEMINI_PEDIDO = Deno.env.get("GEMINI_MODELO") || "";
const MODELOS_GEMINI = [...new Set([
  MODELO_GEMINI_PEDIDO.startsWith("gemini-2.") ? "" : MODELO_GEMINI_PEDIDO,
  "gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.1-flash-lite",
].filter(Boolean))];
const MODELO_OPENROUTER = Deno.env.get("OPENROUTER_MODELO") ||
  "google/gemma-4-31b-it:free";
// v115: reserva probada en ver-despensa (foto de despensa en móvil).
const MODELOS_OPENROUTER=[MODELO_OPENROUTER,"openrouter/free","nvidia/nemotron-3.5-super-vl:free","nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free","google/gemma-4-26b-a4b-it:free"]; // v177 router+omni vision
const MODELO_RESERVA = "@cf/meta/llama-4-scout-17b-16e-instruct";
// v185 mas IA de vision gratis sin tarjeta (Yani 2026-12-27,
// cadena quemada en salsas: Flash/OpenRouter 429/503, Lite/Groq
// flojo). OVHcloud anonimo NO necesita clave ni cuenta: 2/min
// por IP y modelo (docs OVHcloud), EU, Qwen VL. El resto entra
// solo si su clave esta en secretos Supabase; sin clave se
// salta, nunca en la app: ZAI_API_KEY (GLM-4.6V-Flash gratis,
// limites no publicados, ~1 concurrente), SAMBANOVA_API_KEY
// (gemma-4-31B-it, 20/dia y 200k tokens/dia por modelo sin
// metodo de pago), GITHUB_MODELS_TOKEN (PAT fino solo
// models:read, openai/gpt-4o-mini 15/min 150/dia, 8k entrada;
// uso gratuito de prototipado), NVIDIA_API_KEY (Nemotron 3.5
// Super VL, ~40/min no publicado; trial solo evaluacion).
// Antes de cobrar Premium: revisar terminos GitHub/NVIDIA.
// v185b (Yani: mas IA antes de publicar): Kilo Gateway
// anonimo sin clave/cuenta 200/h por IP (Nemotron VL/Omni,
// IP Supabase compartida, puede entrenar), VAAYA_API_KEY
// (Gemma4-26B vision 200k tokens/dia 30/min, GitHub >=90d),
// ZENMUX_API_KEY (GLM-4.6V-Flash-free, limites no publicados,
// saldo >=0), MIXLAYER_API_KEY (Qwen3.5-4B-free vision, sin
// prepago, limites no publicados), MOONDREAM_API_KEY (5$/mes
// renovables, 2/s, solo base64), DASHSCOPE_API_KEY (Alibaba
// Singapur Qwen3-VL, ~1M tokens/modelo 90 dias; SOLO con
// Free Quota Only activado o factura al pasar la cuota).
// v185c (Yani: aun mas IA gratis, sin tarjeta): GrexLabs
// anonimo Nemotron VL (sin clave/cuenta; 100/dia por IP segun
// su pagina, IP Supabase compartida) y, solo si su clave esta
// en secretos Supabase, Requesty (Gemma4-31B vision 200/dia
// 20/min, saldo cero), WowRouter (Gemma4-31B/Kimi :free, saldo
// cero; NO cargar saldo: la ruta real puede cobrar modelos de
// pago), Routeway (Gemma4 variantes :free 200/dia, cola baja),
// OrcaRouter (GLM/DeepSeek -free 50/dia, GitHub establecido;
// sin -free cobra), Inferbase (100 gestionadas/dia y 0,50$/dia,
// entrada 8192: 3 fotogramas), Plugsky (plugsky-lite vision
// 100/dia 50k tokens/dia, salida <=2000), BazaarLink
// (Qwen3.7-Flash:free 60 unidades ponderadas/dia), LLMTR
// (Nemotron VL-free, cuota diaria no publicada; puede retener
// imagenes), TokenHarbor (DeepSeek/MiMo :free, cupo 7 dias;
// activar rutas en panel, puede retener), FreeInference
// Harvard (Qwen3.6-35B, investigacion/educacion: revisar antes
// de Premium), SimpleLLM (Gemma4-E4B, 1 concurrente, cupos no
// publicados) y Pollinations (modelos precio cero 20/min y
// 2000/24h, exige saldo Quest positivo ganado sin tarjeta;
// no comprar saldo). Ninguna clave en la app.
const MODELOS_OVH = ["qwen3-vl-30b-a3b", "Qwen2.5-VL-72B-Instruct"];
const MAX_FOTOGRAMAS = 12;
const MAX_B64_POR_FOTO = 450000; // v114 fotogramas 640px
const TOPE_DIA = 300; // v174: tope nuestro, no del proveedor
const TOPE_MINUTO = 30; // v174: 6/min ahogaba portada+vision en paralelo

let diaActual = "";
let usosDia = 0;
const usosMinuto: number[] = [];
const cache = new Map<string, { cuando: number; pasos: unknown; ingredientes: unknown; cantidades_contadas?: boolean; caja?: unknown; fotograma?: number }>();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-namnam-modo",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(cuerpo: unknown, estado = 200) {
  return new Response(JSON.stringify(cuerpo), {
    status: estado,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// v126: pasada dirigida con prompt propio. El generico manda
// omitir el principal sin cantidad visible y contradecia la
// instruccion de contar el gesto (queso rallado inconstante).
const PROMPT_DIRIGIDA = `Mira los fotogramas de TODO el montaje de una receta, del principio al final. Buscas contar TODOS los ingredientes que faltan en el contexto, uno a uno, sin saltarte ninguno: unidades visibles (tapas, tiras/bastones de queso, lonchas de jamon/queso, rebanadas de pan de molde, rodajas/lonchas de tomate, huevos cascados/enteros; si solo se ve huevo batido en cuenco y no el numero de huevos, devuelve "huevo, 1 cuenco de huevo batido (contado)", nunca infieras 1 huevo) y gesto de echar por encima. Cuenta tambien lo que se monta al principio (la base: pan, tomate) y lo del final (huevo batido para rebozar/pintar). ESTACION DE REBOZADO: si se pasa cada pieza por huevo y pan rallado/harina, cuenta los recipientes vistos aunque la mano tape: "huevo batido, 1 cuenco de huevo batido (contado)" y "pan rallado, 1 plato de pan rallado (contado)" usando el nombre exacto del contexto; no exijas ver el cuenco entero si se ve la pieza entrando/saliendo del rebozado. FRITURA: si las piezas se frien en sarten con aceite visible/burbujeando, "aceite, 1 sarten con aceite para freir (contado)" (nombre exacto del contexto); nunca ml. Si el contexto pide "mas tomate" y se ve una cucharada extra de tomate/tomate frito sobre cada pieza, devuelvelo con ese nombre exacto: "mas tomate, una cucharada sobre cada pieza (contado)". Devuelve SOLO JSON: {"pasos":[],"ingredientes":["nombre exacto del contexto, gesto contado"],"cantidades_contadas":true}
Si en los fotogramas del montaje se ve el ingrediente espolvoreado/echado por encima de cada unidad (ej. queso rallado visible sobre cada pastelito antes del horno), eso ES el gesto visto: devuelve "queso rallado, un punado generoso por pastelito (contado)". Igual chorro/hilo de aceite visible: "aove, un chorro breve (contado)". No exijas ver la mano: el ingrediente visible por encima en el montaje final cuenta como visto, no inventado. Ejemplos: "pan de molde, 3 rebanadas (contado)", "huevo, 1 huevo (contado)", "tapas de empanada rotiseras, 5 tapas (contado)" usando el nombre exacto del contexto. Base a granel visible (patatas, pasta, arroz, pure): "nombre exacto, una base abundante (contado)"; queso/ingrediente echado en capa: "nombre exacto, un punado generoso en capa (contado)"; salsa echada: "nombre exacto, una cucharada generosa (contado)". Si no se ve ni gesto ni unidades, lista vacia. Nunca gramos ni ml.`;
const PROMPT_PORTADA = `Mira TODOS los fotogramas de una receta y puntua cada uno como portada del plato TERMINADO. Devuelve SOLO JSON: {"candidatos":[{"fotograma":0,"caja":{"x_min":0,"y_min":0,"x_max":1000,"y_max":1000},"foco_y":500,"vertical":false,"completo":true,"plato_visible":true,"fraccion_plato":0.5,"nitidez":5,"mano":false,"cara":false,"mano_fuera":false,"cara_fuera":false,"texto":false}]}
fotograma = el NUMERO DE INDICE etiquetado como «Fotograma N» antes de cada imagen (0,1,2...), NUNCA el segundo. Un candidato por fotograma con plato terminado visible; si no lo hay, candidatos vacio. caja = plato/comida completa, coordenadas 0-1000, sin mesa ni decoracion: incluye TODAS las piezas y el borde entero de la bandeja/tabla/plato, nunca una sola pieza ni la caja cortando piezas. foco_y = centro vertical 0-1000 de la banda horizontal 16:9 a todo el ancho mas reconocible: debe contener los componentes principales del plato (p. ej. las yemas y las patatas en huevos rotos), nunca centrada en una sola loncha o pieza plana grande que llene media banda; si esa pieza esta abajo, sube el foco a los componentes de arriba. Evita mano, cara, texto y envases. completo=false si el plato esta crudo, a medias o tapado. plato_visible=false si no se ve comida terminada (cocina vacia, encimera, electrodomestico, persona hablando/comiendo sin plato protagonista). fraccion_plato = fraccion 0-1 del fotograma que ocupa la comida terminada. cara/mano=true SOLO si aparecen DENTRO de la caja del plato (el recorte final los mostraria): esos se descartan. Si la cara/mano esta fuera de la caja, cara_fuera/mano_fuera=true y el fotograma VALE porque el recorte vertical a la caja los deja fuera; en ese caso vertical=true siempre. nitidez 1-5. mano/cara/texto=true si aparecen dentro de la banda. vertical=true si una banda horizontal 16:9 cortaria cualquier pieza o borde del plato por arriba o por abajo, aunque la caja sea casi cuadrada (bandeja de tequenos, tabla de sandwiches); en ese caso caja = plato entero. Solo vertical=false si el plato completo cabe en la banda sin cortar nada. Prefiere fotograma sin mano aunque sea anterior al final; nunca el ultimo por defecto.`;
const PROMPT = `Mira los fotogramas en orden de una receta y el contexto cerrado. Devuelve SOLO JSON, sin explicaciones:
{"titulo":"nombre del plato SOLO si esta escrito en pantalla o en el contexto; si no, vacio","pasos":[{"texto":"accion visible en infinitivo","segundo":0,"confianza":"alta"}],"ingredientes":["nombre exacto del contexto, cantidad contada"],"cantidades_contadas":true}
Cuenta lo visible: lonchas, piezas, huevos, tapas, cucharadas, punados, pegotes, chorros y ratio por unidad (ej. "1 loncha de queso por pastelito", "2 huevos", "1 pegote de queso crema por pastelito"). Si hay comida visible, las listas no pueden ir vacias. Describe cada accion de montaje/coccion que se vea, aunque no haya texto ni voz. Ignora precios, supermercado, envases y marcas. Titulo: nombre literal si consta; si no, titulo descriptivo breve SOLO con base e ingredientes visibles/contexto (ej. «Patatas con carne y queso»), nunca gancho generico ni autor. No inventes gramos, ml, tiempos ni temperaturas; cantidad escrita en contexto/pantalla, tal cual. "al gusto" solo sal/especias/condimentos. Cada ingrediente devuelto lleva cantidad: cuenta unidades, recipientes, capas, punados, cucharadas o base abundante visible; si no puedes contar uno, omitelo en vez de devolverlo pelado. cantidades_contadas=true si alguna cantidad sale de contar lo visible.`;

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

  if (!esAdmin) {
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


// v102: respuesta NDJSON en streaming. Mientras Cloudflare piensa se
// manda {"ping":true} cada 5 s para que la conexión no muera en
// silencio (receta 5 DbvX6zxM7vJ: corte fetch tras 36-43 s esperando);
// la última línea es el resultado o el error. El diagnóstico sigue en
// JSON normal por compatibilidad. Puerta Premium intacta.
function lineaNdjson(obj: unknown) {
  return JSON.stringify(obj) + "\n";
}
function respuestaNdjson(obj: unknown, estado = 200) {
  return new Response(lineaNdjson(obj), {
    status: estado,
    headers: { ...CORS, "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-store" },
  });
}
function respuestaStreaming(trabajo: () => Promise<unknown>) {
  const encoder = new TextEncoder();
  let temporizador: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream({
    start(controller) {
      const enviar = (obj: unknown) => {
        try { controller.enqueue(encoder.encode(lineaNdjson(obj))); }
        catch { /* cliente desconectado */ }
      };
      enviar({ ping: true });
      temporizador = setInterval(() => enviar({ ping: true }), 5000);
      trabajo().then(
        (final) => {
          if (temporizador) clearInterval(temporizador);
          enviar(final);
          try { controller.close(); } catch { /* ya cerrado */ }
        },
        (e) => {
          if (temporizador) clearInterval(temporizador);
          enviar({ ok: false, error: "interno",
            detalle: String((e && e.message) || e) });
          try { controller.close(); } catch { /* ya cerrado */ }
        },
      );
    },
    cancel() {
      if (temporizador) clearInterval(temporizador);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { ...CORS, "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return respuestaNdjson({ ok: false, error: "metodo" }, 405);

  const cuenta = Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "";
  const token = Deno.env.get("CLOUDFLARE_API_TOKEN") || "";

  let cuerpo: any;
  try { cuerpo = await req.json(); } catch { return respuestaNdjson({ ok: false, error: "json" }, 400); }

  const puerta = await verificarPuertaPremium(req, "ver-pasos",
    { modo: cuerpo && cuerpo.modo });
  if (!puerta.ok) {
    return respuestaNdjson({ ok: false, error: puerta.error,
      detalle: puerta.detalle }, puerta.estadoHttp || 403);
  }

  const claveGemini = Deno.env.get("GEMINI_API_KEY") || "";
  const claveOpenRouter = Deno.env.get("OPENROUTER_API_KEY") || "";
  if (cuerpo && cuerpo.diagnostico) {
    return json({ ok: true, secretos: {
      GEMINI_API_KEY: !!claveGemini,
      OPENROUTER_API_KEY: !!claveOpenRouter,
      GROQ_API_KEY: !!Deno.env.get("GROQ_API_KEY"),
      ZAI_API_KEY: !!Deno.env.get("ZAI_API_KEY"),
      SAMBANOVA_API_KEY: !!Deno.env.get("SAMBANOVA_API_KEY"),
      GITHUB_MODELS_TOKEN: !!Deno.env.get("GITHUB_MODELS_TOKEN"),
      NVIDIA_API_KEY: !!Deno.env.get("NVIDIA_API_KEY"),
      VAAYA_API_KEY: !!Deno.env.get("VAAYA_API_KEY"),
      ZENMUX_API_KEY: !!Deno.env.get("ZENMUX_API_KEY"),
      MIXLAYER_API_KEY: !!Deno.env.get("MIXLAYER_API_KEY"),
      MOONDREAM_API_KEY: !!Deno.env.get("MOONDREAM_API_KEY"),
      DASHSCOPE_API_KEY: !!Deno.env.get("DASHSCOPE_API_KEY"),
      REQUESTY_API_KEY: !!Deno.env.get("REQUESTY_API_KEY"),
      WOWROUTER_API_KEY: !!Deno.env.get("WOWROUTER_API_KEY"),
      ROUTEWAY_API_KEY: !!Deno.env.get("ROUTEWAY_API_KEY"),
      ORCAROUTER_API_KEY: !!Deno.env.get("ORCAROUTER_API_KEY"),
      INFERBASE_API_KEY: !!Deno.env.get("INFERBASE_API_KEY"),
      PLUGSKY_API_KEY: !!Deno.env.get("PLUGSKY_API_KEY"),
      BAZAARLINK_API_KEY: !!Deno.env.get("BAZAARLINK_API_KEY"),
      LLMTR_API_KEY: !!Deno.env.get("LLMTR_API_KEY"),
      TOKEN_HARBOR_API_KEY: !!Deno.env.get("TOKEN_HARBOR_API_KEY"),
      FREEINFERENCE_API_KEY: !!Deno.env.get("FREEINFERENCE_API_KEY"),
      SIMPLELLM_API_KEY: !!Deno.env.get("SIMPLELLM_API_KEY"),
      POLLINATIONS_API_KEY: !!Deno.env.get("POLLINATIONS_API_KEY"),
      INTERN_AI_API_KEY: !!Deno.env.get("INTERN_AI_API_KEY"),
      ENRAI_API_KEY: !!Deno.env.get("ENRAI_API_KEY"),
      CHEAPLLM_API_KEY: !!Deno.env.get("CHEAPLLM_API_KEY"),
      ZRO_API_KEY: !!Deno.env.get("ZRO_API_KEY"),
      LLM_KIWI_API_KEY: !!Deno.env.get("LLM_KIWI_API_KEY"),
      MEGANOVA_API_KEY: !!Deno.env.get("MEGANOVA_API_KEY"),
      INPHERIO_API_KEY: !!Deno.env.get("INPHERIO_API_KEY"),
      PARALON_API_KEY: !!Deno.env.get("PARALON_API_KEY"),
      BF16_API_KEY: !!Deno.env.get("BF16_API_KEY"),
      UNCENSOREDLABS_API_KEY: !!Deno.env.get("UNCENSOREDLABS_API_KEY"),
      OVH_ANONIMO: true,
      KILO_ANONIMO: true,
      GREXLABS_ANONIMO: true,
      CLOUDFLARE_ACCOUNT_ID: !!cuenta,
      CLOUDFLARE_API_TOKEN: !!token,
    }});
  }
  // v185: OVH anonimo siempre esta; ya no hay sin-secretos.

  const shortcode = String(cuerpo.shortcode || "").slice(0, 40);
  const pasada = [2,3].includes(Number((cuerpo.contexto || {}).pasada)) ? Number((cuerpo.contexto || {}).pasada) : 1;
  const segundosCache = (Array.isArray(cuerpo.fotogramas) ? cuerpo.fotogramas : []).map((f:any)=>Math.round(Number(f.segundo)||0)).join(",");
  const esPortada = (cuerpo.contexto || {}).tarea === "portada";
  const claveCache = shortcode ? shortcode + (esPortada ? ":portada-v189" : ":v189:p" + pasada) + (pasada===3 ? ":" + ((cuerpo.contexto||{}).faltan_cantidades||[]).join("|") + ":" + segundosCache : "") : "";
  if (claveCache && cache.has(claveCache)) {
    const c = cache.get(claveCache)!;
    if (Date.now() - c.cuando < 30 * 60 * 1000) {
      return respuestaNdjson({ ok: true, pasos: c.pasos,
        ingredientes: c.ingredientes || [], titulo: c.titulo || "", caja: c.caja || null,
        fotograma: c.fotograma ?? null,
        cantidades_contadas: !!c.cantidades_contadas, cache: true });
    }
    cache.delete(claveCache);
  }

  const hoy = new Date().toISOString().slice(0, 10);
  if (hoy !== diaActual) { diaActual = hoy; usosDia = 0; }
  const ahora = Date.now();
  while (usosMinuto.length && ahora - usosMinuto[0] > 60000) usosMinuto.shift();
  if (usosDia >= TOPE_DIA) return respuestaNdjson({ ok: false, error: "tope-dia" }, 429);
  if (usosMinuto.length >= TOPE_MINUTO) return respuestaNdjson({ ok: false, error: "tope-minuto" }, 429);

  const fotogramas = Array.isArray(cuerpo.fotogramas) ? cuerpo.fotogramas : [];
  if (!fotogramas.length || fotogramas.length > MAX_FOTOGRAMAS) {
    return respuestaNdjson({ ok: false, error: "fotogramas" }, 400);
  }
  const contenido: unknown[] = [];
  const ctx = cuerpo.contexto || {};
  const contextoTexto =
    "Contexto cerrado:\nIngredientes: " +
    (Array.isArray(ctx.ingredientes) ? ctx.ingredientes.join("; ") : "") +
    "\nTexto leido en pantalla: " +
    (Array.isArray(ctx.texto_pantalla) ? ctx.texto_pantalla.join("; ") : "") +
    "\nPasos ya escritos: " +
    (Array.isArray(ctx.pasos_escritos) ? ctx.pasos_escritos.join("; ") : "") +
    "\nPasada: " + pasada +
    (Array.isArray(ctx.faltan_cantidades) && ctx.faltan_cantidades.length
      ? "\nFaltan las cantidades de: " +
        ctx.faltan_cantidades.join("; ") +
        (pasada===3 ? " (PASADA DIRIGIDA: cuenta SOLO lo visible de cada uno en el montaje: tapas, tiras, lonchas, rebanadas de pan, huevos, punado, cucharada, chorro breve o ratio por unidad; devuelve SOLO esos ingredientes con su gesto contado, ej. \"queso rallado, un punado generoso por pastelito (contado)\", \"aove, un chorro breve (contado)\"; si el gesto no se ve, lista vacia, no inventes; nunca gramos/ml)" : " (cuenta el gesto visible de cada uno)")
      : "") +
    (ctx.faltan_pasos
      ? "\nFaltan pasos: describe cada accion visible en orden"
      : "") +
    "\n\nFotogramas en orden (segundo aproximado de cada uno):";
  contenido.push({ type: "text", text: contextoTexto });
  for (const f of fotogramas) {
    const b64v = String(f.imagen || "");
    if (!b64v || b64v.length > MAX_B64_POR_FOTO || !/^[A-Za-z0-9+/=]+$/.test(b64v)) {
      return respuestaNdjson({ ok: false, error: "fotograma-invalido" }, 400);
    }
  }
  fotogramas.forEach((f:any, i:number) => {
    const b64 = String(f.imagen || "");
    contenido.push({ type: "text", text: "Fotograma " + i + " (segundo " + Math.round(Number(f.segundo) || 0) + "):" });
    contenido.push({
      type: "image_url",
      image_url: { url: "data:image/jpeg;base64," + b64 },
    });
  });

  usosDia++; usosMinuto.push(ahora);
  return respuestaStreaming(async () => {
    // v181 (DQ2GWfuDaQP, logs 04:21-04:23): la cadena secuencial
    // sin presupuesto global tardo 146 s, paso el timeout de
    // 150 s del trabajador y la respuesta llego sin linea final
    // (vision-error http-200). Presupuesto: receta 100 s,
    // portada 60 s; proveedor que no cabe no entra y su timeout
    // se acota a lo que queda. Siempre hay linea final honesta.
    const inicioCadena = Date.now();
    const limiteCadenaMs = esPortada ? 60000 : 100000;
    // v185: timeout por proveedor mas corto (portada 18 s,
    // receta 35 s) para que la cadena larga quepa en el
    // presupuesto global sin dejar reservas sin-presupuesto.
    const timeoutProveedor = () => Math.max(5000, Math.min(
      esPortada ? 18000 : 35000,
      limiteCadenaMs - (Date.now() - inicioCadena)));
    // v115 causa raiz 0/0 (2026-12-26, v112 y v114): Gemma 4 es
    // modelo de razonamiento y piensa por defecto;
    // reasoning_effort:"low" NO lo apaga. Con 6-12 fotogramas y
    // prompt largo el razonamiento se comia max_tokens=3000
    // (vision 55-90 s/pasada en Railway) y content llegaba vacio
    // o truncado: el parser devolvia 0 pasos / 0 ingredientes.
    // Arreglo: chat_template_kwargs enable_thinking:false.
    const llamar = async (modelo: string) => {
      const r = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${cuenta}/ai/run/${modelo}`,
        {
          method: "POST", signal: AbortSignal.timeout(timeoutProveedor()),
          headers: {
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messages: [
              { role: "system", content: esPortada ? PROMPT_PORTADA : pasada===3 ? PROMPT_DIRIGIDA : PROMPT },
              { role: "user", content: contenido },
            ],
            max_tokens: esPortada ? 1200 : 1100,
            chat_template_kwargs: { enable_thinking: false },
            temperature: (esPortada || pasada===3) ? 0 : 0.2,
          }),
        },
      );
      const datos = await r.json().catch(() => null);
      const eleccion = datos && datos.result && datos.result.choices &&
        datos.result.choices[0];
      const mensaje = (eleccion && eleccion.message) || {};
      const texto = (datos && datos.result &&
        (datos.result.response || mensaje.content)) || "";
      return {
        okHttp: r.ok && datos && datos.success !== false,
        estado: r.status,
        codigo: datos && datos.errors && datos.errors[0]
          ? datos.errors[0].code : r.status,
        mensaje_cf: datos && datos.errors && datos.errors[0]
          ? String(datos.errors[0].message || "").slice(0, 240) : "",
        texto: typeof texto === "string" ? texto : JSON.stringify(texto),
        finish: (eleccion && eleccion.finish_reason) || "",
        razonamiento: String(mensaje.reasoning_content ||
          mensaje.reasoning || "").length,
        uso: (datos && datos.result && datos.result.usage) || null,
        modelo,
      };
    };
    const sistema = esPortada ? PROMPT_PORTADA : pasada===3 ? PROMPT_DIRIGIDA : PROMPT;
    const maxTokens = esPortada ? 1200 : 1100;
    const temperatura = (esPortada || pasada===3) ? 0 : 0.2;
    // Gemini: generateContent con inline_data jpeg por fotograma.
    const llamarGemini = async (soloModelo = "") => {
      const partes: unknown[] = [{ text: contextoTexto }];
      fotogramas.forEach((f:any, i:number) => {
        partes.push({ text: "Fotograma " + i + " (segundo " + Math.round(Number(f.segundo) || 0) + "):" });
        partes.push({ inline_data: { mime_type: "image/jpeg",
          data: String(f.imagen || "") } });
      });
      let ultimo: any = null;
      for (const modeloGemini of (soloModelo ? [soloModelo] : MODELOS_GEMINI)) {
        const r = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" +
          modeloGemini + ":generateContent",
          { method: "POST", signal: AbortSignal.timeout(timeoutProveedor()),
            headers: { "x-goog-api-key": claveGemini,
              "Content-Type": "application/json" },
            body: JSON.stringify({
              system_instruction: { parts: [{ text: sistema }] },
              contents: [{ role: "user", parts: partes }],
              generationConfig: { maxOutputTokens: maxTokens,
                temperature: temperatura,
                // Flash-Lite 3.x rechaza thinkingBudget:0 (400);
                // thinkingLevel MINIMAL es su equivalente.
                thinkingConfig: { thinkingLevel:
                  modeloGemini.includes("flash-lite") ? "MINIMAL" : "LOW" } },
            }) });
        const datos = await r.json().catch(() => null);
        const cand = datos && datos.candidates && datos.candidates[0];
        const texto = ((cand && cand.content && cand.content.parts) || [])
          .filter((x:any) => !x.thought)
          .map((x:any) => x.text || "").join("");
        ultimo = { okHttp: r.ok && !!texto.trim(), estado: r.status,
          codigo: (datos && datos.error && datos.error.code) || r.status,
          mensaje_cf: String((datos && datos.error &&
            datos.error.message) || "").slice(0, 240),
          texto, finish: String((cand && cand.finishReason) || ""),
          razonamiento: 0, uso: (datos && datos.usageMetadata) || null,
          modelo: "gemini:" + modeloGemini };
        if (ultimo.okHttp) return ultimo;
        // Modelo retirado (404) o cuota de ese modelo (429):
        // probar siguiente modelo gratuito; otro error, salir.
        if (![404, 429].includes(r.status)) return ultimo;
      }
      return ultimo;
    };
    // OpenRouter :free: chat completions compatible OpenAI.
    const llamarOpenRouter = async (modeloOR = MODELO_OPENROUTER) => {
      const r = await fetch(
        "https://openrouter.ai/api/v1/chat/completions",
        { method: "POST", signal: AbortSignal.timeout(timeoutProveedor()),
          headers: { "Authorization": "Bearer " + claveOpenRouter,
            "Content-Type": "application/json",
            "X-Title": "NamNam Recetas" },
          body: JSON.stringify({
            model: modeloOR,
            messages: [
              { role: "system", content: sistema },
              { role: "user", content: contenido },
            ],
            max_tokens: maxTokens, temperature: temperatura,
          }) });
      const datos = await r.json().catch(() => null);
      const eleccion = datos && datos.choices && datos.choices[0];
      const texto = (eleccion && eleccion.message &&
        eleccion.message.content) || "";
      return { okHttp: r.ok && !!String(texto).trim(), estado: r.status,
        codigo: (datos && datos.error && datos.error.code) || r.status,
        mensaje_cf: String((datos && datos.error &&
          datos.error.message) || "").slice(0, 240),
        texto: typeof texto === "string" ? texto : JSON.stringify(texto),
        finish: String((eleccion && eleccion.finish_reason) || ""),
        razonamiento: 0, uso: (datos && datos.usage) || null,
        modelo: "openrouter:" + modeloOR };
    };
    // v167: Cloudflare HTTP200 en la tarjeta era el streaming de
    // Supabase; el error real iba dentro y se descartaba el codigo.
    // Cuota diaria (3036/4006, neuronas) no se reintenta ni se
    // prueba el modelo reserva (misma cuenta, mismas neuronas).
    // Capacidad (3040) y 5xx: reintento con espera.
    const esCuota = (l:any) => [3036,4006].includes(Number(l.codigo)) ||
      /neurons|daily free allocation/i.test(l.mensaje_cf || "");
    const esTransitorio = (l:any) => Number(l.codigo) === 3040 ||
      l.estado >= 500;

    const claveGroq = Deno.env.get("GROQ_API_KEY") || "";
    // v177: Groq Qwen vision admite MAXIMO 3 imagenes por peticion
    // (docs Groq) y cada una cuenta 2048 tokens; le mandabamos 6
    // en portada (10 en segunda mirada) y 12 en vision receta:
    // Groq moria siempre antes de mirar. Subconjunto de 3 con
    // indices originales etiquetados (primero, tramo final y
    // ultimo: el plato terminado suele estar al principio o al
    // final), reasoning none y JSON mode.
    const contenidoGroq = (() => {
      const idx = [...new Set([0,
        Math.floor((fotogramas.length - 1) * 0.75),
        fotogramas.length - 1])];
      const partes: unknown[] = [{ type: "text", text: contextoTexto }];
      for (const i of idx) {
        partes.push({ type: "text", text: "Fotograma " + i +
          " (segundo " + Math.round(Number(fotogramas[i].segundo) || 0) + "):" });
        partes.push({ type: "image_url", image_url: {
          url: "data:image/jpeg;base64," + String(fotogramas[i].imagen || "") } });
      }
      return partes;
    })();
    // v185d: ParalonCloud admite maximo 2 imagenes por peticion.
    const contenido2 = (() => {
      const idx = [...new Set([0, fotogramas.length - 1])];
      const partes: unknown[] = [{ type: "text", text: contextoTexto }];
      for (const i of idx) {
        partes.push({ type: "text", text: "Fotograma " + i +
          " (segundo " + Math.round(Number(fotogramas[i].segundo) || 0) + "):" });
        partes.push({ type: "image_url", image_url: {
          url: "data:image/jpeg;base64," + String(fotogramas[i].imagen || "") } });
      }
      return partes;
    })();
    const llamarGroqVision = async () => {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions",
        { method:"POST", signal:AbortSignal.timeout(timeoutProveedor()), headers:{"Authorization":"Bearer "+claveGroq,"Content-Type":"application/json"},
          body:JSON.stringify({model:"qwen/qwen3.8-27b",messages:[{role:"system",content:sistema},{role:"user",content:contenidoGroq}],max_completion_tokens:maxTokens,temperature:temperatura,reasoning_effort:"none",response_format:{type:"json_object"}})});
      const datos=await r.json().catch(()=>null); const e=datos&&datos.choices&&datos.choices[0];
      const texto=(e&&e.message&&e.message.content)||"";
      return {okHttp:r.ok&&!!String(texto).trim(),estado:r.status,codigo:(datos&&datos.error&&datos.error.code)||r.status,mensaje_cf:String((datos&&datos.error&&datos.error.message)||"").slice(0,240),texto:typeof texto==="string"?texto:JSON.stringify(texto),finish:String((e&&e.finish_reason)||""),razonamiento:0,uso:(datos&&datos.usage)||null,modelo:"groq:qwen/qwen3.8-27b"};
    };

    // v185: llamador generico OpenAI-compatible para las IA
    // nuevas. Misma forma de respuesta que el resto de la
    // cadena (okHttp/estado/codigo/texto/modelo).
    const llamarCompatible = async (cfg: any) => {
      const cabeceras: any = { "Content-Type": "application/json" };
      if (cfg.clave) cabeceras["Authorization"] = "Bearer " + cfg.clave;
      const r = await fetch(cfg.url,
        { method: "POST", signal: AbortSignal.timeout(timeoutProveedor()),
          headers: cabeceras,
          body: JSON.stringify({
            model: cfg.modelo,
            messages: [
              { role: "system", content: sistema },
              { role: "user", content: cfg.contenido || contenido },
            ],
            max_tokens: cfg.maxTokens || maxTokens,
            temperature: temperatura,
            ...(cfg.extra || {}),
          }) });
      const datos = await r.json().catch(() => null);
      const eleccion = datos && datos.choices && datos.choices[0];
      const mensaje = (eleccion && eleccion.message) || {};
      let texto = mensaje.content || "";
      if (Array.isArray(texto))
        texto = texto.map((x:any) => x && (x.text || "")).join("");
      return { okHttp: r.ok && !!String(texto).trim(), estado: r.status,
        codigo: (datos && datos.error &&
          (datos.error.code || datos.error.type)) || r.status,
        mensaje_cf: String((datos && datos.error &&
          (datos.error.message || datos.error)) || "").slice(0, 240),
        texto: typeof texto === "string" ? texto : JSON.stringify(texto),
        finish: String((eleccion && eleccion.finish_reason) || ""),
        razonamiento: String(mensaje.reasoning_content || "").length,
        uso: (datos && datos.usage) || null,
        modelo: cfg.etiqueta + ":" + cfg.modelo };
    };
    const claveZai = Deno.env.get("ZAI_API_KEY") || "";
    const claveSamba = Deno.env.get("SAMBANOVA_API_KEY") || "";
    const claveGithub = Deno.env.get("GITHUB_MODELS_TOKEN") || "";
    const claveNvidia = Deno.env.get("NVIDIA_API_KEY") || "";
    const claveVaaya = Deno.env.get("VAAYA_API_KEY") || "";
    const claveZenmux = Deno.env.get("ZENMUX_API_KEY") || "";
    const claveMixlayer = Deno.env.get("MIXLAYER_API_KEY") || "";
    const claveMoondream = Deno.env.get("MOONDREAM_API_KEY") || "";
    const claveDashscope = Deno.env.get("DASHSCOPE_API_KEY") || "";
    const claveRequesty = Deno.env.get("REQUESTY_API_KEY") || "";
    const claveWowrouter = Deno.env.get("WOWROUTER_API_KEY") || "";
    const claveRouteway = Deno.env.get("ROUTEWAY_API_KEY") || "";
    const claveOrca = Deno.env.get("ORCAROUTER_API_KEY") || "";
    const claveInferbase = Deno.env.get("INFERBASE_API_KEY") || "";
    const clavePlugsky = Deno.env.get("PLUGSKY_API_KEY") || "";
    const claveBazaar = Deno.env.get("BAZAARLINK_API_KEY") || "";
    const claveLlmtr = Deno.env.get("LLMTR_API_KEY") || "";
    const claveTokenHarbor = Deno.env.get("TOKEN_HARBOR_API_KEY") || "";
    const claveFreeInference = Deno.env.get("FREEINFERENCE_API_KEY") || "";
    const claveSimpleLlm = Deno.env.get("SIMPLELLM_API_KEY") || "";
    const clavePollinations = Deno.env.get("POLLINATIONS_API_KEY") || "";
    const claveIntern = Deno.env.get("INTERN_AI_API_KEY") || "";
    const claveEnrai = Deno.env.get("ENRAI_API_KEY") || "";
    const claveCheapLlm = Deno.env.get("CHEAPLLM_API_KEY") || "";
    const claveZro = Deno.env.get("ZRO_API_KEY") || "";
    const claveKiwi = Deno.env.get("LLM_KIWI_API_KEY") || "";
    const claveMegaNova = Deno.env.get("MEGANOVA_API_KEY") || "";
    const claveInpherio = Deno.env.get("INPHERIO_API_KEY") || "";
    const claveParalon = Deno.env.get("PARALON_API_KEY") || "";
    const claveBf16 = Deno.env.get("BF16_API_KEY") || "";
    const claveUncensored = Deno.env.get("UNCENSOREDLABS_API_KEY") || "";
    // v173: no basta HTTP 200. Se puntua sustancia y, si flojea,
    // escala a modelo/proveedor mas fuerte y fusiona lo mejor.
    const parsear=(texto:any)=>{try{const m=String(texto||"").match(/\{[\s\S]*\}/);return JSON.parse(m?m[0]:"{}")}catch{return{}}};
    const conCantidad=(x:any)=>/\d|un[ao]?\s|punado|cucharad|chorro|loncha|rebanada|tapa|tira|cuenco|plato|bolsa|envase|base abundante|capa|al gusto|media|medio/i.test(String(x&&x.cantidad||x||""));
    // v177: normalizar candidatos portada. Modelos devuelven a
    // veces caja 0-1 o 0-100 en vez de 0-1000, fraccion en %,
    // booleanos como texto y fotograma como SEGUNDO en vez de
    // indice; todo eso moria en la puerta sin escalar bien.
    const boolDe=(v:any)=>v===true||v==="true"||v===1;
    const normalizarCandidatos=(lista:any[])=>lista.map((x:any)=>{
      if(!x||typeof x!=="object")return x;
      const c2=x.caja||{};let nums=[c2.x_min,c2.y_min,c2.x_max,c2.y_max].map(Number);
      const maximo=Math.max(...nums.filter((n:number)=>Number.isFinite(n)),0);
      const escala=maximo<=1.5?1000:maximo<=100?10:1;
      nums=nums.map((n:number)=>Math.round(n*escala));
      let fi=Math.round(Number(x.fotograma));
      if(!(fi>=0&&fi<fotogramas.length)){
        // ¿segundo en vez de indice? fotograma mas cercano.
        let mejor=-1,dist=1e9;
        fotogramas.forEach((f:any,i:number)=>{const dd=Math.abs((Number(f.segundo)||0)-fi);
          if(dd<dist){dist=dd;mejor=i;}});
        if(mejor>=0&&dist<=3)fi=mejor;
        else if(fi===fotogramas.length)fi=fotogramas.length-1; // 1-based
      }
      let fraccion=Number(x.fraccion_plato);
      if(Number.isFinite(fraccion)&&fraccion>1&&fraccion<=100)fraccion=fraccion/100;
      if(!Number.isFinite(fraccion)&&nums.every((n:number)=>Number.isFinite(n)))
        fraccion=Math.max(0,(nums[2]-nums[0])*(nums[3]-nums[1])/1000000);
      let nitidez=Number(x.nitidez);
      if(Number.isFinite(nitidez)&&nitidez>5&&nitidez<=10)nitidez=Math.round(nitidez/2);
      let foco=Number(x.foco_y);
      if(Number.isFinite(foco)&&foco<=1.5)foco=Math.round(foco*1000);
      else if(Number.isFinite(foco)&&foco<=100)foco=Math.round(foco*10);
      return {...x,fotograma:fi,fraccion_plato:fraccion,nitidez,
        foco_y:foco,completo:!(x.completo===false||x.completo==="false"),
        plato_visible:!(x.plato_visible===false||x.plato_visible==="false"),
        cara:boolDe(x.cara),mano:boolDe(x.mano),texto:boolDe(x.texto),
        vertical:boolDe(x.vertical),cara_fuera:boolDe(x.cara_fuera),
        mano_fuera:boolDe(x.mano_fuera),
        caja:{x_min:nums[0],y_min:nums[1],x_max:nums[2],y_max:nums[3]}};});
    const puntuar=(l:any)=>{const d=parsear(l.texto);
      if(esPortada){const c=normalizarCandidatos(Array.isArray(d.candidatos)?d.candidatos:[]);
        d.candidatos=c;
        // v176: puntuar con la MISMA puerta que la seleccion final.
        // v175: Gemini Lite pasaba puntuar (plato visible) y cortaba
        // la cadena, pero su candidato moria despues (caja pequena/
        // ausente, nitidez<3 o fotograma fuera de rango) y caja=null
        // sin escalar a Flash/OpenRouter/Groq/Cloudflare (DUso/DUxy
        // 04:39, dos miradas, caja False en ambas).
        const v=c.filter((x:any)=>{if(!x||x.plato_visible===false||x.completo===false||x.cara||x.mano)return false;
          if(!(Number(x.fraccion_plato||0)>=0.22))return false;
          if(Math.max(1,Math.min(5,Number(x.nitidez)||3))<3)return false;
          const fi=Math.round(Number(x.fotograma));
          if(!(fi>=0&&fi<fotogramas.length))return false;
          const c2=x.caja||{};const nums=[c2.x_min,c2.y_min,c2.x_max,c2.y_max].map(Number);
          return nums.every((n:number)=>Number.isFinite(n))&&nums[2]-nums[0]>=180&&nums[3]-nums[1]>=120;});
        return{ok:v.length>0,puntos:v.length*10,datos:d};}
      const ing=Array.isArray(d.ingredientes)?d.ingredientes:[];const pasos=Array.isArray(d.pasos)?d.pasos:[];
      const titulo=String(d.titulo||"").trim();const tituloOk=!!titulo&&!/receta de @|idea de cena|cena rapida/i.test(titulo);
      const cant=ing.filter(conCantidad).length;
      if(pasada===3){const faltan=(ctx.faltan_cantidades||[]).map((x:any)=>String(x).toLowerCase());const cubiertos=faltan.filter((f:string)=>ing.some((x:any)=>String(x.nombre||x).toLowerCase().includes(f.split(" ")[0])&&conCantidad(x))).length;return{ok:faltan.length>0&&cubiertos>=faltan.length,puntos:cubiertos*10+cant,datos:d};}
      return{ok:tituloOk&&ing.length>=3&&cant>=ing.length&&pasos.length>=3,puntos:(tituloOk?20:0)+cant*4+pasos.length*2,datos:d};};
    // v173 cadena por calidad: Gemini -> OpenRouter -> Cloudflare. Cuota o
    // error de un proveedor pasa al siguiente; solo si TODOS
    // fallan se devuelve cuota-ia con el detalle de cada uno.
    const proveedores: Array<[string, () => Promise<any>]> = [];
    // v177 orden: Groq (30/min, 1000/dia gratis) antes que
    // Gemini Flash (5/min, ~20/dia: 429 en logs 04:52) y que
    // OpenRouter :free (50/dia: 429/503 en logs). Gemini 3.1
    // Flash-Lite entra tambien como reserva con cuota propia.
    // v185 orden: lo gratis con cuota viva primero; Flash y
    // OpenRouter (429/503 esa noche) despues de las nuevas.
    // OVH anonimo 2/min/IP/modelo: un modelo pronto y el otro
    // al final, para no quemar los dos en la misma mirada.
    // GitHub 8k tokens de entrada: subconjunto de 3 fotogramas
    // como Groq. Z.ai sin thinking (se comia la respuesta).
    if (claveGemini)
      proveedores.push(["Gemini Lite", () => llamarGemini("gemini-3.5-flash-lite")]);
    proveedores.push(["Kilo Nemotron VL", () => llamarCompatible({
      url: "https://ai-gateway.kilo.ai/api/v1/chat/completions",
      modelo: "nvidia/nemotron-3.5-super-vl:free", etiqueta: "kilo",
      extra: { chat_template_kwargs: { enable_thinking: false } } })]);
    proveedores.push(["OVH Qwen3-VL", () => llamarCompatible({
      url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions",
      modelo: MODELOS_OVH[0], etiqueta: "ovh",
      maxTokens: Math.min(maxTokens, 1000),
      extra: { chat_template_kwargs: { enable_thinking: false } } })]);
    proveedores.push(["GrexLabs Nemotron VL", () => llamarCompatible({
      url: "https://www.grexlabs.in/api/v1/chat/completions",
      modelo: "nvidia/nemotron-3.5-super-vl:free", etiqueta: "grexlabs",
      extra: { chat_template_kwargs: { enable_thinking: false } } })]);
    if (claveRequesty) proveedores.push(["Requesty Gemma4-31B", () =>
      llamarCompatible({
        url: "https://router.requesty.ai/v1/chat/completions",
        clave: claveRequesty, modelo: "google/gemma-4-31b-it",
        etiqueta: "requesty" })]);
    if (claveWowrouter) proveedores.push(["WowRouter Gemma4-31B", () =>
      llamarCompatible({
        url: "https://api.wowrouter.org/v1/chat/completions",
        clave: claveWowrouter, modelo: "google/gemma-4-31b-it:free",
        etiqueta: "wowrouter" })]);
    if (claveZai) proveedores.push(["Z.ai GLM-4.6V-Flash", () =>
      llamarCompatible({
        url: "https://api.z.ai/api/paas/v4/chat/completions",
        clave: claveZai, modelo: "glm-4.6v-flash", etiqueta: "zai",
        extra: { thinking: { type: "disabled" } } })]);
    if (claveGroq) proveedores.push(["Groq Qwen vision", llamarGroqVision]);
    // v185d mas IA gratis sin tarjeta (Yani 06:50): renovables
    // primero; creditos de prueba finitos al final de la cadena.
    if (claveIntern) proveedores.push(["InternAI InternVL", () =>
      llamarCompatible({
        url: "https://chat.intern-ai.org.cn/api/v1/chat/completions",
        clave: claveIntern, modelo: "internvl-latest",
        etiqueta: "internai" })]);
    if (claveEnrai) proveedores.push(["Enrai DeepSeek V4.1", () =>
      llamarCompatible({
        url: "https://enrai.web.id/v1/chat/completions",
        clave: claveEnrai, modelo: "DeepSeek V4.1 Flash",
        etiqueta: "enrai", maxTokens: Math.min(maxTokens, 4096) })]);
    if (claveCheapLlm) proveedores.push(["CheapLLM DeepSeek V4.1", () =>
      llamarCompatible({
        url: "https://cheapllm.shop/v1/chat/completions",
        clave: claveCheapLlm, modelo: "deepseek-v4.1-flash-1017",
        etiqueta: "cheapllm" })]);
    if (claveZro) proveedores.push(["Zro DeepSeek V4.1", () =>
      llamarCompatible({
        url: "https://zro.moonmath.ai/v1/chat/completions",
        clave: claveZro, modelo: "deepseek-v4.1-flash",
        etiqueta: "zro" })]);
    if (claveKiwi) proveedores.push(["LLM.kiwi MiniMax M3", () =>
      llamarCompatible({
        url: "https://api.llm.kiwi/v1/chat/completions",
        clave: claveKiwi, modelo: "minimax-m3",
        etiqueta: "llmkiwi" })]);
    if (claveRouteway) proveedores.push(["Routeway Gemma4", () =>
      llamarCompatible({
        url: "https://api.routeway.ai/v1/chat/completions",
        clave: claveRouteway,
        modelo: "gemma-4-26b-a4b-it-luminous:free",
        etiqueta: "routeway" })]);
    if (claveOrca) proveedores.push(["OrcaRouter GLM Flash", () =>
      llamarCompatible({
        url: "https://api.orcarouter.ai/v1/chat/completions",
        clave: claveOrca, modelo: "z-ai/glm-5.3-flash-free",
        etiqueta: "orcarouter" })]);
    if (claveBazaar) proveedores.push(["BazaarLink Qwen3.7", () =>
      llamarCompatible({
        url: "https://api.bazaarlink.ai/v1/chat/completions",
        clave: claveBazaar, modelo: "qwen/qwen3.7-flash:free",
        etiqueta: "bazaarlink",
        extra: { enable_thinking: false } })]);
    if (claveLlmtr) proveedores.push(["LLMTR Nemotron VL", () =>
      llamarCompatible({
        url: "https://llmtr.com/v1/chat/completions",
        clave: claveLlmtr,
        modelo: "nvidia/nemotron-3.5-super-vl-free",
        etiqueta: "llmtr", extra: { reasoning: false } })]);
    if (claveTokenHarbor) proveedores.push(["TokenHarbor MiMo", () =>
      llamarCompatible({
        url: "https://tokenharbor.ai/v1/chat/completions",
        clave: claveTokenHarbor, modelo: "mimo-v2.6-flash:free",
        etiqueta: "tokenharbor" })]);
    if (clavePollinations) proveedores.push(["Pollinations Kimi", () =>
      llamarCompatible({
        url: "https://gen.pollinations.ai/v1/chat/completions",
        clave: clavePollinations, modelo: "moonshotai/kimi-k2.6",
        etiqueta: "pollinations" })]);
    if (claveVaaya) proveedores.push(["Vaaya Gemma4", () =>
      llamarCompatible({
        url: "https://vaaya.ai/api/llm/v1/chat/completions",
        clave: claveVaaya, modelo: "google/gemma-4-26b-a4b-it:free",
        etiqueta: "vaaya" })]);
    if (claveZenmux) proveedores.push(["ZenMux GLM-4.6V", () =>
      llamarCompatible({
        url: "https://zenmux.ai/api/v1/chat/completions",
        clave: claveZenmux, modelo: "z-ai/glm-4.6v-flash-free",
        etiqueta: "zenmux" })]);
    if (claveMixlayer) proveedores.push(["Mixlayer Qwen3.5-4B", () =>
      llamarCompatible({
        url: "https://mixlayer.ai/v1/chat/completions",
        clave: claveMixlayer, modelo: "qwen/qwen3.5-4b-free",
        etiqueta: "mixlayer", extra: { reasoning_effort: "none" } })]);
    if (claveMoondream) proveedores.push(["Moondream", () =>
      llamarCompatible({
        url: "https://api.moondream.ai/v1/chat/completions",
        clave: claveMoondream, modelo: "moondream3-preview",
        etiqueta: "moondream", contenido: contenidoGroq })]);
    if (claveInferbase) proveedores.push(["Inferbase Gemma4-31B", () =>
      llamarCompatible({
        url: "https://api.inferbase.ai/v1/chat/completions",
        clave: claveInferbase, modelo: "google-gemma-4-31b-it",
        etiqueta: "inferbase", contenido: contenidoGroq,
        maxTokens: Math.min(maxTokens, 1024) })]);
    if (clavePlugsky) proveedores.push(["Plugsky Lite", () =>
      llamarCompatible({
        url: "https://api.plugsky.com/v1/chat/completions",
        clave: clavePlugsky, modelo: "plugsky-lite",
        etiqueta: "plugsky", contenido: contenidoGroq,
        maxTokens: Math.min(maxTokens, 2000) })]);
    if (claveFreeInference) proveedores.push(["FreeInference Qwen3.6", () =>
      llamarCompatible({
        url: "https://freeinference.org/v1/chat/completions",
        clave: claveFreeInference, modelo: "qwen3.6-35b",
        etiqueta: "freeinference" })]);
    if (claveSimpleLlm) proveedores.push(["SimpleLLM Gemma4-E4B", () =>
      llamarCompatible({
        url: "https://api.simplellm.eu/v1/chat/completions",
        clave: claveSimpleLlm, modelo: "free-gemma-4-E4B",
        etiqueta: "simplellm", contenido: contenidoGroq })]);
    if (claveMegaNova) proveedores.push(["MegaNova Mistral Small", () =>
      llamarCompatible({
        url: "https://api.meganova.ai/v1/chat/completions",
        clave: claveMegaNova,
        modelo: "mistralai/Mistral-Small-3.2-24B-Instruct-2506",
        etiqueta: "meganova", contenido: contenidoGroq,
        maxTokens: Math.min(maxTokens, 1000) })]);
    if (claveInpherio) proveedores.push(["Inpherio Qwen3.5-2B", () =>
      llamarCompatible({
        url: "https://inpherio.co.uk/v1/chat/completions",
        clave: claveInpherio, modelo: "qwen3.5:2b",
        etiqueta: "inpherio", contenido: contenidoGroq,
        maxTokens: Math.min(maxTokens, 1000) })]);
    if (claveSamba) proveedores.push(["SambaNova Gemma4", () =>
      llamarCompatible({
        url: "https://api.sambanova.ai/v1/chat/completions",
        clave: claveSamba, modelo: "gemma-4-31B-it",
        etiqueta: "sambanova" })]);
    if (claveGithub) proveedores.push(["GitHub GPT-4o-mini", () =>
      llamarCompatible({
        url: "https://models.github.ai/inference/chat/completions",
        clave: claveGithub, modelo: "openai/gpt-4o-mini",
        etiqueta: "github", contenido: contenidoGroq })]);
    if (claveNvidia) proveedores.push(["NVIDIA Nemotron VL", () =>
      llamarCompatible({
        url: "https://integrate.api.nvidia.com/v1/chat/completions",
        clave: claveNvidia,
        modelo: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        etiqueta: "nvidia",
        extra: { chat_template_kwargs: { enable_thinking: false } } })]);
    if (claveDashscope) proveedores.push(["Alibaba Qwen3-VL", () =>
      llamarCompatible({
        url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        clave: claveDashscope, modelo: "qwen3-vl-plus",
        etiqueta: "dashscope",
        extra: { enable_thinking: false } })]);
    if (claveGemini)
      proveedores.push(["Gemini Flash", () => llamarGemini("gemini-3.8-flash")]);
    if (claveOpenRouter) for (const m of MODELOS_OPENROUTER)
      proveedores.push(["OpenRouter "+m, () => llamarOpenRouter(m)]);
    if (claveGemini)
      proveedores.push(["Gemini Lite31", () => llamarGemini("gemini-3.1-flash-lite")]);
    proveedores.push(["Kilo Nemotron Omni", () => llamarCompatible({
      url: "https://ai-gateway.kilo.ai/api/v1/chat/completions",
      modelo: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
      etiqueta: "kilo",
      extra: { chat_template_kwargs: { enable_thinking: false } } })]);
    proveedores.push(["OVH Qwen2.5-VL-72B", () => llamarCompatible({
      url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions",
      modelo: MODELOS_OVH[1], etiqueta: "ovh",
      maxTokens: Math.min(maxTokens, 1000) })]);
    // Creditos de prueba finitos sin tarjeta: solo si todo lo
    // renovable ha fallado, para no quemarlos. Nunca cargar saldo.
    if (claveParalon) proveedores.push(["ParalonCloud Qwen3.8", () =>
      llamarCompatible({
        url: "https://paraloncloud.com/v1/chat/completions",
        clave: claveParalon, modelo: "qwen3.8-27b",
        etiqueta: "paralon", contenido: contenido2 })]);
    if (claveBf16) proveedores.push(["BF16 GLM-5.3 Flash VL", () =>
      llamarCompatible({
        url: "https://api.bf16.ai/v1/chat/completions",
        clave: claveBf16, modelo: "zai-org/glm-5.3-flash-uncensored",
        etiqueta: "bf16" })]);
    if (claveUncensored) proveedores.push(["UncensoredLabs MiniMax", () =>
      llamarCompatible({
        url: "https://uncensoredlabs.dev/v1/chat/completions",
        clave: claveUncensored, modelo: "minimax-m3.1-flash",
        etiqueta: "uncensoredlabs" })]);
    if (cuenta && token) proveedores.push(["Cloudflare Gemma4",
      () => llamar(MODELO)]);
    let llamada: any = null;
    const intentos: any[] = [];
    const fallos: string[] = [];
    for (const [nombre, fn] of proveedores) {
      if (Date.now() - inicioCadena > limiteCadenaMs - 5000) {
        fallos.push(nombre + " sin-presupuesto");
        continue;
      }
      try {
        llamada = await fn();
        for (let intento = 0; !llamada.okHttp &&
             esTransitorio(llamada) && intento < 2; intento++) {
          await new Promise((r) => setTimeout(r, intento ? 10000 : 4000));
          llamada = await fn();
        }
      } catch {
        llamada = { okHttp: false, estado: 0, codigo: "red",
          mensaje_cf: "", texto: "", modelo: nombre };
      }
      if (llamada.okHttp && llamada.texto.trim()) {
        const nota=puntuar(llamada); llamada._nota=nota;
        intentos.push(llamada);
        if (nota.ok) break;
        fallos.push(nombre+" flojo("+nota.puntos+")");
        llamada=null; continue;
      }
      fallos.push(nombre + " " + (llamada.codigo || llamada.estado) +
        (esCuota(llamada) ? " cuota" : ""));
      llamada = null;
    }
    if (!llamada && intentos.length) {
      intentos.sort((a,b)=>b._nota.puntos-a._nota.puntos);
      llamada=intentos[0];
      const fusion:any={titulo:"",pasos:[],ingredientes:[],cantidades_contadas:false,candidatos:[]};
      const vistos=new Set<string>();
      for(const it of intentos){const d=it._nota.datos;
        if(!fusion.titulo&&d.titulo&&!/receta de @|idea de cena|cena rapida/i.test(d.titulo))fusion.titulo=d.titulo;
        if(Array.isArray(d.pasos)&&d.pasos.length>fusion.pasos.length)fusion.pasos=d.pasos;
        if(Array.isArray(d.candidatos))fusion.candidatos.push(...d.candidatos);
        fusion.cantidades_contadas=fusion.cantidades_contadas||d.cantidades_contadas===true;
        for(const x of (Array.isArray(d.ingredientes)?d.ingredientes:[])){
          const nombre=String(x.nombre||x).split(",")[0].trim().toLowerCase();
          if(nombre&&conCantidad(x)&&!vistos.has(nombre)){vistos.add(nombre);fusion.ingredientes.push(x);}
        }}
      llamada={...llamada,texto:JSON.stringify(fusion),modelo:intentos.map((x:any)=>x.modelo).join("+")};
    }
    if (!llamada) {
      return { ok: false, error: "cuota-ia", codigo: fallos.join("; "),
        mensaje_cf: fallos.join("; "),
        detalle: "IA no disponible en todos los proveedores (" +
          fallos.join(", ") + "); se renueva sola, reinténtalo más tarde" };
    }
    // Contenido vacio/truncado: una sola llamada de reserva al
    // modelo de vision probado en Despensa, contando cuota.
    if ((!llamada.texto.trim() || llamada.finish === "length") &&
        cuenta && token && !String(llamada.modelo).includes(":")) {
      if (usosDia < TOPE_DIA) {
        usosDia++;
        try {
          const reserva = await llamar(MODELO_RESERVA);
          if (reserva.okHttp && reserva.texto.trim()) llamada = reserva;
        } catch { /* queda la primera, con su diagnostico */ }
      }
    }
    const textoModelo = llamada.texto;
    const diagnostico = {
      modelo: llamada.modelo,
      cadena_fallos: fallos.join("; ").slice(0, 700),
      finish_reason: llamada.finish,
      content_len: llamada.texto.length,
      reasoning_len: llamada.razonamiento,
      fotogramas: fotogramas.length,
      uso: llamada.uso,
    };
    let pasos: any[] = [];
    let ingredientes: string[] = [];
    let titulo = "";
    let cantidadesContadas = false;
    // v114 parser robusto: el modelo a veces devuelve pasos como
    // strings e ingredientes como {nombre,cantidad}; antes eso se
    // descartaba y salia 0 pasos / 0 ingredientes (2026-12-26).
    const textoDe = (x: any): string => {
      if (typeof x === "string") return x.trim();
      if (!x || typeof x !== "object") return "";
      if (x.texto) return String(x.texto).trim();
      const nombre = String(x.nombre || x.ingrediente || x.name || "").trim();
      const cantidad = String(x.cantidad || x.quantity || x.medida || "").trim();
      if (nombre && cantidad) return nombre + ", " + cantidad;
      return nombre || cantidad;
    };
    try {
      const crudo = typeof textoModelo === "string" ? textoModelo
        : JSON.stringify(textoModelo || {});
      const m = crudo.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(m ? m[0] : "{}");
      if (Array.isArray(parsed.pasos)) {
        pasos = parsed.pasos.map((x: any) =>
          typeof x === "string" ? { texto: x } : x);
      }
      cantidadesContadas = parsed.cantidades_contadas === true;
      titulo = typeof parsed.titulo === "string" ? parsed.titulo.trim().slice(0, 200)
        // v191: concordancia plato («Tostado en Air fryer» no).
        .replace(/^((?:una?|la|el|las|los)\s+)?tostados\b/i,
          (_m: string, art: string) => `${art || ""}Tostadas`)
        .replace(/^((?:una?|la|el|las|los)\s+)?tostado\b/i,
          (_m: string, art: string) => `${art || ""}Tostada`)
        .replace(/\bair\s+fryer\b/gi, "Airfryer") : "";
      if (Array.isArray(parsed.ingredientes)) {
        ingredientes = parsed.ingredientes.map(textoDe)
          .filter((x: string) => x.length >= 2 && x.length <= 160)
          .slice(0, 40);
      }
    } catch { /* sin JSON valido: vacio, sin inventar */ }
    pasos = pasos
      .filter((p) => p && typeof p.texto === "string" && p.texto.trim().length >= 4)
      .slice(0, 12)
      .map((p) => ({
        texto: p.texto.trim().slice(0, 220),
        segundo: Math.max(0, Math.round(Number(p.segundo) || 0)),
        confianza: p.confianza === "alta" ? "alta" : "media",
      }));
    ingredientes = [...new Set(ingredientes.map((x) => x.toLowerCase()))]
      .map((minuscula) =>
        ingredientes.find((x) => x.toLowerCase() === minuscula)!);
    // v150 portada: puntuar candidatos; mano/cara/texto penalizan
    // fuerte, plato completo y nitidez mandan. Sin candidato
    // valido caja null y el trabajador cae a saliencia.
    let cajaPortada: any = null, fotogramaPortada: any = null;
    if (esPortada) {
      try {
        const m2 = String(textoModelo).match(/\{[\s\S]*\}/);
        const p2 = JSON.parse(m2 ? m2[0] : "{}");
        const lista = normalizarCandidatos(Array.isArray(p2.candidatos) ? p2.candidatos :
          (p2.caja ? [{ fotograma: p2.fotograma, caja: p2.caja }] : []));
        let mejor: any = null;
        for (const cand of lista) {
          const c2 = cand.caja || {};
          const nums = [c2.x_min, c2.y_min, c2.x_max, c2.y_max].map(Number);
          const fi = Math.round(Number(cand.fotograma));
          if (!nums.every((n: number) => Number.isFinite(n)) ||
              nums[2] - nums[0] < 180 || nums[3] - nums[1] < 120 ||
              !(fi >= 0 && fi < fotogramas.length)) continue;
          // v160: rechazo duro. Antes cara/mano solo penalizaban
          // -45 y completo+nitidez+area lo compensaban (tequenos:
          // cara comiendo gano a la bandeja cocida); una caja
          // grande sin plato (cocina vacia, cena) tambien sumaba.
          const fraccion = Number(cand.fraccion_plato);
          // v161: fotograma borroso (nitidez<3) tambien rechazo
          // duro; entre validos la nitidez manda (x12).
          const nitidez = Math.max(1, Math.min(5, Number(cand.nitidez) || 3));
          if (cand.cara || cand.mano || cand.completo === false ||
              cand.plato_visible === false || nitidez < 3 ||
              (Number.isFinite(fraccion) && fraccion < 0.22)) continue;
          const area = (nums[2]-nums[0])*(nums[3]-nums[1])/1000000;
          let puntos = 40 +
            nitidez * 12 +
            Math.min(area, .5) * 12 +
            (Number.isFinite(fraccion) ? Math.min(fraccion, .8) * 25 : 0);
          if (cand.texto) puntos -= 30;
          if (!mejor || puntos > mejor.puntos) mejor = { puntos, cand, nums, fi };
        }
        if (mejor && mejor.puntos > 0) {
          const nums = mejor.nums;
          cajaPortada = { x_min: Math.max(0, Math.min(1000, nums[0])),
            y_min: Math.max(0, Math.min(1000, nums[1])),
            x_max: Math.max(0, Math.min(1000, nums[2])),
            y_max: Math.max(0, Math.min(1000, nums[3])),
            foco_y: Math.max(0, Math.min(1000,
              Number(mejor.cand.foco_y) || (nums[1]+nums[3])/2)),
            vertical: mejor.cand.vertical === true || mejor.cand.cara_fuera === true || mejor.cand.mano_fuera === true };
          fotogramaPortada = mejor.fi;
        }
      } catch { /* caja null: reserva saliencia */ }
      // v176: motivo exacto en diagnostico, nunca caja False a secas.
      (diagnostico as any).portada_candidatos = (() => {
        try { const p3 = JSON.parse((String(textoModelo).match(/\{[\s\S]*\}/) || ["{}"])[0]);
          return Array.isArray(p3.candidatos) ? p3.candidatos.length : 0;
        } catch { return -1; } })();
      (diagnostico as any).portada_motivo = cajaPortada ? "ok" :
        "sin-candidato-valido(caja/nitidez/fraccion/cara/mano)";
      // v177: detalle por candidato para no diagnosticar a ciegas.
      (diagnostico as any).portada_detalle = (() => {
        try { const p4 = JSON.parse((String(textoModelo).match(/\{[\s\S]*\}/) || ["{}"])[0]);
          const lista4 = normalizarCandidatos(Array.isArray(p4.candidatos) ? p4.candidatos : []);
          return lista4.slice(0, 6).map((x:any) => {
            const c4 = x.caja || {};
            return "f" + x.fotograma + " caja" + (c4.x_max-c4.x_min) + "x" + (c4.y_max-c4.y_min) +
              " frac" + (Number.isFinite(x.fraccion_plato) ? x.fraccion_plato.toFixed(2) : "?") +
              " nit" + x.nitidez + (x.cara ? " cara" : "") + (x.mano ? " mano" : "") +
              (x.completo === false ? " incompleto" : "") +
              (x.plato_visible === false ? " sinplato" : ""); }).join(" | ").slice(0, 500);
        } catch { return "detalle-error"; } })();
    }
    if (claveCache && ((pasos.length || ingredientes.length) || cajaPortada) && !(pasada===3 && !ingredientes.length)) { // v126 vacio dirigido no cachea
      cache.set(claveCache, { cuando: Date.now(), pasos, ingredientes, titulo,
        cantidades_contadas: cantidadesContadas,
        caja: cajaPortada, fotograma: fotogramaPortada });
    }
    return { ok: true, pasos, ingredientes, titulo, caja: cajaPortada,
      fotograma: fotogramaPortada,
      cantidades_contadas: cantidadesContadas, diagnostico };
  });
});
