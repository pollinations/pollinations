"""
Stage-1 Vision NSFW Classifier - FastAPI GPU/CPU Worker
=======================================================
Serves fast image NSFW scoring via POST /classify using Marqo
nsfw-image-detection-384 (timm/PyTorch FP16 or ONNX Runtime) with
micro-batching, bounded load shedding, and x-backend-token auth.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import logging
import os
import secrets
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from io import BytesIO
from typing import Protocol

import numpy as np
import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from PIL import Image, UnidentifiedImageError

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("moderation-vision")

MODEL_ID = os.getenv("VISION_MODEL_ID", "Marqo/nsfw-image-detection-384")
MODEL_LABEL = os.getenv("VISION_MODEL_LABEL", "marqo-nsfw-384")
VISION_BACKEND = os.getenv("VISION_BACKEND", "auto")
ONNX_MODEL_PATH = os.getenv("ONNX_MODEL_PATH", "")
QUEUE_LIMIT = int(os.getenv("QUEUE_LIMIT", "16"))
MAX_BATCH_SIZE = int(os.getenv("MAX_BATCH_SIZE", "8"))
BATCH_WAIT_MS = float(os.getenv("BATCH_WAIT_MS", "5"))
MAX_IMAGE_BYTES = int(os.getenv("MAX_IMAGE_BYTES", str(20 * 1024 * 1024)))
BACKEND_TOKEN = os.getenv("PLN_GPU_TOKEN")

if not BACKEND_TOKEN:
    logger.critical("PLN_GPU_TOKEN not configured - refusing to start")
    raise RuntimeError("PLN_GPU_TOKEN must be configured")

cache_dir = "/workspace/hf-cache" if os.path.isdir("/workspace") else None
if cache_dir:
    os.environ.setdefault("HF_HUB_CACHE", cache_dir)


class VisionClassifier(Protocol):
    backend_name: str

    def classify_batch(self, images: list[Image.Image]) -> list[tuple[float, float]]:
        """Return (nsfw_score, sfw_score) per RGB image."""
        ...


def _softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=-1, keepdims=True)
    exp = np.exp(shifted)
    return exp / np.sum(exp, axis=-1, keepdims=True)


def _resolve_nsfw_sfw_indices(label_names: list[str] | None) -> tuple[int, int]:
    if not label_names:
        return 0, 1
    lowered = [str(name).strip().lower() for name in label_names]
    nsfw_idx = next((i for i, name in enumerate(lowered) if "nsfw" in name), 0)
    sfw_idx = next((i for i, name in enumerate(lowered) if name == "sfw" or ("sfw" in name and "nsfw" not in name)), 1)
    if nsfw_idx == sfw_idx:
        return 0, 1
    return nsfw_idx, sfw_idx


class TimmVisionClassifier:
    def __init__(self, model_id: str) -> None:
        import timm
        import torch

        self.torch = torch
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.dtype = torch.float16 if self.device == "cuda" else torch.float32
        self.backend_name = f"timm:{self.device}:{self.dtype}".replace("torch.", "")

        logger.info("Loading timm model %s on %s (%s)...", model_id, self.device, self.dtype)
        self.model = timm.create_model(f"hf_hub:{model_id}", pretrained=True)
        self.model.eval().to(device=self.device, dtype=self.dtype)

        data_cfg = timm.data.resolve_model_data_config(self.model)
        self.transform = timm.data.create_transform(**data_cfg, is_training=False)
        label_names = getattr(self.model, "pretrained_cfg", {}).get("label_names")
        self.nsfw_idx, self.sfw_idx = _resolve_nsfw_sfw_indices(label_names)

        # Warmup once so CUDA/JIT graphs do not hit the first live request.
        dummy = Image.new("RGB", (384, 384), "gray")
        self.classify_batch([dummy])
        logger.info("Vision model ready (%s)", self.backend_name)

    def classify_batch(self, images: list[Image.Image]) -> list[tuple[float, float]]:
        tensors = [self.transform(img) for img in images]
        batch = self.torch.stack(tensors).to(device=self.device, dtype=self.dtype)
        with self.torch.inference_mode():
            logits = self.model(batch)
            probs = self.torch.softmax(logits.float(), dim=-1).cpu().numpy()
        return [
            (float(row[self.nsfw_idx]), float(row[self.sfw_idx]))
            for row in probs
        ]


class OnnxVisionClassifier:
    def __init__(self, onnx_path: str) -> None:
        import onnxruntime as ort

        providers = (
            ["CUDAExecutionProvider", "CPUExecutionProvider"]
            if "CUDAExecutionProvider" in ort.get_available_providers()
            else ["CPUExecutionProvider"]
        )
        self.session = ort.InferenceSession(onnx_path, providers=providers)
        self.input_name = self.session.get_inputs()[0].name
        self.input_shape = self.session.get_inputs()[0].shape
        self.size = int(self.input_shape[-1]) if isinstance(self.input_shape[-1], int) else 384
        self.nsfw_idx = int(os.getenv("ONNX_NSFW_INDEX", "0"))
        self.sfw_idx = int(os.getenv("ONNX_SFW_INDEX", "1"))
        self.backend_name = f"onnxruntime:{self.session.get_providers()[0]}"
        logger.info("ONNX vision model ready (%s)", self.backend_name)

    def _preprocess(self, image: Image.Image) -> np.ndarray:
        resized = image.resize((self.size, self.size), Image.Resampling.BICUBIC)
        arr = np.asarray(resized, dtype=np.float32) / 255.0
        # SigLIP / Marqo standard [-1, 1] normalization (mean=0.5, std=0.5).
        arr = (arr - 0.5) / 0.5
        return np.transpose(arr, (2, 0, 1))

    def classify_batch(self, images: list[Image.Image]) -> list[tuple[float, float]]:
        batch = np.stack([self._preprocess(img) for img in images], axis=0)
        outputs = self.session.run(None, {self.input_name: batch})
        probs = _softmax(np.asarray(outputs[0], dtype=np.float32))
        return [
            (float(row[self.nsfw_idx]), float(row[self.sfw_idx]))
            for row in probs
        ]


def load_classifier() -> VisionClassifier:
    if VISION_BACKEND == "onnx" or (VISION_BACKEND == "auto" and ONNX_MODEL_PATH):
        if not ONNX_MODEL_PATH:
            raise RuntimeError("ONNX_MODEL_PATH must be set when VISION_BACKEND=onnx")
        return OnnxVisionClassifier(ONNX_MODEL_PATH)
    return TimmVisionClassifier(MODEL_ID)


@dataclass
class BatchItem:
    image: Image.Image
    future: asyncio.Future[tuple[float, float, float]]


classifier: VisionClassifier | None = None
request_queue: asyncio.Queue[BatchItem] | None = None
worker_task: asyncio.Task[None] | None = None
pending_requests = 0


def set_classifier_for_test(mock_classifier: VisionClassifier | None) -> None:
    global classifier
    classifier = mock_classifier


async def _batch_worker() -> None:
    assert request_queue is not None
    while True:
        first = await request_queue.get()
        batch: list[BatchItem] = [first]
        deadline = time.monotonic() + (BATCH_WAIT_MS / 1000.0)
        while len(batch) < MAX_BATCH_SIZE:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                nxt = await asyncio.wait_for(request_queue.get(), timeout=remaining)
                batch.append(nxt)
            except asyncio.TimeoutError:
                break

        t0 = time.perf_counter()
        try:
            active_classifier = classifier
            if active_classifier is None:
                raise RuntimeError("Vision classifier is not initialized")
            images = [item.image for item in batch]
            scores = await asyncio.to_thread(active_classifier.classify_batch, images)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            for item, (nsfw_score, sfw_score) in zip(batch, scores, strict=True):
                if not item.future.done():
                    item.future.set_result((nsfw_score, sfw_score, elapsed_ms))
        except Exception as exc:
            for item in batch:
                if not item.future.done():
                    item.future.set_exception(exc)
        finally:
            for _ in batch:
                request_queue.task_done()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global classifier, request_queue, worker_task
    if classifier is None:
        classifier = load_classifier()
    request_queue = asyncio.Queue(maxsize=QUEUE_LIMIT)
    worker_task = asyncio.create_task(_batch_worker())
    try:
        yield
    finally:
        if worker_task is not None:
            worker_task.cancel()
            try:
                await worker_task
            except asyncio.CancelledError:
                pass
            worker_task = None
        request_queue = None


app = FastAPI(lifespan=lifespan)


def verify_backend_token(
    x_backend_token: str | None = Header(default=None, alias="x-backend-token"),
) -> bool:
    if not x_backend_token or not secrets.compare_digest(x_backend_token, BACKEND_TOKEN or ""):
        logger.warning("Invalid or missing backend token")
        raise HTTPException(status_code=403, detail="Unauthorized")
    return True


def decode_image_bytes(raw_bytes: bytes) -> Image.Image:
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Empty image payload")
    if len(raw_bytes) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image payload exceeds size limit")
    try:
        img = Image.open(BytesIO(raw_bytes))
        img.load()
        return img.convert("RGB")
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid image: {exc}") from exc


async def extract_request_image(request: Request) -> Image.Image:
    content_type = (request.headers.get("content-type") or "").lower()
    raw_body = await request.body()
    if not raw_body:
        raise HTTPException(status_code=400, detail="Empty request body")
    if len(raw_body) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Request payload exceeds size limit")

    if "application/json" in content_type:
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON payload") from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("image_b64"), str):
            raise HTTPException(status_code=400, detail="Expected JSON with image_b64 string")
        b64_value = payload["image_b64"]
        if b64_value.startswith("data:"):
            b64_value = b64_value.split(",", 1)[-1]
        try:
            image_bytes = base64.b64decode(b64_value, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise HTTPException(status_code=400, detail=f"Invalid base64 image: {exc}") from exc
        return await asyncio.to_thread(decode_image_bytes, image_bytes)

    return await asyncio.to_thread(decode_image_bytes, raw_body)


@app.get("/health")
async def health():
    if classifier is None:
        raise HTTPException(status_code=503, detail="Model not ready")
    return {
        "status": "ok",
        "model": MODEL_LABEL,
        "backend": classifier.backend_name,
        "pending": pending_requests,
        "queue_limit": QUEUE_LIMIT,
    }


@app.post("/classify")
async def classify(request: Request, _=Depends(verify_backend_token)):
    global pending_requests
    if request_queue is None or classifier is None:
        raise HTTPException(status_code=503, detail="Classifier unavailable")

    if pending_requests >= QUEUE_LIMIT:
        raise HTTPException(status_code=503, detail="Classifier queue full")

    image = await extract_request_image(request)
    if pending_requests >= QUEUE_LIMIT:
        raise HTTPException(status_code=503, detail="Classifier queue full")

    loop = asyncio.get_running_loop()
    future: asyncio.Future[tuple[float, float, float]] = loop.create_future()
    item = BatchItem(image=image, future=future)

    pending_requests += 1
    try:
        try:
            request_queue.put_nowait(item)
        except asyncio.QueueFull as exc:
            raise HTTPException(status_code=503, detail="Classifier queue full") from exc
        nsfw_score, sfw_score, latency_ms = await future
    finally:
        pending_requests -= 1

    return {
        "model": MODEL_LABEL,
        "nsfw_score": round(nsfw_score, 6),
        "sfw_score": round(sfw_score, 6),
        "latency_ms": round(latency_ms, 2),
    }


if __name__ == "__main__":
    # Single worker process keeps one CUDA model replica with async micro-batching.
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=int(os.getenv("PORT", "8000")),
    )
