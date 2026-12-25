FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg tesseract-ocr tesseract-ocr-spa ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# 1 vCPU / 0.5 GB: tesseract sin hilos OpenMP que se peleen con el
# sondeo; logs sin buffer para ver los tiempos por fase en Railway.
ENV OMP_THREAD_LIMIT=1 PYTHONUNBUFFERED=1
COPY trabajador.py .
CMD ["python3", "trabajador.py"]
