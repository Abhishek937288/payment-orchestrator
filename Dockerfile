# One image for every process; the compose service picks the entrypoint.
FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
# tsx (TypeScript runner) is a devDependency, and there is no separate build step,
# so install everything. --ignore-scripts: no package needs a postinstall at runtime.
RUN npm ci --ignore-scripts && npm cache clean --force

COPY tsconfig.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
COPY scripts ./scripts

USER node
EXPOSE 3000
# Default: API + all workers in one process (hosted deploys). Compose overrides it per service;
# RUN_WORKERS=false runs the API alone.
CMD ["node", "--import", "tsx", "src/entrypoints/all.ts"]
