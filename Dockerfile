FROM node:22-alpine

WORKDIR /app

# Install production dependencies first for better layer caching
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# Copy application code and SQL migrations
COPY src ./src
COPY migrations ./migrations

ENV NODE_ENV=production
EXPOSE 3001

# Run database migrations automatically, then start the API
CMD ["sh", "-c", "node src/migrate.js && node src/server.js"]
