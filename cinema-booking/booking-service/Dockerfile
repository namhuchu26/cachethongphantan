FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
# S7: npm ci cài đúng phiên bản trong package-lock.json → build lúc nào cũng giống nhau
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
# Unit test chạy TRONG container (nối Redis qua Sentinel giống ứng dụng): docker compose exec booking-1 npm test
COPY tests ./tests
USER node
EXPOSE 3000
CMD ["node", "src/index.js"]
