FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg tesseract-ocr tesseract-ocr-spa ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY trabajador.py .
CMD ["python3", "trabajador.py"]
