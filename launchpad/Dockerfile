FROM node:20-alpine AS web
WORKDIR /web
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ .
RUN npm run build

FROM node:20-alpine
# git is how Launchpad pushes code to GitHub
RUN apk add --no-cache git
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOME=/tmp
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/src ./src
COPY --from=web /web/dist ./public
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
