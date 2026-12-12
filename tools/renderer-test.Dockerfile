FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb xauth libgtk-3-0 libnss3 libasound2 libgbm1 libxss1 libxtst6 fonts-dejavu-core ca-certificates \
    && npm install --global pnpm@10.30.1
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm electron:install
