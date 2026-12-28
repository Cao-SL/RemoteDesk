FROM node:22-alpine AS build
WORKDIR /src
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm rebuild esbuild
COPY . .
RUN node scripts/build.mjs --server

FROM node:22-alpine
WORKDIR /app
COPY --from=build /src/dist/server ./server
COPY --from=build /src/dist/web ./web
RUN mkdir /data && chown node:node /data
ENV NODE_ENV=production DATA_DIR=/data
VOLUME /data
USER node
CMD ["node", "server/server.mjs"]
