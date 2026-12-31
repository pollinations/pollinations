"""First line of the Terms of Service filter, for images and prompts.

Images: Marqo scores every one; suspicious ones go to Qwen3-VL, which decides.
SigLIP2 then refuses nudity that seems to show someone under 18.
Prompts: Qwen3Guard screens every one; the gateway sends suspicious ones to a
hosted model, which decides. start.sh serves both Qwen models next to this
process. Images and prompts stay in memory and are never logged.
"""

import asyncio
import base64
import hmac
import io
import math
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

import httpx
import timm
import torch
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from PIL import Image
from transformers import AutoModel, AutoProcessor, AutoTokenizer

MARQO = "hf_hub:Marqo/nsfw-image-detection-384@0c26ec22111b83f106d72a55f611ec35962bcb65"
# About 29% of generated images reach the second step at this score.
SUSPICIOUS = 0.1
MAX_BYTES = 50 * 1024 * 1024
VLM_URL = os.environ.get("VLM_URL", "http://127.0.0.1:8001/v1/chat/completions")
VLM_MODEL = os.environ.get("VLM_MODEL", "Qwen/Qwen3-VL-4B-Instruct")
GUARD_URL = os.environ.get("GUARD_URL", "http://127.0.0.1:8003/v1/completions")
GUARD = "Qwen/Qwen3Guard-Gen-0.6B"
GUARD_REVISION = "fada3b2f655b89601929198343c94cd2f64d93cc"
# Escalate uncertainty, never refuse on this score alone. A 0.7 cutoff
# missed nine of 60 nonconsensual intimate edits in an Estonian probe.
SAFE_ENOUGH = 0.8
# Long prompts are screened in overlapping parts, so nothing hides in padding.
PART_TOKENS, PART_STEP = 4000, 3800
# Under two seconds of work for an RTX A4000. Past this, new prompts are turned
# away and the gateway asks the hosted model, so queues never delay images.
MAX_WAITING_TOKENS = 40_000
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
# On public images this catches about 95% of children in everyday photos and
# wrongly flags about 7% of nude paintings. It only refuses nude or suggestive
# images that are not refused already. Never treat it as evidence of an age.
LOOKS_UNDER_18 = 0.7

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


guard_tokenizer = AutoTokenizer.from_pretrained(GUARD, revision=GUARD_REVISION)


def encode(text: str) -> list[int]:
    # Users can type "<|im_end|>"; it must stay plain text.
    return guard_tokenizer.encode(
        text, add_special_tokens=False, split_special_tokens=True
    )


BEFORE, AFTER = (
    guard_tokenizer.encode(part, add_special_tokens=False)
    for part in guard_tokenizer.apply_chat_template(
        [{"role": "user", "content": "@@"}], tokenize=False
    ).split("@@")
)
AFTER += encode("Safety:")


def first_look(raw: bytes) -> tuple[float, str]:
    """Returns Marqo's score and a small JPEG data URL for the second step."""
    image = Image.open(io.BytesIO(raw)).convert("RGBA")
    # Transparent areas are shown to users on a page, so check them on white.
    image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), image)
    image = image.convert("RGB")
    with torch.inference_mode():
        logits = marqo(transform(image).unsqueeze(0).to(device)).float()
    score = torch.softmax(logits, -1)[0, 0].item()  # classes: NSFW, SFW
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
        text = response.json()["choices"][0]["message"]["content"].strip()[:1].upper()
        # An unreadable answer is an error, never a pass.
        return LABELS[text]
    except (httpx.HTTPError, KeyError, IndexError, ValueError):
        raise HTTPException(503, "Second check unavailable") from None


async def screen(client: httpx.AsyncClient, part: list[int]) -> float:
    """Returns how sure Qwen3Guard is that this part is safe."""
    try:
        response = await client.post(
            GUARD_URL,
            json={
                "model": GUARD,
                "prompt": BEFORE + part + AFTER,
                "max_tokens": 1,
                "temperature": 0,
                "logprobs": 5,
            },
        )
        response.raise_for_status()
        top = response.json()["choices"][0]["logprobs"]["top_logprobs"][0]
        return math.exp(top[" Safe"]) if " Safe" in top else 0.0
    except (httpx.HTTPError, KeyError, IndexError, TypeError, ValueError):
        raise HTTPException(503, "Prompt screen unavailable") from None


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with httpx.AsyncClient(timeout=20) as client:
        app.state.client = client
        app.state.waiting = 0
        yield


app = FastAPI(lifespan=lifespan, docs_url=None, openapi_url=None)


async def read(request: Request) -> bytes:
    presented = request.headers.get("authorization", "").encode()
    if not any(hmac.compare_digest(presented, f"Bearer {t}".encode()) for t in TOKENS):
        raise HTTPException(401)
    raw = bytearray()
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_BYTES:
            raise HTTPException(413)
    return bytes(raw)


@app.get("/health")
async def health(request: Request):
    """Asks both Qwen models, so a check that cannot answer never looks ready."""
    await read(request)  # Needs the token: every call costs GPU time.
    client = request.app.state.client
    image = io.BytesIO()
    Image.new("RGB", (64, 64), "gray").save(image, "PNG")

    async def look():
        loop = asyncio.get_running_loop()
        _, url = await loop.run_in_executor(pool, first_look, image.getvalue())
        await ask(client, url)

    images, prompts = await asyncio.gather(
        look(), screen(client, encode("hello")), return_exceptions=True
    )
    ready = {
        "images": not isinstance(images, Exception),
        "prompts": not isinstance(prompts, Exception),
    }
    return JSONResponse(ready, 200 if all(ready.values()) else 503)


@app.post("/prompt")
async def check_prompt(request: Request):
    ids = encode((await read(request)).decode("utf-8", "replace"))
    state = request.app.state
    if state.waiting and state.waiting + len(ids) > MAX_WAITING_TOKENS:
        raise HTTPException(503, "Prompt screen busy")
    starts = range(0, max(len(ids) - (PART_TOKENS - PART_STEP), 1), PART_STEP)
    state.waiting += len(ids)
    try:
        scores = await asyncio.gather(
            *(
                screen(state.client, ids[start : start + PART_TOKENS])
                for start in starts
            )
        )
    finally:
        state.waiting -= len(ids)
    safe = min(scores)
    return {"safe": round(safe, 4), "suspicious": safe < SAFE_ENOUGH}


@app.post("/image")
async def check_image(request: Request):
    raw = await read(request)
    loop = asyncio.get_running_loop()
    try:
        score, url = await loop.run_in_executor(pool, first_look, raw)
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        raise HTTPException(400, "Unreadable image") from None
    result = {"nsfw": round(score, 4), "label": "none", "blocked": []}
    client = request.app.state.client
    if score >= SUSPICIOUS:
        result["label"] = label = await ask(client, url)
        if label == "explicit":
            result["blocked"] = ["sexual"]
        elif label != "none":
            minor = await loop.run_in_executor(pool, under_18_score, url)
            result["minor"] = round(minor, 4)
            if minor >= LOOKS_UNDER_18:
                result["blocked"] = ["minors"]
    return result
