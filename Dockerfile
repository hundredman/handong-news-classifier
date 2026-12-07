FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates zip unzip \
  && apt-get clean \
  && find /var/lib/apt/lists -mindepth 1 -delete

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY web ./web
COPY config ./config

ENV NODE_ENV=production
ENV HOST=0.0.0.0

EXPOSE 4173

CMD ["npm", "run", "web"]
