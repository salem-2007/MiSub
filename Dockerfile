# MiSub Linux 版可选 Docker 镜像（多阶段，运行层只带生产依赖）
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 MISUB_DATA_DIR=/app/data
COPY --from=build /app/dist ./dist
COPY --from=build /app/functions ./functions
COPY --from=build /app/server ./server
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
VOLUME ["/app/data"]
EXPOSE 8787
CMD ["node", "server/index.js"]
