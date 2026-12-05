# Imagem Docker do WebHunter (opcional: serve para Railway, Fly.io,
# um VPS ou qualquer hospedagem que aceite Docker).
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server ./server
COPY public ./public
COPY data ./data
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server/index.mjs"]
