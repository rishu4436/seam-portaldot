FROM node:24.22.2-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY services ./services
RUN npm ci --no-audit --no-fund
RUN npm run build -w @seam/compiler && npm run build -w @seam/policy && npm run build -w @seam/chain && npm run build -w @seam/finance && npm run build -w @seam/protocol-adapters && npm run build -w @seam/market-data && npm run build -w @seam/intents && npm run build -w @seam/identity && npm run build -w @seam/api
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:24.22.2-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8787
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/services/api ./services/api
USER node
EXPOSE 8787
CMD ["node", "services/api/dist/main.js"]
