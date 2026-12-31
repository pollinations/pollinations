import asyncio
from contextlib import asynccontextmanager
import base64
import hmac
import io
import logging
import os
import threading
import time
import warnings

import aiohttp
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationInfo, field_validator
import requests

from generation_queue import GenerationQueue

os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TQDM_DISABLE", "1")
warnings.filterwarnings("ignore")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger(__name__)
for noisy in ("httpx", "httpcore", "urllib3", "diffusers", "transformers", "huggingface_hub"):
    logging.getLogger(noisy).setLevel(logging.WARNING)

MODEL_ID = "OpenMOSS-Team/MOSS-Image-SFT"
MODEL_CACHE = os.getenv("MODEL_CACHE", "model_cache")
TEXT_ENCODER_QUANT = os.getenv("TEXT_ENCODER_QUANT", "w4a8_gptq")
NUM_INFERENCE_STEPS = int(os.getenv("NUM_INFERENCE_STEPS", "4"))
MAX_SEQUENCE_LENGTH = int(os.getenv("MAX_SEQUENCE_LENGTH", "1024"))
# Bounded for 24 GB VRAM (covers up to 1440x1440 / 2048x1024 / 1920x1072).
MAX_PIXELS = int(os.getenv("MAX_PIXELS", str(2048 * 1024)))
QUEUE_LIMIT = int(os.getenv("QUEUE_LIMIT", "8"))
SERVICE_TYPE = os.getenv("SERVICE_TYPE", "moss")
REGISTER_URL = os.getenv("REGISTER_URL", "https://gen.pollinations.ai/register")
# During a rotation PLN_GPU_TOKEN holds two comma-separated tokens: send the first, accept either.
BACKEND_TOKEN = os.getenv("PLN_GPU_TOKEN")


def _truthy_env(value: str | None) -> bool:
    if value is None:
        return False
    return value.strip().lower() in {"1", "true", "yes"}


COMPILE_TRANSFORMER = _truthy_env(os.getenv("COMPILE_TRANSFORMER", "true"))


def align_dimensions(width: int, height: int, max_pixels: int = MAX_PIXELS) -> tuple[int, int]:
    """Align dimensions to 16 px multiples while respecting min side and pixel cap."""
    gen_w = max(256, round(width / 16) * 16)
    gen_h = max(256, round(height / 16) * 16)
    while gen_w * gen_h > max_pixels and (gen_w > 256 or gen_h > 256):
        if gen_w >= gen_h and gen_w > 256:
            gen_w -= 16
        elif gen_h > 256:
            gen_h -= 16
        else:
            break
    return gen_w, gen_h


class ImageRequest(BaseModel):
    prompts: list[str] = Field(
        default=["a photo of an astronaut riding a horse on mars"],
        min_length=1,
    )
    width: int = Field(default=1024, ge=256, le=4096)
    height: int = Field(default=1024, ge=256, le=4096)
    seed: int | None = None

    @field_validator("height")
    @classmethod
    def validate_total_pixels(cls, height: int, info: ValidationInfo) -> int:
        width = info.data.get("width")
        if width is not None and width * height > MAX_PIXELS:
            raise ValueError(
                f"Requested {width}x{height} = {width * height:,} pixels exceeds limit of {MAX_PIXELS:,} pixels"
            )
        return height


def get_public_ip() -> str | None:
    try:
        return requests.get("https://api.ipify.org", timeout=5).text.strip()
    except Exception:
        return None


async def send_heartbeat() -> None:
    public_ip = os.getenv("PUBLIC_IP")
    if not public_ip:
        public_ip = await asyncio.get_event_loop().run_in_executor(None, get_public_ip)
    if not public_ip:
        return
    try:
        url = f"https://{public_ip}"
        token = (BACKEND_TOKEN or os.getenv("PLN_GPU_TOKEN", "")).split(",")[0]
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        async with aiohttp.ClientSession() as session:
            async with session.post(
                REGISTER_URL,
                json={"url": url, "type": SERVICE_TYPE},
                headers=headers,
            ) as response:
                if response.status == 200:
                    logger.info("Heartbeat sent successfully. URL: %s, type: %s", url, SERVICE_TYPE)
                else:
                    logger.error("Failed to send heartbeat. Status: %s", response.status)
    except Exception as exc:
        logger.error("Error sending heartbeat: %s", exc)


async def periodic_heartbeat() -> None:
    if os.getenv("GPU_DIRECT_URL"):
        from tunnel_heartbeat import report_tunnel

        return await report_tunnel()
    while True:
        try:
            await send_heartbeat()
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            logger.info("Heartbeat task cancelled")
            raise
        except Exception as exc:
            logger.error("Error in periodic heartbeat: %s", exc)
            await asyncio.sleep(5)


pipe = None
heartbeat_task = None
generate_fn = None
cuda_oom_error = RuntimeError
generate_lock = threading.Lock()
generation_queue = GenerationQueue(QUEUE_LIMIT)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global pipe, heartbeat_task, generate_fn, cuda_oom_error

    logger.info(
        "Starting MOSS-Image worker (text_encoder=%s, queue=%d, compile=%s)",
        TEXT_ENCODER_QUANT,
        QUEUE_LIMIT,
        COMPILE_TRANSFORMER,
    )
    if not BACKEND_TOKEN:
        logger.critical("PLN_GPU_TOKEN not configured - refusing to start")
        raise RuntimeError("PLN_GPU_TOKEN must be configured")

    import torch
    from moss_loader import generate_moss_image, load_moss_pipeline

    cuda_oom_error = torch.cuda.OutOfMemoryError
    generate_fn = generate_moss_image

    started = time.perf_counter()
    pipe = load_moss_pipeline(
        MODEL_CACHE,
        te_quant=TEXT_ENCODER_QUANT,
        device="cuda",
        compile_transformer=COMPILE_TRANSFORMER,
    )
    # Run one tiny inference so CUDA/Triton kernels compile before serving /health.
    _ = generate_moss_image(
        pipe,
        prompt="warmup",
        width=256,
        height=256,
        seed=0,
        steps=1,
        max_sequence_length=64,
    )
    logger.info("MOSS-Image ready in %.2fs", time.perf_counter() - started)

    if _truthy_env(os.getenv("HEARTBEAT_ENABLED", "true")):
        heartbeat_task = asyncio.create_task(periodic_heartbeat())
    else:
        logger.warning("Production heartbeat disabled")

    yield

    if heartbeat_task:
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass
    logger.info("Shutting down")


app = FastAPI(title="MOSS-Image-SFT API", lifespan=lifespan)


def verify_backend_token(
    x_backend_token: str | None = Header(None, alias="x-backend-token"),
) -> bool:
    expected = [t.strip() for t in (BACKEND_TOKEN or "").split(",")]
    if not x_backend_token or not any(hmac.compare_digest(x_backend_token, token) for token in expected):
        logger.warning("Invalid or missing backend token")
        raise HTTPException(status_code=403, detail="Unauthorized")
    return True


def reserve_generation_slot():
    with generation_queue.slot():
        yield


if os.getenv("GPU_DIRECT_URL"):
    @app.post("/generate/health", status_code=204, include_in_schema=False)
    async def backup_health(_auth=Depends(verify_backend_token)):
        if pipe is None or generate_fn is None:
            raise HTTPException(status_code=503, detail="Model not loaded")


@app.post("/generate")
def generate(
    request: ImageRequest,
    _auth: bool = Depends(verify_backend_token),
    _slot: None = Depends(reserve_generation_slot),
):
    if pipe is None or generate_fn is None:
        raise HTTPException(status_code=503, detail="Model not loaded")

    seed = request.seed if request.seed is not None else int.from_bytes(os.urandom(8), "big")
    gen_w, gen_h = align_dimensions(request.width, request.height, max_pixels=MAX_PIXELS)
    logger.info(
        "Generating %dx%d (requested %dx%d), seed=%s",
        gen_w,
        gen_h,
        request.width,
        request.height,
        seed,
    )

    try:
        with generate_lock:
            image = generate_fn(
                pipe,
                prompt=request.prompts[0],
                width=gen_w,
                height=gen_h,
                seed=seed,
                steps=NUM_INFERENCE_STEPS,
                max_sequence_length=MAX_SEQUENCE_LENGTH,
            )

        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=95)
        img_base64 = base64.b64encode(buf.getvalue()).decode("utf-8")
        return JSONResponse(
            content=[
                {
                    "image": img_base64,
                    "has_nsfw_concept": False,
                    "concept": [],
                    "width": image.width,
                    "height": image.height,
                    "seed": seed,
                    "prompt": request.prompts[0],
                }
            ]
        )
    except cuda_oom_error as exc:
        # sys.exit in this request thread would only raise SystemExit, which
        # Uvicorn catches; exit the whole process so the run loop restarts it.
        logger.error("CUDA OOM Error: %s - Exiting to trigger restart", exc)
        os._exit(1)


@app.get("/health")
async def health():
    if pipe is None:
        raise HTTPException(status_code=503, detail="Model not loaded")
    return {
        "status": "healthy",
        "model": MODEL_ID,
        "text_encoder_quant": TEXT_ENCODER_QUANT,
        "compile_transformer": COMPILE_TRANSFORMER,
    }


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "10002"))
    host = "127.0.0.1" if os.getenv("GPU_DIRECT_URL") else "0.0.0.0"
    uvicorn.run(app, host=host, port=port)
