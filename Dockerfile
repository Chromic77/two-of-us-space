FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY hackathon.config.json ./
COPY server.mjs ./
COPY lib ./lib
COPY public ./public

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080

EXPOSE 8080

CMD ["node", "server.mjs"]
