# Stage 1: 构建独立网盘子服务 (open-service-drive)
FROM rust:1.99.1-slim-bookworm AS builder
WORKDIR /build
ENV CARGO_BUILD_JOBS=2
COPY Cargo.toml Cargo.lock ./
COPY gateway/core/Cargo.toml ./gateway/core/Cargo.toml
COPY services/drive/Cargo.toml ./services/drive/Cargo.toml
COPY gateway/core/src ./gateway/core/src
COPY gateway/core/templates ./gateway/core/templates
COPY services/drive/src ./services/drive/src
COPY shared ./shared
RUN --mount=type=cache,id=open-service-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=open-service-cargo-git,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=open-service-cargo-target-rust-1.99.1,target=/build/target,sharing=locked \
    cargo build --release --locked --bin open-service-drive \
    && mkdir -p /build/out \
    && cp /build/target/release/open-service-drive /build/out/open-service-drive

# Stage 2: 极简运行时镜像
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /build/out/open-service-drive /app/open-service-drive

ENV DRIVE_INTERNAL_PORT=3001
ENV DRIVE_BIND_ADDR=0.0.0.0
EXPOSE 3001
CMD ["/app/open-service-drive"]
