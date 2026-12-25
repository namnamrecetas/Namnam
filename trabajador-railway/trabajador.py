#!/usr/bin/env python3
"""Trabajador servidor de importación Ñam Ñam (prototipo local).

Recibe trabajos ya verificados por la Edge Function (puerta Premium),
resuelve el MP4, lo descarga en servidor, extrae fotogramas y audio
con ffmpeg, lee texto en pantalla (OCR), escucha el audio si hay
transcriptor y mira los pasos si hay visión configurada. Solo
devuelve lo visto, leído o escuchado; si falta algo, motivo real.

Sin dependencias obligatorias: solo stdlib + ffmpeg.
Opcionales por entorno:
  RAPIDOCR=1            usa rapidocr-onnxruntime si está instalado
  WHISPER_CMD="..."     comando con {wav} y {json} para transcribir
  VER_PASOS_URL=...     Edge Function ver-pasos (visión Cloudflare)
  OIR_RECETA_URL=...    Edge Function oir-receta (Whisper Cloudflare)
  SUPABASE_ANON_KEY=... clave publicable para llamar a las funciones
  NAMNAM_FIXTURES=dir   MP4/transcripciones locales por shortcode
                        (pruebas sin quemar cuota)
  TRABAJADOR_SECRETO=.. secreto compartido con la Edge Function
"""
import hashlib, hmac, json, os, re, subprocess, sys, tempfile
import threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

SECRETO = os.environ.get("TRABAJADOR_SECRETO", "")
FIXTURES = os.environ.get("NAMNAM_FIXTURES", "")
MAX_BYTES = 100 * 1024 * 1024
HOSTS_OK = (".cdninstagram.com", ".fbcdn.net")
UA = ("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120 Mobile Safari/537.36")

trabajos = {}
cerrojo = threading.Lock()
cola = []
semaforo = threading.Semaphore(1)  # Railway free 0.5GB: 1 vídeo cada vez, resto en cola

ING = ("aceite sal pimienta queso pollo carne patata papa cebolla ajo "
       "huevo harina leche mantequilla tomate salsa agua azúcar azucar "
       "salchicha ketchup mozzarella mozarella wrap espinaca noodle papas patatas "
       "kaşar mayonez mayonesa pimentón oregano orégano perejil").split()
VERBOS = ("añade agrega agregamos añadimos mezcla cocinamos cocina fríe frie hornea deja dejamos "
          "pon ponemos echa echamos corta bate sirve servimos gratina espolvorea calienta "
          "añadir agregar mezclar cocinar dejar poner echar").split()


def log(*a):
    print("[trabajador]", *a, flush=True)


def shortcode(url):
    m = re.search(r"/(?:reel|p|tv)/([A-Za-z0-9_-]+)", url or "")
    return m.group(1) if m else ""


def host_ok(url):
    h = (urlparse(url).hostname or "").lower()
    return url.startswith("https://") and h.endswith(HOSTS_OK)


def descargar(url, destino, intentos=3):
    """Descarga con reintentos y reanudación por rangos."""
    if not host_ok(url):
        raise ValueError(f"host no permitido: {urlparse(url).hostname}")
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
        except Exception as e:  # red, corte, etc.: reintentar
            ultimo = e
            time.sleep(2 ** i)
    raise RuntimeError(f"descarga falló tras {intentos} intentos: {ultimo}")


def resolver_mp4(url, codigo):
    """Fixture local > embed público de Instagram. saveapi queda en
    importar-receta: el trabajador lo pide solo si la Edge Function
    le pasa mp4_url ya resuelta (no quema cuota por su cuenta)."""
    if FIXTURES:
        local = Path(FIXTURES) / f"{codigo}.mp4"
        if local.exists():
            return ("fixture-local", str(local))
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


def fotogramas(mp4, carpeta, dur):
    paso = max(1.5, dur / 20) if dur else 2.0
    ffmpeg("-i", str(mp4), "-vf", f"fps=1/{paso:.2f},scale=384:-2",
           "-q:v", "4", str(carpeta / "f%03d.jpg"))
    return sorted(carpeta.glob("f*.jpg"))


def ocr(frames):
    """Texto en pantalla: rapidocr si está, tesseract si existe."""
    lineas = []
    if os.environ.get("RAPIDOCR"):
        try:
            from rapidocr_onnxruntime import RapidOCR
            motor = RapidOCR()
            for f in frames:
                resultado, _ = motor(str(f))
                for _, texto, conf in (resultado or []):
                    if conf > 0.6 and len(texto.strip()) > 2:
                        lineas.append(texto.strip())
            return lineas, "rapidocr"
        except Exception as e:
            return [], f"rapidocr falló: {e}"
    import shutil
    if shutil.which("tesseract"):
        for f in frames:
            out = subprocess.run(["tesseract", str(f), "stdout", "-l", "spa+eng"],
                                 capture_output=True, text=True, timeout=60)
            lineas += [l.strip() for l in out.stdout.splitlines()
                       if len(l.strip()) > 2]
        return lineas, "tesseract"
    return [], "sin OCR en servidor"


def transcribir(mp4, carpeta, codigo):
    if FIXTURES:
        local = Path(FIXTURES) / f"{codigo}-whisper-small.json"
        if local.exists():
            segs = json.loads(local.read_text())
            return [s["text"].strip() for s in segs], "fixture-whisper"
    wav = carpeta / "audio.wav"
    try:
        ffmpeg("-i", str(mp4), "-vn", "-ac", "1", "-ar", "16000",
               "-t", "120", str(wav))
    except Exception:
        return [], "sin audio extraíble"
    cmd = os.environ.get("WHISPER_CMD", "")
    if cmd:
        salida = carpeta / "transcripcion.json"
        subprocess.run(cmd.format(wav=wav, json=salida), shell=True,
                       check=True, timeout=600)
        datos = json.loads(salida.read_text())
        segs = datos if isinstance(datos, list) else datos.get("segments", [])
        return [s["text"].strip() for s in segs], "whisper-local"
    if os.environ.get("OIR_RECETA_URL"):
        return [], "oir-receta: pendiente de conectar en despliegue"
    return [], "sin transcriptor configurado"


def clasificar(lineas, audio=False):
    """Ingredientes y pasos literales; nada inferido.

    Audio: cada frase con verbo de cocina es un paso dicho tal cual;
    los ingredientes se extraen de patrones literales («un chorrito
    de X», «agregamos las Y», «espolvoreamos Z»).
    Pantalla: línea corta con alimento conocido = ingrediente;
    línea con verbo = paso escrito.
    """
    ing, pasos, vistos = [], [], set()

    def anadir(lista, valor):
        valor = valor.strip(" .,")
        if valor and valor.lower() not in vistos:
            vistos.add(valor.lower())
            lista.append(valor)

    for linea in lineas:
        clave = linea.lower()
        palabras = re.findall(r"[a-záéíóúñşç]+", clave)
        if audio:
            if any(p in VERBOS for p in palabras):
                anadir(pasos, linea)
            for patron in (r"(un chorrito de [a-záéíóúñ ]+?)(?:\.|,|$)",
                           r"(?:agregamos|añadimos|echamos) (?:las?|los|el) "
                           r"([a-záéíóúñ]+(?: [a-záéíóúñ]+)?)",
                           r"(?:espolvoreamos|ponemos) "
                           r"([a-záéíóúñ]+(?: [a-záéíóúñ]+)?)"):
                m = re.search(patron, clave)
                if m and any(p in ING for p in m.group(1).split()):
                    anadir(ing, m.group(1))
        elif any(p in VERBOS for p in palabras) and len(palabras) >= 3:
            anadir(pasos, linea)
        elif any(p in ING for p in palabras) and len(palabras) <= 8:
            anadir(ing, linea)
    return ing, pasos


def procesar(trabajo):
    t0 = time.time()
    url, codigo = trabajo["url"], shortcode(trabajo["url"])
    borrador = {"url": url, "shortcode": codigo, "titulo": trabajo.get("titulo", ""),
                "autor": trabajo.get("autor", ""),
                "ingredientes": list(trabajo.get("ingredientes", [])),
                "pasos": list(trabajo.get("pasos", []))}
    fuentes, motivos = [], []
    with tempfile.TemporaryDirectory() as tmp:
        carpeta = Path(tmp)
        fuente, mp4_url = (None, None)
        if borrador["ingredientes"] and borrador["pasos"]:
            fuentes.append("descripcion:completa")
        elif trabajo.get("mp4_url") and host_ok(trabajo["mp4_url"]):
            fuente, mp4_url = "edge-function", trabajo["mp4_url"]
        else:
            try:
                fuente, mp4_url = resolver_mp4(url, codigo)
            except Exception as e:
                motivos.append(f"Instagram no dejó resolver el vídeo: {e}")
        if not mp4_url and "descripcion:completa" not in fuentes:
            motivos.append("Instagram no ha dejado leer el vídeo esta vez")
        elif mp4_url:
            fuentes.append(f"mp4:{fuente}")
            mp4 = carpeta / "video.mp4"
            try:
                if fuente == "fixture-local":
                    mp4 = Path(mp4_url)
                else:
                    descargar(mp4_url, mp4)
                dur = duracion(mp4)
                frames = fotogramas(mp4, carpeta, dur)
                lineas, via_ocr = ocr(frames)
                fuentes.append(f"ocr:{via_ocr}({len(lineas)} líneas)")
                ing, pasos = clasificar(lineas)
                for x in ing:
                    if x not in borrador["ingredientes"]:
                        borrador["ingredientes"].append(x)
                for x in pasos:
                    if x not in borrador["pasos"]:
                        borrador["pasos"].append(x)
                if not borrador["ingredientes"] or not borrador["pasos"]:
                    dichos, via_audio = transcribir(mp4, carpeta, codigo)
                    fuentes.append(f"audio:{via_audio}({len(dichos)} frases)")
                    ing2, pasos2 = clasificar(dichos, audio=True)
                    for x in ing2:
                        if x not in borrador["ingredientes"]:
                            borrador["ingredientes"].append(x)
                    if not borrador["pasos"]:
                        borrador["pasos"] = pasos2
                if os.environ.get("VER_PASOS_URL") and not borrador["pasos"]:
                    motivos.append("visión configurada: se llamaría a ver-pasos")
            except Exception as e:
                motivos.append(f"no he podido leer el vídeo en servidor: {e}")
    falta = []
    if not borrador["ingredientes"]:
        falta.append("ingredientes")
    if not borrador["pasos"]:
        falta.append("pasos")
    if falta and not motivos:
        motivos.append("no se han leído " + " ni ".join(falta) +
                       " en pantalla ni se dicen en el audio")
    return {"estado": "lista" if not falta else "falta_algo",
            "borrador": borrador, "fuentes": fuentes,
            "motivo": "; ".join(motivos), "segundos": round(time.time() - t0, 1)}


def bucle():
    while True:
        with cerrojo:
            tid = cola.pop(0) if cola else None
        if not tid:
            time.sleep(0.2)
            continue
        with semaforo:
            with cerrojo:
                trabajos[tid]["estado"] = "leyendo"
                trabajo = dict(trabajos[tid])
            try:
                resultado = procesar(trabajo)
            except Exception as e:
                resultado = {"estado": "error", "motivo": str(e)}
            with cerrojo:
                trabajos[tid].update(resultado)


class Manejador(BaseHTTPRequestHandler):
    def _json(self, codigo_http, datos):
        cuerpo = json.dumps(datos, ensure_ascii=False).encode()
        self.send_response(codigo_http)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(cuerpo)))
        self.end_headers()
        self.wfile.write(cuerpo)

    def _autorizado(self):
        if not SECRETO:
            return True  # solo local; en despliegue el secreto es obligatorio
        dado = self.headers.get("x-trabajador-secreto", "")
        return hmac.compare_digest(dado, SECRETO)

    def do_GET(self):
        if self.path == "/salud":
            return self._json(200, {"ok": True, "servicio": "trabajador-namnam"})
        m = re.match(r"/trabajos/([\w-]+)$", self.path)
        if m and self._autorizado():
            with cerrojo:
                t = trabajos.get(m.group(1))
            return self._json(200 if t else 404, t or {"error": "no existe"})
        return self._json(404, {"error": "ruta no encontrada"})

    def do_POST(self):
        if self.path != "/trabajos" or not self._autorizado():
            return self._json(401, {"error": "sin autorización"})
        datos = json.loads(self.rfile.read(int(self.headers.get(
            "Content-Length", 0))) or b"{}")
        if not datos.get("url") or not shortcode(datos["url"]):
            return self._json(400, {"error": "url de reel no válida"})
        tid = hashlib.sha256(
            f"{datos['url']}{time.time()}".encode()).hexdigest()[:16]
        with cerrojo:
            trabajos[tid] = {**datos, "id": tid, "estado": "en_cola"}
            # Premium/admin antes que gratuito; dentro, orden de llegada
            prio = 0 if datos.get("plan") in ("Premium", "admin") else 1
            cola.append(tid)
            cola.sort(key=lambda x: 0 if trabajos[x].get("plan")
                      in ("Premium", "admin") else 1)
        return self._json(202, {"id": tid, "estado": "en_cola"})

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    puerto = int(os.environ.get("PORT", os.environ.get("PUERTO", "8791")))
    threading.Thread(target=bucle, daemon=True).start()
    log(f"escuchando en :{puerto}")
    ThreadingHTTPServer(("0.0.0.0", puerto), Manejador).serve_forever()
