# The adapter, with the market inside. Build from the repository's root: docker build -f t2/Dockerfile .
FROM node:24-alpine
RUN apk add --no-cache git tar
WORKDIR /app/t2
COPY t2/package.json t2/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY package.json ../
COPY lib ../lib
COPY schemas ../schemas
COPY t2/t2.mjs t2/hosts.mjs t2/git.mjs t2/store.mjs t2/models.mjs t2/kit.mjs t2/adapter.mjs ./
USER node
ENTRYPOINT ["node", "adapter.mjs"]
