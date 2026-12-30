FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js docker-entrypoint.sh ./
COPY lib/ ./lib/
COPY ui/ ./ui/
RUN sed -i 's/\r$//' docker-entrypoint.sh \
  && chmod +x docker-entrypoint.sh \
  && mkdir -p /app/uploads /app/data
ENV PORT=3000
VOLUME ["/app/uploads", "/app/data"]
EXPOSE 3000
ENTRYPOINT ["./docker-entrypoint.sh"]
