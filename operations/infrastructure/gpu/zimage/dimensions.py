"""Dimension calculation and pixel-cap clamping for Z-Image-Turbo."""

import math

MAX_GEN_PIXELS = 768 * 768
MAX_FINAL_PIXELS = 768 * 768 * 4  # Equivalent to 1536x1536
MIN_GEN_DIM = 256
DIM_MULTIPLE = 16


def _snap_multiple(value: float) -> int:
    return max(round(value / DIM_MULTIPLE) * DIM_MULTIPLE, MIN_GEN_DIM)


def _fit_gen_dimensions(raw_w: float, raw_h: float) -> tuple[int, int]:
    """Snap dimensions to DIM_MULTIPLE and shrink if rounding exceeds MAX_GEN_PIXELS."""
    gen_w = _snap_multiple(raw_w)
    gen_h = _snap_multiple(raw_h)
    while gen_w * gen_h > MAX_GEN_PIXELS:
        can_shrink_w = gen_w > MIN_GEN_DIM
        can_shrink_h = gen_h > MIN_GEN_DIM
        if not can_shrink_w and not can_shrink_h:
            break
        if can_shrink_w and (not can_shrink_h or (gen_w - raw_w) >= (gen_h - raw_h)):
            gen_w -= DIM_MULTIPLE
        else:
            gen_h -= DIM_MULTIPLE
    return gen_w, gen_h


def calculate_generation_dimensions(
    requested_width: int, requested_height: int
) -> tuple[int, int, int, int, bool]:
    """Calculate generation and Lanczos target sizes for a request.

    Generates natively up to MAX_GEN_PIXELS (768x768) and scales larger requests
    down to fit MAX_GEN_PIXELS while preserving aspect ratio for Lanczos
    upscaling back to (final_w, final_h).

    Returns: (gen_w, gen_h, final_w, final_h, should_upscale)
    """
    final_w, final_h = requested_width, requested_height
    total_pixels = final_w * final_h

    if total_pixels > MAX_FINAL_PIXELS:
        scale = math.sqrt(MAX_FINAL_PIXELS / total_pixels)
        final_w = max(round(final_w * scale), MIN_GEN_DIM)
        final_h = max(round(final_h * scale), MIN_GEN_DIM)
        if final_w * final_h > MAX_FINAL_PIXELS:
            if final_w >= final_h:
                final_w = max(MAX_FINAL_PIXELS // final_h, MIN_GEN_DIM)
            else:
                final_h = max(MAX_FINAL_PIXELS // final_w, MIN_GEN_DIM)

    final_pixels = final_w * final_h
    should_upscale = final_pixels > MAX_GEN_PIXELS

    if should_upscale:
        scale = math.sqrt(MAX_GEN_PIXELS / final_pixels)
        gen_w, gen_h = _fit_gen_dimensions(final_w * scale, final_h * scale)
        return gen_w, gen_h, final_w, final_h, True

    gen_w, gen_h = _fit_gen_dimensions(final_w, final_h)
    return gen_w, gen_h, gen_w, gen_h, False
