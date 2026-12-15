# The Factory Console image. Build from the repository root: docker build -f console/Dockerfile .
# Base image pinned by digest (Node 22.23.5 on Alpine 3.23, from Amazon ECR Public's Docker Official Images mirror).
FROM public.ecr.aws/docker/library/node:22.23.5-alpine3.23@sha256:6868d4695b947ee120bffaa463fecd68cde370d7bfec92955e7c8ac576b4f475
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
# The console reuses the factory's own stage, status and config code, so both ship in the image.
COPY factory/scripts/lib factory/scripts/lib
COPY factory/schemas factory/schemas
COPY console console
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz > /dev/null || exit 1
CMD ["node", "console/server.mjs"]
