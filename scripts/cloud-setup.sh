#!/usr/bin/env bash
# Configuración en la nube (fase 10). Pide confirmación antes de cada paso que crea o cambia algo.
# Lee TODO del entorno y nunca imprime valores de secretos.
#
# Requisitos: gh (autenticado), vercel, supabase, pnpm, node 22 (en Windows: Git Bash).
# Antes: pnpm install (el script usa el paquete postgres del proyecto).
# Variables: VERCEL_TOKEN SUPABASE_ACCESS_TOKEN SUPABASE_PROJECT_REF SUPABASE_DB_PASSWORD
#            DATABASE_URL DATABASE_URL_DIRECT JWKS_URL API_KEY_PEPPER EPCIS_APP_DB_PASSWORD
#            EPCIS_MIGRATOR_DB_PASSWORD GITHUB_REPO
# Opcionales: JWT_ISSUER JWT_AUDIENCE (por defecto los de Supabase Auth),
#            DATABASE_URL_PREVIEW (staging, rol epcis_migrator, 5432) y
#            DATABASE_URL_PREVIEW_APP (staging, rol epcis_app, 6543) para previews con base.
#
#   ./scripts/cloud-setup.sh            # todos los pasos, con confirmación
#   ./scripts/cloud-setup.sh vercel     # solo un paso: repo|vercel|db|secrets|protect|preview
set -euo pipefail
cd "$(dirname "$0")/.."

REQUIRED=(VERCEL_TOKEN SUPABASE_ACCESS_TOKEN SUPABASE_PROJECT_REF SUPABASE_DB_PASSWORD DATABASE_URL
  DATABASE_URL_DIRECT JWKS_URL API_KEY_PEPPER EPCIS_APP_DB_PASSWORD EPCIS_MIGRATOR_DB_PASSWORD GITHUB_REPO)
missing=()
for v in "${REQUIRED[@]}"; do [ -n "${!v:-}" ] || missing+=("$v"); done
if [ ${#missing[@]} -gt 0 ]; then
  echo "Faltan variables de entorno: ${missing[*]}" >&2
  exit 1
fi
for t in gh vercel supabase pnpm node openssl; do
  command -v "$t" >/dev/null || { echo "Falta la herramienta: $t" >&2; exit 1; }
done

JWT_ISSUER="${JWT_ISSUER:-https://${SUPABASE_PROJECT_REF}.supabase.co/auth/v1}"
JWT_AUDIENCE="${JWT_AUDIENCE:-authenticated}"
# Aprobaciones requeridas en PRs a main. Si trabajas solo usa 0 (GitHub no deja aprobar tu propio PR).
REQUIRED_APPROVALS="${REQUIRED_APPROVALS:-1}"
# Equipo de Vercel (slug de la URL vercel.com/<slug>). Necesario si el token está limitado a un equipo.
VSCOPE=()
[ -n "${VERCEL_SCOPE:-}" ] && VSCOPE=(--scope "$VERCEL_SCOPE")
STEP="${1:-all}"

confirm() {
  [ "$STEP" = all ] || [ "$STEP" = "$1" ] || return 1
  read -r -p "→ $2 ¿Continuar? [s/N] " r
  [[ "$r" =~ ^[sSyY]$ ]]
}

# URL con usuario/contraseña reemplazados (Supavisor exige usuario <rol>.<ref>). Sin imprimir.
with_user() { # with_user <url> <usuario> <contraseña>
  node -e 'const u=new URL(process.argv[1]);u.username=encodeURIComponent(process.argv[2]);u.password=encodeURIComponent(process.argv[3]);process.stdout.write(u.toString())' "$1" "$2" "$3"
}

# Consulta SQL de solo lectura que devuelve un valor (sin psql). Uso: sql1 <url> <consulta fija>
sql1() {
  node -e 'const m=require("postgres");const pg=m.default??m;const s=pg(process.argv[1],{ssl:"require",max:1,onnotice:()=>{}});s.unsafe(process.argv[2]).then(r=>{process.stdout.write(String(Object.values(r[0]??{})[0]));return s.end()}).catch(e=>{console.error(e.message.replace(/postgres(ql)?:\/\/\S+/g,"[url]"));process.exit(1)})' "$1" "$2"
}

APP_URL="$(with_user "$DATABASE_URL" "epcis_app.${SUPABASE_PROJECT_REF}" "$EPCIS_APP_DB_PASSWORD")"
MIGRATOR_URL="$(with_user "$DATABASE_URL_DIRECT" "epcis_migrator.${SUPABASE_PROJECT_REF}" "$EPCIS_MIGRATOR_DB_PASSWORD")"
ADMIN_URL="$(with_user "$DATABASE_URL_DIRECT" "postgres.${SUPABASE_PROJECT_REF}" "$SUPABASE_DB_PASSWORD")"

# --------------------------------------------------------------------------- 1. repositorio
if confirm repo "Crear (si no existe) el repo privado $GITHUB_REPO y subir main."; then
  if gh repo view "$GITHUB_REPO" >/dev/null 2>&1; then
    echo "El repo ya existe."
    git remote get-url origin >/dev/null 2>&1 || git remote add origin "https://github.com/${GITHUB_REPO}.git"
    git push -u origin main
  else
    gh repo create "$GITHUB_REPO" --private --source=. --push
  fi
fi

# --------------------------------------------------------------------------- 2. Vercel
if confirm vercel "Vincular el proyecto de Vercel y cargar variables (production y preview)."; then
  if [ ! -f .vercel/project.json ]; then
    vercel link --yes --project epcis "${VSCOPE[@]}" --token "$VERCEL_TOKEN"
    echo "  IMPORTANTE: en Vercel → epcis → Settings → Git, desconecta el repositorio si quedó conectado."
  fi
  V_PROJECT_ID="$(node -p 'require("./.vercel/project.json").projectId')"
  V_TEAM_ID="$(node -p 'require("./.vercel/project.json").orgId')"
  # API REST de Vercel (upsert): la CLI no admite agregar variables de Preview sin preguntar la rama.
  # El valor viaja por variable de entorno y stdin; nunca aparece en la línea de comandos ni en pantalla.
  set_env() { # set_env <nombre> <entorno> <valor>
    SE_KEY="$1" SE_TARGET="$2" SE_VALUE="$3" node -e 'process.stdout.write(JSON.stringify({key:process.env.SE_KEY,value:process.env.SE_VALUE,type:"encrypted",target:[process.env.SE_TARGET]}))' |
      curl -sS -f -o /dev/null -X POST "https://api.vercel.com/v10/projects/${V_PROJECT_ID}/env?upsert=true&teamId=${V_TEAM_ID}" \
        -H "Authorization: Bearer ${VERCEL_TOKEN}" -H "Content-Type: application/json" --data-binary @-
    echo "  $1 ($2) ✓"
  }
  for e in production preview; do
    set_env NODE_ENV "$e" production
    set_env TRUST_PROXY "$e" true
    set_env DATABASE_SSL "$e" require
    set_env JWKS_URL "$e" "$JWKS_URL"
    set_env JWT_ISSUER "$e" "$JWT_ISSUER"
    set_env JWT_AUDIENCE "$e" "$JWT_AUDIENCE"
  done
  set_env DATABASE_URL production "$APP_URL"
  set_env API_KEY_PEPPER production "$API_KEY_PEPPER"
  # Previews: NUNCA credenciales de producción
  set_env API_KEY_PEPPER preview "$(openssl rand -base64 32)"
  if [ -n "${DATABASE_URL_PREVIEW_APP:-}" ]; then
    set_env DATABASE_URL preview "$DATABASE_URL_PREVIEW_APP"
  else
    set_env DATABASE_URL preview "postgresql://sin-base@127.0.0.1:1/none"
    echo "  Aviso: sin DATABASE_URL_PREVIEW_APP los previews no tienen base (/health/db = fail)."
  fi
fi

# --------------------------------------------------------------------------- 3. Supabase
if confirm db "Vincular Supabase, crear roles epcis_app/epcis_migrator (contraseñas del entorno), habilitar pgmq y migrar PRODUCCIÓN."; then
  supabase link --project-ref "$SUPABASE_PROJECT_REF" -p "$SUPABASE_DB_PASSWORD" >/dev/null
  DATABASE_URL_ADMIN="$ADMIN_URL" DATABASE_SSL=require pnpm -s db:bootstrap
  echo "  pgmq disponible: $(sql1 "$ADMIN_URL" "select exists(select 1 from pg_available_extensions where name='pgmq')")"
  DATABASE_URL_DIRECT="$MIGRATOR_URL" DATABASE_SSL=require pnpm -s db:migrate
  echo "  Verificando que anon no ve el schema epcis…"
  if [ "$(sql1 "$ADMIN_URL" "select has_schema_privilege('anon','epcis','USAGE')")" = "false" ]; then echo "  anon sin acceso ✓"; else echo "  ERROR: anon tiene acceso al schema epcis" >&2; exit 1; fi
fi

# --------------------------------------------------------------------------- 4. GitHub: environments y secretos
if confirm secrets "Crear environments production (con revisor) y preview, y cargar secretos."; then
  ORG_ID="$(node -p 'require("./.vercel/project.json").orgId')"
  PROJECT_ID="$(node -p 'require("./.vercel/project.json").projectId')"
  ME_ID="$(gh api user --jq .id)"
  gh api -X PUT "repos/${GITHUB_REPO}/environments/production" --input - >/dev/null <<JSON
{"reviewers":[{"type":"User","id":${ME_ID}}],"deployment_branch_policy":{"protected_branches":true,"custom_branch_policies":false}}
JSON
  gh api -X PUT "repos/${GITHUB_REPO}/environments/preview" >/dev/null
  for e in production preview; do
    printf '%s' "$VERCEL_TOKEN" | gh secret set VERCEL_TOKEN --env "$e" --repo "$GITHUB_REPO"
    printf '%s' "$ORG_ID" | gh secret set VERCEL_ORG_ID --env "$e" --repo "$GITHUB_REPO"
    printf '%s' "$PROJECT_ID" | gh secret set VERCEL_PROJECT_ID --env "$e" --repo "$GITHUB_REPO"
  done
  printf '%s' "$MIGRATOR_URL" | gh secret set DATABASE_URL_DIRECT --env production --repo "$GITHUB_REPO"
  if [ -n "${DATABASE_URL_PREVIEW:-}" ]; then
    printf '%s' "$DATABASE_URL_PREVIEW" | gh secret set DATABASE_URL_PREVIEW --env preview --repo "$GITHUB_REPO"
  fi
  # Key de smoke test (solo events:read), directo al secreto sin mostrarla
  DATABASE_URL_DIRECT="$MIGRATOR_URL" DATABASE_SSL=require pnpm -s keys:create --name smoke-test \
    --scopes events:read --systems SMOKE --days 180 | grep -o 'epk_[A-Za-z0-9_-]*' |
    gh secret set SMOKE_API_KEY --env production --repo "$GITHUB_REPO"
  echo "  Secretos cargados ✓"
fi

# --------------------------------------------------------------------------- 5. protección
if confirm protect "Proteger main (PR, 1 aprobación, checks requeridos, sin force-push) y activar Vercel Authentication en previews."; then
  gh api -X PUT "repos/${GITHUB_REPO}/branches/main/protection" --input - >/dev/null <<JSON
{
  "required_status_checks": {
    "strict": true,
    "contexts": ["lint", "tests", "gitleaks", "audit", "docker", "Analyze (javascript-typescript)"]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": ${REQUIRED_APPROVALS}, "dismiss_stale_reviews": true },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON
  echo "  main protegida ✓"
  PROJECT_ID="$(node -p 'require("./.vercel/project.json").projectId')"
  TEAM_ID="$(node -p 'require("./.vercel/project.json").orgId')"
  curl -sS -f -X PATCH "https://api.vercel.com/v9/projects/${PROJECT_ID}?teamId=${TEAM_ID}" \
    -H "Authorization: Bearer ${VERCEL_TOKEN}" -H "Content-Type: application/json" \
    -d '{"ssoProtection":{"deploymentType":"preview"}}' >/dev/null && echo "  Vercel Authentication en previews ✓"
fi

# --------------------------------------------------------------------------- 6. primer preview
if confirm preview "Crear la rama deploy/primer-preview y abrir un PR (dispara CI y el preview)."; then
  git switch -c deploy/primer-preview
  git commit --allow-empty -m "chore: primer despliegue preview"
  git push -u origin deploy/primer-preview
  gh pr create --repo "$GITHUB_REPO" --title "Primer despliegue (preview)" \
    --body "Dispara CI y el despliegue preview. No mergear hasta revisar el checklist de seguridad."
  echo "  Sigue el PR: la URL del preview aparecerá como comentario cuando CI termine en verde."
fi

echo "Listo. Producción se despliega SOLO al mergear el PR a main (con aprobación del environment)."
