import base64
import io
import unittest
import unittest.mock

from fastapi.testclient import TestClient
from PIL import Image

with unittest.mock.patch.dict("os.environ", {"GPU_DIRECT_URL": "https://backup.test"}):
    import server


class MossServerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.orig_token = server.BACKEND_TOKEN
        self.orig_pipe = server.pipe
        self.orig_generate_fn = server.generate_fn
        server.BACKEND_TOKEN = "test-token"
        server.pipe = object()

        def fake_generate(_pipe, prompt: str, width: int, height: int, seed: int, **_kwargs):
            return Image.new("RGB", (width, height), color=(12, 34, 56))

        server.generate_fn = fake_generate
        self.client = TestClient(server.app)

    def tearDown(self) -> None:
        server.BACKEND_TOKEN = self.orig_token
        server.pipe = self.orig_pipe
        server.generate_fn = self.orig_generate_fn

    def test_backup_probe_checks_auth_and_readiness_without_generating(self):
        path = "/generate/health"
        headers = {"x-backend-token": "test-token"}
        server.generate_fn = unittest.mock.Mock()
        self.assertEqual(self.client.post(path).status_code, 403)
        self.assertEqual(self.client.post(path, headers={"x-backend-token": "bad"}).status_code, 403)
        self.assertEqual(self.client.post(path, headers=headers).status_code, 204)
        server.pipe = None
        self.assertEqual(self.client.post(path, headers=headers).status_code, 503)
        server.generate_fn.assert_not_called()

    def test_rejects_missing_or_invalid_token(self) -> None:
        res = self.client.post("/generate", json={"prompts": ["cat"]})
        self.assertEqual(res.status_code, 403)

        res = self.client.post(
            "/generate",
            headers={"x-backend-token": "wrong"},
            json={"prompts": ["cat"]},
        )
        self.assertEqual(res.status_code, 403)

    def test_accepts_either_token_during_rotation(self) -> None:
        server.BACKEND_TOKEN = "new-token, test-token, "
        body = {"prompts": ["cat"], "width": 256, "height": 256}
        for token in ("new-token", "test-token"):
            res = self.client.post("/generate", headers={"x-backend-token": token}, json=body)
            self.assertEqual(res.status_code, 200)
        for token in ("", "new-token, test-token"):
            res = self.client.post("/generate", headers={"x-backend-token": token}, json=body)
            self.assertEqual(res.status_code, 403)

    def test_health_returns_503_when_unloaded_and_200_when_loaded(self) -> None:
        res = self.client.get("/health")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["compile_transformer"], server.COMPILE_TRANSFORMER)
        server.pipe = None
        self.assertEqual(self.client.get("/health").status_code, 503)

    def test_rejects_oversized_pixel_request(self) -> None:
        res = self.client.post(
            "/generate",
            headers={"x-backend-token": "test-token"},
            json={"prompts": ["cat"], "width": 2048, "height": 2048},
        )
        self.assertEqual(res.status_code, 422)

    def test_generates_valid_jpeg_with_aligned_dimensions(self) -> None:
        res = self.client.post(
            "/generate",
            headers={"x-backend-token": "test-token"},
            json={"prompts": ["moss test"], "width": 1000, "height": 1000, "seed": 42},
        )
        self.assertEqual(res.status_code, 200)
        payload = res.json()[0]
        self.assertEqual(payload["width"], 992)
        self.assertEqual(payload["height"], 992)
        self.assertEqual(payload["seed"], 42)
        self.assertEqual(payload["prompt"], "moss test")
        raw = base64.b64decode(payload["image"])
        self.assertEqual(raw[:2], b"\xff\xd8")
        self.assertEqual(raw[-2:], b"\xff\xd9")
        with Image.open(io.BytesIO(raw)) as img:
            self.assertEqual(img.size, (992, 992))

    def test_cuda_oom_exits_the_process(self) -> None:
        def oom(*_args, **_kwargs):
            raise server.cuda_oom_error("CUDA out of memory")

        server.generate_fn = oom
        with unittest.mock.patch.object(server.os, "_exit") as exit_mock:
            self.client.post(
                "/generate",
                headers={"x-backend-token": "test-token"},
                json={"prompts": ["cat"]},
            )
        exit_mock.assert_called_once_with(1)

    def test_align_dimensions_enforces_max_pixels(self) -> None:
        self.assertEqual(server.align_dimensions(1920, 1080, max_pixels=2048 * 1024), (1920, 1088))
        w, h = server.align_dimensions(1536, 1536, max_pixels=2048 * 1024)
        self.assertEqual(w % 16, 0)
        self.assertEqual(h % 16, 0)
        self.assertLessEqual(w * h, 2048 * 1024)


if __name__ == "__main__":
    unittest.main()
