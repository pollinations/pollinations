# MOSS-Image-SFT Server

FastAPI server for quantised `OpenMOSS-Team/MOSS-Image-SFT` (`INT8-ConvRot` transformer + unmerged 4-step rank-64 distillation LoRA, native resolution with no upscaler).

## Performance (RTX 4090, `w4a8_gptq` default)

- **512×512**: ~0.39 s
- **1024×1024**: ~1.74 s
- **1920×1088**: ~4.20 s
- **VRAM**: ~12.2 GB loaded, ~14.2 GB at 1024×1024, ~16.5 GB peak at 1920×1088 (`MAX_PIXELS=2097152`)

## Vast.ai deployment

Target hardware is a single 24 GB RTX 4090 instance (`pytorch/pytorch:2.8.0-cuda12.8-cudnn9-devel`) with CUDA 12.8+ and at least 70 GB disk.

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

Production registration (`HEARTBEAT_ENABLED=false`) and tunnel startup remain disabled until `/health`, determinism (`verify-vast.sh`), and queue shedding pass locally.
