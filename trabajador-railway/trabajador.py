#!/usr/bin/env python3
"""Trabajador servidor de importación Ñam Ñam (Railway free, 0.5 GB).

La app (GitHub Pages) manda el trabajo directamente aquí con la
sesión Supabase del usuario (Authorization: Bearer <JWT> + apikey
publicable). No hay secreto compartido con Supabase (su API de
secretos no es accesible): este trabajador valida el JWT contra
/auth/v1/user, lee el plan en `perfiles` con el propio token del
usuario (RLS propio/admin) y reenvía ese mismo JWT a las Edge
Functions ver-pasos y oir-receta cuando hacen falta. El token vive
solo en memoria mientras el trabajo está en cola/procesándose: no
se registra, no se devuelve y se borra al terminar.

Procesado en serie (1 vídeo cada vez, el resto en cola):
descripción completa (puerta de sustancia+cantidades, la misma
que la app) -> lista sin descargar; si no, MP4 (mp4_url de lista
blanca o embed público) y en paralelo: OCR tesseract spa+eng
--psm 6 sobre 12 fotogramas máx. (hilo principal, CPU), audio
(oir-receta) y visión1 (ver-pasos) en hilos de red mientras el
OCR corre. Si descripción+audio ya pasan la puerta antes de
empezar el OCR, OCR y visión se omiten. Visión2 solo si falta
algo concreto (cantidades/pasos/ingredientes) y visión1 no
falló; nunca se reintenta visión tras un 429 (60/día).

Sondeo GET /trabajos/:id instantáneo: al encolar (POST, validado
contra Supabase + plan en perfiles) se guarda el sha256 del JWT
del dueño; el GET solo compara esa huella en memoria, sin llamar
a Supabase. Así el sondeo no se atasca revalidando la sesión
cuando el OCR satura la CPU (v109: la app abandonaba).

Solo se devuelve lo visto, leído o escuchado; si falta algo,
fases y motivo reales, nunca suposiciones.

Entorno opcional:
  SUPABASE_URL=...      base (por defecto el proyecto Ñam Ñam)
  SUPABASE_ANON_KEY=... clave publicable si el cliente no la manda
  VER_PASOS_URL / OIR_RECETA_URL  sobrescriben las Edge Functions
  TRABAJADOR_SECRETO=.. ruta interna alternativa (sin JWT = admin
                        interno; sin sesión no puede llamar a
                        ver-pasos/oir-receta)
  NAMNAM_FIXTURES=dir   MP4/transcripciones locales por shortcode
  WHISPER_CMD="..."     transcriptor local con {wav} y {json}
  RAPIDOCR=1            rapidocr si está instalado (no en Railway)
"""
import base64, hashlib, hmac, json, math, os, re, shutil, subprocess, sys
import unicodedata
import tempfile, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, quote

SECRETO = os.environ.get("TRABAJADOR_SECRETO", "")
FIXTURES = os.environ.get("NAMNAM_FIXTURES", "")
SUPABASE = os.environ.get(
    "SUPABASE_URL", "https://crfaymurydqtiswxybkf.supabase.co").rstrip("/")
VER_PASOS_URL = os.environ.get(
    "VER_PASOS_URL", SUPABASE + "/functions/v1/ver-pasos")
OIR_RECETA_URL = os.environ.get(
    "OIR_RECETA_URL", SUPABASE + "/functions/v1/oir-receta")
ADMIN_EMAIL = "yanih85@gmail.com"
ORIGEN_OK = "https://namnamrecetas.github.io"
ORIGEN_LOCAL = re.compile(r"http://(localhost|127\.0\.0\.1)(:\d+)?$")
MAX_BYTES = 100 * 1024 * 1024
MAX_CUERPO = 256 * 1024
HOSTS_OK = (".cdninstagram.com", ".fbcdn.net")
UA = ("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120 Mobile Safari/537.36")
TOPE_ACTIVOS_GRATIS = 2
TOPE_ACTIVOS_PREMIUM = 80
TOPE_COLA_GLOBAL = 120
CADUCA_TERMINADO = 3 * 60 * 60  # v186: 3 h; movil en segundo plano no pierde el resultado (antes 30 min)

trabajos = {}
cerrojo = threading.RLock()  # vista_publica->posicion re-entra
cola = []  # FIFO: la posición que se devuelve es la real
semaforo = threading.Semaphore(2)  # v155: 2 recetas en paralelo (red/vision); OCR con cerrojo propio
cerrojo_ocr = threading.Semaphore(1)
cerrojo_heuristica = threading.Semaphore(1)  # v186: CPU Railway protegida

ING = ("aceite sal pimienta queso pollo carne patata papa cebolla ajo "
       "huevo harina leche mantequilla tomate salsa agua azúcar azucar "
       "salchicha ketchup mozzarella mozarella wrap espinaca noodle papas patatas "
       "kaşar mayonez mayonesa pimentón oregano orégano perejil").split()
VERBOS = ("añade agrega agregamos añadimos mezcla cocinamos cocina fríe frie hornea deja dejamos "
          "pon ponemos echa echamos corta bate sirve servimos gratina espolvorea calienta "
          "añadir agregar mezclar cocinar dejar poner echar").split()
# Ganchos de redes: nunca son ingrediente ni paso (v106: «Contame…te
# leo» entró como ingrediente y «ORÉGANO» a secas como receta).
GANCHO = re.compile(
    r"(gu[aá]rdate|guardate|guarda (esta|la) receta|s[ií]gueme|seguime|"
    r"suscr[ií]bete|m[aá]ndaselo|m[aá]ndasela|contame|cu[eé]ntame|"
    r"dime en (los )?comentarios|en los comentarios|te leo|os leo|"
    r"te va a flipar|vas a flipar|que vas a flipar|no te pierdas|"
    r"para no perderte|bienvenid|enlace en (la )?bio|link en (la )?bio)",
    re.I)
PRECIO = re.compile(r"(\d+[.,]?\d*\s*[€$]|[€$]\s*\d+)")
CANTIDAD = re.compile(
    r"(\d|½|¼|¾|\b(un|una|uno|dos|tres|cuatro|cinco|seis|medio|media|"
    r"cucharada|cucharadita|taza|vaso|puñado|pizca|chorrito|loncha|"
    r"rebanada|bloque|gramos?|kilos?|litros?|ml|gr|kg)\b)", re.I)
# Espejo de la puerta de la app (calidadReceta + principalesSinCantidad
# + ingredienteSustancioso + tieneCantidad, v109): «al gusto» solo
# sal/especias/condimentos; un principal sin cantidad no es lista.
CONDIMENTOS = re.compile(
    r"\b(sal|pimienta|especias?|sazonador|pimenton|pimentón|comino|"
    r"oregano|orégano|curry|curcuma|cúrcuma|canela|nuez moscada|"
    r"guindilla|escamas|perejil|cilantro|romero|tomillo|laurel|"
    r"ajo en polvo|cebolla en polvo|azucar|azúcar|edulcorante|"
    r"vinagre|zumo de limon|zumo de limón|pimenta|pimenta-do-reino|a gosto)\b", re.I)
GENERICOS_ING = {"hamburguesas", "hamburguesa", "pizza", "pasta",
                 "ensalada", "sopa", "postre", "receta",
                 "ingredientes", "preparacion", "preparación"}
CANTIDAD_PALABRA = re.compile(
    r"\b(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|"
    r"diez|once|doce|media|medio|cuarto|chorrito|chorro|pizca|"
    r"punado|puñado|nuez|vaso|taza|cucharada|cucharadita|bloques?|"
    r"pegote|montoncito|poquito|poco|pouco|pouca|pitada|punhado|colher(?:es)?|x[ií]cara|copo|fio|recipiente|cuencos?|platos?|sarten|lonchas?|fetas?|"
    r"taquitos?|dados?|tiras?|rebanadas?|dientes?|filetes?|"
    r"rodajas?|hasta casi cubrir|"
    r"hasta cubrir|en spray|aprox)", re.I)


def log(*a):
    # Nunca tokens, emails ni URLs firmadas en el registro.
    print("[trabajador]", *a, flush=True)


def shortcode(url):
    m = re.search(r"/(?:reel|p|tv)/([A-Za-z0-9_-]+)", url or "")
    return m.group(1) if m else ""


def host_ok(url):
    h = (urlparse(url or "").hostname or "").lower()
    return (url or "").startswith("https://") and h.endswith(HOSTS_OK)


def sin_urls(texto):
    """Motivos sin URLs: las del MP4 van firmadas y no se devuelven."""
    return re.sub(r"https?://\S+", "[url]", str(texto))[:300]


def es_basura(linea):
    """Gancho, precio, genérico suelto o palabra en mayúsculas sin
    cantidad («ORÉGANO», «HAMBURGUESAS»: nunca ingrediente)."""
    t = (linea or "").strip()
    if not t or GANCHO.search(t) or PRECIO.search(t):
        return True
    if normalizar(t) in GENERICOS_ING:
        return True
    palabras = t.split()
    if len(palabras) == 1 and t == t.upper() and len(t) >= 3 \
            and not CANTIDAD.search(t):
        return True
    return False


def normalizar(texto):
    """minúsculas sin acentos, solo letras y espacios (como la app)."""
    t = unicodedata.normalize("NFD", str(texto or "").lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", re.sub(r"[^a-zñ ]", " ", t)).strip()


def es_titulo_generico(titulo):
    """v156: gancho social («IDEA DE CENA RAPIDA Y SALUDABLE EN
    10 MINUTOS», DasE5lYM-2r) no nombra el plato: descripcion,
    hashtags, OCR y audio tampoco lo nombran en ese reel."""
    t = normalizar(titulo)
    if not t:
        return False
    if re.match(r"(idea|receta|plato|cena|comida|desayuno|merienda|almuerzo)\b", t) and not re.search(
            r"\b(de|con) (pollo|queso|jamon|huevo|huevos|patata|patatas|pasta|arroz|atun|salmon|ternera|cerdo|chocolate|limon|manzana|verduras?)\b", t):
        return True
    if re.search(r"\ben \d+ minutos?\b", str(titulo or "").lower()) and re.search(
            r"\b(cena|comida|desayuno|merienda|receta|idea)\b", t):
        return True
    return bool(re.match(
        r"(cena|comida|desayuno|merienda|receta) (rapida|facil|saludable|sana|nutritiva|express|viral)\b", t))


def normalizar_titulo_plato(titulo):
    """v191: «Tostado en Air fryer» -> «Tostada en Airfryer».
    Solo sustantivo inicial; «Pan tostado» intacto."""
    t = str(titulo or "").strip()
    t = re.sub(r"^((?:una?|la|el|las|los)\s+)?tostados\b",
               lambda m: (m.group(1) or "") + "Tostadas", t, flags=re.I)
    t = re.sub(r"^((?:una?|la|el|las|los)\s+)?tostado\b",
               lambda m: (m.group(1) or "") + "Tostada", t, flags=re.I)
    t = re.sub(r"\bair\s+fryer\b", "Airfryer", t, flags=re.I)
    return re.sub(r"\s+", " ", t).strip()


def titulo_descriptivo(ingredientes, pasos):
    """Titulo de lo visto hacer: forma + relleno principal +
    aparato si consta. Describe, no inventa nombre propio.
    Cena DasE5lYM-2r -> «Sándwiches de pan de molde con jamón
    y queso en freidora de aire»."""
    ing = normalizar(" ".join(ingredientes or []))
    todo = normalizar(" ".join(list(ingredientes or []) + list(pasos or [])))
    rellenos = [r for r, clave in (
        ("pulled pork", "pulled pork"), ("carne de cerdo", "carne de cerdo"),
        ("jamón", "jamon"), ("queso", "queso"), ("pollo", "pollo"),
        ("atún", "atun"), ("chorizo", "chorizo"), ("bacon", "bacon"),
        ("espinacas", "espinacas"), ("champiñones", "champinones"),
        ("huevo", "huevo"), ("mozzarella", "mozzarella"))
        if clave in ing]
    if "teque" in todo:
        forma = "Tequeños"
    elif re.search(r"tostad[oa]s?\b", todo) or (re.search(r"rebanada de pan|pan brioche", todo)
            and "huevo" in todo
            and not re.search(r"plieg|dobla|cierra", todo)):
        forma = "Tostada"
    elif "pan de molde" in todo and re.search(r"plieg|dobla|cierra|pan de molde", todo):
        forma = "Sándwiches de pan de molde"
    elif re.search(r"enroll|rollito", todo):
        forma = "Rollitos"
    elif re.search(r"tapas? de empanada|empanadilla", todo):
        forma = "Empanadillas"
    elif "tortilla" in todo:
        forma = "Tortilla"
    elif re.search(r"\bpure\b", todo) and "patata" in todo:
        forma = "Puré de patatas"
    elif "patata" in ing:
        forma = "Patatas"
    elif "pasta" in ing or "macarron" in ing or "espagueti" in ing:
        forma = "Pasta"
    elif "arroz" in ing:
        forma = "Arroz"
    else:
        return ""
    titulo = forma
    if forma != "Tostada":
        rellenos = [r for r in rellenos if r not in ("huevo", "mozzarella")]
    if rellenos:
        titulo += " con " + " y ".join(rellenos[:2])
    if re.search(r"freidora de aire|air ?fryer", todo):
        titulo += " en freidora de aire"
    return titulo


def sanear(lista, maximo=60):
    salida, vistos = [], set()
    for x in (lista or [])[:maximo]:
        t = str(x).strip()[:500]
        if t and not es_basura(t) and t.lower() not in vistos:
            vistos.add(t.lower())
            salida.append(t)
    return salida


def fusionar(destino, nuevos):
    for x in sanear(nuevos):
        if x.lower() not in {d.lower() for d in destino}:
            destino.append(x)


_SIN_NUCLEO = set(
    "de la el los las un una uno dos tres cuatro cinco seis siete "
    "ocho nueve diez once doce media medio cuarto al gusto gramos "
    "gramo kilos kilo litros litro ml gr kg cucharada cucharaditas "
    "cucharadita taza vaso punado pizca chorrito chorro loncha "
    "lonchas feta fetas taquito taquitos dado dados tira tiras "
    "rebanada rebanadas bloque bloques diente dientes "
    "filete filetes rodaja rodajas aprox poco poquito generoso "
    "generosa colmado colmada corto corta sopera sopero visible "
    "racion porcion unidad por con para contado contada pastelito pulguita "
    "tequeno baston".split())
# v116: el mismo ingrediente con otro nombre es el mismo:
# «aove» (descripcion) = «aceite de oliva» / «aceite» (vision).
_SINONIMOS = {"aove": "aceite", "papas": "patatas",
              "mozarella": "mozzarella"}
# Modificadores que chocan: no fusionar formas distintas.
_CONFLICTOS = [({"rallado", "rallada"}, {"lonchas", "feta", "fetas",
                                        "rebanada", "rebanadas"}),
               ({"cocido", "cocida"}, {"serrano", "iberico"}),
               ({"crema"}, {"rallado", "rallada", "lonchas"})]
_local_fusion = threading.local()
class _Decisiones:
    @property
    def _l(self):
        if not hasattr(_local_fusion,"l"): _local_fusion.l=[]
        return _local_fusion.l
    def append(self,x): self._l.append(x)
    def clear(self): self._l.clear()
    def __bool__(self): return bool(self._l)
    def __iter__(self): return iter(list(self._l))
DECISIONES_FUSION = _Decisiones()  # v155 hilo-local (paralelo)


def nucleo(ingrediente):
    """Palabras del nombre sin cantidades ni artículos, canonicas:
    «200 g de queso rallado» -> {queso, rallado}; «aove» -> {aceite};
    «aceite de» -> {aceite}; «queso rallado al gusto» -> idem."""
    crudo = ingrediente.lower()
    # v184: el parentesis es coletilla, no nombre («Caldo de
    # pollo (hasta tener la textura del video)» = caldo de
    # pollo; la cantidad contada se le pega al fusionar).
    palabras = normalizar(
        re.sub(r"\([^)]*\)", " ", ingrediente)).split()
    # v127 evidencia DfPsxayR0GX: descripcion "1 paquete de
    # 4quesos" y vision "queso rallado" son el mismo ingrediente;
    # sin esto la puerta pide cantidad de un duplicado nuestro.
    if "4quesos" in crudo or "4 quesos" in crudo or \
            "cuatro quesos" in crudo:
        return {"queso", "rallado"}
    return {_SINONIMOS.get(p, p) for p in palabras
            if p not in _SIN_NUCLEO and len(p) > 2}


def _mismo_ingrediente(na, nb, linea_a="", linea_b=""):
    if not na or not nb or not (na <= nb or nb <= na):
        return False
    ta = set(normalizar(linea_a).split())
    tb = set(normalizar(linea_b).split())
    for x, y in _CONFLICTOS:
        if (ta & x and tb & y) or (ta & y and tb & x):
            return False
    return True


def fusionar_ingredientes(destino, nuevos):
    """Sin duplicar el mismo ingrediente con nombre variante
    (v116: «aove»=«aceite», «Queso rallado»=«queso rallado al
    gusto», «aceite de»=«aceite»). La cantidad contada de vision
    se pega al ingrediente de la descripcion; si ninguno trae
    cantidad queda uno solo (nunca el duplicado que luego la
    puerta rechazaba). Cada decision se registra."""
    for x in sanear(nuevos):
        if not ingrediente_sustancioso(x):
            continue
        nx, hecho = nucleo(x), False
        for i, d in enumerate(destino):
            if not _mismo_ingrediente(nx, nucleo(d), x, d):
                continue
            if tiene_cantidad(x) and not tiene_cantidad(d):
                DECISIONES_FUSION.append(
                    f"cantidad de «{x}» pegada a «{d}»")
                destino[i] = x
            elif tiene_cantidad(d) and not tiene_cantidad(x):
                DECISIONES_FUSION.append(
                    f"«{x}» ya consta con cantidad en «{d}»")
            elif "al gusto" in x.lower() and \
                    "al gusto" not in d.lower():
                DECISIONES_FUSION.append(
                    f"«{x}» es el mismo que «{d}», sin duplicar")
            elif "al gusto" in d.lower() and \
                    "al gusto" not in x.lower() and \
                    not tiene_cantidad(d):
                DECISIONES_FUSION.append(
                    f"«{d}» sustituido por «{x}», sin duplicar")
                destino[i] = x
            else:
                DECISIONES_FUSION.append(
                    f"«{x}» duplicado de «{d}», sin duplicar")
            hecho = True
            break
        if not hecho and x.lower() not in {d.lower()
                                           for d in destino}:
            destino.append(x)


def deduplicar_ingredientes(lista):
    """Pase final antes de la puerta: la lista que ya traia
    duplicados de descripcion/OCR/audio/vision queda en uno por
    ingrediente, prefiriendo el que trae cantidad."""
    salida = []
    for x in lista:
        if ingrediente_sustancioso(x):
            fusionar_ingredientes(salida, [x])
    return salida


# ---------------------------------------------------------------- HTTP saliente
def peticion(url, metodo="GET", cabeceras=None, cuerpo=None, timeout=60):
    """(estado, bytes). Los errores HTTP no lanzan: se leen."""
    req = urllib.request.Request(url, method=metodo, data=cuerpo)
    for k, v in (cabeceras or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:
        return 0, str(e).encode()


def ultimo_json_ndjson(datos):
    """Las Edge Functions responden NDJSON con pings; vale la última
    línea JSON que no sea ping."""
    ultimo = None
    for linea in datos.decode("utf-8", "ignore").splitlines():
        linea = linea.strip()
        if not linea:
            continue
        try:
            obj = json.loads(linea)
        except ValueError:
            continue
        if isinstance(obj, dict) and not obj.get("ping"):
            ultimo = obj
    return ultimo


# ---------------------------------------------------------------- autenticación
def huella_interno():
    return hashlib.sha256(
        ("interno\0" + SECRETO).encode()).hexdigest() if SECRETO else ""


def autenticar(cabeceras, modo):
    """Solo para POST /trabajos. Devuelve (cuenta, error).

    cuenta: {email, es_admin, es_premium, token, apikey, interno,
    huella}. La huella (sha256 del JWT) se guarda con el trabajo
    para que el sondeo GET compare en memoria sin llamar a
    Supabase; el token en sí solo vive hasta terminar el trabajo.
    """
    secreto = cabeceras.get("x-trabajador-secreto", "")
    auth = cabeceras.get("authorization", "")
    token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
    if not token and SECRETO and secreto \
            and hmac.compare_digest(secreto, SECRETO):
        return {"email": "__interno__", "es_admin": True,
                "es_premium": True, "token": "", "apikey": "",
                "interno": True, "huella": huella_interno()}, None
    apikey = cabeceras.get("apikey", "") \
        or os.environ.get("SUPABASE_ANON_KEY", "")
    if not token or token == apikey \
            or token == os.environ.get("SUPABASE_ANON_KEY", "\0"):
        return None, (401, "sin-sesion",
                      "Para importar necesitas tu cuenta ÑamÑam.")
    if not apikey:
        return None, (401, "sin-sesion",
                      "Falta la clave publicable para comprobar tu sesión.")
    huella = hashlib.sha256(token.encode()).hexdigest()
    estado, datos = peticion(
        SUPABASE + "/auth/v1/user",
        cabeceras={"apikey": apikey,
                   "Authorization": "Bearer " + token}, timeout=20)
    email = ""
    if estado == 200:
        try:
            email = str(json.loads(datos).get("email") or "").lower()
        except ValueError:
            email = ""
    if not email:
        return None, (401, "sesion-no-valida",
                      "Tu sesión no se ha podido comprobar. Entra "
                      "otra vez en tu cuenta ÑamÑam.")
    es_admin = email == ADMIN_EMAIL
    es_premium = es_admin
    if not es_admin:
        # Plan con el token del propio usuario (RLS propio/admin):
        # nadie puede leer ni fingir el plan de otra cuenta.
        estado, datos = peticion(
            SUPABASE + "/rest/v1/perfiles?email=eq." + quote(email)
            + "&select=plan,es_admin,es_premium",
            cabeceras={"apikey": apikey,
                       "Authorization": "Bearer " + token}, timeout=20)
        fila = None
        if estado == 200:
            try:
                filas = json.loads(datos)
                fila = filas[0] if isinstance(filas, list) and filas else None
            except ValueError:
                fila = None
        if fila:
            es_admin = bool(fila.get("es_admin"))
            es_premium = es_admin or bool(fila.get("es_premium")) \
                or fila.get("plan") == "Premium"
    if modo in ("masiva", "coleccion") and not es_premium:
        return None, (403, "premium-masiva",
                      "Esto es Premium 👑 La importación masiva y de "
                      "colecciones es para cuentas Premium. Con tu "
                      "cuenta puedes importar de una en una, dentro "
                      "de tus 5 ÑAMs.")
    return {"email": email, "es_admin": es_admin,
            "es_premium": es_premium, "token": token,
            "apikey": apikey, "interno": False, "huella": huella}, None


# ---------------------------------------------------------------- vídeo / OCR
def descargar(url, destino, intentos=3):
    if not host_ok(url):
        raise ValueError("host del vídeo no permitido")
    ultimo = None
    for i in range(intentos):
        try:
            hecho = destino.stat().st_size if destino.exists() else 0
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            if hecho:
                req.add_header("Range", f"bytes={hecho}-")
            with urllib.request.urlopen(req, timeout=60) as r:
                if not host_ok(r.geturl()):
                    raise ValueError("redirección fuera de lista blanca")
                modo = "ab" if hecho and r.status == 206 else "wb"
                total = hecho if modo == "ab" else 0
                with open(destino, modo) as f:
                    while True:
                        trozo = r.read(1 << 18)
                        if not trozo:
                            break
                        total += len(trozo)
                        if total > MAX_BYTES:
                            raise ValueError("vídeo demasiado grande")
                        f.write(trozo)
            return destino.stat().st_size
        except Exception as e:
            ultimo = e
            time.sleep(2 ** i)
    raise RuntimeError(f"descarga falló tras {intentos} intentos: "
                       f"{sin_urls(ultimo)}")


def resolver_mp4(url, codigo):
    """Fixture local > embed público de Instagram. saveapi queda en
    importar-receta: si la app ya resolvió el MP4 lo pasa en mp4_url.
    v137: devuelve tambien la portada original del reel (og:image /
    display_url del embed, host CDN verificado): es el plato final,
    no un fotograma de mitad del proceso."""
    if FIXTURES and codigo:
        local = Path(FIXTURES) / f"{codigo}.mp4"
        if local.exists():
            return ("fixture-local", str(local), "")
    if not codigo:
        return (None, None, "")
    embed = f"https://www.instagram.com/reel/{codigo}/embed/captioned/"
    req = urllib.request.Request(embed, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        html = r.read(2_000_000).decode("utf-8", "ignore")
    portada = ""
    for patron in (r'property="og:image" content="([^"]+)"',
                   r'"display_url":"(https:[^"]+)"',
                   r'"thumbnail_url":"(https:[^"]+)"'):
        m = re.search(patron, html)
        if m:
            cand = m.group(1).replace("\\/", "/").replace("&amp;", "&")
            if host_ok(cand) and len(cand) <= 500:
                portada = cand
                break
    for patron in (r'"video_url":"(https:[^"]+)"',
                   r'property="og:video" content="([^"]+)"'):
        m = re.search(patron, html)
        if m:
            mp4 = m.group(1).replace("\\/", "/").replace("&amp;", "&")
            if host_ok(mp4):
                return ("embed-instagram", mp4, portada)
    return (None, None, portada)


def ffmpeg(*args, timeout=180):
    # 1 hilo: en 1 vCPU, más hilos solo se pelean con el sondeo.
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-threads", "1",
                    *args], check=True, timeout=timeout)


def duracion(mp4):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "csv=p=0", str(mp4)], capture_output=True, text=True)
    try:
        return float(out.stdout.strip())
    except ValueError:
        return 0.0


def fotogramas(mp4, carpeta, dur, maximo=10, desplazamiento=0.0,
               prefijo="f"):
    """v114: fotogramas 640px (384 era demasiado pequeño para contar
    lonchas/piezas: visión devolvía 0/0 en 2,3,4 el 2026-12-26).
    Pasada 1: cambios de escena (momentos de añadir/montar) +
    relleno uniforme hasta maximo. Pasada 2: puntos medios.
    Devuelve [(ruta, segundo_aprox)]."""
    paso = max(1.0, dur / maximo) if dur else 2.0
    if not desplazamiento:
        for sync in (["-fps_mode", "vfr"], ["-vsync", "vfr"]):
            try:
                ffmpeg("-i", str(mp4), "-vf",
                       "select='gt(scene,0.28)',scale=640:-2",
                       *sync, "-frames:v", str(maximo),
                       "-q:v", "3", str(carpeta / f"{prefijo}s%03d.jpg"))
                break
            except Exception:
                for r in carpeta.glob(f"{prefijo}s*.jpg"):
                    r.unlink(missing_ok=True)
        escena = sorted(carpeta.glob(f"{prefijo}s*.jpg"))
        if len(escena) >= 4:
            # segundos aproximados repartidos (orden real conservado)
            return [(r, round((i + 0.5) * dur / len(escena)) if dur else i)
                    for i, r in enumerate(escena[:maximo])]
        for r in escena:
            r.unlink(missing_ok=True)
    args = []
    if desplazamiento:
        args += ["-ss", f"{paso * desplazamiento:.2f}"]
    args += ["-i", str(mp4), "-vf", f"fps=1/{paso:.2f},scale=640:-2",
             "-frames:v", str(maximo), "-q:v", "3",
             str(carpeta / f"{prefijo}%03d.jpg")]
    ffmpeg(*args)
    rutas = sorted(carpeta.glob(f"{prefijo}*.jpg"))[:maximo]
    base = paso * desplazamiento
    return [(r, round(base + i * paso)) for i, r in enumerate(rutas)]


RE_PORTADA_MALA = re.compile(
    r"(\d+[.,]?\d*\s*€|€\s*\d+|precio|oferta|supermercado|"
    r"mercadona|lidl|aldi|carrefour|dia\b)", re.I)


def caja_plato(mp4, carpeta, frac, dur):
    """v144: caja 16:9 cerrada sobre el plato en el fotograma final.

    Yani 23:18: girar el fotograma entero dejaba mesa, mano y
    decoracion alrededor. Saliencia simple (saturacion + borde +
    tono calido) sobre una copia 180px en PPM, sin dependencias:
    la ventana 16:9 que mas comida concentra, algo mas cerrada en
    vertical (76-92% del ancho) que en horizontal (88-100%).
    Devuelve filtro crop+scale 480x270 o None si algo falla.
    """
    ruta = carpeta / f"analisis{int(frac * 100)}.ppm"
    try:
        ffmpeg("-ss", f"{max(0.0, dur * frac):.2f}", "-i", str(mp4),
               "-frames:v", "1", "-vf", "scale=180:-2", str(ruta))
        datos = ruta.read_bytes()
    except Exception:
        return None
    # Cabecera P6: magic, ancho, alto, maxval (comentarios con #).
    partes, i = [], 0
    while len(partes) < 4:
        while i < len(datos) and datos[i:i+1].isspace():
            i += 1
        if datos[i:i+1] == b"#":
            while i < len(datos) and datos[i:i+1] != b"\n":
                i += 1
            continue
        j = i
        while j < len(datos) and not datos[j:j+1].isspace():
            j += 1
        partes.append(datos[i:j]); i = j
    i += 1
    if partes[0] != b"P6":
        return None
    W, H = int(partes[1]), int(partes[2])
    pix = datos[i:i + W * H * 3]
    if W < 16 or H < 16 or len(pix) < W * H * 3:
        return None
    gris = [0.0] * (W * H)
    score = [0.0] * (W * H)
    for k in range(W * H):
        r, g, b = pix[k*3]/255, pix[k*3+1]/255, pix[k*3+2]/255
        mx, mn = max(r, g, b), min(r, g, b)
        sat = (mx - mn) / mx if mx > 0 else 0.0
        gris[k] = (r + g + b) / 3
        score[k] = sat * 1.2 + max(0.0, r - b) * 0.7
    for y in range(H):
        for x in range(W):
            k = y * W + x
            gx = abs(gris[k] - gris[k-1]) if x else 0.0
            gy = abs(gris[k] - gris[k-W]) if y else 0.0
            score[k] += min(1.0, (gx + gy) * 4) * 0.8
    integral = [[0.0] * (W + 1) for _ in range(H + 1)]
    for y in range(H):
        fila = 0.0
        for x in range(W):
            fila += score[y * W + x]
            integral[y+1][x+1] = integral[y][x+1] + fila
    mejor = None
    for wf in (1.0,):  # v146 sin zoom: plato entero reconocible
        cw, ch = int(W * wf), int(W * wf * 3 / 4)
        if ch > H or cw < 16 or ch < 9:
            continue
        for y in range(0, H - ch + 1, 2):
            for x in range(0, W - cw + 1, 2):
                total = (integral[y+ch][x+cw] - integral[y][x+cw]
                         - integral[y+ch][x] + integral[y][x])
                val = (total / (cw * ch)
                       - abs((y + ch/2) / H - .55) * .03)
                if mejor is None or val > mejor[0]:
                    mejor = (val, x/W, y/H, cw/W, ch/H)
    if not mejor:
        return None
    _, x, y, cw, ch = mejor
    return (f"crop=iw*{cw:.4f}:ih*{ch:.4f}:iw*{x:.4f}:ih*{y:.4f},"
            "scale=360:270,pad=480:270:60:0:color=0xFFF8F0,scale=480:270")


def filtro_caja_vision(caja, aspecto=16/9):
    """v149: ventana 16:9 inscrita en la caja del plato (0-1000)
    con margen 6%: la comida llena la tarjeta, sin entorno ni
    estirar. Devuelve filtro crop+scale o None si caja invalida.
    Necesita el aspecto del fotograma: se pasa como fracciones
    sobre iw/ih usando el aspecto real via variables de ffmpeg
    no es posible; el trabajador calcula con W/H del analisis."""
    try:
        x0,y0,x1,y1 = (float(caja["x_min"])/1000, float(caja["y_min"])/1000,
                       float(caja["x_max"])/1000, float(caja["y_max"])/1000)
    except Exception:
        return None
    if not (0 <= x0 < x1 <= 1 and 0 <= y0 < y1 <= 1):
        return None
    if x1-x0 < .12 or y1-y0 < .12:
        return None
    return (x0,y0,x1,y1)


def caja_vision_portada(mp4, carpeta, dur, token, apikey, modo="una", fracs=None, codigo=""):
    """v149: pide a ver-pasos (tarea portada) la caja del plato
    terminado en los fotogramas 97/92/85%. Devuelve (frac, filtro)
    o None: sin sesion, error, 429 o caja invalida -> el llamador
    cae a saliencia (caja_plato). Una sola llamada de vision."""
    # v170: el cortocircuito de cuota (Cloudflare 4006, v167/v168)
    # NO bloquea la portada: la cadena Gemini/OpenRouter de
    # ver-pasos ya maneja la cuota por proveedor. Bloquearla 30 min
    # dejo tortilla/pollo sin foto con la receta lista (03:14).
    if not token or not dur:
        return None
    fracs=fracs or (0.02,0.06,0.82,0.88,0.94,0.98)  # v167: 6 fotogramas, cuota IA
    fotogramas=[]
    for i,frac in enumerate(fracs):
        ruta=carpeta/f"portada-vision{i}.jpg"
        try:
            ffmpeg("-ss",f"{max(0.0,dur*frac):.2f}","-i",str(mp4),
                   "-frames:v","1","-vf","scale=640:-2","-q:v","3",str(ruta))
            fotogramas.append({"imagen":base64.b64encode(
                ruta.read_bytes()).decode(),
                "segundo":round(dur*frac)})
        except Exception:
            return None
    cuerpo=json.dumps({"shortcode":codigo or "","modo":modo,
        "fotogramas":fotogramas,
        "contexto":{"tarea":"portada"}}).encode()
    estado,datos=peticion(VER_PASOS_URL,metodo="POST",
        cabeceras={"Authorization":"Bearer "+token,"apikey":apikey or "",
                   "x-namnam-modo":modo,
                   "Content-Type":"application/json"},
        cuerpo=cuerpo,timeout=90)
    resp=ultimo_json_ndjson(datos) or {}
    if estado!=200 or not resp.get("ok"):
        # v174: motivo exacto en log, nunca sin-fotograma a secas.
        log("portada-vision", codigo or "?", "estado", estado,
            "error", str(resp.get("error") or "")[:80],
            "codigo", str(resp.get("codigo") or "")[:160])
        return None
    _diag = resp.get("diagnostico") or {}
    log("portada-vision", codigo or "?", "ok",
        "modelo", str(_diag.get("modelo") or "")[:80],
        "caja", bool(resp.get("caja")),
        "candidatos", _diag.get("portada_candidatos"),
        "motivo", str(_diag.get("portada_motivo") or "")[:80],
        "cadena", str(_diag.get("cadena_fallos") or "")[:700],
        "detalle", str(_diag.get("portada_detalle") or "")[:500])
    caja=filtro_caja_vision(resp.get("caja") or {})
    if not caja:
        return None
    indice=resp.get("fotograma")
    indice=indice if isinstance(indice,int) and 0<=indice<len(fracs) else 0
    # Aspecto real del fotograma elegido (PPM 180px de caja_plato
    # no sirve aqui: se lee el JPEG con ffmpeg probe simple).
    ruta=carpeta/f"portada-vision{indice}.jpg"
    datos_jpg=ruta.read_bytes()
    W=H=None
    i=2
    while i+9<len(datos_jpg):
        if datos_jpg[i]!=0xFF:
            break
        marca=datos_jpg[i+1]
        largo=int.from_bytes(datos_jpg[i+2:i+4],"big")
        if marca in (0xC0,0xC1,0xC2):
            H=int.from_bytes(datos_jpg[i+5:i+7],"big")
            W=int.from_bytes(datos_jpg[i+7:i+9],"big")
            break
        i+=2+largo
    if not W or not H:
        return None
    x0,y0,x1,y1=caja
    # v150 (Yani 23:41): la banda horizontal D solo si el plato
    # cabe en ella. Si el plato completo es alto/vertical y la
    # banda lo cortaria (huevos rotos: bandeja vertical), NO se
    # fuerza landscape: portada vertical con el plato entero,
    # recortada a su caja con margen; la tarjeta (mismo tamano)
    # la pinta con contain, sin recortar nada.
    caja_w,caja_h=(x1-x0)*W,(y1-y0)*H
    banda_h=W*9/16
    # v162 (Yani 01:22: «no se puede ver el plato completo»):
    # tequenos/cena son bandeja/tabla casi cuadrada; exigir
    # caja_h>caja_w*1.08 las mandaba a banda 16:9 y cortaba
    # piezas por arriba/abajo. Plato completo manda sobre
    # landscape: si la banda cortaria >5% de la caja, vertical
    # entero con contain en tarjeta, sea cual sea su aspecto.
    vertical=caja_h>banda_h*1.05 or \
        ((resp.get("caja") or {}).get("vertical") is True
         and caja_h>caja_w*0.9)
    if vertical:
        mx,my=(x1-x0)*.06,(y1-y0)*.06  # v162 margen: borde bandeja/plato entero
        vx0,vy0=max(0,x0-mx),max(0,y0-my)
        vx1,vy1=min(1,x1+mx),min(1,y1+my)
        aspecto=((vx1-vx0)*W)/max(1.0,(vy1-vy0)*H)
        # v161 calidad: hasta 960 de alto, nunca por encima del
        # recorte de origen (W<960: fotograma vision = origen).
        salida_h=min(960,int(caja_h)) if W<960 else 960
        salida_h=max(240,salida_h//2*2)
        salida_w=max(120,min(720,int(round(salida_h*aspecto/2)*2)))
        filtro=(f"crop=iw*{vx1-vx0:.4f}:ih*{vy1-vy0:.4f}:"
                f"iw*{vx0:.4f}:ih*{vy0:.4f},"
                f"scale={salida_w}:{salida_h}")
        return fracs[indice],filtro,(salida_w,salida_h)
    # Regla D: banda 16:9 a TODO el ancho, sin zoom de caja; la
    # vision solo elige foco_y (componentes principales).
    cw=W; ch=cw*9/16
    if ch>H:
        ch=H; cw=ch*16/9
    foco=float((resp.get("caja") or {}).get("foco_y") or
               (y0+y1)*500)/1000
    cx,cy=W/2,foco*H
    x=min(max(0,cx-cw/2),W-cw)/W; y=min(max(0,cy-ch/2),H-ch)/H
    # v161 calidad: banda hasta 960x540 (antes 480x270 q8 con
    # tope 34 KB: Yani no la veia bien), sin ampliar origen:
    # W es el ancho vision (960 o el del video si es menor).
    salida_w=min(960,W)//2*2
    salida_h=salida_w*9//16//2*2
    filtro=(f"crop=iw*{cw/W:.4f}:ih*{ch/H:.4f}:iw*{x:.4f}:ih*{y:.4f},"
            f"scale={salida_w}:{salida_h}:flags=lanczos")
    return fracs[indice],filtro,(salida_w,salida_h)


# ---------------------------------------------------------------- portada sin IA
# v186 (Yani 2026-12-27: «¿no hay otra manera que no sea una IA?»):
# juez matematico local en el trabajador, sin claves, sin cuota y sin
# dependencias nuevas (ffmpeg + PPM + tesseract, ya en la imagen).
# No sustituye a la IA: una candidata excepcional (>=78) puede salir
# sin gastar cadena; el resto va a IA primero y solo si toda la cadena
# falla se acepta una heuristica >=60. Puertas duras siempre: apertura
# o tramo final, mancha central grande tipo plato, nitidez, exposicion,
# poca piel suave (cara/mano), poco texto por OCR y estabilidad entre
# fotogramas vecinos. Si ninguna pasa, vacia honesta: nunca reserva
# ciega ni og:image. No entiende semantica como una IA; por eso el
# umbral es estricto y el origen queda registrado como heuristico.

def _leer_ppm(ruta):
    try:
        datos = ruta.read_bytes()
    except Exception:
        return None
    partes, i = [], 0
    while len(partes) < 4:
        while i < len(datos) and datos[i:i+1].isspace():
            i += 1
        if i < len(datos) and datos[i:i+1] == b"#":
            while i < len(datos) and datos[i:i+1] != b"\n":
                i += 1
            continue
        j = i
        while j < len(datos) and not datos[j:j+1].isspace():
            j += 1
        if j == i:
            return None
        partes.append(datos[i:j]); i = j
    i += 1
    try:
        if partes[0] != b"P6":
            return None
        ancho, alto, maximo = int(partes[1]), int(partes[2]), int(partes[3])
    except Exception:
        return None
    pix = datos[i:i + ancho * alto * 3]
    if ancho < 32 or alto < 32 or maximo != 255 or len(pix) < ancho * alto * 3:
        return None
    return ancho, alto, pix


def _piel_probable(r, g, b):
    """Tono piel clasico RGB + Cb/Cr. Solo se usa junto a suavidad
    local: pan/pollo tienen textura y no deben contar como cara."""
    if not (r > 90 and g > 35 and b > 15 and r > g > b):
        return False
    if max(r, g, b) - min(r, g, b) < 18 or abs(r - g) < 14:
        return False
    cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b
    return 77 <= cb <= 132 and 132 <= cr <= 178


def _clamp01(valor):
    return max(0.0, min(1.0, valor))


def _metricas_desde_ppm(ruta, frac):
    leido = _leer_ppm(ruta)
    if not leido:
        return None
    ancho, alto, pix = leido
    total = ancho * alto
    luma = [0.0] * total
    saliencia = [0.0] * total
    piel = [False] * total
    calido_fuerte = [False] * total
    suma_luma = suma_sat = suma_color = 0.0
    negros = blancos = calidos = 0
    for k in range(total):
        r, g, b = pix[k*3], pix[k*3+1], pix[k*3+2]
        rf, gf, bf = r / 255, g / 255, b / 255
        mx, mn = max(rf, gf, bf), min(rf, gf, bf)
        sat = (mx - mn) / mx if mx > 0 else 0.0
        y = 0.2126 * rf + 0.7152 * gf + 0.0722 * bf
        luma[k] = y
        suma_luma += y; suma_sat += sat
        # Colorfulness tipo Hasler-Susstrunk, simplificado.
        suma_color += math.hypot(rf - gf, 0.5 * (rf + gf) - bf)
        negros += y < 0.06
        blancos += y > 0.94
        calido = rf > gf > bf and sat > 0.16 and 0.12 < y < 0.88
        verde_comida = gf >= rf and gf > bf and sat > 0.18
        calidos += bool(calido or verde_comida)
        # v188: superficie calida saturada (salsa/liquido) para
        # distinguir plato con piezas de proceso en batidora/olla.
        calido_fuerte[k] = bool(rf > gf > bf and sat > 0.25
                                and 0.15 < y < 0.90)
        piel[k] = _piel_probable(r, g, b)
        saliencia[k] = sat * 0.62 + (0.34 if calido else 0.0) \
            + (0.22 if verde_comida else 0.0)
    gradiente = [0.0] * total
    suma_grad = suma_lap2 = 0.0
    cuenta_lap = 0
    for yy in range(alto):
        base = yy * ancho
        for xx in range(ancho):
            k = base + xx
            gx = abs(luma[k] - luma[k-1]) if xx else 0.0
            gy = abs(luma[k] - luma[k-ancho]) if yy else 0.0
            gradiente[k] = gx + gy
            suma_grad += gradiente[k]
            saliencia[k] += min(0.55, gradiente[k] * 2.4)
            if 0 < xx < ancho - 1 and 0 < yy < alto - 1:
                lap = (4 * luma[k] - luma[k-1] - luma[k+1]
                       - luma[k-ancho] - luma[k+ancho])
                suma_lap2 += lap * lap; cuenta_lap += 1
    calido_suave = calido_total = 0
    suma_grad_calido = 0.0
    for k in range(total):
        if calido_fuerte[k]:
            calido_total += 1
            suma_grad_calido += gradiente[k]
            calido_suave += gradiente[k] < 0.03
    piel_suave = piel_centro = centro_total = 0
    piel_suave_set = set()
    masa_centro = masa_total = 0.0
    x0c, x1c = int(ancho * 0.15), int(ancho * 0.85)
    y0c, y1c = int(alto * 0.12), int(alto * 0.88)
    for yy in range(alto):
        for xx in range(ancho):
            k = yy * ancho + xx
            suave = piel[k] and gradiente[k] < 0.055
            piel_suave += bool(suave)
            if suave:
                piel_suave_set.add(k)
            masa_total += saliencia[k]
            if x0c <= xx < x1c and y0c <= yy < y1c:
                centro_total += 1
                piel_centro += bool(suave)
                masa_centro += saliencia[k]
    # Mancha principal: rejilla 18 columnas; componente conexa mayor
    # de celdas salientes. Aproxima plato/bandeja sin reconocerlo.
    cols = 18
    filas = max(12, int(round(cols * alto / ancho)))
    celdas = [0.0] * (cols * filas)
    cuentas = [0] * (cols * filas)
    for yy in range(alto):
        fy = min(filas - 1, yy * filas // alto)
        for xx in range(ancho):
            fx = min(cols - 1, xx * cols // ancho)
            c = fy * cols + fx
            celdas[c] += saliencia[yy * ancho + xx]
            cuentas[c] += 1
    medias = [celdas[i] / max(1, cuentas[i]) for i in range(len(celdas))]
    ordenadas = sorted(medias)
    umbral = max(0.20, ordenadas[int(len(ordenadas) * 0.62)])
    activas = {i for i, v in enumerate(medias) if v >= umbral}
    mejor_componente = []
    while activas:
        semilla = activas.pop(); pila = [semilla]; comp = []
        while pila:
            c = pila.pop(); comp.append(c)
            cx, cy = c % cols, c // cols
            for vecino in (c-1 if cx else -1, c+1 if cx < cols-1 else -1,
                           c-cols if cy else -1,
                           c+cols if cy < filas-1 else -1):
                if vecino in activas:
                    activas.remove(vecino); pila.append(vecino)
        if len(comp) > len(mejor_componente):
            mejor_componente = comp
    if mejor_componente:
        xs = [c % cols for c in mejor_componente]
        ys = [c // cols for c in mejor_componente]
        caja = (min(xs) / cols, min(ys) / filas,
                (max(xs) + 1) / cols, (max(ys) + 1) / filas)
        area = len(mejor_componente) / (cols * filas)
        centroide = ((min(xs) + max(xs) + 1) / (2 * cols),
                     (min(ys) + max(ys) + 1) / (2 * filas))
        bordes = ((caja[0] <= 0.01) + (caja[1] <= 0.01)
                  + (caja[2] >= 0.99) + (caja[3] >= 0.99))
    else:
        caja, area, centroide, bordes = (0, 0, 0, 0), 0.0, (0.5, 0.5), 4
    # Riesgo cara/mano: componente de piel suave compacto y central.
    # La piel total confunde masa, madera y pollo con piel humana
    # (tortilla aprobada 0.426); una cara/mano es una mancha compacta
    # de tamano medio, no todo el plato ni las esquinas de la mesa.
    riesgo_piel = 0.0
    while piel_suave_set:
        semilla = piel_suave_set.pop(); pila = [semilla]; comp = []
        while pila:
            k = pila.pop(); comp.append(k)
            cx, cy = k % ancho, k // ancho
            for vecino in (k-1 if cx else -1,
                           k+1 if cx < ancho-1 else -1,
                           k-ancho if cy else -1,
                           k+ancho if cy < alto-1 else -1):
                if vecino in piel_suave_set:
                    piel_suave_set.remove(vecino); pila.append(vecino)
        area_comp = len(comp) / total
        if not (0.008 <= area_comp <= 0.40):
            continue
        xs = [k % ancho for k in comp]; ys = [k // ancho for k in comp]
        bw = (max(xs) - min(xs) + 1) / ancho
        bh = (max(ys) - min(ys) + 1) / alto
        relleno = len(comp) / ((max(xs)-min(xs)+1) * (max(ys)-min(ys)+1))
        centro_x = sum(xs) / len(xs) / ancho
        centro_y = sum(ys) / len(ys) / alto
        aspecto = (bw * ancho) / max(1.0, bh * alto)
        # v196: una cara grande en primer plano (DTOLawIFLxQ, foto
        # guardada solo cara con 54,8) escapaba por los topes
        # area<=0,14 y bw/bh<=0,45 pensados para cara/mano media.
        cara_grande = (centro_y <= 0.50 and relleno >= 0.45
                       and area_comp >= 0.03)
        if not ((0.07 <= bw <= 0.45 and 0.07 <= bh <= 0.45)
                or cara_grande):
            continue
        if not (0.35 <= aspecto <= 2.8
                and 0.18 <= centro_x <= 0.82
                and 0.08 <= centro_y <= 0.92):
            continue
        cara = centro_y <= 0.48 and relleno >= 0.52
        mano = centro_y >= 0.52 and relleno >= 0.50
        if cara_grande and area_comp > 0.14:
            cara = True
        if cara or mano:
            riesgo_piel = max(riesgo_piel, area_comp)
    # Proxy de texto: filas con muchisimas transiciones fuertes.
    filas_texto = 0
    for yy in range(alto):
        transiciones = 0; base = yy * ancho
        for xx in range(1, ancho):
            if abs(luma[base+xx] - luma[base+xx-1]) > 0.34:
                transiciones += 1
        filas_texto += transiciones >= 20
    firma = [luma[k] for k in range(0, total, 4)]
    return {
        "frac": frac, "ancho_ppm": ancho, "alto_ppm": alto,
        "exposicion": suma_luma / total,
        "negros": negros / total, "blancos": blancos / total,
        "saturacion": suma_sat / total,
        "color": suma_color / total, "calidos": calidos / total,
        "gradiente": suma_grad / total,
        "lap_var": suma_lap2 / max(1, cuenta_lap),
        "piel_suave": piel_suave / total, "riesgo_piel": riesgo_piel,
        "piel_centro": piel_centro / max(1, centro_total),
        "masa_centro": masa_centro / max(0.0001, masa_total),
        "calido_suave": calido_suave / total,
        "gradiente_calido": (suma_grad_calido / calido_total
                              if calido_total else 0.0),
        "area": area, "caja": caja, "centroide": centroide,
        "bordes": bordes, "texto_proxy": filas_texto / alto,
        "firma": firma,
    }


def _metricas_portada_heuristica(mp4, carpeta, frac, dur):
    ruta = carpeta / f"portada-heur-{int(round(frac * 1000)):04d}.ppm"
    try:
        ffmpeg("-ss", f"{max(0.0, min(dur - 0.05, dur * frac)):.2f}",
               "-i", str(mp4), "-frames:v", "1",
               "-vf", "scale=128:-2", str(ruta), timeout=30)
    except Exception:
        return None
    return _metricas_desde_ppm(ruta, frac)


def _puntuar_portada_heuristica(m):
    area = m["area"]
    puntos_area = 18 * (1 - min(1.0, abs(area - 0.45) / 0.34))
    puntos = puntos_area
    puntos += 14 * _clamp01((m["masa_centro"] - 0.34) / 0.42)
    puntos += 16 * _clamp01((math.log(max(0.004, m["gradiente"]))
                             - math.log(0.014)) /
                            (math.log(0.075) - math.log(0.014)))
    puntos += 8 * _clamp01((m["saturacion"] - 0.08) / 0.24)
    puntos += 6 * _clamp01((m["calidos"] - 0.08) / 0.34)
    puntos += 8 * (1 - min(1.0, abs(m["exposicion"] - 0.48) / 0.34))
    cx, cy = m["centroide"]
    puntos += 8 * max(0.0, 1 - (abs(cx - 0.5) + abs(cy - 0.52)) / 0.42)
    frac = m["frac"]
    puntos += 7 if frac <= 0.10 else 9 if frac >= 0.88 else \
        5 if frac >= 0.80 else 1
    puntos -= min(30.0, m.get("riesgo_piel", 0.0) * 900)
    puntos -= min(6.0, max(0.0, m["piel_suave"] - 0.25) * 24)
    puntos -= min(18.0, max(0.0, m["texto_proxy"] - 0.05) * 130)
    puntos -= max(0, m["bordes"] - 2) * 5
    # v188: liquido uniforme (brava v187: calido_suave 0,598 y
    # gradiente_calido 0,028; aprobadas <=0,272 y >=0,064).
    if m.get("calido_suave", 0) > 0.38:
        puntos -= min(35.0, (m["calido_suave"] - 0.38) * 120)
    return round(max(0.0, min(100.0, puntos)), 1)


def _motivos_puertas_heuristica(m):
    # v187: motivos por fotograma para el log (diagnostico sin
    # suposiciones: brava v186 solo dejo 2 candidatas y no se
    # sabia por que cayeron los otros 8 fotogramas).
    x0, y0, x1, y1 = m["caja"]
    motivos = []
    if not 0.14 <= m["exposicion"] <= 0.86: motivos.append("exposicion")
    if m["negros"] >= 0.34 or m["blancos"] >= 0.38: motivos.append("extremos")
    if m["gradiente"] < 0.014 or m["lap_var"] < 0.00028: motivos.append("nitidez")
    if not 0.15 <= m["area"] <= 0.80: motivos.append("area")
    if x1 - x0 < 0.32 or y1 - y0 < 0.22: motivos.append("caja")
    if m["bordes"] > 3: motivos.append("bordes")
    if not (0.30 <= m["centroide"][0] <= 0.70
            and 0.26 <= m["centroide"][1] <= 0.74): motivos.append("centroide")
    if m["masa_centro"] < 0.42: motivos.append("masa-centro")
    if m.get("riesgo_piel", 0.0) > 0.012: motivos.append("piel")
    if m["saturacion"] < 0.10 and m["calidos"] < 0.16: motivos.append("color")
    if m["texto_proxy"] > 0.16: motivos.append("texto-proxy")
    # v188 puerta dura anti-proceso: una superficie de salsa/
    # liquido lisa ocupando el fotograma (batidora, olla, bol de
    # salsa en primer plano) no es el plato final apetecible.
    if (m.get("calido_suave", 0) > 0.38
            and m.get("gradiente_calido", 1) < 0.045):
        motivos.append("liquido-proceso")
    # v196: cara en primer plano sin plato (DTOLawIFLxQ guardada
    # solo cara, 54,8): calidos 0,192; las 17 fotos buenas
    # guardadas >=0,35. Sin mancha calida de comida no hay plato.
    if m.get("calidos", 0) < 0.25:
        motivos.append("sin-plato")
    return motivos


def _pasa_puertas_heuristica(m):
    return not _motivos_puertas_heuristica(m)


def _estabilidad_portada_heuristica(mp4, carpeta, cand, dur):
    segundo = dur * cand["frac"]
    vecino = segundo + 0.35 if segundo + 0.4 < dur else segundo - 0.35
    if vecino < 0:
        return 0.0
    ruta = carpeta / f"portada-heur-vecino-{int(round(cand['frac']*1000)):04d}.ppm"
    try:
        ffmpeg("-ss", f"{vecino:.2f}", "-i", str(mp4), "-frames:v", "1",
               "-vf", "scale=128:-2", str(ruta), timeout=30)
    except Exception:
        return 0.0
    leido = _leer_ppm(ruta)
    if not leido:
        return 0.0
    ancho, alto, pix = leido
    firma = []
    for k in range(0, ancho * alto, 4):
        firma.append((0.2126 * pix[k*3] + 0.7152 * pix[k*3+1]
                      + 0.0722 * pix[k*3+2]) / 255)
    n = min(len(firma), len(cand["firma"]))
    if not n:
        return 0.0
    return sum(abs(firma[i] - cand["firma"][i]) for i in range(n)) / n


def _candidatos_portada_heuristica_sin_cerrojo(mp4, carpeta, dur, codigo=""):
    fracs = (0.0, 0.03, 0.06, 0.10,
             0.74, 0.82, 0.88, 0.92, 0.96, 0.995)
    # v187: si la primera pasada deja menos de 2 candidatas de
    # reserva (>=60), segunda pasada densa entre huecos: brava
    # v186 solo tuvo 2 candidatas y la mejor llevaba texto
    # encima (OCR 216 caracteres). Mas momentos, mismas puertas.
    extra = (0.01, 0.05, 0.08, 0.13,
             0.68, 0.71, 0.77, 0.79, 0.85, 0.90, 0.94, 0.98)
    candidatos = []
    rescatables = []
    rechazos = {}
    for pasada, lista in enumerate((fracs, extra)):
        # v197: dos candidatas de apertura no bastan para saltar
        # la pasada densa: el cartel inicial suele llevar el
        # titulo escrito encima (DMpiRIeNIKB: 0,03 y 0,06 con
        # 70,0/66,2 puntos, ambas rechazadas por OCR con texto,
        # y la densa nunca corrio). Solo se salta si ya hay
        # reserva >=60 tambien en el tramo final (>=0,68).
        if pasada and sum(1 for m in candidatos
                          if m["puntos"] >= 60) >= 2 and any(
                m["frac"] >= 0.68 and m["puntos"] >= 60
                for m in candidatos):
            break
        for frac in lista:
            m = _metricas_portada_heuristica(mp4, carpeta, frac, dur)
            if not m:
                rechazos["sin-fotograma"] = rechazos.get("sin-fotograma", 0) + 1
                continue
            motivos = _motivos_puertas_heuristica(m)
            if motivos:
                for motivo in motivos:
                    rechazos[motivo] = rechazos.get(motivo, 0) + 1
                # v188 rescate: fotograma final/apertura rechazado
                # solo por cara/mano/texto/centro (creador sujetando
                # el plato) puede dar un recorte limpio del plato.
                # Nunca si falla liquido-proceso/nitidez/area/color.
                if (set(motivos) <= {"piel", "texto-proxy",
                                     "centroide", "masa-centro",
                                     "bordes", "sin-plato"}
                        and (frac <= 0.13 or frac >= 0.68)):
                    m["puntos"] = _puntuar_portada_heuristica(m)
                    if m["puntos"] >= 50:
                        m["rescate"] = True
                        m["motivos_rescate"] = motivos
                        rescatables.append(m)
                continue
            m["puntos"] = _puntuar_portada_heuristica(m)
            if m["puntos"] >= 55:
                candidatos.append(m)
            else:
                rechazos["puntos<55"] = rechazos.get("puntos<55", 0) + 1
    candidatos.sort(key=lambda m: m["puntos"], reverse=True)
    finales = []
    for cand in candidatos[:6]:
        diferencia = _estabilidad_portada_heuristica(
            mp4, carpeta, cand, dur)
        cand["diferencia"] = round(diferencia, 4)
        if diferencia > 0.22:
            continue  # transicion o movimiento brusco
        if 0.008 <= diferencia <= 0.09:
            cand["puntos"] = min(100.0, cand["puntos"] + 5)
        elif diferencia > 0.14:
            cand["puntos"] = max(0.0, cand["puntos"] - 8)
        cand.pop("firma", None)
        finales.append(cand)
    finales.sort(key=lambda m: m["puntos"], reverse=True)
    # v188: rescatables tras las candidatas limpias, maximo 4,
    # con la misma estabilidad; solo se renderizan como recorte
    # y deben pasar las puertas otra vez ya recortados.
    rescatables.sort(key=lambda m: m["puntos"], reverse=True)
    for cand in rescatables[:4]:
        diferencia = _estabilidad_portada_heuristica(
            mp4, carpeta, cand, dur)
        cand["diferencia"] = round(diferencia, 4)
        if diferencia > 0.22:
            continue
        cand.pop("firma", None)
        finales.append(cand)
    if finales:
        mejor = finales[0]
        log("portada-heuristica", codigo or "?", "candidatas",
            len(finales), "mejor", round(mejor["frac"], 3),
            "puntos", mejor["puntos"], "area", round(mejor["area"], 2),
            "piel", round(mejor["piel_suave"], 3),
            "riesgo_piel", round(mejor.get("riesgo_piel", 0.0), 3),
            "gradiente", round(mejor["gradiente"], 3),
            "diferencia", mejor.get("diferencia"),
            "calido_suave", round(mejor.get("calido_suave", 0), 3),
            "gradiente_calido",
            round(mejor.get("gradiente_calido", 0), 3),
            "rescates", ",".join(
                f"{m['frac']:.3f}:{m['puntos']}" for m in finales
                if m.get("rescate")),
            "todas", ",".join(f"{m['frac']:.3f}:{m['puntos']}"
                               for m in finales),
            "rechazos", ",".join(f"{k}={v}" for k, v in
                                  sorted(rechazos.items())))
    else:
        log("portada-heuristica", codigo or "?", "sin-candidata",
            "rechazos", ",".join(f"{k}={v}" for k, v in
                                  sorted(rechazos.items())))
    return finales


def _candidatos_portada_heuristica(mp4, carpeta, dur, codigo=""):
    with cerrojo_heuristica:
        return _candidatos_portada_heuristica_sin_cerrojo(
            mp4, carpeta, dur, codigo=codigo)


def _dimensiones_video(mp4, cand):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height", "-of", "csv=p=0",
         str(mp4)], capture_output=True, text=True)
    try:
        ancho, alto = [int(x) for x in out.stdout.strip().split(",")[:2]]
        if ancho > 0 and alto > 0:
            return ancho, alto
    except Exception:
        pass
    return 720, max(405, int(720 * cand["alto_ppm"] / cand["ancho_ppm"]))


def _filtro_portada_heuristica(mp4, cand):
    ancho, alto = _dimensiones_video(mp4, cand)
    x0, y0, x1, y1 = cand["caja"]
    caja_w, caja_h = (x1 - x0) * ancho, (y1 - y0) * alto
    banda_h = ancho * 9 / 16
    if caja_h > banda_h * 1.05:
        # Plato alto/cuadrado: vertical entero, sin forzar landscape
        # ni zoom cerrado (minimo 58% ancho y 42% alto del fotograma).
        cw = max(x1 - x0 + 0.14, 0.58)
        ch = max(y1 - y0 + 0.12, 0.42)
        cx, cy = cand["centroide"]
        vx0 = min(max(0.0, cx - cw / 2), max(0.0, 1 - cw))
        vy0 = min(max(0.0, cy - ch / 2), max(0.0, 1 - ch))
        cw, ch = min(1.0, cw), min(1.0, ch)
        salida_h = min(960, max(480, int(ch * alto)))
        salida_w = int(round(salida_h * (cw * ancho) / (ch * alto) / 2) * 2)
        if salida_w > 720:
            salida_h = int(round(salida_h * 720 / salida_w / 2) * 2)
            salida_w = 720
        salida_w = max(120, salida_w); salida_h = max(240, salida_h // 2 * 2)
        filtro = (f"crop=trunc(iw*{cw:.4f}/2)*2:trunc(ih*{ch:.4f}/2)*2:iw*{vx0:.4f}:ih*{vy0:.4f},"
                  f"scale={salida_w}:{salida_h}:flags=lanczos")
        return filtro, (salida_w, salida_h), True
    # Banda D: todo el ancho, foco en el centroide de la mancha.
    cw = ancho; ch = cw * 9 / 16
    if ch > alto:
        ch = alto; cw = ch * 16 / 9
    cx, cy = ancho / 2, cand["centroide"][1] * alto
    x = min(max(0.0, cx - cw / 2), ancho - cw) / ancho
    y = min(max(0.0, cy - ch / 2), alto - ch) / alto
    salida_w = min(960, ancho) // 2 * 2
    salida_h = salida_w * 9 // 16 // 2 * 2
    filtro = (f"crop=trunc(iw*{cw/ancho:.4f}/2)*2:trunc(ih*{ch/alto:.4f}/2)*2:"
              f"iw*{x:.4f}:ih*{y:.4f},"
              f"scale={salida_w}:{salida_h}:flags=lanczos")
    return filtro, (salida_w, salida_h), False


def _ocr_portada_heuristica(ruta, segundo):
    if not cerrojo_ocr.acquire(timeout=10):
        return None
    try:
        lineas, via = ocr([(ruta, segundo)])
    except Exception:
        return None
    finally:
        cerrojo_ocr.release()
    if via == "sin OCR en servidor":
        return None
    return lineas


def _metricas_imagen_portada(ruta, frac):
    """v188: metricas del recorte YA renderizado. La puerta del
    fotograma completo no basta: el recorte puede quedarse con
    la batidora, la mano o el texto que el fotograma repartia."""
    ppm = ruta.with_suffix(".ppm")
    try:
        ffmpeg("-i", str(ruta), "-vf", "scale=128:-2", str(ppm),
               timeout=30)
    except Exception:
        return None
    return _metricas_desde_ppm(ppm, frac)


def _motivos_recorte_portada(m):
    if not m:
        return ["sin-metricas"]
    motivos = []
    if (m.get("calido_suave", 0) > 0.38
            and m.get("gradiente_calido", 1) < 0.045):
        motivos.append("liquido-proceso")
    if m.get("riesgo_piel", 0.0) > 0.012:
        motivos.append("piel")
    if m["area"] < 0.10:  # v188: sandwiches aprobada 0,11
        motivos.append("area")
    if not (0.30 <= m["centroide"][0] <= 0.70
            and 0.26 <= m["centroide"][1] <= 0.74):
        motivos.append("centroide")
    if m["masa_centro"] < 0.42:
        motivos.append("masa-centro")
    if m["gradiente"] < 0.014 or m["lap_var"] < 0.00028:
        motivos.append("nitidez")
    if m["texto_proxy"] > 0.16:
        motivos.append("texto-proxy")
    if m.get("calidos", 0) < 0.25:  # v196, ver puertas fotograma
        motivos.append("sin-plato")
    return motivos


def _filtros_rescate_portada(mp4, cand):
    """v188: recortes de rescate cuando el creador sujeta el
    plato (cara/mano/texto fuera del plato). Cada recorte debe
    pasar despues _motivos_recorte_portada + OCR limpio."""
    ancho, alto = _dimensiones_video(mp4, cand)
    cajas = (("rescate-inferior", 0.04, 0.42, 0.96, 1.00),
             ("rescate-centro-bajo", 0.08, 0.48, 0.92, 0.94),
             ("rescate-superior", 0.04, 0.00, 0.96, 0.58),
             ("rescate-centro", 0.10, 0.30, 0.90, 0.78),
             ("rescate-izquierda", 0.00, 0.30, 0.72, 0.92),
             ("rescate-derecha", 0.28, 0.30, 1.00, 0.92))
    variantes = []
    for nombre, x0, y0, x1, y1 in cajas:
        cw, ch = x1 - x0, y1 - y0
        salida_w = min(720, int(cw * ancho)) // 2 * 2
        salida_h = max(120, int(round(
            salida_w * (ch * alto) / (cw * ancho) / 2) * 2))
        if salida_h > 960:
            salida_w = int(round(salida_w * 960 / salida_h / 2) * 2)
            salida_h = 960
        filtro = (f"crop=trunc(iw*{cw:.4f}/2)*2:"
                  f"trunc(ih*{ch:.4f}/2)*2:iw*{x0:.4f}:ih*{y0:.4f},"
                  f"scale={salida_w}:{salida_h}:flags=lanczos")
        variantes.append((filtro, (salida_w, salida_h),
                          salida_h > salida_w, nombre))
    return variantes


def _filtros_portada_heuristica(mp4, cand):
    """v187: variantes de recorte del mismo fotograma. Si el OCR
    rechaza el principal por texto encima (brava v186: 216
    caracteres en la banda), se prueba la caja del plato en
    vertical y la banda desplazada arriba/abajo, siempre con la
    caja del plato >=85% dentro: plato entero, texto fuera."""
    principal = _filtro_portada_heuristica(mp4, cand)
    variantes = [(principal[0], principal[1], principal[2], "principal")]
    ancho, alto = _dimensiones_video(mp4, cand)
    x0, y0, x1, y1 = cand["caja"]
    # Vertical sobre la caja con margen (minimo 58%x42% como v186)
    cw = min(1.0, max(x1 - x0 + 0.14, 0.58))
    ch = min(1.0, max(y1 - y0 + 0.12, 0.42))
    cx, cy = cand["centroide"]
    vx0 = min(max(0.0, cx - cw / 2), max(0.0, 1 - cw))
    vy0 = min(max(0.0, cy - ch / 2), max(0.0, 1 - ch))
    salida_h = min(960, max(480, int(ch * alto)))
    salida_w = int(round(salida_h * (cw * ancho) / (ch * alto) / 2) * 2)
    if salida_w > 720:
        salida_h = int(round(salida_h * 720 / salida_w / 2) * 2)
        salida_w = 720
    salida_w = max(120, salida_w); salida_h = max(240, salida_h // 2 * 2)
    filtro_v = (f"crop=trunc(iw*{cw:.4f}/2)*2:trunc(ih*{ch:.4f}/2)*2:"
                f"iw*{vx0:.4f}:ih*{vy0:.4f},"
                f"scale={salida_w}:{salida_h}:flags=lanczos")
    if filtro_v != principal[0]:
        variantes.append((filtro_v, (salida_w, salida_h), True, "caja"))
    # Ventana vertical desplazada arriba/abajo (texto en un
    # tercio): solo si la caja del plato sigue >=85% dentro.
    for nombre, vy in (("caja-alta", vy0 - 0.14),
                       ("caja-baja", vy0 + 0.14)):
        vy = min(max(0.0, vy), max(0.0, 1 - ch))
        dentro = max(0.0, min(y1, vy + ch) - max(y0, vy))
        if dentro < 0.85 * max(0.01, y1 - y0):
            continue
        filtro_d = (f"crop=trunc(iw*{cw:.4f}/2)*2:"
                    f"trunc(ih*{ch:.4f}/2)*2:iw*{vx0:.4f}:ih*{vy:.4f},"
                    f"scale={salida_w}:{salida_h}:flags=lanczos")
        if all(filtro_d != v[0] for v in variantes):
            variantes.append((filtro_d, (salida_w, salida_h),
                              True, nombre))
    # Banda 16:9 desplazada, solo si la caja cabe >=85% dentro
    banda_h = ancho * 9 / 16
    if banda_h < alto:
        frac_banda = banda_h / alto
        for nombre, centro in (("banda-alta", cy - 0.20),
                               ("banda-baja", cy + 0.20)):
            by0 = min(max(0.0, centro - frac_banda / 2), 1 - frac_banda)
            dentro = max(0.0, min(y1, by0 + frac_banda) - max(y0, by0))
            if dentro < 0.85 * max(0.01, y1 - y0):
                continue
            salida_w = min(960, ancho) // 2 * 2
            salida_h = salida_w * 9 // 16 // 2 * 2
            filtro_b = (f"crop=iw:trunc(ih*{frac_banda:.4f}/2)*2:"
                        f"0:ih*{by0:.4f},"
                        f"scale={salida_w}:{salida_h}:flags=lanczos")
            if all(filtro_b != v[0] for v in variantes):
                variantes.append((filtro_b, (salida_w, salida_h),
                                  False, nombre))
    # v197: si el OCR rechaza por texto encima y las variantes
    # de caja/banda salen iguales al principal o no caben
    # (DMpiRIeNIKB: solo se probo "principal"), probar tambien
    # los recortes de ancho completo del rescate v188: el texto
    # del cartel suele ocupar el tercio superior o inferior y
    # el plato queda entero en el resto. Sin recortes laterales
    # (cortarian el plato). Cada variante pasa despues las
    # mismas puertas de recorte + OCR limpio, sin excepcion.
    for variante in _filtros_rescate_portada(mp4, cand):
        if variante[3] in ("rescate-izquierda", "rescate-derecha"):
            continue
        if all(variante[0] != v[0] for v in variantes):
            variantes.append(variante)
    return variantes


def _renderizar_portada_heuristica(mp4, carpeta, dur, cand, codigo="",
                                   variantes=None):
    for filtro, salida, vertical, variante in (
            variantes or _filtros_portada_heuristica(mp4, cand)):
        for escala, calidad in ((1.0, "3"), (1.0, "4"), (1.0, "5"),
                                (0.875, "5"), (0.75, "6")):
            ancho = max(60, int(round(salida[0] * escala / 2) * 2))
            alto = max(60, int(round(salida[1] * escala / 2) * 2))
            ruta = carpeta / (f"portada-heur-{int(cand['frac']*1000)}"
                              f"-{variante}-{ancho}.jpg")
            vf = filtro.replace(f"scale={salida[0]}:{salida[1]}",
                                f"scale={ancho}:{alto}")
            try:
                ffmpeg("-ss", f"{max(0.0, dur * cand['frac']):.2f}",
                       "-i", str(mp4), "-frames:v", "1", "-vf", vf,
                       "-q:v", calidad, str(ruta), timeout=30)
                datos = ruta.read_bytes()
            except Exception:
                continue
            if not (0 < len(datos) <= 140000):
                continue
            # v188: re-chequeo del recorte final (liquido/mano/
            # texto/centro). Sin metricas no se acepta a ciegas.
            motivos_recorte = _motivos_recorte_portada(
                _metricas_imagen_portada(ruta, cand["frac"]))
            if motivos_recorte:
                log("portada-heuristica", codigo or "?",
                    "rechazada-recorte", round(cand["frac"], 3),
                    variante, ",".join(motivos_recorte))
                break  # siguiente variante de recorte
            lineas = _ocr_portada_heuristica(
                ruta, round(dur * cand["frac"]))
            if lineas is None:
                return None
            texto = " ".join(lineas)
            if (any(RE_PORTADA_MALA.search(l) for l in lineas)
                    or len(texto) > 30 or len(lineas) > 3):
                log("portada-heuristica", codigo or "?",
                    "rechazada-ocr", round(cand["frac"], 3),
                    variante, len(texto), len(lineas))
                break  # siguiente variante de recorte
            origen = "fotograma-heuristico-vertical" if vertical \
                else "fotograma-heuristico"
            log("portada-heuristica", codigo or "?", "aceptada",
                round(cand["frac"], 3), cand["puntos"], origen,
                variante)
            return ("data:image/jpeg;base64,"
                    + base64.b64encode(datos).decode(), origen)
    return None


def portada_receta_info(mp4, carpeta, dur, portada_https="",
                        token="", apikey="", modo="una", codigo=""):
    # v175: codigo faltaba en la firma; portada_receta pasaba 8
    # argumentos y el hilo moria antes de llamar a proveedor.
    """v139: portada = foto del plato final, no la del video.
    Yani 22:54: la og:image trae el boton de play incrustado y la
    cara del creador; en la tarjeta parece un video que no existe.
    Manda el fotograma del tramo final (97/92/85%) recortado
    cerrado al plato en 16:9 (caja_plato): v141 entero dejaba el
    entorno y v143 girado tambien (Yani 23:18). Rechaza por OCR
    precio/supermercado. La og:image solo
    queda si ningun fotograma final vale. Devuelve (valor, origen).
    """
    if dur:
        # v186: juez local sin IA. Excepcional >=78 sale sin gastar
        # cadena; si no, IA manda y la heuristica >=60 solo entra
        # tras fallar las dos miradas. Nunca reserva ciega.
        heuristicas = _candidatos_portada_heuristica(
            mp4, carpeta, dur, codigo=codigo)
        probadas = set()
        for cand in heuristicas[:2]:
            if cand.get("rescate") or cand["puntos"] < 78:
                continue
            probadas.add(cand["frac"])
            resultado = _renderizar_portada_heuristica(
                mp4, carpeta, dur, cand, codigo=codigo)
            if resultado:
                return resultado
        # v150: caja del plato por vision primero; saliencia
        # (caja_plato v146) solo de reserva si vision no da caja.
        vision = caja_vision_portada(mp4, carpeta, dur, token,
                                     apikey, modo, codigo=codigo)
        if not vision:
            # v165: segunda mirada con fotogramas desplazados;
            # antes un solo rechazo dejaba og:image o vacio.
            vision = caja_vision_portada(
                mp4, carpeta, dur, token, apikey, modo,
                fracs=(0.0,0.04,0.10,0.70,0.78,0.84,0.90,0.94,0.97,0.995),
                codigo=codigo)
        intentos = [(vision[0], vision[1],
                      "fotograma-vertical" if vision[2][1] > vision[2][0]
                      else "fotograma-vision", vision[2])] \
            if vision else []
        # v160: sin candidato de vision NO hay reserva de
        # saliencia ciega: elegia cara/cocina vacia sin verificar
        # plato. Sin portada verificada, vacia (olla honesta).
        for frac, filtro_vision, origen, salida in intentos:
            filtro = filtro_vision or caja_plato(mp4, carpeta, frac, dur) \
                or "scale=480:270"
            # v161: q3 primero; bajar calidad antes que tamano.
            for escala, calidad in ((1.0, "3"), (1.0, "4"),
                                    (1.0, "5"), (0.875, "5"),
                                    (0.75, "6")):
                ancho = max(60, int(round(salida[0] * escala / 2) * 2))
                alto = max(60, int(round(salida[1] * escala / 2) * 2))
                ruta = carpeta / f"portada{int(frac * 100)}-{ancho}.jpg"
                vf = filtro.replace(f"scale={salida[0]}:{salida[1]}",
                                    f"scale={ancho}:{alto}")
                try:
                    ffmpeg("-ss", f"{max(0.0, dur * frac):.2f}",
                           "-i", str(mp4), "-frames:v", "1",
                           "-vf", vf,
                           "-q:v", calidad, str(ruta))
                    datos = ruta.read_bytes()
                except Exception:
                    continue
                if not (0 < len(datos) <= 140000):  # v161 tope calidad
                    continue
                try:
                    lineas, _ = ocr([(ruta, round(dur * frac))])
                except Exception:
                    lineas = []
                if any(RE_PORTADA_MALA.search(l) for l in lineas):
                    break
                return ("data:image/jpeg;base64,"
                        + base64.b64encode(datos).decode(),
                        origen)
        # v186: cadena IA quemada/sin caja -> heuristica estricta.
        # v187: reserva >=55 (antes 60): las puertas duras y el
        # OCR limpio no cambian; brava v186 tenia una segunda
        # candidata 55-59 que se saltaba en silencio.
        # v198: la reserva prueba antes el tramo medio/final que
        # la apertura: el cartel/proceso inicial (patatas crudas
        # con bolsa y texto, DMpiRIeNIKB 0,06 con 70 puntos) ganaba
        # por puntos a la candidata del plato ya hecho (0,68).
        # La apertura solo entra si ninguna posterior >=55 pasa;
        # plated-only-at-start sigue cubierto. Puertas intactas.
        reserva = sorted(
            heuristicas[:10],
            key=lambda c: (0 if c["frac"] >= 0.15 else 1,
                           -c["puntos"]))
        for cand in reserva:
            if cand.get("rescate"):
                resultado = _renderizar_portada_heuristica(
                    mp4, carpeta, dur, cand, codigo=codigo,
                    variantes=_filtros_rescate_portada(mp4, cand))
                if resultado:
                    return resultado
                continue
            if cand["puntos"] < 55 or cand["frac"] in probadas:
                log("portada-heuristica", codigo or "?", "saltada",
                    round(cand["frac"], 3), cand["puntos"])
                continue
            resultado = _renderizar_portada_heuristica(
                mp4, carpeta, dur, cand, codigo=codigo)
            if resultado:
                return resultado
    # v165: og:image NUNCA foto principal (play/cara incrustados,
    # Yani 22:54 y 02:01). Sin fotograma verificado, vacia y la
    # puerta de lista lo dice; no se guarda disfrazada.
    return "", "sin-fotograma-verificado"


def portada_receta(mp4, carpeta, dur, portada_https="",
                   token="", apikey="", modo="una", codigo=""):
    return portada_receta_info(mp4, carpeta, dur, portada_https,
                               token, apikey, modo, codigo)[0]

def fotogramas_finales(mp4, carpeta, dur, prefijo="t", desplazamiento=0.0):
    """v126: el gesto de echar por encima (queso rallado, chorro)
    ocurre en el ultimo tramo, antes del horno/final. Fotogramas
    deterministas en fracciones fijas del montaje completo + cierre (el queso va dentro antes de cerrar, t~13-17s de 56 en DfPsxayR0GX),
    no repartidos por todo el video (precios/supermercado)."""
    if not dur:
        return fotogramas(mp4, carpeta, dur, maximo=12, prefijo=prefijo)
    salida=[]
    for i,frac in enumerate((0.12,0.20,0.28,0.36,0.45,0.54,0.62,0.70,0.78,0.85,0.91,0.97)):  # v164 rebozado/fritura
        frac=min(0.99,frac+desplazamiento)  # v157 2a mirada: otros fotogramas, no los mismos
        seg=max(0.0,min(dur-0.1,dur*frac))
        ruta=carpeta/f"{prefijo}{i:03d}.jpg"
        try:
            ffmpeg("-ss",f"{seg:.2f}","-i",str(mp4),"-frames:v","1",
                   "-vf","scale=640:-2","-q:v","3",str(ruta))
        except Exception:
            continue
        if ruta.exists() and ruta.stat().st_size>0:
            salida.append((ruta,round(seg)))
    return salida


def ocr(frames):
    """12 fotogramas máx., tesseract --psm 6 (bloque uniforme: el
    texto en pantalla de un reel), 1 hilo OpenMP. Los fotogramas
    viven en disco; en RAM solo líneas de texto."""
    lineas = []
    if os.environ.get("RAPIDOCR"):
        try:
            from rapidocr_onnxruntime import RapidOCR
            motor = RapidOCR()
            for f, _ in frames[:12]:
                resultado, _ = motor(str(f))
                for _, texto, conf in (resultado or []):
                    if conf > 0.6 and len(texto.strip()) > 2:
                        lineas.append(texto.strip())
            return lineas, "rapidocr"
        except Exception as e:
            return [], f"rapidocr falló: {sin_urls(e)}"
    if shutil.which("tesseract"):
        entorno = dict(os.environ, OMP_THREAD_LIMIT="1")
        for f, _ in frames[:8]:
            out = subprocess.run(
                ["tesseract", str(f), "stdout", "-l", "spa+eng",
                 "--psm", "6"],
                capture_output=True, text=True, timeout=30,
                env=entorno)
            lineas += [l.strip() for l in out.stdout.splitlines()
                       if len(l.strip()) > 2]
        return lineas, "tesseract"
    return [], "sin OCR en servidor"


def clasificar(lineas, audio=False):
    """Ingredientes y pasos literales; nada inferido, sin ganchos."""
    ing, pasos = [], []
    for linea in lineas:
        if es_basura(linea):
            continue
        clave = linea.lower()
        palabras = re.findall(r"[a-záéíóúñşç]+", clave)
        if audio:
            if any(p in VERBOS for p in palabras):
                fusionar(pasos, [linea])
            for patron in (r"(un chorrito de [a-záéíóúñ ]+?)(?:\.|,|$)",
                           r"(?:agregamos|añadimos|echamos) (?:las?|los|el) "
                           r"([a-záéíóúñ]+(?: [a-záéíóúñ]+)?)",
                           r"(?:espolvoreamos|ponemos) "
                           r"([a-záéíóúñ]+(?: [a-záéíóúñ]+)?)"):
                m = re.search(patron, clave)
                if m and any(p in ING for p in m.group(1).split()):
                    fusionar(ing, [m.group(1)])
        elif any(p in VERBOS for p in palabras) and len(palabras) >= 3:
            fusionar(pasos, [linea])
        elif any(p in ING for p in palabras) and len(palabras) <= 8:
            fusionar(ing, [linea])
    return ing, pasos


# ---------------------------------------------------------------- audio / visión

# v181 (DQ2GWfuDaQP): linea de preparacion con verbo al principio
# («Mezclamos el pollo...», «Rellenamos») nunca es ingrediente ni
# principal sin cantidad: es paso. Espejo de importar-receta/app.
_VERBO_INICIO = re.compile(
    r"^(mezcl|rellen|cerr|molde|añad|anad|pon|ech|vert|cocin|horne|"
    r"fre|bat|pel|cort|pic|troce|rall|calent|herv|remov|salte|dor|"
    r"tap|repos|serv|emplat|escurr|rehog|sofr|amas|extend|unt|"
    r"repart|incorpor|precalent|engras|enharin|reboz|marin|gratin|"
    r"cuaj|fund|derret|aplast|desmenuz|coloc|agreg|junt|llev|volte|"
    r"enroll|dobla|forma|haz|deja|mete|saca|retira|reserva|prueba|"
    r"ajusta)(amos|áis|ais|ando|iendo|ar|er|ir|ad|ed|id|an|en|a|e)?$",
    re.I)


def es_linea_preparacion(linea):
    palabras = re.findall(r"[A-Za-zÀ-ÿ]+", str(linea or ""))
    if not palabras or not _VERBO_INICIO.match(palabras[0]):
        return False
    if len(palabras) >= 2 and palabras[1].lower() in ("de", "con", "para"):
        return False
    if re.search(r"(amos|áis|ais)$", palabras[0], re.I):
        return True
    return len(palabras) >= 3


def es_cabecera_seccion(linea):
    """v184: «Paso a paso en el video» sin dos puntos es
    cabecera, nunca ingrediente."""
    x = normalizar(str(linea or "")).strip()
    return bool(re.match(
        r"(paso a paso|passo a passo|modo de preparacion|modo de preparo|"
        r"como se hace|como fazer|preparacion|preparo|"
        r"elaboracion|instrucciones|instrucoes|ingredientes|"
        r"ingredienti|preparazione|procedimento|come si fa|"
        r"preparation|instructions|directions|method)\b",
        x)) and not re.search(r"\d", x)


def es_fragmento_titulo(linea):
    """v184: fragmento de titulo OCR («Be SALSA BRAV») nunca
    ingrediente: sin numero, mayoria mayusculas y una palabra
    entera en mayusculas de 4+ letras."""
    t = str(linea or "")
    if re.search(r"\d", t):
        return False
    palabras = t.split()
    if len(palabras) < 2:
        return False
    letras = re.sub(r"[^A-Za-zÀ-ÿ]", "", t)
    mayus = re.sub(r"[^A-ZÀ-Þ]", "", t)
    if len(letras) < 4 or len(mayus) / len(letras) < 0.6:
        return False
    return any(len(re.sub(r"[^A-Za-zÀ-ÿ]", "", w)) >= 4 and
               re.sub(r"[^A-Za-zÀ-ÿ]", "", w).isupper()
               for w in palabras)


def ingrediente_sustancioso(linea):
    """Espejo de ingredienteSustancioso (app v109) + ganchos."""
    t = str(linea or "").strip()
    if not t or es_basura(t) or es_linea_preparacion(t) \
            or es_cabecera_seccion(t) or es_fragmento_titulo(t):
        return False
    letras = re.sub(r"[^A-Za-zÀ-ÿ]", "", t)
    if len(letras) < 3:
        return False
    if not re.search(r"\d", t) and letras == letras.upper() \
            and len(letras) >= 4:
        return False
    return normalizar(t) not in GENERICOS_ING


def paso_sustancioso(linea):
    t = str(linea or "").strip()
    return bool(t) and not es_basura(t) and not t.endswith("?") \
        and len(t.split()) >= 3


def es_condimento(linea):
    return bool(CONDIMENTOS.search(str(linea or "").lower()))


def tiene_cantidad(linea):
    """Espejo de tieneCantidad (app v109) + unidades contadas
    (lonchas/rebanadas/dientes/filetes/rodajas). Nunca inventa
    gramos/ml: solo reconoce cantidad escrita/dicha/contada.
    «al gusto» solo cuenta en condimentos. v158: «huevo batido
    en cuenco (contado)» es cantidad contada (1 cuenco visto);
    no se infiere el numero de huevos."""
    t = str(linea or "").lower()
    if re.search(r"\d", t) or re.search(r"[½¼¾⅓⅔⅛]", t):
        return True
    if CANTIDAD_PALABRA.search(t):
        return True
    if re.search(r"\bpor (bastón|baston|tequeño|tequeno|unidad|"
                 r"pulguita|pastelito|ración|racion|porción|porcion|"
                 r"persona|huevo)\b", t):
        return True
    if re.search(r"\b(um|uma)\s+(pouco|pouca|fio|pitada|punhado)\b", t):
        return True
    return ("al gusto" in t or "a gosto" in t) and es_condimento(t)


def principales_sin_cantidad(borrador):
    ing = [i for i in (borrador.get("ingredientes") or [])
           if ingrediente_sustancioso(i)]
    salida = []
    for idx, linea in enumerate(ing):
        if es_condimento(linea) or tiene_cantidad(linea):
            continue
        n = nucleo(linea)
        # Cubierto si el mismo ingrediente ya consta con cantidad
        # («queso» dicho + «200 g de queso» leído no es falta).
        if n and any(j != idx and tiene_cantidad(otro)
                     and _mismo_ingrediente(n, nucleo(otro),
                                            linea, otro)
                     for j, otro in enumerate(ing)):
            continue
        salida.append(linea)
    return salida


def que_falta(borrador, faltan_cantidades):
    """Puerta lista, la misma que la app: título + ≥3 ingredientes
    sustanciosos (o 2 con cantidad) + ≥3 pasos sustanciosos (o 2
    largos, ≥14 palabras entre ambos) + ningún principal sin
    cantidad. Devuelve la lista de lo que falta ([] = lista)."""
    ing = [i for i in (borrador.get("ingredientes") or [])
           if ingrediente_sustancioso(i)]
    pasos = [p for p in (borrador.get("pasos") or [])
             if paso_sustancioso(p)]
    palabras = sum(len(p.split()) for p in pasos)
    falta = []
    titulo = str(borrador.get("titulo") or "").strip()
    if not titulo or es_basura(titulo) or es_titulo_generico(titulo):
        falta.append("titulo")
    if not (len(ing) >= 3
            or (len(ing) >= 2 and any(tiene_cantidad(i) for i in ing))):
        falta.append("ingredientes")
    if not (len(pasos) >= 3 or (len(pasos) >= 2 and palabras >= 14)):
        falta.append("pasos")
    nombres = list(principales_sin_cantidad(borrador))
    for nombre in (faltan_cantidades or []):
        n = nucleo(nombre)
        if n and any(tiene_cantidad(i)
                     and _mismo_ingrediente(n, nucleo(i), nombre, i)
                     for i in ing):
            continue
        if any(_mismo_ingrediente(n, nucleo(x), nombre, x)
               for x in nombres):
            continue
        nombres.append(nombre)
    if nombres:
        falta.append("cantidades de " + ", ".join(nombres[:4]))
    return falta


def actualizar_cantidades(faltan, ingredientes):
    """Quita de pendientes lo que ya llegó con cantidad escrita/dicha."""
    quedan = []
    for nombre in faltan:
        clave = nombre.lower()
        n = nucleo(nombre)
        if any(tiene_cantidad(i)
               and (clave in i.lower()
                    or _mismo_ingrediente(n, nucleo(i), nombre, i))
               for i in ingredientes):
            continue
        quedan.append(nombre)
    return quedan


def _dichos(datos):
    """Segmentos whisper: lista suelta o {segments:[...]}."""
    segs = datos if isinstance(datos, list) \
        else (datos or {}).get("segments", [])
    return [str(s.get("text") or "").strip() for s in segs
            if isinstance(s, dict) and str(s.get("text") or "").strip()]


_CUOTA_IA_HASTA = [0.0]
def _detalle_error_ia(resp, estado, funcion):
    """v167: motivo exacto, nunca cloudflare (HTTP 200) a secas."""
    error = resp.get("error") or f"http-{estado}"
    if error == "cuota-ia":
        _CUOTA_IA_HASTA[0] = time.time() + 1800
        return (resp.get("detalle") or
                "cuota diaria gratuita de IA agotada") + \
               f" [codigo {resp.get('codigo')}]"
    if error in ("sin-sesion", "sesion-no-valida"):
        return "tu sesión caducó esperando en la cola"
    extra = f" codigo {resp.get('codigo')}" if resp.get("codigo") else ""
    msg = str(resp.get("mensaje_cf") or "")[:160]
    return f"{funcion} respondió {error}{extra}" + (f": {msg}" if msg else "")

def escuchar(trabajo, mp4, carpeta, codigo, borrador, faltan):
    """Fase audio en hilo de red. Devuelve (fase, fuente,
    ingredientes, pasos, titulo): NO toca el borrador compartido,
    el hilo principal fusiona al terminar (sin carreras).
    `borrador` es la foto al lanzar, solo para el motivo.
    oir-receta responde NDJSON {ok, texto, motivo, pasos[]}."""
    falta_antes = que_falta(borrador, faltan)
    if FIXTURES and codigo:
        local = Path(FIXTURES) / f"{codigo}-whisper-small.json"
        if local.exists():
            dichos = _dichos(json.loads(local.read_text()))
            ing, pasos = clasificar(dichos, audio=True)
            return ({"fase": "audio",
                     "motivo": f"transcripción local de prueba: "
                               f"{len(dichos)} frases"},
                    "audio:fixture", ing, pasos, "")
    if not trabajo.get("_token") and not os.environ.get("WHISPER_CMD"):
        return ({"fase": "audio",
                 "motivo": "sin sesión de usuario no puedo llamar a "
                           "oir-receta; siguen faltando "
                           + " y ".join(falta_antes)},
                "audio:sin-sesion", [], [], "")
    wav = carpeta / "audio.wav"
    try:
        ffmpeg("-i", str(mp4), "-vn", "-ac", "1", "-ar", "16000",
               "-t", "120", str(wav))
    except Exception:
        return ({"fase": "audio",
                 "motivo": "no se ha podido extraer audio del vídeo; "
                           "siguen faltando " + " y ".join(falta_antes)},
                "audio:sin-audio", [], [], "")
    cmd = os.environ.get("WHISPER_CMD", "")
    if cmd:
        salida = carpeta / "transcripcion.json"
        subprocess.run(cmd.format(wav=wav, json=salida), shell=True,
                       check=True, timeout=600)
        dichos = _dichos(json.loads(salida.read_text()))
        ing, pasos = clasificar(dichos, audio=True)
        return ({"fase": "audio",
                 "motivo": f"transcripción local: {len(dichos)} frases"},
                "audio:whisper-local", ing, pasos, "")
    estado, datos = peticion(
        OIR_RECETA_URL, metodo="POST",
        cabeceras={"Authorization": "Bearer " + trabajo["_token"],
                   "apikey": trabajo["_apikey"],
                   "x-namnam-modo": trabajo["modo"],
                   "x-namnam-pasos": "1",
                   "Content-Type": "audio/wav"},
        cuerpo=wav.read_bytes(), timeout=150)
    resp = ultimo_json_ndjson(datos) or {}
    if estado != 200 or not resp.get("ok"):
        error = resp.get("error") or f"http-{estado}"
        detalle = _detalle_error_ia(resp, estado, "oir-receta")
        log(trabajo.get("id","?"), "audio-error", error,
            resp.get("codigo"), str(resp.get("mensaje_cf") or "")[:160])
        return ({"fase": "audio",
                 "motivo": f"no he podido escuchar el audio: {detalle}; "
                           "siguen faltando " + " y ".join(falta_antes)},
                f"audio:error-{error}", [], [], "")
    texto = str(resp.get("texto") or "").strip()
    pasos = resp.get("pasos") if isinstance(resp.get("pasos"), list) else []
    ing, pasos_clasificados = clasificar(
        [f.strip() for f in re.split(r"(?<=[.!?])\s+", texto) if f.strip()],
        audio=True)
    pasos = [str(p) for p in (pasos or pasos_clasificados)]
    if not texto:
        motivo = ("el vídeo no tiene narración audible (sin-voz); "
                  "siguen faltando " + " y ".join(falta_antes))
    else:
        motivo = (f"audio escuchado: {len(pasos)} pasos dichos, "
                  f"{len(ing)} ingredientes dichos")
    titulo = str(resp.get("titulo") or "").strip()
    return {"fase": "audio", "motivo": motivo}, "audio:oir-receta", \
        ing, pasos, titulo


def mirar(trabajo, frames, codigo, borrador, ocr_lineas, faltan,
          pasada):
    """Fase visión (ver-pasos) en hilo de red. Devuelve (fase, ok,
    contadas, fuente, ingredientes, pasos, titulo): no toca el
    borrador compartido. ok=False si falló (incluido 429: no se
    reintenta). Los fotogramas se leen de disco de uno en uno."""
    nombre = {1:"vision",2:"vision2"}.get(pasada,"vision3")
    falta_antes = que_falta(borrador, faltan)
    if not trabajo.get("_token"):
        return ({"fase": nombre,
                 "motivo": "sin sesión de usuario no puedo llamar a "
                           "ver-pasos; siguen faltando "
                           + " y ".join(falta_antes)}, False, False,
                f"{nombre}:sin-sesion", [], [], "")
    fotogramas_json = []
    for ruta, segundo in frames[:8]:  # v167 cuota IA
        fotogramas_json.append({
            "imagen": base64.b64encode(ruta.read_bytes()).decode(),
            "segundo": segundo})
    cuerpo = json.dumps({
        "shortcode": codigo,
        "modo": trabajo["modo"],
        "fotogramas": fotogramas_json,
        "contexto": {
            "ingredientes": borrador["ingredientes"],
            "texto_pantalla": ocr_lineas[:40],
            "pasos_escritos": borrador["pasos"],
            "pasada": pasada,
            "faltan_cantidades": faltan,
            "faltan_pasos": "pasos" in falta_antes,
        }}).encode()
    estado, datos = peticion(
        VER_PASOS_URL, metodo="POST",
        cabeceras={"Authorization": "Bearer " + trabajo["_token"],
                   "apikey": trabajo["_apikey"],
                   "x-namnam-modo": trabajo["modo"],
                   "Content-Type": "application/json"},
        cuerpo=cuerpo, timeout=150)
    resp = ultimo_json_ndjson(datos) or {}
    if estado != 200 or not resp.get("ok"):
        error = resp.get("error") or f"http-{estado}"
        detalle = _detalle_error_ia(resp, estado, "ver-pasos")
        log(trabajo.get("id","?"), nombre + "-error", error,
            resp.get("codigo"), str(resp.get("mensaje_cf") or "")[:160])
        return ({"fase": nombre,
                 "motivo": f"no he podido mirar los fotogramas: "
                           f"{detalle}; siguen faltando "
                           + " y ".join(falta_antes)}, False, False,
                f"{nombre}:error-{error}", [], [], "")
    pasos = []
    for p in resp.get("pasos") or []:
        texto = p.get("texto") if isinstance(p, dict) else p
        if texto:
            pasos.append(str(texto))
    ing = [str(i) for i in (resp.get("ingredientes") or [])]
    contadas = bool(resp.get("cantidades_contadas"))
    motivo = (f"fotogramas mirados (pasada {pasada}): {len(pasos)} "
              f"pasos vistos, {len(ing)} ingredientes vistos"
              + (", cantidades contadas de lo visible" if contadas else ""))
    diag = resp.get("diagnostico") or {}
    if diag and not pasos and not ing:
        motivo += (f" [diag modelo={diag.get('modelo')} "
                   f"finish={diag.get('finish_reason')} "
                   f"content={diag.get('content_len')} "
                   f"reasoning={diag.get('reasoning_len')} "
                   f"fotogramas={diag.get('fotogramas')}]")
    titulo = str(resp.get("titulo") or "").strip()
    log(trabajo.get("id","?"), nombre, "ingredientes", ing[:12])
    return {"fase": nombre, "motivo": motivo}, True, contadas, \
        f"{nombre}:ver-pasos", ing, pasos, titulo


CACHE_URL = os.environ.get(
    "CACHE_IMPORTACION_URL", SUPABASE + "/functions/v1/cache-importacion")

def guardar_en_cache(trabajo, resultado):
    """v114 (receta 5): el resultado se guarda en la caché compartida
    al terminar, aunque el móvil se desconecte y nunca recoja el
    trabajo. Re-pegar el enlace lo recoge de caché. Solo si lista
    (la RPC además aplica su puerta y nunca degrada). Devuelve
    True/False; nunca lanza ni registra token/email."""
    if resultado.get("estado") != "lista" or not trabajo.get("_token"):
        return False
    try:
        borrador_cache = dict(resultado.get("borrador") or {})
        # La funcion limita el cuerpo a 64 KB y descarta data: al
        # validar; una miniatura data: tumbaba el guardado (413).
        mini = str(borrador_cache.get("miniatura") or "")
        borrador_cache["miniatura"] = mini if (
            (mini.startswith("https://") and len(mini) <= 500) or (mini.startswith("data:image/") and len(mini) <= 200000)) else ""
        cuerpo = json.dumps({
            "accion": "guardar", "modo": trabajo.get("modo", "una"),
            "url": trabajo["url"],
            "borrador": borrador_cache,
            "cantidades_contadas": bool(
                resultado.get("cantidades_contadas")),
        }).encode()
        estado, datos = peticion(
            CACHE_URL, metodo="POST",
            cabeceras={"Authorization": "Bearer " + trabajo["_token"],
                       "apikey": trabajo.get("_apikey", ""),
                       "x-namnam-modo": trabajo.get("modo", "una"),
                       "Content-Type": "application/json"},
            cuerpo=cuerpo, timeout=30)
        resp = ultimo_json_ndjson(datos) or {}
        # v188: ok HTTP no es guardada; el log dice la verdad.
        ok = estado == 200 and bool(resp.get("guardada"))
        log(trabajo.get("id", "?"), "cache_guardada", ok,
            "http", estado, resp.get("error") or
            resp.get("motivo") or "")
        return ok
    except Exception:
        return False


# v118 backfill puntual: foto/titulo de dos recetas guardadas sin foto.
# Se aplica con el JWT de la administradora en su siguiente importacion
# (RLS propia/admin); el rol de servicio no tiene permiso en recetas.
_BACKFILL_V118 = []  # v137 retirado: fotos al 60% malas
_backfill_v118_hecho = True

def backfill_v118(trabajo):
    global _backfill_v118_hecho
    if _backfill_v118_hecho or trabajo.get("_owner") != ADMIN_EMAIL:
        return
    _backfill_v118_hecho = True
    for codigo, foto, titulo in _BACKFILL_V118:
        patch = {"foto_url": foto}
        if titulo:
            patch["titulo"] = titulo
        try:
            estado, _ = peticion(
                SUPABASE + "/rest/v1/recetas?descripcion=like.*"
                + codigo + "*",
                metodo="PATCH",
                cabeceras={"Authorization": "Bearer " + trabajo["_token"],
                           "apikey": trabajo.get("_apikey", ""),
                           "Content-Type": "application/json",
                           "Prefer": "return=minimal"},
                cuerpo=json.dumps(patch).encode(), timeout=30)
            log(trabajo.get("id", "?"), "backfill_v118", codigo, estado)
        except Exception:
            log(trabajo.get("id", "?"), "backfill_v118_error", codigo)


# ---------------------------------------------------------------- procesado
def procesar(trabajo):
    # v137: backfill_v118 retirado (re-envenenaba la portada)
    t0 = time.time()
    tiempos = {}
    codigo = shortcode(trabajo["url"])
    borrador = {"titulo": trabajo.get("titulo", ""),
                "autor": trabajo.get("autor", ""),
                "ingredientes": [i for i in sanear(
                    trabajo.get("ingredientes"))
                    if ingrediente_sustancioso(i)],
                "pasos": sanear(trabajo.get("pasos"), maximo=40)}
    faltan = actualizar_cantidades(
        sanear(trabajo.get("faltan_cantidades"), maximo=20),
        borrador["ingredientes"])
    fases, fuentes = [], []
    cantidades_contadas = False

    def foto():
        return {"titulo": borrador["titulo"],
                "ingredientes": list(borrador["ingredientes"]),
                "pasos": list(borrador["pasos"])}

    def aplicar(ing, pasos, titulo=""):
        nonlocal faltan
        fusionar_ingredientes(borrador["ingredientes"], ing)
        fusionar(borrador["pasos"], pasos)
        if titulo and (not borrador["titulo"] or borrador["titulo"].lower().startswith("receta de @") or es_titulo_generico(borrador["titulo"])) and not es_basura(titulo) and not es_titulo_generico(titulo):
            borrador["titulo"] = titulo[:200]
        faltan = actualizar_cantidades(faltan, borrador["ingredientes"])

    t = time.time()
    falta = que_falta(borrador, faltan)
    tiempos["descripcion"] = round(time.time() - t, 3)
    if not falta:
        fases.append({"fase": "descripcion",
                      "motivo": "la descripción ya trae título, "
                                "ingredientes con cantidades y "
                                "pasos; no hace falta descargar "
                                "el vídeo"})
        fuentes.append("descripcion:completa")
    else:
        with tempfile.TemporaryDirectory() as tmp:
            carpeta = Path(tmp)
            t = time.time()
            fuente, mp4_url, portada_https = None, None, ""
            if trabajo.get("mp4_url") and host_ok(trabajo["mp4_url"]):
                fuente, mp4_url = "app", trabajo["mp4_url"]
            else:
                try:
                    fuente, mp4_url, portada_https = resolver_mp4(
                        trabajo["url"], codigo)
                except Exception as e:
                    fases.append({"fase": "video",
                                  "motivo": "Instagram no dejó resolver "
                                            "el vídeo: " + sin_urls(e)})
            if not mp4_url:
                if trabajo.get("video_bloqueado"):
                    fases.append({
                        "fase": "video",
                        "motivo": "copyright_blocked: Instagram bloquea "
                                  "este vídeo por derechos de autor y "
                                  "no ha dado el MP4 para leerlo"})
                elif not any(f["fase"] == "video" for f in fases):
                    fases.append({"fase": "video",
                                  "motivo": "Instagram no ha dejado leer "
                                            "el vídeo esta vez (sin MP4 "
                                            "en el embed público)"})
                tiempos["descarga"] = round(time.time() - t, 3)
            else:
                fuentes.append(f"mp4:{fuente}")
                try:
                    mp4 = carpeta / "video.mp4"
                    if fuente == "fixture-local":
                        mp4 = Path(mp4_url)
                    else:
                        descargar(mp4_url, mp4)
                    tiempos["descarga"] = round(time.time() - t, 3)
                    dur = duracion(mp4)
                    # v137: portada plato final (og:image o tramo
                    # final), nunca fotograma al 60%.
                    # v155: portada (vision, ~20 s) en hilo de red,
                    # no bloquea audio/fotogramas/vision de receta.
                    def hilo_portada():
                        tp=time.time()
                        try:
                            _p = portada_receta(mp4, carpeta, dur,
                                portada_https, trabajo.get("_token",""),
                                trabajo.get("_apikey",""),
                                trabajo.get("modo","una"), codigo)
                            if _p: borrador["miniatura"] = _p
                            log(trabajo.get("id","?"),"portada",
                                "ok" if _p else "sin-fotograma")
                        except Exception as e:
                            log(trabajo.get("id","?"),"portada",
                                "fallo",sin_urls(e)[:120])
                        tiempos["portada"]=round(time.time()-tp,3)
                    hilo_p=threading.Thread(target=hilo_portada,daemon=True)
                    hilo_p.start()
                    resultados = {}
                    foto_inicial, faltan_inicial = foto(), list(faltan)
                    # Audio (red) arranca ya; visión1 (red) en cuanto
                    # hay fotogramas; OCR (CPU) en el hilo principal.
                    # Sin sesión no se lanzan: su fase honesta se
                    # añade solo si al final sigue faltando algo.
                    puede_audio = bool(trabajo.get("_token")) or bool(
                        os.environ.get("WHISPER_CMD")) or (
                        FIXTURES and codigo and (
                            Path(FIXTURES)
                            / f"{codigo}-whisper-small.json").exists())
                    puede_vision = bool(trabajo.get("_token"))

                    def hilo_audio():
                        ta = time.time()
                        try:
                            resultados["audio"] = escuchar(
                                trabajo, mp4, carpeta, codigo,
                                foto_inicial, faltan_inicial)
                        except Exception as e:
                            resultados["audio"] = (
                                {"fase": "audio",
                                 "motivo": "no he podido escuchar el "
                                           "audio: " + sin_urls(e)},
                                "audio:error", [], [], "")
                        tiempos["audio"] = round(time.time() - ta, 3)

                    hilo_a = None
                    if puede_audio:
                        hilo_a = threading.Thread(target=hilo_audio,
                                                  daemon=True)
                        hilo_a.start()
                    t = time.time()
                    frames = fotogramas(mp4, carpeta, dur, maximo=12)
                    tiempos["fotogramas"] = round(time.time() - t, 3)
                    audio_puesto = False
                    if hilo_a and not hilo_a.is_alive():
                        hilo_a.join()
                        fase, fuente_a, ing, pasos, titulo = \
                            resultados["audio"]
                        fases.append(fase)
                        fuentes.append(fuente_a)
                        aplicar(ing, pasos, titulo)
                        audio_puesto = True
                    vision_ok = False
                    lineas = []
                    if audio_puesto and not que_falta(borrador, faltan):
                        # Descripción+audio pasan la puerta: ni OCR
                        # ni visión (cuota y CPU ahorradas).
                        fases.append({
                            "fase": "ocr",
                            "motivo": "OCR omitido: la descripción y "
                                      "el audio ya traen título, "
                                      "cantidades y pasos"})
                        fuentes.append("ocr:omitido")
                        tiempos["ocr"] = 0.0
                    else:
                        hilo_v = None
                        if puede_vision and frames:
                            def hilo_vision():
                                tv = time.time()
                                try:
                                    resultados["vision"] = mirar(
                                        trabajo, frames, codigo,
                                        foto_inicial, [],
                                        faltan_inicial, pasada=1)
                                except Exception as e:
                                    resultados["vision"] = (
                                        {"fase": "vision",
                                         "motivo": "no he podido mirar "
                                                   "los fotogramas: "
                                                   + sin_urls(e)},
                                        False, False, "vision:error",
                                        [], [], "")
                                tiempos["vision1"] = round(
                                    time.time() - tv, 3)
                            hilo_v = threading.Thread(
                                target=hilo_vision, daemon=True)
                            hilo_v.start()
                        t = time.time()
                        with cerrojo_ocr:
                            lineas, via_ocr = ocr(frames)
                        tiempos["ocr"] = round(time.time() - t, 3)
                        fuentes.append(
                            f"ocr:{via_ocr}({len(lineas)} líneas)")
                        ing, pasos = clasificar(lineas)
                        aplicar(ing, pasos)
                        fases.append({"fase": "ocr",
                                      "motivo": (
                                          f"texto en pantalla leído "
                                          f"con {via_ocr}: "
                                          f"{len(lineas)} líneas, "
                                          f"{len(ing)} ingredientes, "
                                          f"{len(pasos)} pasos"
                                          if lineas or via_ocr in
                                          ("tesseract", "rapidocr")
                                          else "sin OCR en servidor: "
                                               "no se ha leído texto "
                                               "en pantalla")})
                        if hilo_a and not audio_puesto:
                            hilo_a.join()
                            fase, fuente_a, ing, pasos, titulo = \
                                resultados["audio"]
                            fases.append(fase)
                            fuentes.append(fuente_a)
                            aplicar(ing, pasos, titulo)
                        if hilo_v:
                            hilo_v.join()
                            (fase, vision_ok, contadas, fuente_v,
                             ing, pasos, titulo) = resultados["vision"]
                            fases.append(fase)
                            fuentes.append(fuente_v)
                            aplicar(ing, pasos, titulo)
                            cantidades_contadas |= contadas
                            if contadas:
                                faltan = []
                        # Sin sesión: fases honestas solo si falta.
                        if que_falta(borrador, faltan) and not puede_audio:
                            t = time.time()
                            fase, fuente_a, ing, pasos, titulo = escuchar(
                                trabajo, mp4, carpeta, codigo, foto(),
                                list(faltan))
                            tiempos["audio"] = round(time.time() - t, 3)
                            fases.append(fase)
                            fuentes.append(fuente_a)
                            aplicar(ing, pasos, titulo)
                        if que_falta(borrador, faltan) \
                                and not puede_vision and frames:
                            t = time.time()
                            (fase, vision_ok, contadas, fuente_v,
                             ing, pasos, titulo) = mirar(
                                trabajo, frames, codigo, foto(),
                                lineas, list(faltan), pasada=1)
                            tiempos["vision1"] = round(time.time() - t, 3)
                            fases.append(fase)
                            fuentes.append(fuente_v)
                            aplicar(ing, pasos, titulo)
                    # Visión2 solo para lo concreto que falta
                    # (cantidades/pasos/ingredientes), nunca tras
                    # error/429 de visión1 ni solo por el título.
                    falta_ahora = que_falta(borrador, faltan)
                    concreto = [f for f in falta_ahora if f != "titulo"]
                    if concreto and vision_ok and not all(f.startswith("cantidades de") for f in concreto):  # v155 solo cantidades -> dirigida directa
                        t = time.time()
                        medios = fotogramas(mp4, carpeta, dur, maximo=12,
                                            desplazamiento=0.5,
                                            prefijo="m")
                        if medios:
                            pendientes = (
                                principales_sin_cantidad(borrador)
                                + [n for n in faltan
                                   if n not in principales_sin_cantidad(
                                       borrador)])
                            (fase, _, contadas, fuente_v2,
                             ing, pasos, titulo) = mirar(
                                trabajo, medios, codigo, foto(),
                                lineas, pendientes, pasada=2)
                            tiempos["vision2"] = round(time.time() - t, 3)
                            fases.append(fase)
                            fuentes.append(fuente_v2)
                            aplicar(ing, pasos, titulo)
                            cantidades_contadas |= contadas
                            if contadas:
                                faltan = []
                    # v117: pasada dirigida SOLO a la cantidad
                    # que falta (gesto contado), si pasos/titulo ok.
                    falta3 = que_falta(borrador, faltan)
                    sin_cant = principales_sin_cantidad(borrador)
                    # v157: el titulo generico/ausente NO bloquea la
                    # dirigida (cena DasE5lYM-2r: falta=[titulo,
                    # cantidades] y nunca se conto; el descriptivo
                    # se pone al final). Solo bloquea otro concreto.
                    if sin_cant and vision_ok and all(
                            f.startswith("cantidades de")
                            for f in falta3 if f != "titulo"):
                        t = time.time()
                        medios3 = fotogramas_finales(
                            mp4, carpeta, dur, prefijo="t")
                        if medios3:
                            (fase, _, contadas, fuente_v3,
                             ing, pasos, titulo) = mirar(
                                trabajo, medios3, codigo, foto(),
                                lineas, sin_cant, pasada=3)
                            tiempos["vision3"] = round(
                                time.time() - t, 3)
                            fases.append(fase)
                            fuentes.append(fuente_v3)
                            aplicar(ing, pasos, titulo)
                            cantidades_contadas |= contadas
                            if contadas:
                                faltan = []
                        # v125: el gesto es inconstante (queso rallado
                        # contado en v117, no en v124). Si sigue
                        # faltando solo cantidad, segunda mirada
                        # dirigida con otros fotogramas.
                        sin_cant = principales_sin_cantidad(borrador)
                        if sin_cant and vision_ok:
                            medios4 = fotogramas_finales(
                                mp4, carpeta, dur, prefijo="u",
                                desplazamiento=0.04)
                            if medios4:
                                (fase, _, contadas, fuente_v3,
                                 ing, pasos, titulo) = mirar(
                                    trabajo, medios4, codigo, foto(),
                                    lineas, sin_cant, pasada=3)
                                fases.append(fase)
                                fuentes.append(fuente_v3)
                                aplicar(ing, pasos, titulo)
                                cantidades_contadas |= contadas
                                if contadas:
                                    faltan = []
                    # v174 (logs 04:12/04:20 DUso/DUxy): join(30)
                    # abandonaba la portada, el trabajo terminaba,
                    # TemporaryDirectory borraba video.mp4 y el hilo
                    # moria con "No such file" -> sin foto. La
                    # portada se espera SIEMPRE dentro de la carpeta
                    # temporal; ver-pasos acota cada proveedor.
                    hilo_p.join(timeout=240)
                    if hilo_p.is_alive():
                        log(trabajo.get("id","?"),"portada",
                            "sigue-tras-240s-esperando")
                        hilo_p.join()
                except Exception as e:
                    fases.append({"fase": "video",
                                  "motivo": "no he podido leer el vídeo "
                                            "en servidor: "
                                            + sin_urls(e)})
    # Saneado final: basura fuera y un solo ejemplar por
    # ingrediente (v116), venga de donde venga.
    # v181: pasos disfrazados de ingrediente (DQ2) pasan a pasos.
    _prep = [i for i in borrador["ingredientes"]
             if es_linea_preparacion(i)]
    if _prep:
        borrador["ingredientes"] = [
            i for i in borrador["ingredientes"]
            if not es_linea_preparacion(i)]
        fusionar(borrador["pasos"], _prep)
    # v184: el plato no es ingrediente de si mismo («salsa
    # kebab, un chorro sobre el wrap (contado)» en Salsa Kebab).
    _tt = nucleo(borrador.get("titulo") or "")
    if len(_tt) >= 2:
        borrador["ingredientes"] = [
            i for i in borrador["ingredientes"]
            if not (_tt <= nucleo(i)
                    and re.search(r"chorro|contado", i, re.I))]
    borrador["ingredientes"] = deduplicar_ingredientes(
        borrador["ingredientes"])
    if DECISIONES_FUSION:
        pegadas = [d for d in DECISIONES_FUSION
                   if d.startswith("cantidad de")]
        fases.append({"fase": "fusion",
                      "motivo": "ingredientes fusionados sin "
                                "duplicados"
                                + (": " + "; ".join(pegadas[:3])
                                   if pegadas else "")})
        DECISIONES_FUSION.clear()
    borrador["pasos"] = sanear(borrador["pasos"], maximo=40)
    # v189: titulo-relato («Kinder bueno Gigante, mi segundo gran
    # viral...») -> el plato antes de la coma, literal de la fuente.
    _coma = str(borrador.get("titulo") or "").find(",")
    if _coma > 0:
        _antes = borrador["titulo"][:_coma].strip()
        _despues = borrador["titulo"][_coma + 1:].strip().lower()
        if 2 <= len(_antes.split()) <= 6 and re.match(
                r"(mi|la receta|el plato|una receta|un plato|os |te |se |es |fue|viral)",
                _despues):
            borrador["titulo"] = _antes
    borrador["titulo"] = normalizar_titulo_plato(
        borrador.get("titulo", ""))
    log(trabajo.get("id", "?"), "titulo_final", borrador.get("titulo", ""),
        "ing", len(borrador.get("ingredientes") or []),
        "pasos", len(borrador.get("pasos") or []),
        borrador.get("ingredientes"))
    # v156: gancho generico o sin titulo -> descriptivo de lo visto.
    if (not borrador["titulo"] or borrador["titulo"].lower().startswith("receta de @")
            or es_titulo_generico(borrador["titulo"])):
        descriptivo = titulo_descriptivo(
            borrador["ingredientes"], borrador["pasos"])
        if descriptivo:
            borrador["titulo"] = descriptivo
            fases.append({"fase": "titulo",
                          "motivo": "la publicación no nombra el plato; "
                                    "título descriptivo de lo visto: "
                                    + descriptivo})
    falta = que_falta(borrador, faltan)
    # v165 (Yani 02:01 «se suben sin foto principal»): lista exige
    # fotograma del plato data:; og/vacia = falta honesta, no se
    # guarda como completa ni entra en cache.
    if not str(borrador.get("miniatura") or "").startswith("data:image/"):
        falta = list(falta) + ["foto principal del plato"]
    lista = not falta
    motivo = ""
    if not lista:
        motivos = [f["motivo"] for f in fases
                   if "faltando" in f["motivo"]
                   or "copyright_blocked" in f["motivo"]
                   or "no he podido" in f["motivo"]
                   or "no ha dejado" in f["motivo"]
                   or "sin narración" in f["motivo"]]
        motivo = "; ".join(motivos)
        detalle_falta = "Sigue faltando: " + ", ".join(falta) + "."
        motivo = (motivo + " " + detalle_falta).strip() if motivo \
            else detalle_falta
    tiempos["total"] = round(time.time() - t0, 3)
    # Tiempos por fase a stdout (sin tokens/emails/URLs). En
    # paralelo, ocr+audio+vision1 se solapan: total es el reloj.
    log(trabajo.get("id", "?"), "tiempos",
        " ".join(f"{k}={tiempos[k]}s" for k in
                 ("descripcion", "descarga", "fotogramas", "ocr",
                  "audio", "vision1", "vision2", "vision3", "portada",
                  "total")
                 if k in tiempos),
        "estado", "lista" if lista else "falta_algo")
    return {"estado": "lista" if lista else "falta_algo",
            "borrador": borrador, "fases": fases, "motivo": motivo,
            "fuentes": fuentes,
            "cantidades_contadas": cantidades_contadas,
            "faltan_cantidades": faltan,
            "tiempos": tiempos,
            "segundos": tiempos["total"]}


def purgar():
    ahora = time.time()
    with cerrojo:
        for tid in [t for t, j in trabajos.items()
                    if j.get("_terminado")
                    and ahora - j["_terminado"] > CADUCA_TERMINADO]:
            del trabajos[tid]


def posicion(tid):
    with cerrojo:
        trabajo = trabajos.get(tid)
        if not trabajo or trabajo["estado"] != "en_cola":
            return 0
        return cola.index(tid) + 1 if tid in cola else 0


def vista_publica(trabajo):
    """Sin token, sin email, sin mp4_url: solo el contrato."""
    return {
        "id": trabajo["id"],
        "estado": trabajo["estado"],
        "posicion": posicion(trabajo["id"]),
        "borrador": trabajo.get("borrador") or {
            "titulo": trabajo.get("titulo", ""),
            "autor": trabajo.get("autor", ""),
            "ingredientes": [i for i in trabajo.get("ingredientes", [])
                             if ingrediente_sustancioso(i)],
            "pasos": trabajo.get("pasos", [])},
        "fases": trabajo.get("fases", []),
        "tiempos": trabajo.get("tiempos", {}),
        "segundos": trabajo.get("segundos"),
        "motivo": trabajo.get("motivo", ""),
        "fuentes": trabajo.get("fuentes", []),
        "cantidades_contadas": bool(trabajo.get("cantidades_contadas")),
        "faltan_cantidades": trabajo.get("faltan_cantidades", []),
    }


def bucle():
    while True:
        purgar()
        with cerrojo:
            tid = cola.pop(0) if cola else None
        if not tid:
            time.sleep(0.2)
            continue
        with semaforo:
            espera_cola = 0.0
            with cerrojo:
                if tid not in trabajos:
                    continue
                trabajos[tid]["estado"] = "leyendo"
                trabajo = dict(trabajos[tid])
                espera_cola = round(
                    time.time() - trabajo.get("_encolado", time.time()), 3)
            try:
                resultado = procesar(trabajo)
            except Exception as e:
                resultado = {"estado": "error",
                             "motivo": "error interno leyendo la "
                                       "receta: " + sin_urls(e),
                             "fases": [], "fuentes": [],
                             "cantidades_contadas": False,
                             "faltan_cantidades": [],
                             "borrador": {
                                 "titulo": trabajo.get("titulo", ""),
                                 "autor": trabajo.get("autor", ""),
                                 "ingredientes": trabajo.get(
                                     "ingredientes", []),
                                 "pasos": trabajo.get("pasos", [])}}
            if isinstance(resultado.get("tiempos"), dict):
                resultado["tiempos"]["cola"] = espera_cola
            # Antes de borrar el token: persistir en caché compartida
            # aunque el móvil no recoja el resultado (v114).
            resultado["cache_guardada"] = guardar_en_cache(
                trabajo, resultado)
            with cerrojo:
                if tid in trabajos:
                    trabajos[tid].update(resultado)
                    trabajos[tid]["_terminado"] = time.time()
                    # El token y la URL firmada mueren con el trabajo;
                    # la huella se queda (solo RAM) para sondear el
                    # resultado hasta la purga de los 30 minutos.
                    trabajos[tid]["_token"] = ""
                    trabajos[tid]["_apikey"] = ""
                    trabajos[tid]["mp4_url"] = ""
            log(tid, resultado["estado"], "espera_cola", f"{espera_cola}s")


# ---------------------------------------------------------------- HTTP
class Manejador(BaseHTTPRequestHandler):
    def _cors(self):
        origen = self.headers.get("Origin", "")
        if origen == ORIGEN_OK or ORIGEN_LOCAL.match(origen):
            self.send_header("Access-Control-Allow-Origin", origen)
            self.send_header("Vary", "Origin")

    def _json(self, codigo_http, datos):
        cuerpo = json.dumps(datos, ensure_ascii=False).encode()
        self.send_response(codigo_http)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(cuerpo)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(cuerpo)

    def _error(self, error):
        http, codigo, detalle = error
        return self._json(http, {"error": codigo, "detalle": detalle})

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Allow-Methods",
                         "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers",
                         "authorization, apikey, content-type, "
                         "x-namnam-modo, x-trabajador-secreto")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        ruta = urlparse(self.path).path
        if ruta == "/salud":
            return self._json(200, {"ok": True,
                                    "servicio": "trabajador-namnam"})
        m = re.match(r"/trabajos/([\w-]+)$", ruta)
        if not m:
            return self._json(404, {"error": "ruta-no-encontrada",
                                    "detalle": "Ruta no encontrada."})
        # Sondeo instantáneo: huella del JWT contra la guardada al
        # encolar. Sin llamada a Supabase, sin revalidar sesión:
        # bajo carga OCR esto responde en milisegundos (v109 la
        # revalidación de 20 s hacía abandonar a la app).
        auth = self.headers.get("authorization", "")
        token = auth[7:].strip() if auth.lower().startswith("bearer ") \
            else ""
        secreto = self.headers.get("x-trabajador-secreto", "")
        if token:
            huella = hashlib.sha256(token.encode()).hexdigest()
        elif SECRETO and secreto \
                and hmac.compare_digest(secreto, SECRETO):
            huella = huella_interno()
        else:
            return self._json(401, {
                "error": "sin-sesion",
                "detalle": "Para importar necesitas tu cuenta ÑamÑam."})
        purgar()
        with cerrojo:
            trabajo = trabajos.get(m.group(1))
            propio = bool(trabajo and trabajo.get("_huella")
                          and hmac.compare_digest(
                              trabajo["_huella"], huella))
            vista = vista_publica(trabajo) if propio else None
        if not vista:
            # Ajeno, purgado, inexistente o JWT que no es el que
            # encoló: misma respuesta, sin pistas ni datos.
            return self._json(404, {
                "error": "trabajo-perdido",
                "detalle": "Este trabajo ya no está en el servidor "
                           "(los terminados se borran a los 30 "
                           "minutos). Vuelve a importar la receta."})
        return self._json(200, vista)

    def do_POST(self):
        if urlparse(self.path).path == "/portada":
            return self._portada()
        if urlparse(self.path).path != "/trabajos":
            return self._json(404, {"error": "ruta-no-encontrada",
                                    "detalle": "Ruta no encontrada."})
        largo = int(self.headers.get("Content-Length", 0) or 0)
        if largo > MAX_CUERPO:
            return self._json(413, {"error": "cuerpo-grande",
                                    "detalle": "La petición es "
                                               "demasiado grande."})
        try:
            datos = json.loads(self.rfile.read(largo) or b"{}")
            if not isinstance(datos, dict):
                raise ValueError
        except ValueError:
            return self._json(400, {"error": "json",
                                    "detalle": "El cuerpo no es JSON "
                                               "válido."})
        modo = str(datos.get("modo")
                   or self.headers.get("x-namnam-modo") or "una").lower()
        if modo not in ("una", "masiva", "coleccion"):
            modo = "una"
        cuenta, error = autenticar(self.headers, modo)
        if error:
            return self._error(error)
        url = str(datos.get("url") or "").strip()[:500]
        mp4_url = str(datos.get("mp4_url") or "").strip()
        if not shortcode(url) and not (url.startswith("https://")
                                       and host_ok(mp4_url)):
            return self._json(400, {
                "error": "url-no-valida",
                "detalle": "Ese enlace no es un reel, publicación o "
                           "vídeo de Instagram que pueda leer."})
        purgar()
        with cerrojo:
            activos = [j for j in trabajos.values()
                       if j["estado"] in ("en_cola", "leyendo")]
            mios = [j for j in activos
                    if j["_owner"] == cuenta["email"]]
            # v155: mismo enlace ya activo del mismo usuario =
            # mismo trabajo (logs 2026-12-27: tequenos/cena
            # encolados dos veces, posiciones 1-3, >1 min).
            for j in mios:
                if j.get("url") == url:
                    log(j["id"], "duplicado_devuelto")
                    return self._json(202, {"id": j["id"],
                        "estado": j["estado"],
                        "posicion": posicion(j["id"])})
            tope = TOPE_ACTIVOS_PREMIUM if cuenta["es_premium"] \
                else TOPE_ACTIVOS_GRATIS
            if len(mios) >= tope:
                return self._json(429, {
                    "error": "tope-trabajos",
                    "detalle": f"Ya tienes {len(mios)} recetas en cola "
                               f"o leyéndose (tope {tope} para tu "
                               "cuenta). Espera a que terminen."})
            if len(activos) >= TOPE_COLA_GLOBAL:
                return self._json(429, {
                    "error": "cola-llena",
                    "detalle": "La cola del servidor está llena ahora "
                               "mismo. Reinténtalo dentro de un rato."})
            tid = hashlib.sha256(
                f"{cuenta['email']}{url}{time.time()}".encode()
            ).hexdigest()[:16]
            trabajos[tid] = {
                "id": tid, "estado": "en_cola", "url": url,
                "modo": modo,
                "titulo": str(datos.get("titulo") or "")[:200],
                "autor": str(datos.get("autor") or "")[:100],
                "ingredientes": sanear(datos.get("ingredientes")),
                "pasos": sanear(datos.get("pasos"), maximo=40),
                "faltan_cantidades": sanear(
                    datos.get("faltan_cantidades"), maximo=20),
                "mp4_url": mp4_url if host_ok(mp4_url) else "",
                "video_bloqueado": bool(datos.get("video_bloqueado")),
                "_owner": cuenta["email"],
                "_huella": cuenta["huella"],
                "_encolado": time.time(),
                "_token": cuenta["token"], "_apikey": cuenta["apikey"],
                "_terminado": 0,
            }
            cola.append(tid)
            pos = len(cola)
        log(tid, "en_cola", "posicion", pos, "modo", modo)
        return self._json(202, {"id": tid, "estado": "en_cola",
                                "posicion": pos})

    def _portada(self):
        """v139: solo la portada plato-final de un reel (backfill
        de recetas ya guardadas con og:image+play). Sesion valida,
        modo una; no crea trabajo ni toca la cola."""
        largo = int(self.headers.get("Content-Length", 0) or 0)
        if largo > MAX_CUERPO:
            return self._json(413, {"error": "cuerpo-grande",
                                    "detalle": "La petición es "
                                               "demasiado grande."})
        try:
            datos = json.loads(self.rfile.read(largo) or b"{}")
            if not isinstance(datos, dict):
                raise ValueError
        except ValueError:
            return self._json(400, {"error": "json",
                                    "detalle": "El cuerpo no es JSON "
                                               "válido."})
        cuenta, error = autenticar(self.headers, "una")
        if error:
            # v166: v165 no dejo log si la sesion fallaba; imposible
            # distinguir "no llego" de "auth rechazada".
            log(f"portada auth-error {error[1]}")
            return self._error(error)
        url = str(datos.get("url") or "").strip()[:500]
        codigo = shortcode(url)
        log(f"portada {codigo} inicio")
        if not codigo:
            return self._json(400, {
                "error": "url-no-valida",
                "detalle": "Ese enlace no es un reel, publicación o "
                           "vídeo de Instagram que pueda leer."})
        # v140: la app pasa el MP4 ya resuelto por importar-receta
        # (como en /trabajos); el embed publico solo es reserva,
        # porque puede venir sin video_url (probado 2026-12-26).
        mp4_app = str(datos.get("mp4_url") or "").strip()[:2000]
        try:
            if mp4_app and host_ok(mp4_app):
                fuente, mp4_url, portada_https = "app", mp4_app, ""
            else:
                fuente, mp4_url, portada_https = resolver_mp4(
                    url, codigo)
            if not mp4_url:
                log(f"portada {codigo} sin-video fuente={fuente}")
                return self._json(422, {
                    "error": "sin-video",
                    "detalle": "Instagram no ha dejado leer el "
                               "vídeo esta vez (sin MP4 en el "
                               "embed público y sin MP4 de la "
                               "función de importación)."})
            with tempfile.TemporaryDirectory() as tmp:
                carpeta = Path(tmp)
                mp4 = carpeta / "video.mp4"
                if fuente == "fixture-local":
                    mp4 = Path(mp4_url)
                else:
                    descargar(mp4_url, mp4)
                mini, origen = portada_receta_info(
                    mp4, carpeta, duracion(mp4), portada_https,
                    cuenta.get("token",""), cuenta.get("apikey",""),
                    "una", codigo)  # v175: codigo tambien aqui
            if not mini:
                log(f"portada {codigo} sin-portada fuente={fuente}")
                return self._json(422, {
                    "error": "sin-portada",
                    "detalle": "No he podido sacar una foto del "
                               "plato final de este vídeo."})
            log(f"portada {codigo} ok origen={origen} "
                f"fuente={fuente} len={len(mini)}")
            return self._json(200, {"ok": True, "miniatura": mini,
                                    "origen": origen})
        except Exception as e:
            log(f"portada {codigo} fallo {sin_urls(e)[:160]}")
            return self._json(502, {
                "error": "portada-fallo",
                "detalle": "No he podido sacar la foto del plato "
                           "final: " + sin_urls(e)})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    puerto = int(os.environ.get("PORT", os.environ.get("PUERTO", "8791")))
    for _ in range(2): threading.Thread(target=bucle, daemon=True).start()  # v155 paralelo
    log(f"escuchando en :{puerto}")
    servidor = ThreadingHTTPServer(("0.0.0.0", puerto), Manejador)
    servidor.daemon_threads = True
    servidor.serve_forever()
