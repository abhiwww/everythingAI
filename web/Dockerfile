# Everyday AI Concierge — Frontend Dockerfile
FROM node:24-bookworm-slim AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY . .
ARG API_INTERNAL_URL
RUN API_INTERNAL_URL="$API_INTERNAL_URL" npm run build

# Production server
FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/next.config.js ./next.config.js

ENV NODE_ENV=production
ENV PORT=3000

USER node
EXPOSE 3000

CMD ["npm", "start"]
