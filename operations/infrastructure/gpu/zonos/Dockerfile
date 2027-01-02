FROM rust:1.90-slim-bookworm AS build
RUN apt-get update -qq && apt-get install -y --no-install-recommends git ca-certificates cmake g++ ninja-build pkg-config
# Match the pinned source and weights in setup-vast.sh.
RUN git init /src && git -C /src fetch --depth 1 https://github.com/Zyphra/ZONOS3-Mini.git 96d9e0ec1e39083ed336ac78f24e3dbc93721c0f \
    && git -C /src checkout --detach FETCH_HEAD \
    && git -C /src submodule update --init --depth 1 servers/ggml/ggml third_party/zyphra-textnorm
RUN cmake -S /src/servers/ggml -B /build -G Ninja -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=OFF -DGGML_CUDA=OFF -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTING=OFF
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/build-cache CARGO_BUILD_JOBS=4 cmake --build /build --target zonos3-server -j 6 && strip /build/zonos3-server

FROM debian:bookworm-slim AS weights
RUN apt-get update -qq && apt-get install -y --no-install-recommends curl ca-certificates
WORKDIR /weights
COPY weights.sha256 .
# Keep individual registry uploads small. A single 1.16 GB layer failed to commit.
RUN set -eu; for file in backbone-ptq.gguf zac-keep2.gguf spk-encoder.gguf; do \
    curl -fsSL --retry 3 "https://huggingface.co/Zyphra/ZONOS3-Mini/resolve/2921b8821772b0bd10a04456863d21abf9d2f283/gguf/$file" -o "$file"; \
    split -b 48M -d -a 3 "$file" "$file."; done; sha256sum -c weights.sha256

FROM node:22-bookworm-slim
RUN apt-get update -qq && apt-get install -y --no-install-recommends ffmpeg libgomp1 espeak-ng && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /build/zonos3-server /app/
COPY --chmod=755 decode-reference.sh /app/ffmpeg
COPY --from=build /src/assets/default_voices /app/voices
COPY --from=weights /weights/backbone-ptq.gguf.000 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.001 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.002 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.003 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.004 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.005 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.006 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.007 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.008 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.009 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.010 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.011 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.012 /app/chunks/
COPY --from=weights /weights/backbone-ptq.gguf.013 /app/chunks/
COPY --from=weights /weights/spk-encoder.gguf.000 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.000 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.001 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.002 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.003 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.004 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.005 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.006 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.007 /app/chunks/
COPY --from=weights /weights/zac-keep2.gguf.008 /app/chunks/
COPY speech.mjs start.sh weights.sha256 /app/
USER node
ENV HOME=/tmp OMP_NUM_THREADS=4 ZONOS_HOST=0.0.0.0
EXPOSE 1920
CMD ["/bin/sh","/app/start.sh"]
