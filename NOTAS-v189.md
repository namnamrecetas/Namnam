# v189 candidata (sin publicar)
Yani 2026-12-27 09:18, v188 movil: DUf14uNDFw_ + DTmw-5kiFLV
«las dos ok. Aunque los nombres el título no es el que debería
ser. ¿Puedes revisarlo antes de que las guarde?» NO guardadas aun.

## Fuente (conector Instagram, captions literales)
- DUf14uNDFw_ @sabinabanzo: «Kinder bueno Gigante, mi segundo
  gran viral y la receta por la que todavia me para la gente...»
  Titulo correcto: Kinder bueno Gigante.
- DTmw-5kiFLV @maxiaj: «Tostada en Airfryer!» + pan brioche/molde,
  jamon York, condimentos, huevo, mozzarella, 5 min 170 + 5 min.
  Titulo correcto: Tostada en Airfryer (descriptivo valido:
  Tostada con jamon y huevo en freidora de aire).

## Log Railway v188 (09:14-09:17 CET)
- Ambas lista; DTmw 86,5 s, DUf14 144,0 s; cache_guardada True.
- Vision DTmw ingredientes: rebanada pan de molde, tiras jamon,
  huevo (sin mozzarella/condimentos de la descripcion).
- Vision DUf14: rollo chocolate, porciones chocolate troceado.
- El log no registraba titulo final: hueco de diagnostico.
- Causas en codigo: tituloDesdeDescripcion no cortaba por coma
  (relato tras el plato, >9 palabras, pareceNombrePlato falso,
  #kinderbueno sin vocabulario); titulo_descriptivo convertia
  pan de molde en «Sandwiches de pan de molde» aunque era una
  rebanada abierta con huevo (tostada).

## Arreglos v189 (reglas anadidas, ninguna quitada)
1. Titulo-relato: plato antes de la coma (2-6 palabras) + relato
   despues (mi/la receta/viral...) -> solo el plato. En
   importar-receta, trabajador y reparacion app.
2. Vocabulario hashtag: kinder/bueno/gigante/tostada/brioche/
   mozzarella (#kinderbueno -> Kinder bueno).
3. Forma Tostada antes que Sandwiches: tostada literal o
   rebanada/brioche + huevo sin doblar/cerrar. Sandwiches sigue
   si dobla/pliega/cierra. En importar, trabajador y app;
   app repara sandwich erroneo ya en borrador.
4. Log trabajador titulo_final en cada trabajo.
5. Cache ver-pasos v189/portada-v189; marcador app v189.

## Verificacion local (no prueba en movil)
- bun: Kinder bueno Gigante / Tostada en Airfryer / Kinder bueno
  (hashtag) / Tostada con jamon y huevo en freidora de aire.
- Python: tostada correcta; sandwich doblado sigue sandwich.
- bun build importar+ver-pasos+cache OK; trabajador compila;
  scripts inline index OK (ver salida).
- Hashes: index a6ef41f3, sw 8908e82d, trabajador ad1d4de8,
  importar 9df7852f, ver-pasos b28b7acd, cache 107a79a6.
- Capas a publicar con Yani delante: app + trabajador Railway
  + importar-receta + ver-pasos. Nada publicado/Netlify/borrado.
- Tras publicar: abrir ?v=189 y re-pegar ambas sin borrar nada
  (cache compartida guarda titulos viejos: si salen de cache con
  titulo viejo, la reparacion app debe corregirlos; verificar).
  Guardar solo cuando titulos correctos en su movil.
