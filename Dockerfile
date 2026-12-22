FROM node:24-alpine AS build
WORKDIR /app
RUN npm install -g pnpm@9.15.9
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY scripts/gen-proto.mjs scripts/
COPY src src
RUN pnpm build && find dist -name __tests__ -type d -prune -exec rm -rf '{}' + \
    && CI=true pnpm install --prod --frozen-lockfile

FROM node:24-alpine
RUN apk add --no-cache ffmpeg tini
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json LICENSE ./
ENV NODE_ENV=production HOME=/home/node
USER node
ENTRYPOINT ["/sbin/tini", "--", "node", "dist/cli/index.js"]
CMD ["--help"]
