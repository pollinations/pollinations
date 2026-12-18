# Moderation Vision Worker (`marqo-nsfw-384`)

Stage-1 NSFW image classifier serving `POST /classify` and `GET /health` on port `8000`. Designed for 2x Vast.ai RTX 3060 / RTX 4070 (12 GB) instances behind a Cloudflare Tunnel bound in `gen.pollinations.ai` as `MODERATION_VISION_VPC`.

## Endpoints

- `GET /health`: returns model label, active runtime (`timm` FP16 or `onnxruntime`), and current queue depth.
- `POST /classify` (requires `x-backend-token: <PLN_GPU_TOKEN>`):
  - Accepts raw image bytes (`Content-Type: image/jpeg | image/png | image/webp`) or JSON `{"image_b64": "..."}`.
  - Returns `{"model": "marqo-nsfw-384", "nsfw_score": <float>, "sfw_score": <float>, "latency_ms": <float>}`.

## Environment Variables

- `PLN_GPU_TOKEN` (required): shared backend auth token.
- `VISION_MODEL_ID`: HuggingFace `timm` repo id (default `Marqo/nsfw-image-detection-384`).
- `VISION_BACKEND`: `auto` | `timm` | `onnx` (set `ONNX_MODEL_PATH` to use ONNX Runtime).
- `QUEUE_LIMIT`: max concurrent queued requests before returning `503` (default `16`).
- `MAX_BATCH_SIZE` / `BATCH_WAIT_MS`: micro-batching controls (defaults `8` / `5`).

## Local Tests

```bash
pytest operations/infrastructure/gpu/moderation-vision/test_server.py
```

## Vast Provisioning

```bash
PLN_GPU_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... TUNNEL_ENABLED=true bash setup-vast.sh
```
