FROM node:20-alpine

WORKDIR /usr/src/app

ENV NODE_ENV=production

COPY package.json ./
RUN rm -f package-lock.json && npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY . .
RUN rm -f package-lock.json

EXPOSE 3000

CMD ["npm", "start"]
