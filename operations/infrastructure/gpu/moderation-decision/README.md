# Moderation Decision Worker (`baselabs/elephant-1` `/v1/systemone`)

Stage-2 multimodal policy decision server exposing authenticated `POST /v1/systemone` and `GET /health` on port `8000`. Designed for 2x Vast.ai 24 GB GPUs (RTX 3090 / RTX 4090 / RTX PRO 4000) running `pytorch/pytorch:2.8.0-cuda12.8-cudnn9-devel` behind Workers VPC `MODERATION_DECISION_VPC`.

## Backends (`DECISION_BACKEND`)

- `qev_local` (default in `setup-vast.sh`): runs `baselabs/elephant-1` in-process via OneJev (`MMDecisionEngine` when `config.json` includes `vision_config`, else `DecisionEngine`; installed by the model repo's official `setup.sh` + `OneJev` `serve.patch`) so Elephant-1 uses its native block-bidirectional single-pass prefill and calibrated probabilities. Automatically enables `fp8` linear quantisation on SM89+ 24 GB GPUs (RTX 4090 / RTX PRO 4000, ~14.3 GiB VRAM) and adapts OpenAI `image_url` `state` parts into OneJev `<image:N>` + `media[]`.
- `systemone_http` (default in `server.py`): forwards native `/v1/systemone` JSON payloads to a local OneJev/Flide server at `UPSTREAM_BASE_URL` (`http://127.0.0.1:8001`).
- `vllm`: optional fallback adapter translating `/v1/systemone` questions to OpenAI `/v1/chat/completions` single-token logprobs for generic VLMs.

## Endpoints

- `GET /health`: verifies engine readiness and reports queue depth.
- `POST /v1/systemone` (requires `x-backend-token` or `Authorization: Bearer <PLN_GPU_TOKEN>`):
  - Evaluates `noul`, `choice`, and `score` questions over text or multimodal `state`.

## Local Tests

```bash
pytest operations/infrastructure/gpu/moderation-decision/test_server.py
```

## Vast Provisioning

```bash
PLN_GPU_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... TUNNEL_ENABLED=true bash setup-vast.sh
```
