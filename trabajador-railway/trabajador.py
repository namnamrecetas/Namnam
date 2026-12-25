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
descripción completa -> lista sin descargar; si no, MP4 (mp4_url
de lista blanca o embed público), fotogramas con ffmpeg, OCR
tesseract spa+eng, audio (oir-receta) y visión (ver-pasos).

Orden OCR -> audio -> visión a propósito para ahorrar cuota:
el audio suele traer pasos y cantidades dichos (recetas con
narración) y es más barato que visión; la visión queda para lo
que ni la pantalla ni la voz dicen (recetas sin narración), y la
segunda pasada de visión solo si tras todo lo anterior sigue
faltando algo y la primera no falló. Nunca se reintenta visión
tras un 429 (tope 60/día compartido).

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
# hash(token) -> (email, caduca): solo para no golpear /auth/v1/user
# en cada sondeo; el token en sí no se guarda aquí.
cache_sesion = {}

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
    """Gancho, precio o palabra genérica en mayúsculas sin cantidad."""
    t = (linea or "").strip()
    if not t or GANCHO.search(t) or PRECIO.search(t):
        return True
    palabras = t.split()
    if len(palabras) == 1 and t == t.upper() and len(t) >= 3 \
            and not CANTIDAD.search(t):
        return True
    return False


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
def autenticar(cabeceras, modo, usar_cache=False):
    """Devuelve (cuenta, error) donde error=(http, codigo, detalle).

    cuenta: {email, es_admin, es_premium, token, apikey, interno}
    El token solo viaja en memoria hacia ver-pasos/oir-receta.
    """
    secreto = cabeceras.get("x-trabajador-secreto", "")
    auth = cabeceras.get("authorization", "")
    token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
    if not token and SECRETO and secreto \
            and hmac.compare_digest(secreto, SECRETO):
        return {"email": "__interno__", "es_admin": True,
                "es_premium": True, "token": "", "apikey": "",
                "interno": True}, None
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
    email = ""
    if usar_cache:
        with cerrojo:
            guardado = cache_sesion.get(huella)
        if guardado and guardado[1] > time.time():
            email = guardado[0]
    if not email:
        estado, datos = peticion(
            SUPABASE + "/auth/v1/user",
            cabeceras={"apikey": apikey,
                       "Authorization": "Bearer " + token}, timeout=20)
        if estado == 200:
            try:
                email = str(json.loads(datos).get("email") or "").lower()
            except ValueError:
                email = ""
        if not email:
            return None, (401, "sesion-no-valida",
                          "Tu sesión no se ha podido comprobar. Entra "
                          "otra vez en tu cuenta ÑamÑam.")
        with cerrojo:
            cache_sesion[huella] = (email, time.time() + 60)
    es_admin = email == ADMIN_EMAIL
    es_premium = es_admin
    if not es_admin and not usar_cache:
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
    if modo in ("masiva", "coleccion") and not es_premium and not usar_cache:
        return None, (403, "premium-masiva",
                      "Esto es Premium 👑 La importación masiva y de "
                      "colecciones es para cuentas Premium. Con tu "
                      "cuenta puedes importar de una en una, dentro "
                      "de tus 5 ÑAMs.")
    return {"email": email, "es_admin": es_admin,
            "es_premium": es_premium, "token": token,
            "apikey": apikey, "interno": False}, None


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
                        trozo = r.read(1 << 20)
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
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args],
                   check=True, timeout=timeout)


def duracion(mp4):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "csv=p=0", str(mp4)], capture_output=True, text=True)
    try:
        return float(out.stdout.strip())
    except ValueError:
        return 0.0


def fotogramas(mp4, carpeta, dur, maximo=20, desplazamiento=0.0,
               prefijo="f"):
    """Hasta `maximo` fotogramas 384px repartidos; con desplazamiento
    (pasada 2 de visión) caen en los puntos medios de la pasada 1.
    Devuelve [(ruta, segundo_aprox)]."""
    paso = max(1.0, dur / maximo) if dur else 2.0
    args = []
    if desplazamiento:
        args += ["-ss", f"{paso * desplazamiento:.2f}"]
    args += ["-i", str(mp4), "-vf", f"fps=1/{paso:.2f},scale=384:-2",
             "-frames:v", str(maximo), "-q:v", "4",
             str(carpeta / f"{prefijo}%03d.jpg")]
    ffmpeg(*args)
    rutas = sorted(carpeta.glob(f"{prefijo}*.jpg"))[:maximo]
    base = paso * desplazamiento
    return [(r, round(base + i * paso)) for i, r in enumerate(rutas)]


def ocr(frames):
    lineas = []
    if os.environ.get("RAPIDOCR"):
        try:
            from rapidocr_onnxruntime import RapidOCR
            motor = RapidOCR()
            for f, _ in frames:
                resultado, _ = motor(str(f))
                for _, texto, conf in (resultado or []):
                    if conf > 0.6 and len(texto.strip()) > 2:
                        lineas.append(texto.strip())
            return lineas, "rapidocr"
        except Exception as e:
            return [], f"rapidocr falló: {sin_urls(e)}"
    if shutil.which("tesseract"):
        for f, _ in frames:
            out = subprocess.run(
                ["tesseract", str(f), "stdout", "-l", "spa+eng"],
                capture_output=True, text=True, timeout=60)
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
def que_falta(borrador, faltan_cantidades):
    falta = []
    if not borrador["ingredientes"]:
        falta.append("ingredientes")
    if len(borrador["pasos"]) < 2:
        falta.append("pasos")
    if faltan_cantidades:
        falta.append("cantidades de " + ", ".join(faltan_cantidades[:4]))
    return falta


def actualizar_cantidades(faltan, ingredientes):
    """Quita de pendientes lo que ya llegó con cantidad escrita/dicha."""
    quedan = []
    for nombre in faltan:
        clave = nombre.lower()
        if any(clave in i.lower() and CANTIDAD.search(i)
               for i in ingredientes):
            continue
        quedan.append(nombre)
    return quedan


def escuchar(trabajo, mp4, carpeta, codigo, borrador, faltan):
    """Fase audio. Devuelve (fase, fuentes_extra). oir-receta responde
    NDJSON {ok, texto, motivo, pasos[]} con x-namnam-pasos: 1."""
    falta_antes = que_falta(borrador, faltan)
    if FIXTURES and codigo:
        local = Path(FIXTURES) / f"{codigo}-whisper-small.json"
        if local.exists():
            segs = json.loads(local.read_text())
            dichos = [s["text"].strip() for s in segs]
            ing, pasos = clasificar(dichos, audio=True)
            fusionar(borrador["ingredientes"], ing)
            fusionar(borrador["pasos"], pasos)
            return ({"fase": "audio",
                     "motivo": f"transcripción local de prueba: "
                               f"{len(dichos)} frases"}, "audio:fixture")
    wav = carpeta / "audio.wav"
    try:
        ffmpeg("-i", str(mp4), "-vn", "-ac", "1", "-ar", "16000",
               "-t", "120", str(wav))
    except Exception:
        return ({"fase": "audio",
                 "motivo": "no se ha podido extraer audio del vídeo; "
                           "siguen faltando " + " y ".join(falta_antes)},
                "audio:sin-audio")
    cmd = os.environ.get("WHISPER_CMD", "")
    if cmd:
        salida = carpeta / "transcripcion.json"
        subprocess.run(cmd.format(wav=wav, json=salida), shell=True,
                       check=True, timeout=600)
        datos = json.loads(salida.read_text())
        segs = datos if isinstance(datos, list) else datos.get("segments", [])
        dichos = [s["text"].strip() for s in segs]
        ing, pasos = clasificar(dichos, audio=True)
        fusionar(borrador["ingredientes"], ing)
        fusionar(borrador["pasos"], pasos)
        return ({"fase": "audio",
                 "motivo": f"transcripción local: {len(dichos)} frases"},
                "audio:whisper-local")
    if not trabajo.get("_token"):
        return ({"fase": "audio",
                 "motivo": "sin sesión de usuario no puedo llamar a "
                           "oir-receta; siguen faltando "
                           + " y ".join(falta_antes)}, "audio:sin-sesion")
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
                f"audio:error-{error}")
    texto = str(resp.get("texto") or "").strip()
    pasos = resp.get("pasos") if isinstance(resp.get("pasos"), list) else []
    ing, pasos_clasificados = clasificar(
        [f.strip() for f in re.split(r"(?<=[.!?])\s+", texto) if f.strip()],
        audio=True)
    fusionar(borrador["ingredientes"], ing)
    fusionar(borrador["pasos"], pasos or pasos_clasificados)
    if not texto:
        motivo = ("el vídeo no tiene narración audible (sin-voz); "
                  "siguen faltando " + " y ".join(falta_antes))
    else:
        motivo = (f"audio escuchado: {len(pasos or pasos_clasificados)} "
                  f"pasos dichos, {len(ing)} ingredientes dichos")
    return {"fase": "audio", "motivo": motivo}, "audio:oir-receta"


def mirar(trabajo, frames, codigo, borrador, ocr_lineas, faltan,
          pasada):
    """Fase visión (ver-pasos). Devuelve (fase, ok, contadas, fuente).
    ok=False si la llamada falló (incluido 429: no se reintenta)."""
    nombre = "vision" if pasada == 1 else "vision2"
    falta_antes = que_falta(borrador, faltan)
    if not trabajo.get("_token"):
        return ({"fase": nombre,
                 "motivo": "sin sesión de usuario no puedo llamar a "
                           "ver-pasos; siguen faltando "
                           + " y ".join(falta_antes)}, False, False,
                f"{nombre}:sin-sesion")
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
            "faltan_pasos": len(borrador["pasos"]) < 2,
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
                f"{nombre}:error-{error}")
    pasos = []
    for p in resp.get("pasos") or []:
        texto = p.get("texto") if isinstance(p, dict) else p
        if texto:
            pasos.append(str(texto))
    ing = [str(i) for i in (resp.get("ingredientes") or [])]
    fusionar(borrador["pasos"], pasos)
    fusionar(borrador["ingredientes"], ing)
    contadas = bool(resp.get("cantidades_contadas"))
    motivo = (f"fotogramas mirados (pasada {pasada}): {len(pasos)} "
              f"pasos vistos, {len(ing)} ingredientes vistos"
              + (", cantidades contadas de lo visible" if contadas else ""))
    return {"fase": nombre, "motivo": motivo}, True, contadas, \
        f"{nombre}:ver-pasos"


# ---------------------------------------------------------------- procesado
def procesar(trabajo):
    t0 = time.time()
    codigo = shortcode(trabajo["url"])
    borrador = {"titulo": trabajo.get("titulo", ""),
                "autor": trabajo.get("autor", ""),
                "ingredientes": sanear(trabajo.get("ingredientes")),
                "pasos": sanear(trabajo.get("pasos"), maximo=40)}
    faltan = sanear(trabajo.get("faltan_cantidades"), maximo=20)
    faltan = actualizar_cantidades(faltan, borrador["ingredientes"])
    fases, fuentes = [], []
    cantidades_contadas = False
    if not que_falta(borrador, faltan):
        fases.append({"fase": "descripcion",
                      "motivo": "la descripción ya trae ingredientes, "
                                "pasos y cantidades; no hace falta "
                                "descargar el vídeo"})
        fuentes.append("descripcion:completa")
    else:
        with tempfile.TemporaryDirectory() as tmp:
            carpeta = Path(tmp)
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
            else:
                fuentes.append(f"mp4:{fuente}")
                try:
                    mp4 = carpeta / "video.mp4"
                    if fuente == "fixture-local":
                        mp4 = Path(mp4_url)
                    else:
                        descargar(mp4_url, mp4)
                    dur = duracion(mp4)
                    frames = fotogramas(mp4, carpeta, dur, maximo=20)
                    lineas, via_ocr = ocr(frames)
                    fuentes.append(f"ocr:{via_ocr}({len(lineas)} líneas)")
                    ing, pasos = clasificar(lineas)
                    fusionar(borrador["ingredientes"], ing)
                    fusionar(borrador["pasos"], pasos)
                    faltan = actualizar_cantidades(
                        faltan, borrador["ingredientes"])
                    fases.append({"fase": "ocr",
                                  "motivo": (f"texto en pantalla leído "
                                             f"con {via_ocr}: "
                                             f"{len(lineas)} líneas, "
                                             f"{len(ing)} ingredientes, "
                                             f"{len(pasos)} pasos"
                                             if lineas or via_ocr in
                                             ("tesseract", "rapidocr")
                                             else "sin OCR en servidor: "
                                                  "no se ha leído texto "
                                                  "en pantalla")})
                    # OCR -> audio -> visión1 -> visión2 (cuota, arriba).
                    if que_falta(borrador, faltan):
                        fase, fuente_audio = escuchar(
                            trabajo, mp4, carpeta, codigo, borrador,
                            faltan)
                        fases.append(fase)
                        fuentes.append(fuente_audio)
                        faltan = actualizar_cantidades(
                            faltan, borrador["ingredientes"])
                    vision_ok = False
                    if que_falta(borrador, faltan) and frames:
                        muestra = frames if len(frames) <= 12 else [
                            frames[round(i * (len(frames) - 1) / 11)]
                            for i in range(12)]
                        fase, vision_ok, contadas, fuente_v = mirar(
                            trabajo, muestra, codigo, borrador, lineas,
                            faltan, pasada=1)
                        fases.append(fase)
                        fuentes.append(fuente_v)
                        cantidades_contadas |= contadas
                        if contadas:
                            faltan = []
                        faltan = actualizar_cantidades(
                            faltan, borrador["ingredientes"])
                    if que_falta(borrador, faltan) and vision_ok:
                        # Solo si la pasada 1 respondió (aunque se
                        # abstuviera); tras error/429 no se quema más.
                        medios = fotogramas(mp4, carpeta, dur, maximo=12,
                                            desplazamiento=0.5,
                                            prefijo="m")
                        if medios:
                            fase, _, contadas, fuente_v2 = mirar(
                                trabajo, medios, codigo, borrador,
                                lineas, faltan, pasada=2)
                            fases.append(fase)
                            fuentes.append(fuente_v2)
                            cantidades_contadas |= contadas
                            if contadas:
                                faltan = []
                            faltan = actualizar_cantidades(
                                faltan, borrador["ingredientes"])
                except Exception as e:
                    fases.append({"fase": "video",
                                  "motivo": "no he podido leer el vídeo "
                                            "en servidor: "
                                            + sin_urls(e)})
    falta = que_falta(borrador, faltan)
    lista = len(borrador["ingredientes"]) >= 1 \
        and len(borrador["pasos"]) >= 2
    motivo = ""
    if not lista or faltan:
        motivos = [f["motivo"] for f in fases
                   if "faltando" in f["motivo"]
                   or "copyright_blocked" in f["motivo"]
                   or "no he podido" in f["motivo"]
                   or "no ha dejado" in f["motivo"]
                   or "sin narración" in f["motivo"]]
        motivo = "; ".join(motivos) or (
            "no se han leído " + " ni ".join(falta)
            + " en la descripción, la pantalla ni el audio")
    return {"estado": "lista" if lista else "falta_algo",
            "borrador": borrador, "fases": fases, "motivo": motivo,
            "fuentes": fuentes,
            "cantidades_contadas": cantidades_contadas,
            "faltan_cantidades": faltan,
            "segundos": round(time.time() - t0, 1)}


def purgar():
    ahora = time.time()
    with cerrojo:
        for tid in [t for t, j in trabajos.items()
                    if j.get("_terminado")
                    and ahora - j["_terminado"] > CADUCA_TERMINADO]:
            del trabajos[tid]
        for huella in [h for h, (_, caduca) in cache_sesion.items()
                       if caduca <= ahora]:
            del cache_sesion[huella]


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
            "ingredientes": trabajo.get("ingredientes", []),
            "pasos": trabajo.get("pasos", [])},
        "fases": trabajo.get("fases", []),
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
            with cerrojo:
                if tid not in trabajos:
                    continue
                trabajos[tid]["estado"] = "leyendo"
                trabajo = dict(trabajos[tid])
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
            with cerrojo:
                if tid in trabajos:
                    trabajos[tid].update(resultado)
                    trabajos[tid]["_terminado"] = time.time()
                    # El token y la URL firmada mueren con el trabajo.
                    trabajos[tid]["_token"] = ""
                    trabajos[tid]["_apikey"] = ""
                    trabajos[tid]["mp4_url"] = ""
            log(tid, resultado["estado"])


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
        cuenta, error = autenticar(self.headers, "una", usar_cache=True)
        if error:
            return self._error(error)
        purgar()
        with cerrojo:
            trabajo = trabajos.get(m.group(1))
            propio = trabajo and trabajo["_owner"] == cuenta["email"]
            vista = vista_publica(trabajo) if propio else None
        if not vista:
            # Ajeno, purgado o inexistente: misma respuesta, sin pistas.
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
