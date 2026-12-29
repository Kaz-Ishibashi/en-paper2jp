FROM node:22-bookworm-slim AS build
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
WORKDIR /app

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --no-frozen-lockfile

COPY packages/schema packages/schema
COPY apps/api apps/api
COPY apps/web apps/web
RUN pnpm --filter @en-paper2jp/schema build && pnpm --filter @en-paper2jp/web build

FROM nginx:1.27-alpine AS runtime
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
