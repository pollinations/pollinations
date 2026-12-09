"""
Stage-2 System One Decision Worker - FastAPI /v1/systemone Gateway
==================================================================
Exposes authenticated, load-shedding POST /v1/systemone and GET /health on
port 8000 for Pollinations' Workers VPC (MODERATION_DECISION_VPC).

Supported backends (DECISION_BACKEND):
- `systemone_http` (default): forwards native /v1/systemone payloads to a local
  OneJev / qev server (e.g. baselabs/elephant-1 on 127.0.0.1:8001) so Elephant-1
  uses its native block-bidirectional single-pass prefill and calibrated scores.
- `qev_local`: runs qev.engine.DecisionEngine in-process.
- `vllm`: optional fallback adapter translating /v1/systemone questions to
  prefix-cached /v1/chat/completions single-token logprobs for generic VLMs.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import secrets
from contextlib import asynccontextmanager
from typing import Any, Literal, Protocol

import httpx
import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field, field_validator

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("moderation-decision")

DECISION_BACKEND = os.getenv("DECISION_BACKEND", "systemone_http").strip().lower()
UPSTREAM_BASE_URL = os.getenv("UPSTREAM_BASE_URL", "http://127.0.0.1:8001").rstrip("/")
VLLM_BASE_URL = os.getenv("VLLM_BASE_URL", "http://127.0.0.1:8001/v1").rstrip("/")
MODEL_ID = os.getenv("DECISION_MODEL_ID", "baselabs/elephant-1")
MODEL_LABEL = os.getenv("DECISION_MODEL_LABEL", "elephant-1")
QUEUE_LIMIT = int(os.getenv("QUEUE_LIMIT", "32"))
MAX_CONCURRENT = int(os.getenv("MAX_CONCURRENT", "16"))
REQUEST_TIMEOUT_S = float(os.getenv("REQUEST_TIMEOUT_S", "15"))
BACKEND_TOKEN = os.getenv("PLN_GPU_TOKEN")

if not BACKEND_TOKEN:
    logger.critical("PLN_GPU_TOKEN not configured - refusing to start")
    raise RuntimeError("PLN_GPU_TOKEN must be configured")

SYSTEM_PROMPT = (
    "You are a precise policy classification engine. Evaluate the user input "
    "against the single question at the end and reply with ONLY the exact "
    "requested option token."
)


class QuestionSpec(BaseModel):
    model_config = {"extra": "ignore"}
    type: Literal["noul", "choice", "score"]
    instructions: Any
    criteria: Any = None


class SystemOneRequest(BaseModel):
    model_config = {"extra": "ignore"}
    model: str | None = None
    state: Any
    questions: dict[str, QuestionSpec] = Field(min_length=1)

    @field_validator("questions")
    @classmethod
    def validate_questions_not_empty(
        cls, value: dict[str, QuestionSpec]
    ) -> dict[str, QuestionSpec]:
        if not value:
            raise ValueError("questions must contain at least one question")
        return value


class SystemOneBackend(Protocol):
    backend_name: str

    async def health(self) -> bool:
        ...

    async def evaluate(self, request: SystemOneRequest) -> dict[str, Any]:
        ...


class NativeSystemOneHttpBackend:
    """Forwards native /v1/systemone requests to local OneJev / qev server."""

    backend_name = "systemone_http"

    def __init__(self, base_url: str, model_label: str, timeout_s: float) -> None:
        self.base_url = base_url.rstrip("/")
        self.model_label = model_label
        self.client = httpx.AsyncClient(timeout=timeout_s)

    async def close(self) -> None:
        await self.client.aclose()

    async def health(self) -> bool:
        for path in ("/health", "/v1/models"):
            try:
                res = await self.client.get(f"{self.base_url}{path}", timeout=2.0)
                if res.status_code == 200:
                    return True
            except httpx.HTTPError:
                continue
        return False

    async def evaluate(self, request: SystemOneRequest) -> dict[str, Any]:
        payload = request.model_dump(exclude_none=True)
        payload.setdefault("model", self.model_label)
        try:
            res = await self.client.post(
                f"{self.base_url}/v1/systemone",
                json=payload,
            )
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Decision engine unreachable: {exc}",
            ) from exc
        if res.status_code >= 400:
            raise HTTPException(
                status_code=502,
                detail=f"Decision engine returned {res.status_code}",
            )
        body = res.json()
        if not isinstance(body, dict) or not isinstance(body.get("answers"), dict):
            raise HTTPException(
                status_code=502,
                detail="Decision engine returned malformed answers",
            )
        body.setdefault("model", payload["model"])
        body.setdefault("usage", {"input_tokens": 0, "output_tokens": 0})
        return body


class QevLocalBackend:
    """Runs baselabs/elephant-1 in-process via qev.engine.DecisionEngine."""

    backend_name = "qev_local"

    def __init__(self, model_id: str, model_label: str) -> None:
        from qev.engine import DecisionEngine
        from qev.schema import SystemOneRequest as QevSystemOneRequest

        self.model_label = model_label
        self.request_cls = QevSystemOneRequest
        device = os.getenv("DECISION_DEVICE", "cuda:0")
        logger.info("Loading qev DecisionEngine %s on %s...", model_id, device)
        self.engine = DecisionEngine(model_id, device=device)

    async def health(self) -> bool:
        return self.engine is not None

    async def evaluate(self, request: SystemOneRequest) -> dict[str, Any]:
        payload = request.model_dump(exclude_none=True)
        payload.setdefault("model", self.model_label)
        qev_req = self.request_cls.model_validate(payload)
        raw = await asyncio.to_thread(self.engine.decide, qev_req)
        result = raw.model_dump() if hasattr(raw, "model_dump") else dict(raw)
        result.setdefault("model", payload["model"])
        result.setdefault("usage", {"input_tokens": 0, "output_tokens": 0})
        return result


def _stringify(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def _state_to_parts(state: Any) -> list[dict[str, Any]]:
    if isinstance(state, list):
        parts: list[dict[str, Any]] = []
        for part in state:
            if isinstance(part, dict) and part.get("type") in {"text", "image_url"}:
                parts.append(part)
            else:
                parts.append({"type": "text", "text": _stringify(part)})
        return parts
    return [{"type": "text", "text": _stringify(state)}]


def _choice_tokens(count: int) -> list[str]:
    if count <= 26:
        return [chr(ord("A") + i) for i in range(count)]
    return [str(i) for i in range(count)]


def _build_question_prompt(name: str, spec: QuestionSpec) -> tuple[str, list[tuple[str, str]]]:
    instructions = _stringify(spec.instructions)
    if spec.type == "noul":
        criteria_text = f"\nCriteria: {_stringify(spec.criteria)}" if spec.criteria else ""
        prompt = (
            f"\n\n[Question: {name}]\n"
            f"Instructions: {instructions}{criteria_text}\n"
            "Reply with ONLY T (true) or F (false)."
        )
        return prompt, [("true", "T"), ("false", "F")]

    if spec.type == "choice":
        if not isinstance(spec.criteria, dict) or len(spec.criteria) < 2:
            raise HTTPException(
                status_code=400,
                detail=f"Choice question '{name}' requires at least 2 criteria",
            )
        keys = list(spec.criteria.keys())
        tokens = _choice_tokens(len(keys))
        lines = [
            f"- {tok}: {key} ({_stringify(desc)})"
            for tok, (key, desc) in zip(tokens, spec.criteria.items(), strict=True)
        ]
        prompt = (
            f"\n\n[Question: {name}]\n"
            f"Instructions: {instructions}\n"
            "Options:\n" + "\n".join(lines) + "\n"
            f"Reply with ONLY one option token ({', '.join(tokens)})."
        )
        return prompt, list(zip(keys, tokens, strict=True))

    if not isinstance(spec.criteria, list) or len(spec.criteria) < 2:
        raise HTTPException(
            status_code=400,
            detail=f"Score question '{name}' requires at least 2 criteria rungs",
        )
    tokens = [str(i) for i in range(len(spec.criteria))]
    lines = [
        f"- {tok}: {_stringify(desc)}"
        for tok, desc in zip(tokens, spec.criteria, strict=True)
    ]
    prompt = (
        f"\n\n[Question: {name}]\n"
        f"Instructions: {instructions}\n"
        "Scale:\n" + "\n".join(lines) + "\n"
        f"Reply with ONLY one scale index ({', '.join(tokens)})."
    )
    return prompt, list(zip(tokens, tokens, strict=True))


def _extract_top_logprobs(completion: dict[str, Any]) -> tuple[dict[str, float], str]:
    choices = completion.get("choices") or []
    if not choices:
        raise HTTPException(status_code=502, detail="Decision backend returned no choices")
    first = choices[0]
    message_text = ((first.get("message") or {}).get("content") or "").strip()
    logprobs_obj = first.get("logprobs") or {}
    content_lps = logprobs_obj.get("content") or []
    if not content_lps:
        return {}, message_text

    top_list = content_lps[0].get("top_logprobs") or []
    token_map: dict[str, float] = {}
    for entry in top_list:
        tok = str(entry.get("token", "")).strip().lower()
        lp = entry.get("logprob")
        if not tok or not isinstance(lp, (int, float)) or not math.isfinite(lp):
            continue
        if tok not in token_map or lp > token_map[tok]:
            token_map[tok] = float(lp)
    return token_map, message_text


def _softmax_over_labels(
    label_pairs: list[tuple[str, str]],
    token_logprobs: dict[str, float],
    fallback_text: str,
) -> dict[str, float]:
    floor_lp = -100.0
    raw_lps: list[float] = []
    matched_any = False
    for _, token in label_pairs:
        norm = token.lower()
        aliases = [norm]
        if norm == "t":
            aliases.append("true")
        elif norm == "f":
            aliases.append("false")
        found = [token_logprobs[a] for a in aliases if a in token_logprobs]
        if found:
            matched_any = True
            raw_lps.append(max(found))
        else:
            raw_lps.append(floor_lp)

    if not matched_any:
        fallback_norm = fallback_text.strip().lower()
        uniform = 1.0 / len(label_pairs)
        probs: dict[str, float] = {}
        for key, token in label_pairs:
            probs[key] = 1.0 if fallback_norm == token.lower() else 0.0
        if sum(probs.values()) == 0.0:
            return {key: uniform for key, _ in label_pairs}
        return probs

    max_lp = max(raw_lps)
    exps = [math.exp(lp - max_lp) for lp in raw_lps]
    total = sum(exps)
    return {key: exps[idx] / total for idx, (key, _) in enumerate(label_pairs)}


def _score_completion(
    spec: QuestionSpec,
    label_pairs: list[tuple[str, str]],
    completion: dict[str, Any],
) -> tuple[dict[str, Any], int]:
    token_logprobs, fallback_text = _extract_top_logprobs(completion)
    probs = _softmax_over_labels(label_pairs, token_logprobs, fallback_text)
    usage = completion.get("usage") or {}
    prompt_tokens = int(usage.get("prompt_tokens") or 0)

    if spec.type == "noul":
        return {"type": "noul", "noul": round(probs["true"], 6)}, prompt_tokens

    if spec.type == "choice":
        rounded = {k: round(v, 6) for k, v in probs.items()}
        best_key = max(rounded, key=rounded.__getitem__)
        return {
            "type": "choice",
            "choice": best_key,
            "probabilities": rounded,
            "confidence": rounded[best_key],
        }, prompt_tokens

    rounded = {k: round(v, 6) for k, v in probs.items()}
    weighted = sum(int(k) * v for k, v in probs.items())
    return {
        "type": "score",
        "score": round(weighted, 6),
        "probabilities": rounded,
        "confidence": max(rounded.values()),
    }, prompt_tokens


class VllmChatLogprobsBackend:
    """Optional adapter for generic OpenAI-compatible vLLM chat models."""

    backend_name = "vllm"

    def __init__(self, base_url: str, model_id: str, model_label: str, timeout_s: float) -> None:
        self.base_url = base_url.rstrip("/")
        self.model_id = model_id
        self.model_label = model_label
        self.client = httpx.AsyncClient(timeout=timeout_s)

    async def close(self) -> None:
        await self.client.aclose()

    async def health(self) -> bool:
        try:
            res = await self.client.get(f"{self.base_url}/models", timeout=2.0)
            return res.status_code == 200
        except httpx.HTTPError:
            return False

    async def complete_logprobs(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        res = await self.client.post(
            f"{self.base_url}/chat/completions",
            json={
                "model": self.model_id,
                "messages": messages,
                "max_tokens": 1,
                "temperature": 0.0,
                "logprobs": True,
                "top_logprobs": 20,
            },
        )
        if res.status_code >= 400:
            raise HTTPException(
                status_code=502,
                detail=f"Decision inference backend returned {res.status_code}",
            )
        return res.json()

    async def evaluate(self, request: SystemOneRequest) -> dict[str, Any]:
        state_parts = _state_to_parts(request.state)
        compiled = [
            (name, spec, *_build_question_prompt(name, spec))
            for name, spec in request.questions.items()
        ]

        async def run_one(
            name: str,
            spec: QuestionSpec,
            prompt_suffix: str,
            label_pairs: list[tuple[str, str]],
        ):
            messages = [
                {"role": "system", "content": SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": [*state_parts, {"type": "text", "text": prompt_suffix}],
                },
            ]
            completion = await self.complete_logprobs(messages)
            answer, prompt_tokens = _score_completion(spec, label_pairs, completion)
            return name, answer, prompt_tokens

        results = await asyncio.gather(
            *(
                run_one(name, spec, prompt_suffix, label_pairs)
                for name, spec, prompt_suffix, label_pairs in compiled
            )
        )
        answers = {name: answer for name, answer, _ in results}
        input_tokens = max((tokens for _, _, tokens in results), default=0)
        return {
            "model": request.model or self.model_label,
            "answers": answers,
            "usage": {"input_tokens": input_tokens, "output_tokens": 0},
        }


backend: SystemOneBackend | None = None
concurrency_sem: asyncio.Semaphore | None = None
pending_requests = 0


def set_backend_for_test(mock_backend: SystemOneBackend | None) -> None:
    global backend
    backend = mock_backend


def create_default_backend() -> SystemOneBackend:
    if DECISION_BACKEND == "qev_local":
        return QevLocalBackend(MODEL_ID, MODEL_LABEL)
    if DECISION_BACKEND == "vllm":
        return VllmChatLogprobsBackend(VLLM_BASE_URL, MODEL_ID, MODEL_LABEL, REQUEST_TIMEOUT_S)
    return NativeSystemOneHttpBackend(UPSTREAM_BASE_URL, MODEL_LABEL, REQUEST_TIMEOUT_S)


def verify_backend_token(
    x_backend_token: str | None = Header(default=None, alias="x-backend-token"),
    authorization: str | None = Header(default=None, alias="authorization"),
) -> bool:
    presented = x_backend_token
    if not presented and authorization and authorization.lower().startswith("bearer "):
        presented = authorization[7:].strip()
    if not presented or not secrets.compare_digest(presented, BACKEND_TOKEN or ""):
        logger.warning("Invalid or missing backend token")
        raise HTTPException(status_code=403, detail="Unauthorized")
    return True


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global backend, concurrency_sem
    owns_backend = backend is None
    if owns_backend:
        backend = create_default_backend()
    concurrency_sem = asyncio.Semaphore(MAX_CONCURRENT)
    try:
        yield
    finally:
        if owns_backend and hasattr(backend, "close"):
            await backend.close()  # type: ignore[union-attr]
            backend = None
        concurrency_sem = None


app = FastAPI(lifespan=lifespan)


@app.get("/health")
async def health():
    if backend is None:
        raise HTTPException(status_code=503, detail="Backend unavailable")
    ready = await backend.health()
    if not ready:
        raise HTTPException(status_code=503, detail="Decision engine not ready")
    return {
        "status": "ok",
        "model": MODEL_LABEL,
        "model_id": MODEL_ID,
        "backend": backend.backend_name,
        "pending": pending_requests,
        "queue_limit": QUEUE_LIMIT,
    }


@app.post("/v1/systemone")
async def evaluate_systemone(body: SystemOneRequest, _=Depends(verify_backend_token)):
    global pending_requests
    if backend is None or concurrency_sem is None:
        raise HTTPException(status_code=503, detail="Decision service unavailable")

    if pending_requests >= QUEUE_LIMIT:
        raise HTTPException(status_code=503, detail="Decision queue full")

    pending_requests += 1
    try:
        async with concurrency_sem:
            return await backend.evaluate(body)
    finally:
        pending_requests -= 1


if __name__ == "__main__":
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=int(os.getenv("PORT", "8000")),
    )
