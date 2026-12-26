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
import base64, hashlib, hmac, json, os, re, shutil, subprocess, sys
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
CADUCA_TERMINADO = 30 * 60  # s; después, 404 trabajo-perdido

trabajos = {}
cerrojo = threading.RLock()  # vista_publica->posicion re-entra
cola = []  # FIFO: la posición que se devuelve es la real
semaforo = threading.Semaphore(1)  # Railway free 0.5GB: 1 vídeo cada vez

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
    r"vinagre|zumo de limon|zumo de limón)\b", re.I)
GENERICOS_ING = {"hamburguesas", "hamburguesa", "pizza", "pasta",
                 "ensalada", "sopa", "postre", "receta",
                 "ingredientes", "preparacion", "preparación"}
CANTIDAD_PALABRA = re.compile(
    r"\b(un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|"
    r"diez|once|doce|media|medio|cuarto|chorrito|chorro|pizca|"
    r"punado|puñado|nuez|vaso|taza|cucharada|cucharadita|bloques?|"
    r"pegote|montoncito|poquito|poco|recipiente|lonchas?|fetas?|"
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
DECISIONES_FUSION = []


def nucleo(ingrediente):
    """Palabras del nombre sin cantidades ni artículos, canonicas:
    «200 g de queso rallado» -> {queso, rallado}; «aove» -> {aceite};
    «aceite de» -> {aceite}; «queso rallado al gusto» -> idem."""
    crudo = ingrediente.lower()
    palabras = normalizar(ingrediente).split()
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
    importar-receta: si la app ya resolvió el MP4 lo pasa en mp4_url."""
    if FIXTURES and codigo:
        local = Path(FIXTURES) / f"{codigo}.mp4"
        if local.exists():
            return ("fixture-local", str(local))
    if not codigo:
        return (None, None)
    embed = f"https://www.instagram.com/reel/{codigo}/embed/captioned/"
    req = urllib.request.Request(embed, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        html = r.read(2_000_000).decode("utf-8", "ignore")
    for patron in (r'"video_url":"(https:[^"]+)"',
                   r'property="og:video" content="([^"]+)"'):
        m = re.search(patron, html)
        if m:
            mp4 = m.group(1).replace("\\/", "/").replace("&amp;", "&")
            if host_ok(mp4):
                return ("embed-instagram", mp4)
    return (None, None)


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


def fotogramas_finales(mp4, carpeta, dur, prefijo="t"):
    """v126: el gesto de echar por encima (queso rallado, chorro)
    ocurre en el ultimo tramo, antes del horno/final. Fotogramas
    deterministas en fracciones fijas del montaje completo + cierre (el queso va dentro antes de cerrar, t~13-17s de 56 en DfPsxayR0GX),
    no repartidos por todo el video (precios/supermercado)."""
    if not dur:
        return fotogramas(mp4, carpeta, dur, maximo=12, prefijo=prefijo)
    salida=[]
    for i,frac in enumerate((0.18,0.25,0.32,0.45,0.60,0.75,0.88,0.97)):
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
def ingrediente_sustancioso(linea):
    """Espejo de ingredienteSustancioso (app v109) + ganchos."""
    t = str(linea or "").strip()
    if not t or es_basura(t):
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
    «al gusto» solo cuenta en condimentos."""
    t = str(linea or "").lower()
    if re.search(r"\d", t) or re.search(r"[½¼¾⅓⅔⅛]", t):
        return True
    if CANTIDAD_PALABRA.search(t):
        return True
    if re.search(r"\bpor (bastón|baston|tequeño|tequeno|unidad|"
                 r"pulguita|pastelito|ración|racion|porción|porcion|"
                 r"persona|huevo)\b", t):
        return True
    return "al gusto" in t and es_condimento(t)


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
    if not titulo or es_basura(titulo):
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
        detalle = ("tu sesión caducó esperando en la cola"
                   if error in ("sin-sesion", "sesion-no-valida")
                   else f"oir-receta respondió {error} (HTTP {estado})")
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
    for ruta, segundo in frames[:12]:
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
        detalle = ("tu sesión caducó esperando en la cola"
                   if error in ("sin-sesion", "sesion-no-valida")
                   else f"ver-pasos respondió {error} (HTTP {estado})")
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
            (mini.startswith("https://") and len(mini) <= 500) or (mini.startswith("data:image/") and len(mini) <= 30000)) else ""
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
        ok = estado == 200 and bool(resp.get("ok", True))
        log(trabajo.get("id", "?"), "cache_guardada", ok,
            "http", estado, resp.get("error") or "")
        return ok
    except Exception:
        return False


# v118 backfill puntual: foto/titulo de dos recetas guardadas sin foto.
# Se aplica con el JWT de la administradora en su siguiente importacion
# (RLS propia/admin); el rol de servicio no tiene permiso en recetas.
_BACKFILL_V118 = [('DfPsxayR0GX', 'data:image/jpeg;base64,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', 'Pastelitos de jamón y queso'), ('Dc9IaEVuBrg', 'data:image/jpeg;base64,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', None)]
_backfill_v118_hecho = False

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
    backfill_v118(trabajo)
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
        if titulo and (not borrador["titulo"] or borrador["titulo"].lower().startswith("receta de @")) and not es_basura(titulo):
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
            fuente, mp4_url = None, None
            if trabajo.get("mp4_url") and host_ok(trabajo["mp4_url"]):
                fuente, mp4_url = "app", trabajo["mp4_url"]
            else:
                try:
                    fuente, mp4_url = resolver_mp4(trabajo["url"], codigo)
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
                    try:
                        _mini = carpeta / "miniatura.jpg"
                        ffmpeg("-ss", str(max(0.5, (dur or 4) * 0.6)),
                               "-i", str(mp4), "-frames:v", "1",
                               "-vf", "scale=320:-2", "-q:v", "7",
                               str(_mini))
                        _datos = _mini.read_bytes()
                        if 0 < len(_datos) <= 20000:
                            borrador["miniatura"] = (
                                "data:image/jpeg;base64,"
                                + base64.b64encode(_datos).decode())
                    except Exception:
                        pass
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
                    if concreto and vision_ok:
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
                    if sin_cant and vision_ok and all(
                            f.startswith("cantidades de")
                            for f in falta3):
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
                                mp4, carpeta, dur, prefijo="u")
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
                except Exception as e:
                    fases.append({"fase": "video",
                                  "motivo": "no he podido leer el vídeo "
                                            "en servidor: "
                                            + sin_urls(e)})
    # Saneado final: basura fuera y un solo ejemplar por
    # ingrediente (v116), venga de donde venga.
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
    falta = que_falta(borrador, faltan)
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
                  "audio", "vision1", "vision2", "vision3", "total")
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

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    puerto = int(os.environ.get("PORT", os.environ.get("PUERTO", "8791")))
    threading.Thread(target=bucle, daemon=True).start()
    log(f"escuchando en :{puerto}")
    servidor = ThreadingHTTPServer(("0.0.0.0", puerto), Manejador)
    servidor.daemon_threads = True
    servidor.serve_forever()
