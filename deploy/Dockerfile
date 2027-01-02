FROM node:26-slim AS web-builder
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM rust:1.101-slim AS rust-builder
WORKDIR /src
COPY backend/ ./backend/
COPY --from=web-builder /src/web/dist ./web/dist
WORKDIR /src/backend
RUN cargo build --release --locked

FROM debian:trixie-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates rclone && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1000 appuser
WORKDIR /app
COPY --from=rust-builder /src/backend/target/release/personal-library /app/personal-library
USER appuser
EXPOSE 6789
ENTRYPOINT ["/app/personal-library"]
