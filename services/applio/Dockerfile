# Applio 3.7.1, fixed upstream source revision (2026-10-26).
FROM python:3.12-trixie
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl ffmpeg libportaudio2 \
    && rm -rf /var/lib/apt/lists/*
ARG PIP_CACHE_DIR=/app/.cache/pip
ARG PIP_DEFAULT_TIMEOUT=120
ARG PIP_RETRIES=10
ARG PIP_RESUME_RETRIES=20
RUN --mount=type=cache,id=open-service-applio-pip,target=/app/.cache/pip,sharing=locked \
    python3 -m venv /app/.venv \
    && /app/.venv/bin/pip install --upgrade pip \
    && /app/.venv/bin/pip install python-ffmpeg
ARG PIP_INDEX_URL=https://mirrors.ustc.edu.cn/pypi/simple
ARG CUDNN_WHEEL_URL=https://mirrors.ustc.edu.cn/pypi/packages/c5/41/65225d42fba06fb3dd3972485ea258e7dd07a40d6e01c95da6766ad87354/nvidia_cudnn_cu12-9.19.0.56-py3-none-manylinux_2_27_x86_64.whl
ARG TORCH_WHEEL_BASE_URL=https://mirrors.nju.edu.cn/pytorch/whl/cu128
# Mirror URLs are overridable; hashes stay pinned to the official Linux cp312
# CUDA 12.8 wheels. Partial files survive a failed build in the wheelhouse mount.
RUN --mount=type=cache,id=open-service-applio-pip,target=/app/.cache/pip,sharing=locked \
    --mount=type=cache,id=open-service-applio-wheelhouse,target=/app/.cache/wheels,sharing=locked \
    set -eu; \
    fetch_wheel() { \
        wheel="/app/.cache/wheels/$1"; hash="$2"; url="$3"; \
        if [ -f "$wheel" ]; then \
            printf '%s  %s\n' "$hash" "$wheel" | sha256sum --check; return; \
        fi; \
        part="$wheel.part"; \
        for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do \
            echo "Fetching $1, attempt $attempt"; \
            if curl --fail --location --continue-at - --connect-timeout 15 --max-time 600 \
                --output "$part" "$url"; then \
                printf '%s  %s\n' "$hash" "$part" | sha256sum --check; \
                mv "$part" "$wheel"; return; \
            fi; \
            sleep 5; \
        done; \
        return 1; \
    }; \
    fetch_wheel 'nvidia_cudnn_cu12-9.19.0.56-py3-none-manylinux_2_27_x86_64.whl' \
        ac6ad90a075bb33a94f2b4cf4622eac13dd4dc65cf6dd9c7572a318516a36625 "$CUDNN_WHEEL_URL"; \
    fetch_wheel 'torch-2.11.0+cu128-cp312-cp312-manylinux_2_28_x86_64.whl' \
        d252cf975fb18c94a85336323ad425f473df56dab35a44b00399bd70c7a3b997 \
        "$TORCH_WHEEL_BASE_URL/torch-2.11.0%2Bcu128-cp312-cp312-manylinux_2_28_x86_64.whl"; \
    fetch_wheel 'torchvision-0.26.0+cu128-cp312-cp312-manylinux_2_28_x86_64.whl' \
        ccf26b4b659cfce6f2208cb8326071d51c70219a34856dfdf468d1e19af52c0d \
        "$TORCH_WHEEL_BASE_URL/torchvision-0.26.0%2Bcu128-cp312-cp312-manylinux_2_28_x86_64.whl"; \
    fetch_wheel 'torchaudio-2.11.0+cu128-cp312-cp312-manylinux_2_28_x86_64.whl' \
        78b86a17f164bdaabdcee93fdfde2587fc43b9ebf15cd61dcf730b4f8615176b \
        "$TORCH_WHEEL_BASE_URL/torchaudio-2.11.0%2Bcu128-cp312-cp312-manylinux_2_28_x86_64.whl"; \
    /app/.venv/bin/pip install --no-deps /app/.cache/wheels/nvidia_cudnn_cu12-9.19.0.56-*.whl; \
    /app/.venv/bin/pip install /app/.cache/wheels/torch-2.11.0+cu128-*.whl \
        /app/.cache/wheels/torchvision-0.26.0+cu128-*.whl \
        /app/.cache/wheels/torchaudio-2.11.0+cu128-*.whl
COPY services/applio/upstream/requirements*.txt /app/requirements/
COPY services/applio/uvr/constraints.txt /app/uvr/constraints.txt
RUN --mount=type=cache,id=open-service-applio-pip,target=/app/.cache/pip,sharing=locked \
    /app/.venv/bin/pip install -c /app/uvr/constraints.txt -r /app/requirements/requirements.txt
COPY services/applio/uvr/ /app/uvr/
ARG UVR_WHEEL_MIRROR=https://mirrors.ustc.edu.cn/pypi
RUN --mount=type=cache,id=open-service-uvr-wheels,target=/app/.cache/uvr-wheels,sharing=locked \
    --mount=type=cache,id=open-service-uvr-build-cache,target=/app/.cache/uvr-build,sharing=locked \
    HOME=/app/.cache/uvr-build TMPDIR=/app/.cache/uvr-build \
    PIP_CACHE_DIR=/app/.cache/uvr-build UVR_WHEEL_MIRROR="$UVR_WHEEL_MIRROR" \
    /app/.venv/bin/python -B /app/uvr/install.py
COPY services/applio/upstream/ /app/
RUN /app/.venv/bin/python -B /app/assets/i18n/patch_gradio.py \
    && /app/.venv/bin/python -B -c "from assets.i18n.managed import validate_assets; validate_assets()"
COPY services/applio/uvr_models.json /app/uvr_models.json
COPY gateway/web/public/fonts/ /app/assets/ui/fonts/
COPY gateway/web/src/fonts.css /app/assets/ui/fonts.css
ENV PATH="/app/.venv/bin:$PATH"
ENV PYTHONDONTWRITEBYTECODE=1
EXPOSE 7860
ENTRYPOINT ["python"]
CMD ["app.py", "--server-name", "0.0.0.0", "--port", "7860"]
