"""Pure-Python shifted-tangent schedule and variable-step AB2 math for Z-Image Config D.

These are lightweight Diffusers-native variants: a single-stage shifted tangent
sigma schedule and variable-step 2nd-order Adams-Bashforth (AB2) on velocity,
distinct from RES4LYF's two-stage `bong_tangent` and exponential `res_2m`.
"""

import math

DEFAULT_STEPS = 6
DEFAULT_SHIFT = 3.0
DEFAULT_SLOPE = 1.6


def make_shifted_tangent_sigmas(
    num_steps: int = DEFAULT_STEPS,
    shift: float = DEFAULT_SHIFT,
    slope: float = DEFAULT_SLOPE,
) -> list[float]:
    """Build a single-stage shifted-tangent flow-matching schedule on [1.0, ..., 0.0]."""
    if num_steps < 1:
        raise ValueError("num_steps must be at least 1")

    half_tan = 2.0 * math.tan(0.5 * slope)
    sigmas: list[float] = []
    for i in range(num_steps + 1):
        t = 1.0 - (i / num_steps)
        u = math.tan((t - 0.5) * slope) / half_tan + 0.5
        u = min(max(u, 0.0), 1.0)
        sigma = (shift * u) / (1.0 + (shift - 1.0) * u)
        sigmas.append(sigma)

    sigmas[0] = 1.0
    sigmas[-1] = 0.0
    return sigmas


def ab2_coefficients(
    h: float, prev_h: float | None, sigma_next: float
) -> tuple[float, float]:
    """Return (cur_weight, prev_weight) for variable-step 2nd-order Adams-Bashforth.

    Falls back to 1st-order Euler on the first step and the terminal zero step.
    """
    if prev_h is None or prev_h == 0.0 or sigma_next == 0.0:
        return 1.0, 0.0
    r = h / prev_h
    return 1.0 + 0.5 * r, -0.5 * r
