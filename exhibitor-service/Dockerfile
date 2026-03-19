FROM node:20-alpine
RUN apk add --no-cache openssl
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY prisma ./prisma/
RUN npx prisma generate
COPY src ./src/
CMD npx prisma migrate deploy && node src/index.js
