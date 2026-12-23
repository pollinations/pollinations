"""
FLUX.2 Klein 4B - FastAPI GPU Server
====================================
Serves image generation via POST /generate with x-backend-token auth,
matching the pattern used by z-image and twinflow services.

Run:
    python handler.py
"""

import asyncio
import base64
import logging
import os
import time
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO

# Reduce allocator fragmentation on long-running GPU workers. This must be set
# before importing torch.
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

import torch
import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException
from PIL import Image
from pydantic import BaseModel, Field, model_validator

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("klein")

MODEL_ID = "black-forest-labs/FLUX.2-klein-4B"
MAX_PIXELS = 1536 * 1536
# During a rotation PLN_GPU_TOKEN holds two comma-separated tokens: send the first, accept either.
BACKEND_TOKEN = os.getenv("PLN_GPU_TOKEN")
if not BACKEND_TOKEN:
    logger.critical("PLN_GPU_TOKEN not configured - refusing to start")
    raise RuntimeError("PLN_GPU_TOKEN must be configured")

# Use Network Volume for HF cache if available
cache_dir = "/workspace/hf-cache" if os.path.isdir("/workspace") else None
if cache_dir:
    os.environ["HF_HUB_CACHE"] = cache_dir

# Load model at startup
logger.info(f"Loading {MODEL_ID}...")
from diffusers import Flux2KleinPipeline

pipe = Flux2KleinPipeline.from_pretrained(
    MODEL_ID,
    torch_dtype=torch.bfloat16,
    cache_dir=cache_dir,
).to("cuda")
logger.info("Model loaded and ready!")

# Off until a canary shows the compiled output matches eager and VRAM stays in budget.
COMPILE_TRANSFORMER = os.getenv("COMPILE_TRANSFORMER", "").strip().lower() in {"1", "true", "yes"}
if COMPILE_TRANSFORMER:
    # Compile each repeated transformer block (regional compilation), then run
    # one small generation, called like /generate, so the compile finishes
    # before the server answers /health.
    pipe.transformer.compile_repeated_blocks(mode="default", dynamic=True)
    warmup_start = time.time()
    pipe(prompt="warmup", width=256, height=256, guidance_scale=4.0, num_inference_steps=4)
    logger.info("Compile warmup took %.2fs", time.time() - warmup_start)

app = FastAPI()
# Keep the event loop free for probes. One worker serializes GPU use even if
# a caller cancels while its render is still running.
render_executor = ThreadPoolExecutor(max_workers=1)


def verify_backend_token(
    x_backend_token: str = Header(None, alias="x-backend-token"),
):
    if not x_backend_token or x_backend_token not in [t.strip() for t in BACKEND_TOKEN.split(",")]:
        logger.warning("Invalid or missing backend token")
        raise HTTPException(status_code=403, detail="Unauthorized")
    return True


class ImageRequest(BaseModel):
    model_config = {"extra": "ignore"}
    prompts: list[str] = Field(
        default=["a photo of an astronaut riding a horse on mars"], min_length=1
    )
    width: int = Field(default=1024, ge=256, le=4096)
    height: int = Field(default=1024, ge=256, le=4096)
    seed: int | None = None
    guidance_scale: float = 4.0
    num_inference_steps: int = 4
    images: list[str] = Field(default=[], description="Base64-encoded reference images for editing")

    @model_validator(mode="after")
    def validate_total_pixels(self):
        total_pixels = self.width * self.height
        if total_pixels > MAX_PIXELS:
            raise ValueError(
                f"Requested {self.width}x{self.height} ({total_pixels:,} pixels) "
                f"exceeds the {MAX_PIXELS:,}-pixel limit. "
                "Maximum area is 1536x1536, 2048x1152, or equivalent."
            )
        return self


@app.get("/health")
async def health():
    return {"status": "ok", "model": MODEL_ID, "compile_transformer": COMPILE_TRANSFORMER}


if os.getenv("GPU_DIRECT_URL"):
    @app.post("/generate/health", status_code=204, include_in_schema=False)
    async def backup_health(_auth=Depends(verify_backend_token)):
        if pipe is None:
            raise HTTPException(status_code=503, detail="Model not loaded")


@app.post("/generate")
async def generate(request: ImageRequest, _=Depends(verify_backend_token)):
    return await asyncio.get_running_loop().run_in_executor(render_executor, render, request)


def render(request: ImageRequest):
    prompt = request.prompts[0] if request.prompts else ""

    # Decode reference images if provided
    reference_images = None
    if request.images:
        reference_images = []
        for img_b64 in request.images[:10]:
            if img_b64.startswith("data:"):
                img_b64 = img_b64.split(",", 1)[1]
            # Bad reference image input is a client error (400), not a 500.
            try:
                img_bytes = base64.b64decode(img_b64)
                img = Image.open(BytesIO(img_bytes)).convert("RGB")
                # The pipeline's size/aspect checks are input errors too.
                pipe.image_processor.check_image_input(img)
            except (
                OSError,
                base64.binascii.Error,
                ValueError,
                Image.DecompressionBombError,
            ) as e:
                raise HTTPException(
                    status_code=400, detail=f"Invalid reference image: {e}"
                ) from e
            reference_images.append(img)
        if len(reference_images) == 1:
            reference_images = reference_images[0]

    seed = request.seed
    if seed is None:
        seed = int(torch.randint(0, 2**32, (1,)).item())
    generator = torch.Generator(device="cuda").manual_seed(seed)

    reference_count = min(len(request.images), 10)
    logger.info(
        "Generation started size=%dx%d reference_images=%d",
        request.width,
        request.height,
        reference_count,
    )

    t0 = time.time()
    try:
        image = pipe(
            image=reference_images,
            prompt=prompt,
            height=request.height,
            width=request.width,
            guidance_scale=request.guidance_scale,
            num_inference_steps=request.num_inference_steps,
            generator=generator,
        ).images[0]
    except torch.OutOfMemoryError as error:
        logger.error(
            "CUDA OOM size=%dx%d reference_images=%d: %s",
            request.width,
            request.height,
            reference_count,
            error,
        )
        torch.cuda.empty_cache()
        raise HTTPException(
            status_code=503,
            detail="GPU memory exhausted; use smaller dimensions or fewer reference images.",
        ) from error
    elapsed = time.time() - t0
    logger.info(f"Generation took {elapsed:.2f}s ({request.width}x{request.height})")

    buf = BytesIO()
    image.save(buf, format="PNG")
    img_base64 = base64.b64encode(buf.getvalue()).decode("utf-8")

    return [
        {
            "image": img_base64,
            "has_nsfw_concept": False,
            "concept": [],
            "width": request.width,
            "height": request.height,
            "seed": seed,
            "prompt": prompt,
        }
    ]


if __name__ == "__main__":
    host = "127.0.0.1" if os.getenv("GPU_DIRECT_URL") else "0.0.0.0"
    uvicorn.run(app, host=host, port=8000)
