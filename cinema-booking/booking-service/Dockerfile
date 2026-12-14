FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
# S7: npm ci cài đúng phiên bản trong package-lock.json → build lúc nào cũng giống nhau
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
USER node
EXPOSE 3000
CMD ["node", "src/index.js"]
