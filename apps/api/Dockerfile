FROM node:22-alpine AS builder

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@9.15.9 --activate

COPY package.json ./
RUN pnpm install --no-frozen-lockfile

COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src

RUN pnpm run build

FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

RUN corepack enable && corepack prepare pnpm@9.15.9 --activate \
  && addgroup -g 1001 -S nodejs \
  && adduser -S nestjs -u 1001

COPY package.json ./
RUN pnpm install --prod --no-frozen-lockfile && pnpm store prune

COPY --from=builder /app/dist ./dist

RUN mkdir -p /data/uploads && chown -R nestjs:nodejs /data/uploads /app

USER nestjs

EXPOSE 4000

CMD ["node", "dist/main"]
