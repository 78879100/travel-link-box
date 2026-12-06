# syntax=docker/dockerfile:1
FROM node:20-alpine

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src

ENV MCLINK_PORT=65300
ENV MCLINK_HOST=0.0.0.0
EXPOSE 65300

HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:65300/health || exit 1

CMD ["node", "src/server/signal-server.js"]
