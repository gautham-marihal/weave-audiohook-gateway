# Weave AudioHook gateway. Multi-stage: build with dev dependencies, run with production ones only.
# No keys, secrets or connection lists are ever copied into the image: they come from the environment at run time.

ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts/new-connection.ts ./scripts/
RUN npm run build && npm prune --omit=dev

FROM node:${NODE_VERSION}-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
# The agent's page: read from /app/web, two levels up from dist/src
COPY web ./web
COPY package.json ./
COPY src/audiohook/LICENSE ./licenses/genesys-audiohook-LICENSE
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health/check').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
STOPSIGNAL SIGTERM
CMD ["node", "dist/src/index.js"]
