FROM critoma/amd64_u24_noble_ism_security AS client-build

# Increment CACHEBUST to force a clean rebuild of every layer below.
# Build with: docker compose build --build-arg CACHEBUST=2 c1
ARG CACHEBUST=1
RUN echo "cache bust: $CACHEBUST"

# Install Node.js 20
RUN apt-get update && apt-get install -y curl && \
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && \
    apt-get install -y nodejs && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app/client
COPY client/package*.json ./
RUN npm ci
COPY client/ ./
RUN npm run build


FROM critoma/amd64_u24_noble_ism_security

# Install Node.js 20
RUN apt-get update && apt-get install -y curl && \
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && \
    apt-get install -y nodejs && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server/package*.json ./
RUN npm install --omit=dev
COPY server/ ./
COPY --from=client-build /app/client/dist ./public
EXPOSE 3000
CMD ["node", "src/index.js"]