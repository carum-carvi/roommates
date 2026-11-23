FROM node:24-alpine
RUN apk add --no-cache tzdata python3 make g++
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY public ./public
ENV PORT=8080 DB_PATH=/data/grafik.db TZ=Europe/Warsaw
VOLUME /data
EXPOSE 8080
CMD ["node", "server.js"]
