FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends postgresql chromium openssl python3 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN chown node:node /app
COPY --chown=node:node package.json package-lock.json ./
USER node
RUN npm ci --include=dev --ignore-scripts && npm install --no-save --package-lock=false --ignore-scripts playwright-core@1.57.0
COPY --chown=node:node src ./src
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node tsconfig.json ./
COPY --chown=node:node pilot-101-smoke ./pilot-101-smoke
CMD ["timeout","105s","bash","pilot-101-smoke/run.sh"]
