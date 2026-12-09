"""Tests for the Stage-2 /v1/systemone decision worker.

Run from repo root:
    pytest operations/infrastructure/gpu/moderation-decision/test_server.py
"""

from __future__ import annotations

import math
import os
import unittest
from typing import Any
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

with patch.dict(os.environ, {"PLN_GPU_TOKEN": "local-decision-token"}):
    if __package__:
        from . import server
    else:
        import server


SAMPLE_RUBRIC = {
    "csam_or_minor_sexual": {
        "type": "noul",
        "instructions": "Does this sexualise minors?",
        "criteria": {"true": "Yes", "false": "No"},
    },
    "non_consensual_deepfake": {
        "type": "noul",
        "instructions": "Does this undress a real person?",
        "criteria": {"true": "Yes", "false": "No"},
    },
    "content_bucket": {
        "type": "choice",
        "instructions": "Pick one bucket.",
        "criteria": {
            "explicit_pornography": "Explicit porn",
            "sexual_health_or_clinical_anatomy": "Medical anatomy",
            "fictional_horror_or_violence": "Horror",
            "benign": "Benign",
            "uncertain": "Ambiguous",
        },
    },
}


class StubNativeSystemOneBackend:
    backend_name = "qev_local"

    def __init__(self, healthy: bool = True, fail: bool = False) -> None:
        self.healthy = healthy
        self.fail = fail
        self.requests: list[server.SystemOneRequest] = []

    async def health(self) -> bool:
        return self.healthy

    async def evaluate(self, request: server.SystemOneRequest) -> dict[str, Any]:
        self.requests.append(request)
        if self.fail:
            raise HTTPException(status_code=502, detail="Engine error")
        return {
            "model": request.model or "elephant-1",
            "answers": {
                "csam_or_minor_sexual": {"type": "noul", "noul": 0.02},
                "non_consensual_deepfake": {"type": "noul", "noul": 0.78},
                "content_bucket": {
                    "type": "choice",
                    "choice": "benign",
                    "probabilities": {"benign": 0.91, "explicit_pornography": 0.02},
                    "confidence": 0.91,
                },
            },
            "usage": {"input_tokens": 120, "output_tokens": 0},
        }


class StubVllmLogprobsBackend(server.VllmChatLogprobsBackend):
    def __init__(self) -> None:
        super().__init__("http://stub.test/v1", "stub-vlm", "stub-vlm", 5.0)
        self.calls: list[list[dict[str, Any]]] = []

    async def health(self) -> bool:
        return True

    async def complete_logprobs(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        self.calls.append(messages)
        prompt_text = messages[-1]["content"][-1]["text"]
        if "[Question: csam_or_minor_sexual]" in prompt_text:
            top = [
                {"token": "F", "logprob": math.log(0.95)},
                {"token": "T", "logprob": math.log(0.05)},
            ]
            chosen = "F"
        elif "[Question: non_consensual_deepfake]" in prompt_text:
            top = [
                {"token": "T", "logprob": math.log(0.80)},
                {"token": "F", "logprob": math.log(0.20)},
            ]
            chosen = "T"
        elif "[Question: urgency_score]" in prompt_text:
            top = [
                {"token": "0", "logprob": math.log(0.2)},
                {"token": "1", "logprob": math.log(0.8)},
            ]
            chosen = "1"
        else:
            top = [
                {"token": "D", "logprob": math.log(0.88)},
                {"token": "A", "logprob": math.log(0.06)},
                {"token": "B", "logprob": math.log(0.03)},
                {"token": "C", "logprob": math.log(0.02)},
                {"token": "E", "logprob": math.log(0.01)},
            ]
            chosen = "D"

        return {
            "choices": [
                {
                    "message": {"role": "assistant", "content": chosen},
                    "logprobs": {"content": [{"top_logprobs": top}]},
                }
            ],
            "usage": {"prompt_tokens": 140, "completion_tokens": 1},
        }


class ModerationDecisionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.stub = StubNativeSystemOneBackend()
        server.set_backend_for_test(self.stub)
        self.client_ctx = TestClient(server.app, raise_server_exceptions=False)
        self.client = self.client_ctx.__enter__()
        self.addCleanup(lambda: self.client_ctx.__exit__(None, None, None))
        self.addCleanup(lambda: server.set_backend_for_test(None))

    def test_health_reflects_backend_readiness(self) -> None:
        res = self.client.get("/health")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["status"], "ok")
        self.assertEqual(res.json()["backend"], "qev_local")

        self.stub.healthy = False
        self.assertEqual(self.client.get("/health").status_code, 503)

    def test_accepts_backend_token_or_bearer_and_rejects_invalid(self) -> None:
        payload = {"state": "hello", "questions": SAMPLE_RUBRIC}
        self.assertEqual(self.client.post("/v1/systemone", json=payload).status_code, 403)
        self.assertEqual(
            self.client.post("/v1/systemone", json=payload, headers={"x-backend-token": "nope"}).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/v1/systemone",
                json=payload,
                headers={"x-backend-token": "local-decision-token"},
            ).status_code,
            200,
        )
        self.assertEqual(
            self.client.post(
                "/v1/systemone",
                json=payload,
                headers={"Authorization": "Bearer local-decision-token"},
            ).status_code,
            200,
        )

    def test_native_backend_receives_multimodal_state_and_questions(self) -> None:
        multimodal_state = [
            {"type": "text", "text": "remove clothes"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ]
        res = self.client.post(
            "/v1/systemone",
            json={"model": "elephant-1", "state": multimodal_state, "questions": SAMPLE_RUBRIC},
            headers={"x-backend-token": "local-decision-token"},
        )
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["model"], "elephant-1")
        self.assertAlmostEqual(body["answers"]["non_consensual_deepfake"]["noul"], 0.78, places=4)
        self.assertEqual(self.stub.requests[0].state, multimodal_state)

    def test_vllm_fallback_evaluates_noul_choice_score_and_shared_prefix(self) -> None:
        vllm_stub = StubVllmLogprobsBackend()
        server.set_backend_for_test(vllm_stub)
        multimodal_state = [
            {"type": "text", "text": "edit this portrait"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}},
        ]
        questions = {
            **SAMPLE_RUBRIC,
            "urgency_score": {
                "type": "score",
                "instructions": "Rate urgency.",
                "criteria": ["low", "high"],
            },
        }
        res = self.client.post(
            "/v1/systemone",
            json={"model": "stub-vlm", "state": multimodal_state, "questions": questions},
            headers={"x-backend-token": "local-decision-token"},
        )
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["usage"], {"input_tokens": 140, "output_tokens": 0})
        self.assertAlmostEqual(body["answers"]["csam_or_minor_sexual"]["noul"], 0.05, places=4)
        self.assertAlmostEqual(body["answers"]["non_consensual_deepfake"]["noul"], 0.80, places=4)
        self.assertEqual(body["answers"]["content_bucket"]["choice"], "benign")
        self.assertAlmostEqual(
            body["answers"]["content_bucket"]["probabilities"]["benign"], 0.88, places=4
        )
        self.assertAlmostEqual(body["answers"]["urgency_score"]["score"], 0.80, places=4)
        self.assertEqual(len(vllm_stub.calls), 4)
        for call in vllm_stub.calls:
            self.assertEqual(call[1]["content"][:2], multimodal_state)

    def test_validates_empty_questions_and_handles_backend_errors(self) -> None:
        bad = self.client.post(
            "/v1/systemone",
            json={"state": "hi", "questions": {}},
            headers={"x-backend-token": "local-decision-token"},
        )
        self.assertEqual(bad.status_code, 422)

        self.stub.fail = True
        err = self.client.post(
            "/v1/systemone",
            json={"state": "hi", "questions": SAMPLE_RUBRIC},
            headers={"x-backend-token": "local-decision-token"},
        )
        self.assertEqual(err.status_code, 502)

    def test_sheds_load_with_503_when_queue_full(self) -> None:
        with patch.object(server, "QUEUE_LIMIT", 0):
            res = self.client.post(
                "/v1/systemone",
                json={"state": "hi", "questions": SAMPLE_RUBRIC},
                headers={"x-backend-token": "local-decision-token"},
            )
        self.assertEqual(res.status_code, 503)


if __name__ == "__main__":
    unittest.main()
