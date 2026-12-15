"""Model loader and inference helpers for quantised MOSS-Image-SFT + 4-step LoRA."""

from __future__ import annotations

import importlib.util
import json
import logging
import os
import sys
from pathlib import Path
from typing import Any

import comfy_kitchen as ck
import torch
import torch.nn as nn
import torch.nn.functional as F
from accelerate import init_empty_weights
from diffusers import AutoencoderKLFlux2
from huggingface_hub import hf_hub_download, snapshot_download
from safetensors.torch import load_file
from transformers import AutoConfig, AutoModel, AutoTokenizer

logger = logging.getLogger(__name__)

# Pin every Hub download: the base repo ships pipeline_moss_image.py, which we execute.
BASE_REPO = "unsloth/MOSS-Image-SFT-FP8"
BASE_REVISION = "8fb0d8c3a126cfd1406acaf96698dbfe9d99b680"
TRANSFORMER_WEIGHTS = "MOSS-Image-SFT-INT8-ConvRot.safetensors"
INT8_TE_WEIGHTS = "MOSS-Image-SFT-text_encoder-INT8-ConvRot.safetensors"
W4A8_TE_REPO = "Comfy-Org/MOSS-Image"
W4A8_TE_REVISION = "2929efe3cdd506c0a430bcfca70a9a8d805cc095"
W4A8_TE_WEIGHTS = "text_encoders/qwen3.5_9b_w4a8_gptq.safetensors"
LORA_REPO = "lvladikov/MOSS-SFT-Distill-4step-LoRA"
LORA_REVISION = "a4d7d0e0fdb301ff373ef5db0dc3a51294d6a18c"
LORA_WEIGHTS = "moss_sft_4step_rank_64_lora.safetensors"

SUPPORTED_TE_QUANTS = ("int8_convrot", "w4a8_gptq")
_DTYPE_CODES = {
    torch.float16: 0,
    torch.float32: 1,
    torch.bfloat16: 2,
}


class _WeightProxy:
    def __init__(self, tensor: torch.Tensor, dtype: torch.dtype) -> None:
        self._tensor = tensor
        self.dtype = dtype

    @property
    def shape(self):
        return self._tensor.shape

    @property
    def device(self):
        return self._tensor.device


class ConvRotInt8Linear(nn.Module):
    def __init__(
        self,
        qdata: torch.Tensor,
        scale: torch.Tensor,
        bias: torch.Tensor | None,
        convrot: bool = True,
        group_size: int = 256,
        out_dtype: torch.dtype = torch.bfloat16,
    ) -> None:
        super().__init__()
        self.register_buffer("qdata", qdata)
        self.register_buffer("scale", scale)
        if bias is not None:
            self.register_buffer("bias", bias.to(out_dtype))
        else:
            self.bias = None
        self.convrot = convrot
        self.group_size = group_size
        self.out_dtype = out_dtype

    @property
    def weight(self) -> _WeightProxy:
        return _WeightProxy(self.qdata, self.out_dtype)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # Call the registered dispatcher op directly so torch.compile traces its FakeTensor kernel.
        return torch.ops.comfy_kitchen.int8_linear(
            x,
            self.qdata,
            self.scale,
            self.bias,
            _DTYPE_CODES[self.out_dtype],
            self.convrot,
            self.group_size,
        )


class W4A8Int8Linear(nn.Module):
    def __init__(
        self,
        qdata: torch.Tensor,
        s_rel: torch.Tensor,
        s_channel: torch.Tensor,
        codebook: torch.Tensor | None,
        correction: torch.Tensor | None,
        bias: torch.Tensor | None,
        group_size: int = 16,
        convrot_groupsize: int = 256,
        out_dtype: torch.dtype = torch.bfloat16,
    ) -> None:
        super().__init__()
        self.register_buffer("qdata", qdata)
        self.register_buffer("s_rel", s_rel)
        self.register_buffer("s_channel", s_channel)
        if codebook is not None:
            self.register_buffer("codebook", codebook)
        else:
            self.codebook = None
        if correction is not None:
            self.register_buffer("correction", correction)
        else:
            self.correction = None
        if bias is not None:
            self.register_buffer("bias", bias.to(out_dtype))
        else:
            self.bias = None
        self.group_size = group_size
        self.convrot_groupsize = convrot_groupsize
        self.out_dtype = out_dtype

    @property
    def weight(self) -> _WeightProxy:
        return _WeightProxy(self.qdata, self.out_dtype)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return ck.w4a8_int8_linear(
            x,
            self.qdata,
            self.s_rel,
            self.s_channel,
            codebook=self.codebook,
            correction=self.correction,
            bias=self.bias,
            group_size=self.group_size,
            convrot_groupsize=self.convrot_groupsize,
            out_dtype=self.out_dtype,
        )


class ConvRotInt8Embedding(nn.Module):
    def __init__(
        self,
        qdata: torch.Tensor,
        scale: torch.Tensor,
        convrot: bool = True,
        group_size: int = 256,
        out_dtype: torch.dtype = torch.bfloat16,
    ) -> None:
        super().__init__()
        self.register_buffer("qdata", qdata)
        self.register_buffer("scale", scale)
        self.convrot = convrot
        self.group_size = group_size
        self.out_dtype = out_dtype

    @property
    def weight(self) -> _WeightProxy:
        return _WeightProxy(self.qdata, self.out_dtype)

    def forward(self, input_ids: torch.Tensor) -> torch.Tensor:
        group_size = self.group_size if self.convrot else 0
        return torch.ops.comfy_kitchen.dequantize_int8_embedding(
            self.qdata,
            self.scale,
            input_ids,
            group_size,
            _DTYPE_CODES[self.out_dtype],
            False,
        )


def _set_submodule_attr(root: nn.Module, path: str, value: Any) -> None:
    parent_name, _, attr = path.rpartition(".")
    parent = root.get_submodule(parent_name) if parent_name else root
    setattr(parent, attr, value)


def _materialize_remaining(model: nn.Module, sd: dict[str, torch.Tensor], device: str, key_prefix: str = "") -> None:
    for raw_key, tensor in sd.items():
        key = raw_key.removeprefix(key_prefix) if key_prefix else raw_key
        if key.startswith(("lm_head.", "mtp.")):
            continue
        mod_path, _, param_name = key.rpartition(".")
        mod = model.get_submodule(mod_path) if mod_path else model
        val = tensor.to(device=device, dtype=torch.bfloat16 if tensor.is_floating_point() else tensor.dtype)
        if param_name in mod._parameters:
            mod._parameters[param_name] = nn.Parameter(val, requires_grad=False)
        else:
            mod._buffers[param_name] = val

    for mod in model.modules():
        for bname, buf in list(mod._buffers.items()):
            if buf is not None and buf.device.type == "meta":
                if bname == "inv_freq" and hasattr(mod, "rope_init_fn"):
                    inv_freq, attention_scaling = mod.rope_init_fn(mod.config, device=device)
                    mod._buffers["inv_freq"] = inv_freq
                    if hasattr(mod, "attention_scaling"):
                        mod.attention_scaling = attention_scaling
                else:
                    mod._buffers[bname] = torch.zeros_like(buf, device=device)


def _import_moss_pipeline_module(base_dir: Path):
    module_path = base_dir / "pipeline_moss_image.py"
    spec = importlib.util.spec_from_file_location("pipeline_moss_image", module_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {module_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules["pipeline_moss_image"] = module
    spec.loader.exec_module(module)
    return module


def download_moss_assets(model_cache: str, te_quant: str) -> tuple[Path, Path, Path]:
    if te_quant not in SUPPORTED_TE_QUANTS:
        raise ValueError(f"Unsupported TEXT_ENCODER_QUANT={te_quant!r}; expected one of {SUPPORTED_TE_QUANTS}")

    base_dir = Path(model_cache) / "moss-base"
    allow_patterns = [
        TRANSFORMER_WEIGHTS,
        "pipeline_moss_image.py",
        "model_index.json",
        "transformer/config.json",
        "text_encoder/config.json",
        "tokenizer/*",
        "scheduler/*",
        "vae/*",
    ]
    if te_quant == "int8_convrot":
        allow_patterns.append(INT8_TE_WEIGHTS)

    snapshot_download(
        repo_id=BASE_REPO,
        revision=BASE_REVISION,
        local_dir=str(base_dir),
        allow_patterns=allow_patterns,
    )

    if te_quant == "int8_convrot":
        te_path = base_dir / INT8_TE_WEIGHTS
    else:
        w4a8_dir = Path(model_cache) / "moss-w4a8"
        te_path = Path(
            hf_hub_download(
                repo_id=W4A8_TE_REPO,
                revision=W4A8_TE_REVISION,
                filename=W4A8_TE_WEIGHTS,
                local_dir=str(w4a8_dir),
            )
        )

    lora_dir = Path(model_cache) / "moss-lora-4step"
    lora_path = Path(
        hf_hub_download(
            repo_id=LORA_REPO,
            revision=LORA_REVISION,
            filename=LORA_WEIGHTS,
            local_dir=str(lora_dir),
        )
    )
    return base_dir, te_path, lora_path


def _load_convrot_transformer(base_dir: Path, pipeline_mod: Any, device: str) -> nn.Module:
    cfg = json.loads((base_dir / "transformer" / "config.json").read_text())
    cfg.pop("_class_name", None)
    cfg.pop("_diffusers_version", None)
    with init_empty_weights():
        model = pipeline_mod.MOSSImageTransformer(**cfg)

    sd = load_file(str(base_dir / TRANSFORMER_WEIGHTS), device=device)
    q_stems = sorted(k[: -len("._weight_qdata")] for k in sd if k.endswith("._weight_qdata"))

    for stem in q_stems:
        qdata = sd.pop(f"{stem}._weight_qdata")
        scale = sd.pop(f"{stem}._weight_scale")
        sd.pop(f"{stem}._weight_zero_point", None)
        bias = sd.pop(f"{stem}.bias", None)
        mod = ConvRotInt8Linear(qdata, scale, bias, convrot=True, group_size=256, out_dtype=torch.bfloat16)
        _set_submodule_attr(model, stem, mod)

    _materialize_remaining(model, sd, device)
    model.rope.bands = model.rope._default_bands(torch.device(device))
    return model.eval()


def _load_quantized_text_encoder(base_dir: Path, te_path: Path, device: str) -> nn.Module:
    cfg = AutoConfig.from_pretrained(str(base_dir / "text_encoder"))
    with init_empty_weights():
        model = AutoModel.from_config(cfg)

    sd = load_file(str(te_path), device=device)
    cq_stems = sorted(k[: -len(".comfy_quant")] for k in sd if k.endswith(".comfy_quant"))

    for stem in cq_stems:
        cq = json.loads(bytes(sd.pop(f"{stem}.comfy_quant").tolist()).decode())
        fmt = cq.get("format", "int8_tensorwise")
        target_stem = stem.removeprefix("model.") if stem.startswith("model.") else stem

        if target_stem.startswith(("lm_head", "mtp")):
            for suffix in (
                ".weight",
                ".weight_scale",
                ".weight_s_rel",
                ".weight_s_channel",
                ".weight_codebook",
                ".weight_correction",
                ".bias",
            ):
                sd.pop(f"{stem}{suffix}", None)
            continue

        qdata = sd.pop(f"{stem}.weight")
        if fmt == "asym_w4a8_int8":
            s_rel = sd.pop(f"{stem}.weight_s_rel")
            s_channel = sd.pop(f"{stem}.weight_s_channel")
            codebook = sd.pop(f"{stem}.weight_codebook", None)
            correction = sd.pop(f"{stem}.weight_correction", None)
            bias = sd.pop(f"{stem}.bias", None)
            mod: nn.Module = W4A8Int8Linear(
                qdata,
                s_rel,
                s_channel,
                codebook,
                correction,
                bias,
                group_size=int(cq.get("group_size", 16)),
                convrot_groupsize=int(cq.get("convrot_groupsize", 256)),
                out_dtype=torch.bfloat16,
            )
        elif target_stem.endswith("embed_tokens"):
            scale = sd.pop(f"{stem}.weight_scale")
            mod = ConvRotInt8Embedding(
                qdata,
                scale,
                convrot=bool(cq.get("convrot", False)),
                group_size=int(cq.get("convrot_groupsize", 256)),
                out_dtype=torch.bfloat16,
            )
        else:
            scale = sd.pop(f"{stem}.weight_scale")
            bias = sd.pop(f"{stem}.bias", None)
            mod = ConvRotInt8Linear(
                qdata,
                scale,
                bias,
                convrot=bool(cq.get("convrot", False)),
                group_size=int(cq.get("convrot_groupsize", 256)),
                out_dtype=torch.bfloat16,
            )
        _set_submodule_attr(model, target_stem, mod)

    _materialize_remaining(model, sd, device, key_prefix="model.")
    return model.eval()


def _attach_4step_lora(transformer: nn.Module, lora_path: Path, device: str) -> list[Any]:
    handles: list[Any] = []
    state = load_file(str(lora_path), device=device)
    stems = sorted(k[: -len(".lora_down.weight")] for k in state if k.endswith(".lora_down.weight"))

    for stem in stems:
        layer = transformer.get_submodule(stem.removeprefix("diffusion_model."))
        down = state[f"{stem}.lora_down.weight"].to(torch.bfloat16)
        up = state[f"{stem}.lora_up.weight"].to(torch.bfloat16)
        scale = float(state[f"{stem}.alpha"].item()) / down.shape[0]

        def make_hook(down=down, up=up, scale=scale):
            def hook(_mod, args, out):
                return out + F.linear(F.linear(args[0], down), up) * scale

            return hook

        handles.append(layer.register_forward_hook(make_hook()))
    return handles


def compile_transformer_blocks(
    pipe: Any,
    mode: str = "default",
    dynamic: bool = True,
) -> int:
    """Compile each transformer block independently so dynamic prompts and sizes avoid graph breaks."""
    layers = pipe.transformer.layers
    for idx in range(len(layers)):
        layers[idx] = torch.compile(layers[idx], mode=mode, dynamic=dynamic)
    return len(layers)


def load_moss_pipeline(
    model_cache: str,
    te_quant: str | None = None,
    device: str = "cuda",
    compile_transformer: bool = False,
) -> Any:
    quant = (te_quant or os.getenv("TEXT_ENCODER_QUANT", "int8_convrot")).strip()
    base_dir, te_path, lora_path = download_moss_assets(model_cache, quant)
    pipeline_mod = _import_moss_pipeline_module(base_dir)

    logger.info("Loading MOSS-Image transformer (%s)", TRANSFORMER_WEIGHTS)
    transformer = _load_convrot_transformer(base_dir, pipeline_mod, device)

    logger.info("Loading Qwen 3.5 9B text encoder (%s -> %s)", quant, te_path.name)
    text_encoder = _load_quantized_text_encoder(base_dir, te_path, device)

    logger.info("Loading tokenizer, scheduler, and Flux2 VAE")
    tokenizer = AutoTokenizer.from_pretrained(str(base_dir / "tokenizer"))
    scheduler = pipeline_mod.MOSSImageScheduler.from_pretrained(str(base_dir / "scheduler"))
    vae = AutoencoderKLFlux2.from_pretrained(str(base_dir / "vae"), torch_dtype=torch.bfloat16).to(device).eval()

    logger.info("Attaching unmerged 4-step LoRA (%s)", lora_path.name)
    _attach_4step_lora(transformer, lora_path, device)

    pipe = pipeline_mod.MOSSImagePipeline(
        transformer=transformer,
        scheduler=scheduler,
        vae=vae,
        text_encoder=text_encoder,
        tokenizer=tokenizer,
    )
    if compile_transformer:
        compiled = compile_transformer_blocks(pipe)
        logger.info("Compiled %d transformer blocks (mode=default, dynamic=True)", compiled)
    return pipe


@torch.inference_mode()
def generate_moss_image(
    pipe: Any,
    prompt: str,
    width: int,
    height: int,
    seed: int,
    steps: int = 4,
    max_sequence_length: int = 1024,
    device: str = "cuda",
):
    embeds, mask = pipe.encode_prompt(prompt, max_sequence_length=max_sequence_length)
    pipe.scheduler.set_timesteps(steps, device=device)

    latents = torch.randn(
        (1, 128, height // 16, width // 16),
        generator=torch.Generator("cpu").manual_seed(seed),
        dtype=torch.float32,
    ).to(device)

    for timestep in pipe.scheduler.timesteps:
        pred = pipe.transformer(
            latents.to(torch.bfloat16),
            timestep.expand(1),
            embeds,
            encoder_attention_mask=mask,
            return_dict=False,
        )[0].float()
        latents = pipe.scheduler.step(pred, timestep, latents, return_dict=False)[0]

    bn_mean = pipe.vae.bn.running_mean.view(1, -1, 1, 1).to(latents.device, torch.float32)
    bn_var = pipe.vae.bn.running_var.view(1, -1, 1, 1).to(latents.device, torch.float32)
    z = latents.float() * torch.sqrt(bn_var + pipe.vae.config.batch_norm_eps) + bn_mean
    b, c, h, w = z.shape
    z = z.reshape(b, c // 4, 2, 2, h, w).permute(0, 1, 4, 2, 5, 3).reshape(b, c // 4, 2 * h, 2 * w)
    decoded = pipe.vae.decode(z.to(pipe.vae.dtype), return_dict=False)[0].clamp(-1, 1)
    return pipe.image_processor.postprocess(decoded.float(), output_type="pil")[0]
