# Esquemas y contextos oficiales de GS1

| Archivo | Origen | Versión |
|---|---|---|
| `EPCIS-JSON-Schema.json` | https://github.com/gs1/EPCIS/blob/master/EPCIS-JSON-Schema.json (`$id`: https://gs1.github.io/EPCIS/EPCIS-JSON-Schema.json) | commit `6f71468231838e424bb5dfa836e006e8dc69615c` (2026-09-04) |
| `epcis-context-2.0.1.jsonld` | https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld (copia empaquetada en https://github.com/RalphTro/epcis-event-hash-generator, sha256 `5056c65f…3737`) | EPCIS 2.0.1 |

- El JSON Schema oficial es **draft-07** (no 2020-12); se valida con Ajv en modo draft-07 + `ajv-formats`.
  Los esquemas propios (extensión RCA) usan Ajv 2020-12. Ver `docs/decisiones.md`.
- `src/epcis/hash/cbv-vocab.json` se generó a partir de `epcis-context-2.0.1.jsonld`
  (términos "bare string" → URI del vocabulario CBV/GS1 Web Vocabulary).
- Licencia de los artefactos de GS1: ver el repositorio de origen (Apache-2.0).

Para actualizar: descargar los archivos de las URLs de origen, reemplazarlos aquí y ejecutar `pnpm test`.
