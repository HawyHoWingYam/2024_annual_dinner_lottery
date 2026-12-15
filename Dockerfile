# Isolated lottery rehearsal only. The compiled UI, data and results are mounts.
FROM node:22-bookworm-slim
ENV NODE_ENV=production NO_OPEN=1 HOST=0.0.0.0 PORT=18888
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server/*.js ./
COPY server/assets/sfx/*.wav ./assets/sfx/
COPY server/scripts/container-health.js server/scripts/eventPaths.cjs ./scripts/
COPY product/src/lottery/lotteryEngine.cjs /app/product/src/lottery/
RUN node -e "require('./server.js')"

WORKDIR /app/product/dist
USER node
EXPOSE 18888
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "../../server/scripts/container-health.js"]
CMD ["node", "../../server/server.js"]
