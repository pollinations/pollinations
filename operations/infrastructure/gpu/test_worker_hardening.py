"""Offline regression tests for GPU worker auth and input bounds.

Run from repo root:
    python3 -m unittest operations/infrastructure/gpu/test_worker_hardening.py
"""

import asyncio
import base64
import importlib.util
import os
import sys
import types
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import MagicMock, patch

from fastapi import HTTPException
from PIL import Image
from pydantic import ValidationError

GPU_DIR = Path(__file__).resolve().parent


def load_gpu_module(module_name: str, rel_path: str, extra_dir: str | None = None):
    stubs = [
        "torch",
        "torch.nn",
        "diffusers",
        "diffusers.pipelines",
        "diffusers.pipelines.stable_diffusion",
        "diffusers.pipelines.stable_diffusion.safety_checker",
        "diffusers.utils",
        "nunchaku",
        "aiohttp",
        "requests",
        "spandrel",
        "transformers",
        "uvicorn",
        "numpy",
    ]
    saved = {m: sys.modules.get(m) for m in stubs}
    for m in stubs:
        mod = types.ModuleType(m)
        if m == "diffusers":
            mod.FluxPipeline = MagicMock()
            mod.Flux2KleinPipeline = MagicMock()
            mod.ZImagePipeline = MagicMock()
        elif m == "nunchaku":
            mod.NunchakuFluxTransformer2dModel = MagicMock()
        elif m == "spandrel":
            mod.ImageModelDescriptor = MagicMock()
            mod.ModelLoader = MagicMock()
        elif m == "transformers":
            mod.AutoFeatureExtractor = MagicMock()
            mod.CLIPConfig = MagicMock()
        elif m == "diffusers.utils":
            mod.logging = MagicMock()
        elif m == "diffusers.pipelines.stable_diffusion.safety_checker":
            mod.StableDiffusionSafetyChecker = type("BaseSafetyChecker", (), {})
            mod.cosine_distance = MagicMock()
        elif m == "torch":
            mod.bfloat16 = "bfloat16"
            mod.no_grad = lambda: (lambda fn: fn)
            mod.nn = types.SimpleNamespace(Module=object)
        elif m == "torch.nn":
            mod.Module = object
        elif m == "numpy":
            mod.ndarray = object
        sys.modules[m] = mod

    extra_path = str(GPU_DIR / extra_dir) if extra_dir else None
    if extra_path:
        sys.path.insert(0, extra_path)
    try:
        spec = importlib.util.spec_from_file_location(module_name, GPU_DIR / rel_path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        if extra_path and sys.path and sys.path[0] == extra_path:
            sys.path.pop(0)
        for m, prev in saved.items():
            if prev is None:
                sys.modules.pop(m, None)
            else:
                sys.modules[m] = prev


class TestGpuWorkerHardening(unittest.TestCase):
    def test_verify_backend_token_fails_closed_and_uses_constant_time(self):
        workers = [
            ("dreamshaper_srv", "dreamshaper/server.py", None),
            ("flux_srv", "flux/server.py", "flux"),
            ("klein_hdl", "klein/handler.py", None),
            ("zimage_srv", "zimage/server.py", "zimage"),
        ]
        for name, rel_path, extra_dir in workers:
            with self.subTest(worker=rel_path):
                with patch.dict(os.environ, {"PLN_GPU_TOKEN": "expected-secret"}):
                    mod = load_gpu_module(name, rel_path, extra_dir)
                self.assertTrue(mod.verify_backend_token("expected-secret"))
                with self.assertRaises(HTTPException) as ctx:
                    mod.verify_backend_token("wrong-secret")
                self.assertEqual(ctx.exception.status_code, 403)
                with self.assertRaises(HTTPException) as ctx:
                    mod.verify_backend_token(None)
                self.assertEqual(ctx.exception.status_code, 403)

                # Fail closed even if BACKEND_TOKEN is None or empty
                mod.BACKEND_TOKEN = None
                with self.assertRaises(HTTPException) as ctx:
                    mod.verify_backend_token(None)
                self.assertEqual(ctx.exception.status_code, 403)
                mod.BACKEND_TOKEN = ""
                with self.assertRaises(HTTPException) as ctx:
                    mod.verify_backend_token("")
                self.assertEqual(ctx.exception.status_code, 403)

    def test_flux_image_request_bounds(self):
        with patch.dict(os.environ, {"PLN_GPU_TOKEN": "expected-secret"}):
            flux = load_gpu_module("flux_bounds", "flux/server.py", "flux")
        valid = flux.ImageRequest(prompts=["a cat"], steps=4)
        self.assertEqual(valid.steps, 4)

        for bad in (
            {"prompts": []},
            {"steps": 0},
            {"steps": 9},
            {"steps": 99999},
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValidationError):
                    flux.ImageRequest(**bad)

    def test_klein_image_request_and_reference_decode_bounds(self):
        with patch.dict(os.environ, {"PLN_GPU_TOKEN": "expected-secret"}):
            klein = load_gpu_module("klein_bounds", "klein/handler.py")
        valid = klein.ImageRequest(num_inference_steps=4, guidance_scale=4.0, images=[])
        self.assertEqual(valid.num_inference_steps, 4)

        for bad in (
            {"num_inference_steps": 0},
            {"num_inference_steps": 9},
            {"guidance_scale": -0.5},
            {"guidance_scale": 25.0},
            {"images": ["a"] * 11},
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValidationError):
                    klein.ImageRequest(**bad)

        # Malformed data URI without comma -> 400 (not 500 IndexError)
        req = klein.ImageRequest(images=["data:image/png;base64"])
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(klein.generate(req, True))
        self.assertEqual(ctx.exception.status_code, 400)

        # Oversized base64 string -> 400 before base64 decode
        req = klein.ImageRequest(images=["A" * (klein.MAX_REF_IMAGE_B64_LEN + 1)])
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(klein.generate(req, True))
        self.assertEqual(ctx.exception.status_code, 400)

        # Oversized pixel dimensions -> 400 before RGB decompression
        buf = BytesIO()
        Image.new("L", (4097, 4097), 0).save(buf, format="PNG")
        huge_b64 = base64.b64encode(buf.getvalue()).decode()
        req = klein.ImageRequest(images=[huge_b64])
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(klein.generate(req, True))
        self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
