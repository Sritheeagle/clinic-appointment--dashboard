FROM node:24-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
ENV PRISMA_SKIP_POSTINSTALL_GENERATE=true
RUN npm ci
COPY . .
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build npm run db:generate \
    && npm test \
    && npm run lint \
    && DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build npm run build

FROM node:24-alpine AS runtime

ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server

EXPOSE 3001
USER node
CMD ["node", "--env-file-if-exists=.env", "dist-server/container-start.js"]
