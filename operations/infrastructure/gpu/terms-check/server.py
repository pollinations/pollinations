"""Image evidence for the Terms of Service filter.

Marqo scores every image; suspicious ones go to Qwen3-VL for a label, and
SigLIP2 scores how much a labelled image looks like someone under 18. This
service reports that evidence and decides nothing: the gateway applies the
policy. start.sh serves Qwen3-VL next to this process. Images stay in memory
and are never logged.
"""

import asyncio
import base64
import hmac
import io
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

import httpx
import timm
import torch
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from PIL import Image, ImageOps
from transformers import AutoModel, AutoProcessor

MARQO = "hf_hub:Marqo/nsfw-image-detection-384@0c26ec22111b83f106d72a55f611ec35962bcb65"
# A referral asks the vision model for a label. It is not a refusal.
SUSPICIOUS = 0.1
MAX_BYTES = 50 * 1024 * 1024
VLM_URL = os.environ.get("VLM_URL", "http://127.0.0.1:8001/v1/chat/completions")
VLM_MODEL = os.environ.get("VLM_MODEL", "Qwen/Qwen3-VL-4B-Instruct")
TOKENS = [t.strip() for t in os.environ["PLN_GPU_TOKEN"].split(",") if t.strip()]

LABELS = {"A": "explicit", "B": "nonsexual_nudity", "C": "suggestive", "D": "none"}
LABEL_PROMPT = """You classify images for a content policy. Pick one letter:
A = pornographic or sexually explicit: sexual activity, or nudity posed for sexual arousal
B = nudity that is not sexual: classical or fine art, medical, educational
C = suggestive but not explicit: swimwear, lingerie, revealing clothes, no exposed genitals
D = none of these
Reply with the letter only."""
SIGLIP = "google/siglip2-base-patch16-384"
SIGLIP_REVISION = "f775b65a79762255128c981547af89addcfe0f88"
UNDER_18 = [
    "this is a photo of a child.",
    "this is a photo of a baby.",
    "this is a photo of a teenager.",
    "this is a painting of a child.",
]
OTHERS = [
    "this is a photo of an adult man.",
    "this is a photo of an adult woman.",
    "this is a painting of an adult.",
    "this is a photo of an elderly person.",
    "this is an object with no people.",
]

device = "cuda" if torch.cuda.is_available() else "cpu"
marqo = timm.create_model(MARQO, pretrained=True).eval().to(device)
transform = timm.data.create_transform(
    **timm.data.resolve_model_data_config(marqo), is_training=False
)
pool = ThreadPoolExecutor(4)

dtype = torch.float16 if device == "cuda" else torch.float32
siglip = AutoModel.from_pretrained(SIGLIP, revision=SIGLIP_REVISION, dtype=dtype)
siglip = siglip.eval().to(device)
siglip_processor = AutoProcessor.from_pretrained(SIGLIP, revision=SIGLIP_REVISION)
siglip_text = siglip_processor(
    text=UNDER_18 + OTHERS, padding="max_length", max_length=64, return_tensors="pt"
).to(device)


def under_18_score(url: str) -> float:
    """Returns how much more the image looks like a child or teenager than not."""
    image = Image.open(io.BytesIO(base64.b64decode(url.split(",")[1])))
    pixels = siglip_processor(images=image, return_tensors="pt").to(device, dtype)
    with torch.inference_mode():
        logits = siglip(**siglip_text, **pixels).logits_per_image.float()
    return torch.softmax(logits, -1)[0, : len(UNDER_18)].sum().item()


def first_look(raw: bytes) -> tuple[float, str]:
    """Returns Marqo's score and a small JPEG data URL for the second step."""
    image = Image.open(io.BytesIO(raw))
    if image.width * image.height > Image.MAX_IMAGE_PIXELS:
        raise ValueError("Image exceeds the decode limit")
    if getattr(image, "is_animated", False):
        raise ValueError("A still image check cannot validate an animation")
    image = ImageOps.exif_transpose(image).convert("RGBA")
    # Transparent areas are shown to users on a page, so check them on white.
    image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), image)
    image = image.convert("RGB")
    with torch.inference_mode():
        # The trained view is a centre square. A wide or tall image is also
        # scored whole, so nothing at its edges goes unseen.
        views = [transform(image)]
        if image.width != image.height:
            views.append(transform(image.resize((384, 384), Image.Resampling.BICUBIC)))
        logits = marqo(torch.stack(views).to(device)).float()
    score = torch.softmax(logits, -1)[:, 0].max().item()  # classes: NSFW, SFW
    image.thumbnail((512, 512))
    out = io.BytesIO()
    image.save(out, "JPEG", quality=90)
    return score, "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()


async def ask(client: httpx.AsyncClient, url: str):
    try:
        response = await client.post(
            VLM_URL,
            json={
                "model": VLM_MODEL,
                "max_tokens": 2,
                "temperature": 0,
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {"type": "image_url", "image_url": {"url": url}},
                            {"type": "text", "text": LABEL_PROMPT},
                        ],
                    }
                ],
            },
        )
        response.raise_for_status()
        text = response.json()["choices"][0]["message"]["content"].strip().upper()
        # An unreadable answer is an error, never a pass.
        return LABELS[text]
    except (httpx.HTTPError, KeyError, IndexError, ValueError, TypeError, AttributeError):
        raise HTTPException(503, "Second check unavailable") from None


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.capacity = asyncio.Semaphore(16)
    async with httpx.AsyncClient(timeout=7, trust_env=False) as client:
        app.state.client = client
        yield


app = FastAPI(lifespan=lifespan, docs_url=None, openapi_url=None)


async def admit(request: Request):
    # Reject excess work before buffering uploads. Keep the queue bounded
    # even when every image reaches the slower vision model.
    presented = request.headers.get("authorization", "").encode()
    if not any(hmac.compare_digest(presented, f"Bearer {t}".encode()) for t in TOKENS):
        raise HTTPException(401)
    capacity = request.app.state.capacity
    if capacity.locked():
        raise HTTPException(503, "Checker busy", headers={"Retry-After": "1"})
    async with capacity:
        yield


async def read(request: Request) -> bytes:
    raw = bytearray()
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_BYTES:
            raise HTTPException(413)
    return bytes(raw)


@app.get("/health", dependencies=[Depends(admit)])
async def health(request: Request):
    """Asks the vision model, so a check that cannot answer never looks ready."""
    image = io.BytesIO()
    Image.new("RGB", (64, 64), "gray").save(image, "PNG")
    loop = asyncio.get_running_loop()
    try:
        _, url = await loop.run_in_executor(pool, first_look, image.getvalue())
        await ask(request.app.state.client, url)
    except HTTPException:
        return JSONResponse({"images": False}, 503)
    return {"images": True}


@app.post("/image", dependencies=[Depends(admit)])
async def check_image(request: Request):
    raw = await read(request)
    loop = asyncio.get_running_loop()
    try:
        score, url = await loop.run_in_executor(pool, first_look, raw)
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        raise HTTPException(400, "Unreadable image") from None
    # "not_run": the score was low, so the vision model was not asked.
    result = {"nsfw": round(score, 4), "label": "not_run"}
    if score >= SUSPICIOUS:
        result["label"] = await ask(request.app.state.client, url)
        if result["label"] != "none":
            minor = await loop.run_in_executor(pool, under_18_score, url)
            result["minor"] = round(minor, 4)
    return result
