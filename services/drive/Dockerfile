# Stage 1: 构建独立网盘子服务 (open-service-drive)
FROM rust:1.85-slim-bookworm AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock* ./
COPY gateway/core ./gateway/core
COPY services/drive ./services/drive
RUN cargo build --release --bin open-service-drive

# Stage 2: 极简运行时镜像
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /build/target/release/open-service-drive /app/open-service-drive

ENV DRIVE_INTERNAL_PORT=3001
EXPOSE 3001
CMD ["/app/open-service-drive"]
