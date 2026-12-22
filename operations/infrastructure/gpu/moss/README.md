# MOSS-Image-SFT Server

FastAPI server for quantised `OpenMOSS-Team/MOSS-Image-SFT` (`INT8-ConvRot` transformer + unmerged 4-step rank-64 distillation LoRA, native resolution with no upscaler).

## Performance on the RTX 3090

The worker compiles all 42 transformer blocks during startup with
`COMPILE_TRANSFORMER=true` (default), PyTorch's default mode and dynamic
shapes. Check `compile_transformer` on `/health` after the warmup.
The 2026-12-15 qualification measured 60 s for a cold model load and
15–16 s with cached kernels. Allow extra time for the container and tunnel.

| Size | Local generation time |
|------|----------------------:|
| 512×512 | 0.62 s |
| 768×1024 | 1.47–1.57 s |
| 1024×1024 | 2.08 s |
| 1920×1088 | 4.71 s |
| 2048×1024 | 4.85 s |

Peak sampled VRAM across the mixed-size tests was 16,506 MiB.
At 1024², the measured 2.08 s per image implies about 29 images/minute.
With `QUEUE_LIMIT=8`, a burst of 35 images at 1024² in one minute
returned two 503s. The same timing with the observed smaller images
completed all 35 requests.

## Vast.ai deployment

Target hardware is a single 24 GB RTX 3090 instance (`pytorch/pytorch:2.8.0-cuda12.8-cudnn9-devel`) with CUDA 12.8+ and at least 70 GB disk.

Each worker registers in the `"moss"` heartbeat pool with `QUEUE_LIMIT=8`. Gen's weighted pool retries queued-out (`503`) or disconnected (`530`) requests across other registered `moss` workers.

```bash
PLN_GPU_TOKEN=... \
CLOUDFLARED_TUNNEL_TOKEN=... \
PUBLIC_HOSTNAME=moss-vast-01.example.com \
bash setup-vast.sh
```

`TEXT_ENCODER_QUANT` selects the Qwen 3.5 9B text encoder checkpoint:

- `w4a8_gptq` (`Comfy-Org/MOSS-Image`, default: ~12.2 GB base VRAM)
- `int8_convrot` (`unsloth/MOSS-Image-SFT-FP8`: ~17.8 GB base VRAM)

Keep the pinned Brotli dependency. The base image’s Brotli 1.1 broke Hub downloads.

Keep `HEARTBEAT_ENABLED=false` for qualification. Start with `SKIP_TUNNEL=true`
for local tests. For `verify-vast.sh`, run setup with the dedicated candidate
hostname and tunnel. Enable the connector with `/root/.cloudflared/tunnel-enabled`
and rerun `/root/onstart.sh` with registration off.
Compare local and tunneled output again after reboot. Enable the production
heartbeat only after approval.

When replacing a worker with a different hostname, let the old heartbeat
expire while its tunnel and model can still serve requests. Confirm the new
worker is the sole entry in the `moss` pool and verify Gen traffic there
before retiring the old instance. A 502 from a stopped origin can reach
users while that hostname is still registered.
