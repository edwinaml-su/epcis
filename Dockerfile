# syntax=docker/dockerfile:1.7
# Imagen endurecida de la API (adaptador Node: src/server.ts).
# Recomendado: fijar la imagen base por digest (FROM node:22-slim@sha256:...) y dejar que Dependabot la actualice.
ARG NODE_IMAGE=node:22-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable
WORKDIR /app

# ---- dependencias completas (build y herramientas)
FROM base AS deps
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --ignore-scripts

# ---- compilación TypeScript → dist/
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY schemas ./schemas
COPY src ./src
RUN pnpm run build

# ---- dependencias de producción
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod --ignore-scripts

# ---- herramientas (bootstrap, migraciones, keys). No se despliega.
FROM deps AS tools
COPY . .
ENTRYPOINT ["pnpm"]

# ---- runtime mínimo
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production PORT=3000
# Parches de seguridad del sistema base y fuera npm/corepack: la API no los usa en ejecución
# y traen dependencias con vulnerabilidades (detectadas por Trivy).
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
# Archivos propiedad de root y solo lectura para el usuario de ejecución
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/src/server.js"]
