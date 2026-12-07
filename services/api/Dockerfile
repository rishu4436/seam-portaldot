FROM node:24.22.2-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages ./packages
COPY services ./services
RUN npm ci --no-audit --no-fund
RUN for p in compiler chain finance intents market-data identity protocol-adapters credit strategies agent notifications db worker api; do npm run build -w "@seam/$p" || exit 1; done
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:24.22.2-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8787
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/services/api ./services/api
COPY --from=build /app/services/db ./services/db
COPY --from=build /app/services/worker ./services/worker
USER node
EXPOSE 8787
CMD ["node", "services/api/dist/main.js"]
