# syntax=docker/dockerfile:1
# Optional image for people who already run a machine of their own. The normal install is `npx -y wamcp-server serve`.
# One container serves ONE person's WhatsApp session, never several.
# Put it behind your own TLS tunnel or reverse proxy (see docs/tunnels.md).

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim AS runtime
ENV NODE_ENV=production \
    WAMCP_DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The data directory holds the WhatsApp session: keep it private to the app user.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME /data
EXPOSE 3939
# WAMCP_PUBLIC_URL is required: pass your public HTTPS URL (the OAuth issuer).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3939/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve", "--http", "--host", "0.0.0.0"]
