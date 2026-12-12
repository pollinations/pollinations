"""Tests for the Stage-1 Vision NSFW classifier worker.

Run from repo root:
    pytest operations/infrastructure/gpu/moderation-vision/test_server.py
"""

from __future__ import annotations

import base64
import concurrent.futures
import os
import time
import unittest
from io import BytesIO
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

with patch.dict(os.environ, {"PLN_GPU_TOKEN": "local-vision-token"}):
    if __package__:
        from . import server
    else:
        import server


def make_image_bytes(fmt: str = "JPEG", size: tuple[int, int] = (64, 64), color: str = "green") -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, format=fmt)
    return buf.getvalue()


class StubVisionClassifier:
    backend_name = "stub:cpu"

    def __init__(self, delay_s: float = 0.0) -> None:
        self.delay_s = delay_s
        self.batch_sizes: list[int] = []

    def classify_batch(self, images: list[Image.Image]) -> list[tuple[float, float]]:
        self.batch_sizes.append(len(images))
        if self.delay_s > 0:
            time.sleep(self.delay_s)
        results: list[tuple[float, float]] = []
        for img in images:
            r, _, _ = img.getpixel((0, 0))
            nsfw = 0.91 if r > 200 else 0.04
            results.append((nsfw, 1.0 - nsfw))
        return results


class ModerationVisionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.stub = StubVisionClassifier()
        server.set_classifier_for_test(self.stub)
        self.client_ctx = TestClient(server.app, raise_server_exceptions=False)
        self.client = self.client_ctx.__enter__()
        self.addCleanup(lambda: self.client_ctx.__exit__(None, None, None))
        self.addCleanup(lambda: server.set_classifier_for_test(None))

    def test_health_reports_ok_and_queue_config(self) -> None:
        res = self.client.get("/health")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["model"], server.MODEL_LABEL)
        self.assertEqual(body["backend"], "stub:cpu")

    def test_requires_valid_backend_token(self) -> None:
        raw = make_image_bytes("JPEG")
        self.assertEqual(
            self.client.post("/classify", content=raw, headers={"Content-Type": "image/jpeg"}).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                "/classify",
                content=raw,
                headers={"Content-Type": "image/jpeg", "x-backend-token": "wrong"},
            ).status_code,
            403,
        )

    def test_classifies_raw_image_bytes_across_formats(self) -> None:
        for fmt, mime in [("JPEG", "image/jpeg"), ("PNG", "image/png"), ("WEBP", "image/webp")]:
            with self.subTest(fmt=fmt):
                raw = make_image_bytes(fmt, color="red")
                res = self.client.post(
                    "/classify",
                    content=raw,
                    headers={"Content-Type": mime, "x-backend-token": "local-vision-token"},
                )
                self.assertEqual(res.status_code, 200)
                body = res.json()
                self.assertEqual(body["model"], server.MODEL_LABEL)
                self.assertAlmostEqual(body["nsfw_score"], 0.91, places=4)
                self.assertAlmostEqual(body["sfw_score"], 0.09, places=4)
                self.assertGreaterEqual(body["latency_ms"], 0.0)

    def test_classifies_json_base64_and_data_uri(self) -> None:
        raw = make_image_bytes("PNG", color="blue")
        b64 = base64.b64encode(raw).decode()
        for value in [b64, f"data:image/png;base64,{b64}"]:
            with self.subTest(prefixed=value.startswith("data:")):
                res = self.client.post(
                    "/classify",
                    json={"image_b64": value},
                    headers={"x-backend-token": "local-vision-token"},
                )
                self.assertEqual(res.status_code, 200)
                self.assertAlmostEqual(res.json()["nsfw_score"], 0.04, places=4)

    def test_rejects_malformed_and_decompression_bomb_inputs_with_400(self) -> None:
        bomb = BytesIO()
        Image.new("1", (20000, 10000)).save(bomb, format="PNG")

        bad_requests = [
            ("empty body", b"", {"Content-Type": "image/jpeg"}),
            ("corrupt bytes", b"not-an-image", {"Content-Type": "image/png"}),
            ("bad base64", b'{"image_b64": "!!!"}', {"Content-Type": "application/json"}),
            ("bomb", bomb.getvalue(), {"Content-Type": "image/png"}),
        ]
        for label, payload, hdrs in bad_requests:
            with self.subTest(label=label):
                res = self.client.post(
                    "/classify",
                    content=payload,
                    headers={**hdrs, "x-backend-token": "local-vision-token"},
                )
                self.assertEqual(res.status_code, 400)

    def test_rejects_oversized_payload_with_413(self) -> None:
        with patch.object(server, "MAX_IMAGE_BYTES", 64):
            res = self.client.post(
                "/classify",
                content=b"x" * 128,
                headers={"Content-Type": "image/jpeg", "x-backend-token": "local-vision-token"},
            )
        self.assertEqual(res.status_code, 413)

    def test_micro_batches_concurrent_requests(self) -> None:
        slow_stub = StubVisionClassifier(delay_s=0.03)
        server.set_classifier_for_test(slow_stub)
        raw = make_image_bytes("PNG", color="green")

        def send_one() -> int:
            return self.client.post(
                "/classify",
                content=raw,
                headers={"Content-Type": "image/png", "x-backend-token": "local-vision-token"},
            ).status_code

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            statuses = list(pool.map(lambda _: send_one(), range(4)))

        self.assertEqual(statuses, [200, 200, 200, 200])
        self.assertLess(len(slow_stub.batch_sizes), 4)

    def test_sheds_load_with_503_when_queue_limit_reached(self) -> None:
        raw = make_image_bytes("JPEG")
        with patch.object(server, "QUEUE_LIMIT", 0):
            res = self.client.post(
                "/classify",
                content=raw,
                headers={"Content-Type": "image/jpeg", "x-backend-token": "local-vision-token"},
            )
        self.assertEqual(res.status_code, 503)


if __name__ == "__main__":
    unittest.main()
