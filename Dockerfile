# syntax=docker/dockerfile:1.7
FROM node:20-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production TZ=America/Sao_Paulo

# Copia manifests primeiro para aproveitar cache
COPY package*.json ./

# Instala apenas dependências de produção (sem compilar nativo)
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev && npm cache clean --force

# Copia o restante do projeto
COPY . .

# Garante pasta do banco e permissões
RUN mkdir -p /app/data && chown -R node:node /app

USER node
EXPOSE 3333

# Healthcheck simples
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s \
  CMD wget -qO- http://localhost:3333/health || exit 1

CMD ["node", "src/index.js"]
