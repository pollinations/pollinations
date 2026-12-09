# Moderation Decision Worker (`Elephant-1` `/v1/systemone`)

Stage-2 multimodal policy decision server exposing `POST /v1/systemone` and `GET /health` on port `8000` over a local `vllm serve` backend (`--enable-prefix-caching` on `127.0.0.1:8001`). Designed for 2x Vast.ai 24 GB GPUs (RTX 3090 / RTX 4090 / RTX PRO 4000) behind Workers VPC `MODERATION_DECISION_VPC`.

## Endpoints

- `GET /health`: verifies the local vLLM backend is ready and reports queue depth.
- `POST /v1/systemone` (requires `x-backend-token` or `Authorization: Bearer <PLN_GPU_TOKEN>`):
  - Evaluates `noul`, `choice`, and `score` questions in parallel over a shared prompt + image prefix KV cache using single-token logprobs.

## Environment Variables

- `PLN_GPU_TOKEN` (required): shared backend auth token.
- `VLLM_MODEL_ID`: HuggingFace model id served by vLLM (default `baselabs/elephant-1`).
- `DECISION_MODEL_LABEL`: model name returned in responses (default `elephant-1`).
- `QUEUE_LIMIT` / `MAX_CONCURRENT`: backpressure limits (defaults `32` / `16`).

## Local Tests

```bash
pytest operations/infrastructure/gpu/moderation-decision/test_server.py
```

## Vast Provisioning

```bash
PLN_GPU_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... TUNNEL_ENABLED=true bash setup-vast.sh
```
