import os
import io
import base64
import logging
import asyncio
import torch
import aiohttp
import requests
import numpy as np
from PIL import Image
from diffusers import ZImagePipeline
import time
from fastapi import FastAPI, HTTPException, Header, Depends
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator, ValidationInfo
import threading
import warnings
from contextlib import asynccontextmanager
from utility import StableDiffusionSafetyChecker, replace_numpy_with_python, replace_sets_with_lists, numpy_to_pil
from transformers import AutoFeatureExtractor
from dimensions import MAX_FINAL_PIXELS, calculate_generation_dimensions
from generation_queue import GenerationQueue
from schedule import DEFAULT_STEPS, make_shifted_tangent_sigmas
from scheduler import AB2FlowMatchScheduler

os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
os.environ["TQDM_DISABLE"] = "1"
warnings.filterwarnings("ignore")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    datefmt="%H:%M:%S"
)
logger = logging.getLogger(__name__)
for noisy in ["httpx", "httpcore", "urllib3", "diffusers", "transformers", "huggingface_hub"]:
    logging.getLogger(noisy).setLevel(logging.WARNING)


def get_public_ip():
    try:
        response = requests.get('https://api.ipify.org', timeout=5)
        return response.text
    except Exception:
        return None


async def send_heartbeat():
    public_ip = os.getenv("PUBLIC_IP")
    if not public_ip:
        public_ip = await asyncio.get_event_loop().run_in_executor(None, get_public_ip)
    if public_ip:
        try:
            port = int(os.getenv("PUBLIC_PORT", os.getenv("PORT", "10002")))
            url = f"https://{public_ip}"
            service_type = os.getenv("SERVICE_TYPE", "zimage")
            register_url = os.getenv("REGISTER_URL", "https://gen.pollinations.ai/register")
            token = os.getenv("PLN_GPU_TOKEN", "").split(",")[0]
            headers = {"Authorization": f"Bearer {token}"} if token else {}
            async with aiohttp.ClientSession() as session:
                async with session.post(
                    register_url,
                    json={'url': url, 'type': service_type},
                    headers=headers,
                ) as response:
                    if response.status == 200:
                        logger.info(f"Heartbeat sent successfully. URL: {url}, type: {service_type}")
                    else:
                        logger.error(f"Failed to send heartbeat. Status: {response.status}")
        except Exception as e:
            logger.error(f"Error sending heartbeat: {e}")


async def periodic_heartbeat():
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
        except Exception as e:
            logger.error(f"Error in periodic heartbeat: {e}")
            await asyncio.sleep(5)


MODEL_ID = "Tongyi-MAI/Z-Image-Turbo"
MODEL_CACHE = os.getenv("MODEL_CACHE", "model_cache")
SAFETY_NSFW_MODEL = "CompVis/stable-diffusion-safety-checker"
# Diffusers appends terminal 0.0 automatically, so pass the first num_steps sigmas.
CONFIG_D_SIGMAS = make_shifted_tangent_sigmas(DEFAULT_STEPS)[:-1]
QUEUE_LIMIT = int(os.getenv("QUEUE_LIMIT", "5"))

generate_lock = threading.Lock()
generation_queue = GenerationQueue(QUEUE_LIMIT)


class ImageRequest(BaseModel):
    prompts: list[str] = Field(default=["a photo of an astronaut riding a horse on mars"], min_length=1)
    width: int = Field(default=1024, ge=256, le=4096)
    height: int = Field(default=1024, ge=256, le=4096)
    seed: int | None = None
    
    @field_validator('height')
    @classmethod
    def validate_total_pixels(cls, height: int, info: ValidationInfo) -> int:
        """Validate total pixel count doesn't exceed MAX_FINAL_PIXELS"""
        if 'width' in info.data:
            width = info.data['width']
            total_pixels = width * height
            if total_pixels > MAX_FINAL_PIXELS:
                raise ValueError(
                    f"Requested {width}x{height} = {total_pixels:,} pixels exceeds limit of {MAX_FINAL_PIXELS:,} pixels. "
                    f"Max: 1536x1536 or equivalent area."
                )
        return height


def calc_time(start, end, msg):
    elapsed = end - start
    print(f"{msg} time: {elapsed:.2f} seconds")


# Global model instances (initialized in lifespan)
pipe = None
heartbeat_task = None
# During a rotation PLN_GPU_TOKEN holds two comma-separated tokens: send the first, accept either.
BACKEND_TOKEN = os.getenv("PLN_GPU_TOKEN")
SAFETY_EXTRACTOR = None
SAFETY_MODEL = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Handle startup and shutdown of the application."""
    global pipe, heartbeat_task, SAFETY_EXTRACTOR, SAFETY_MODEL
    
    logger.info(f"Starting up (compile_transformer={COMPILE_TRANSFORMER})...")
    if not BACKEND_TOKEN:
        logger.critical("PLN_GPU_TOKEN not configured - refusing to start")
        raise RuntimeError("PLN_GPU_TOKEN must be configured")
    
    # Load models
    load_model_time = time.time()
    try:
        pipe = ZImagePipeline.from_pretrained(
            MODEL_ID,
            torch_dtype=torch.bfloat16,
            cache_dir=MODEL_CACHE,
            low_cpu_mem_usage=False,  # Faster loading
        ).to("cuda")
        # CONFIG_D_SIGMAS already includes shift=3.0; keep scheduler shift=1.0 to avoid double-shifting.
        pipe.scheduler = AB2FlowMatchScheduler(shift=1.0)
        if COMPILE_TRANSFORMER:
            # Compile each repeated transformer block (regional compilation), then
            # run one small generation so the compile finishes before /health is up.
            pipe.transformer.compile_repeated_blocks(mode="default", dynamic=True)
            warmup_start = time.time()
            with torch.inference_mode():
                pipe(
                    prompt="warmup",
                    width=256,
                    height=256,
                    num_inference_steps=DEFAULT_STEPS,
                    sigmas=list(CONFIG_D_SIGMAS),
                    guidance_scale=0.0,
                )
            calc_time(warmup_start, time.time(), "Compile warmup")
        
        # Initialize NSFW safety checker
        if not is_safety_checker_enabled():
            logger.warning("Safety checker disabled (ENABLE_SAFETY_CHECKER env var)")
            SAFETY_EXTRACTOR = None
            SAFETY_MODEL = None
        else:
            SAFETY_EXTRACTOR = AutoFeatureExtractor.from_pretrained(
                SAFETY_NSFW_MODEL,
                cache_dir="model_cache"
            )
            SAFETY_MODEL = StableDiffusionSafetyChecker.from_pretrained(
                SAFETY_NSFW_MODEL,
                cache_dir="model_cache"
            ).to("cuda")
        
        load_model_time_end = time.time()
        calc_time(load_model_time, load_model_time_end, "Time to load models")
        logger.info("Models loaded successfully")
    except Exception as e:
        logger.error(f"Failed to load models: {e}")
        raise
    
    # Fresh Vast workers stay out of production until direct verification and
    # load testing pass. Existing deployments keep heartbeats enabled by
    # default because they do not set HEARTBEAT_ENABLED.
    if _truthy_env(os.getenv("HEARTBEAT_ENABLED", "true")):
        heartbeat_task = asyncio.create_task(periodic_heartbeat())
    else:
        logger.warning("Production heartbeat disabled")
    
    yield
    
    # Cleanup
    if heartbeat_task:
        heartbeat_task.cancel()
        try:
            await heartbeat_task
        except asyncio.CancelledError:
            pass
    
    logger.info("Shutting down...")


app = FastAPI(title="Z-Image-Turbo API", lifespan=lifespan)


def _truthy_env(value: str | None) -> bool:
    if value is None:
        return False
    return value.strip() in {"1", "true", "TRUE", "yes", "YES"}


# Off until a canary shows the compiled output matches eager and VRAM stays in budget.
COMPILE_TRANSFORMER = _truthy_env(os.getenv("COMPILE_TRANSFORMER"))


def is_safety_checker_enabled() -> bool:
    # Disabled by default. Can be explicitly enabled via ENABLE_SAFETY_CHECKER.
    enable_value = os.getenv("ENABLE_SAFETY_CHECKER")
    if enable_value is None:
        return False

    return _truthy_env(enable_value)


def verify_backend_token(
    x_backend_token: str = Header(None, alias="x-backend-token"),
):
    """Verify backend authentication token.
    
    Requires x-backend-token header validated against PLN_GPU_TOKEN env var.
    """
    if not x_backend_token or x_backend_token not in [t.strip() for t in BACKEND_TOKEN.split(",")]:
        logger.warning("Invalid or missing backend token")
        raise HTTPException(status_code=403, detail="Unauthorized")
    return True


def check_nsfw(image_array, safety_checker_adj: float = 0.0):
    if not is_safety_checker_enabled():
        return False, {}
    if isinstance(image_array, np.ndarray):
        if image_array.max() <= 1.0:
            image_array = (image_array * 255).astype("uint8")
        else:
            image_array = image_array.astype("uint8")
        x_image = Image.fromarray(image_array)
        x_image = [x_image]
    elif isinstance(image_array, list) and not isinstance(image_array[0], Image.Image):
        x_image = numpy_to_pil(image_array)
    else:
        x_image = image_array if isinstance(image_array, list) else [image_array]
    if SAFETY_EXTRACTOR is None or SAFETY_MODEL is None:
        return False, {}
    safety_checker_input = SAFETY_EXTRACTOR(x_image, return_tensors="pt").to("cuda")
    has_nsfw_concept, concepts = SAFETY_MODEL(
        images=x_image,
        clip_input=safety_checker_input.pixel_values
    )
    has_nsfw_bool = bool(has_nsfw_concept[0])
    return (
        has_nsfw_bool,
        replace_numpy_with_python(replace_sets_with_lists(concepts[0] if isinstance(concepts, list) else concepts))
    )


def reserve_generation_slot():
    with generation_queue.slot():
        yield


if os.getenv("GPU_DIRECT_URL"):
    @app.post("/generate/health", status_code=204, include_in_schema=False)
    async def backup_health(_auth=Depends(verify_backend_token)):
        if pipe is None:
            raise HTTPException(status_code=503, detail="Model not loaded")


@app.post("/generate")
def generate(
    request: ImageRequest,
    _auth: bool = Depends(verify_backend_token),
    _slot: None = Depends(reserve_generation_slot),
):
    logger.info(f"Request: {request}")
    if pipe is None:
        raise HTTPException(status_code=503, detail="Model not loaded")
    seed = request.seed if request.seed is not None else int.from_bytes(os.urandom(8), "big")
    logger.info(f"Using seed: {seed}")
    generator = torch.Generator("cuda").manual_seed(seed)
    gen_w, gen_h, final_w, final_h, should_upscale = calculate_generation_dimensions(request.width, request.height)
    logger.info(f"Requested: {request.width}x{request.height} -> Generation: {gen_w}x{gen_h} -> Final: {final_w}x{final_h} (upscale: {should_upscale})")
    
    try:
        # Lock entire pipeline: generation + safety check
        with generate_lock:
            with torch.inference_mode():
                output = pipe(
                    prompt=request.prompts[0],
                    generator=generator,
                    width=gen_w,
                    height=gen_h,
                    num_inference_steps=DEFAULT_STEPS,
                    sigmas=list(CONFIG_D_SIGMAS),
                    guidance_scale=0.0,
                )
            image = output.images[0]

            if is_safety_checker_enabled():
                has_nsfw, concepts = check_nsfw(np.array(image), safety_checker_adj=0.0)
                if has_nsfw:
                    logger.warning(f"NSFW detected - bad_concepts: {concepts.get('bad_concepts', [])}, concept_scores: {concepts.get('concept_scores', {})}")
                    raise HTTPException(status_code=400, detail="NSFW content detected")

        if should_upscale:
            logger.info(f"Upscaling {gen_w}x{gen_h} -> {final_w}x{final_h} with Lanczos")
            upscaled_image = image.resize((final_w, final_h), Image.Resampling.LANCZOS)
        else:
            upscaled_image = image
        
        # Encode image (outside lock for faster response)
        img_byte_arr = io.BytesIO()
        upscaled_image.save(img_byte_arr, format='JPEG', quality=95)
        img_base64 = base64.b64encode(img_byte_arr.getvalue()).decode('utf-8')
        response_content = [{
            "image": img_base64,
            "has_nsfw_concept": False,
            "concept": [],
            "width": upscaled_image.width,
            "height": upscaled_image.height,
            "seed": seed,
            "prompt": request.prompts[0]
        }]
        return JSONResponse(content=response_content)
    except torch.cuda.OutOfMemoryError as e:
        logger.error(f"CUDA OOM Error: {e} - Exiting to trigger restart")
        # A request-thread SystemExit does not stop Uvicorn.
        os._exit(1)


@app.get("/health")
async def health():
    if pipe is None:
        raise HTTPException(status_code=503, detail="Model not loaded")
    return {"status": "healthy", "model": MODEL_ID, "compile_transformer": COMPILE_TRANSFORMER}


if __name__ == "__main__":
    import uvicorn
    port = int(os.getenv("PORT", "10002"))
    host = "127.0.0.1" if os.getenv("GPU_DIRECT_URL") else "0.0.0.0"
    uvicorn.run(app, host=host, port=port)
