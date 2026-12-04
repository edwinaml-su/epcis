# Política de seguridad

## Reportar una vulnerabilidad

No abras un issue público. Escribe a la persona responsable del repositorio (o usa
_Security → Report a vulnerability_ en GitHub, que crea un aviso privado) con:

- descripción y endpoint afectado,
- pasos para reproducir (sin datos reales de pacientes),
- impacto estimado.

Respondemos en un máximo de 5 días hábiles y coordinamos la divulgación una vez corregido.

## Alcance

Esta API traza **productos** (medicamentos, dispositivos, lotes, ubicaciones), no pacientes.
Cualquier campo que parezca un identificador de paciente se rechaza (422). Si en el futuro se
necesita vincular un paciente, debe hacerse solo con un seudónimo, nunca con el dato directo.

## Resumen de controles

| Área                 | Control                                                                                                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base de datos        | schema `epcis` fuera de la Data API de Supabase, RLS forzado deny-by-default, roles `epcis_app` (sin DDL, sin UPDATE/DELETE en eventos) y `epcis_migrator`, TLS obligatorio, `statement_timeout`, tablas append-only con trigger |
| Autenticación        | API keys `epk_…` con hash SHA-256 + pepper y comparación en tiempo constante; JWT verificado contra JWKS (`iss`, `aud`, `exp`, `nbf`, sin `none`/`HS*`)                                                                          |
| Autorización         | scope por ruta (test que verifica que ninguna ruta queda abierta) y filtrado por `source_system` (OWASP API1)                                                                                                                    |
| HTTP                 | secure headers (HSTS, CSP, nosniff, no-referrer), CORS por allowlist, límites de body/eventos/perPage/profundidad, rate limit persistente, errores RFC 7807 sin detalles internos                                                |
| Datos                | auditoría append-only sin body, logs JSON con redacción de credenciales y campos sensibles                                                                                                                                       |
| Cadena de suministro | gitleaks (pre-commit y CI), `pnpm audit`, osv-scanner, CodeQL, Trivy, SBOM CycloneDX, Actions fijadas por SHA, lockfile congelado                                                                                                |
| Despliegue           | rama `main` protegida, environment `production` con aprobación, previews protegidas y sin credenciales de producción, smoke tests con rollback automático                                                                        |

Detalle, runbook y checklist OWASP API Security Top 10: [`docs/seguridad.md`](docs/seguridad.md).
