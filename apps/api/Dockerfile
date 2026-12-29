FROM node:22-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
WORKDIR /app

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --filter @en-paper2jp/api... --no-frozen-lockfile

COPY packages/schema packages/schema
COPY apps/api apps/api
RUN pnpm --filter @en-paper2jp/schema build && pnpm --filter @en-paper2jp/api build

ENV NODE_ENV=production
EXPOSE 3001
WORKDIR /app/apps/api
CMD ["node", "dist/index.js"]
