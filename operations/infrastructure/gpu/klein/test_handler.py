"""CPU tests; install this folder's requirements.txt plus httpx.

Repo root: python3 -m unittest operations/infrastructure/gpu/klein/test_handler.py
This folder: python3 -m unittest test_handler
"""

import base64
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock, patch

from diffusers import Flux2KleinPipeline
from diffusers.pipelines.flux2.image_processor import Flux2ImageProcessor
from fastapi.testclient import TestClient
from PIL import Image


# Keep real HTTP handling, Pillow decoding and the pinned Diffusers validator.
# Only model loading/inference is replaced so this regression runs without CUDA.
pipeline = Mock(image_processor=Flux2ImageProcessor())
pipeline.to.return_value = pipeline
with (
    patch.dict(os.environ, {"PLN_GPU_TOKEN": "local-test-token", "GPU_DIRECT_URL": "https://backup.test"}),
    patch.object(Flux2KleinPipeline, "from_pretrained", return_value=pipeline),
):
    if __package__:
        from . import handler
    else:
        import handler


def reference(width, height):
    buffer = BytesIO()
    Image.new("RGB", (width, height), "blue").save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode()


class KleinInputTest(unittest.TestCase):
    def setUp(self):
        pipeline.reset_mock()

        def inference(**kwargs):
            images = kwargs["image"]
            images = images if isinstance(images, list) else [images] if images else []
            for image in images:
                pipeline.image_processor.check_image_input(image)
            return SimpleNamespace(images=[Image.new("RGB", (256, 256), "green")])

        pipeline.side_effect = inference
        self.client = TestClient(handler.app, raise_server_exceptions=False)
        generator = handler.torch.Generator
        self.generator_patch = patch.object(
            handler.torch, "Generator", side_effect=lambda **_: generator(device="cpu")
        )
        self.generator = self.generator_patch.start()
        self.addCleanup(self.generator_patch.stop)
        self.addCleanup(self.client.close)

    def test_backup_probe_skips_pipeline(self):
        path = "/generate/health"
        self.assertEqual(self.client.post(path).status_code, 403)
        response = self.client.post(path, headers={"x-backend-token": "local-test-token"})
        self.assertEqual(response.status_code, 204)
        pipeline.assert_not_called()

    def test_health_responds_while_inference_is_busy(self):
        started = Event()
        release = Event()
        inference = pipeline.side_effect

        def busy(**kwargs):
            started.set()
            if not release.wait(5):
                raise TimeoutError("Health checks blocked behind inference")
            return inference(**kwargs)

        pipeline.side_effect = busy
        # Enter the client so all requests share one event loop, as in production.
        with self.client, ThreadPoolExecutor(max_workers=2) as callers:
            first = callers.submit(self.generate, [])
            try:
                self.assertTrue(started.wait(5))
                second = callers.submit(self.generate, [])
                self.assertEqual(self.client.get("/health").status_code, 200)
                probe = self.client.post(
                    "/generate/health", headers={"x-backend-token": "local-test-token"}
                )
                self.assertEqual(probe.status_code, 204)
                self.assertEqual(pipeline.call_count, 1)
            finally:
                release.set()
            self.assertEqual(first.result().status_code, 200)
            self.assertEqual(second.result().status_code, 200)

    def generate(self, images):
        return self.client.post(
            "/generate",
            headers={"x-backend-token": "local-test-token"},
            json={
                "prompts": ["A green sphere"],
                "images": images,
                "width": 256,
                "height": 256,
                "seed": 42,
            },
        )

    def test_small_references_return_actionable_400_before_inference(self):
        for size in [(63, 52), (63, 64), (64, 63)]:
            with self.subTest(size=size):
                response = self.generate([reference(*size)])
                self.assertEqual(response.status_code, 400)
                self.assertIn("at least 64px", response.json()["detail"])
        pipeline.assert_not_called()
        self.generator.assert_not_called()

    def test_valid_first_reference_does_not_hide_invalid_later_reference(self):
        response = self.generate([reference(128, 128), reference(57, 59)])
        self.assertEqual(response.status_code, 400)
        self.assertIn("57×59", response.json()["detail"])
        pipeline.assert_not_called()

    def test_extreme_aspect_ratios_return_400(self):
        for size in [(513, 64), (64, 513)]:
            with self.subTest(size=size):
                response = self.generate([reference(*size)])
                self.assertEqual(response.status_code, 400)
                self.assertIn("Maximum allowed ratio is 8:1", response.json()["detail"])
        pipeline.assert_not_called()

    def test_valid_boundary_and_multiple_references_reach_inference_unchanged(self):
        for sizes in [[(64, 64)], [(512, 64)], [(64, 512)], [(128, 128)] * 10, []]:
            with self.subTest(sizes=sizes):
                response = self.generate([reference(*size) for size in sizes])
                self.assertEqual(response.status_code, 200)
                passed = pipeline.call_args.kwargs["image"]
                actual = passed if isinstance(passed, list) else [passed] if passed else []
                self.assertEqual([image.size for image in actual], sizes)
                output = Image.open(BytesIO(base64.b64decode(response.json()[0]["image"])))
                output.load()
                self.assertEqual(output.size, (256, 256))

    def test_malformed_reference_remains_400(self):
        response = self.generate(["not-an-image"])
        self.assertEqual(response.status_code, 400)
        pipeline.assert_not_called()

    def test_truncated_references_return_400_before_inference(self):
        for format in ["PNG", "JPEG"]:
            with self.subTest(format=format):
                buffer = BytesIO()
                Image.new("RGB", (128, 128), "blue").save(buffer, format=format)
                data = buffer.getvalue()
                truncated = base64.b64encode(data[: len(data) * 3 // 4]).decode()
                response = self.generate([reference(128, 128), truncated])
                self.assertEqual(response.status_code, 400)
                self.assertIn("Invalid reference image", response.json()["detail"])
        pipeline.assert_not_called()
        self.generator.assert_not_called()

    def test_decompression_bomb_reference_returns_400_before_inference(self):
        # A ~24 KB PNG over Pillow's 2x MAX_IMAGE_PIXELS limit fits Gen's byte cap.
        buffer = BytesIO()
        Image.new("1", (20000, 10000)).save(buffer, format="PNG")
        response = self.generate([base64.b64encode(buffer.getvalue()).decode()])
        self.assertEqual(response.status_code, 400)
        self.assertIn("decompression bomb", response.json()["detail"])
        pipeline.assert_not_called()

    def test_real_inference_failures_are_not_reclassified_as_bad_input(self):
        for error in [ValueError, OSError]:
            with self.subTest(error=error):
                pipeline.side_effect = error("Unexpected inference failure")
                self.assertEqual(self.generate([reference(64, 64)]).status_code, 500)
        pipeline.side_effect = handler.torch.OutOfMemoryError("GPU memory exhausted")
        self.assertEqual(self.generate([reference(64, 64)]).status_code, 503)

    def test_backend_authentication_still_required(self):
        response = self.client.post("/generate", json={"images": [reference(64, 64)]})
        self.assertEqual(response.status_code, 403)
        pipeline.assert_not_called()


if __name__ == "__main__":
    unittest.main()
