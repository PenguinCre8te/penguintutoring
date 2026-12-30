FROM node:22-bookworm-slim
RUN corepack enable && corepack prepare pnpm@11.5.0 --activate
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY shared/package.json shared/package.json
COPY server/package.json server/package.json
COPY frontend/package.json frontend/package.json
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && pnpm install --frozen-lockfile && apt-get purge -y python3 make g++ && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
COPY . .
RUN pnpm build
ENV NODE_ENV=production DATA_DIR=/app/data PORT=3000
EXPOSE 3000
CMD ["pnpm", "--filter", "server", "start"]
