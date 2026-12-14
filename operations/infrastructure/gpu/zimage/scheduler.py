"""1-NFE variable-step 2nd-order Adams-Bashforth (AB2) flow-matching scheduler."""

import torch
from diffusers import FlowMatchEulerDiscreteScheduler
from diffusers.schedulers.scheduling_flow_match_euler_discrete import (
    FlowMatchEulerDiscreteSchedulerOutput,
)

from schedule import ab2_coefficients


class AB2FlowMatchScheduler(FlowMatchEulerDiscreteScheduler):
    """Variable-step 2nd-order Adams-Bashforth flow-matching scheduler on velocity."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._prev_model_output: torch.Tensor | None = None
        self._prev_h: float | None = None

    def set_timesteps(
        self, num_inference_steps=None, device=None, sigmas=None, mu=None, **kwargs
    ):
        self._prev_model_output = None
        self._prev_h = None
        return super().set_timesteps(
            num_inference_steps=num_inference_steps,
            device=device,
            sigmas=sigmas,
            mu=mu,
            **kwargs,
        )

    def step(
        self,
        model_output: torch.FloatTensor,
        timestep: float | torch.FloatTensor,
        sample: torch.FloatTensor,
        s_churn: float = 0.0,
        s_tmin: float = 0.0,
        s_tmax: float = float("inf"),
        s_noise: float = 1.0,
        generator: torch.Generator | None = None,
        per_token_timesteps: torch.Tensor | None = None,
        return_dict: bool = True,
    ):
        if self.step_index is None:
            self._init_step_index(timestep)

        sample_f = sample.to(torch.float32)
        v_cur = model_output.to(torch.float32)
        sigma = float(self.sigmas[self.step_index])
        sigma_next = float(self.sigmas[self.step_index + 1])
        h = sigma_next - sigma

        w_cur, w_prev = ab2_coefficients(h, self._prev_h, sigma_next)
        if self._prev_model_output is None or w_prev == 0.0:
            prev_sample = sample_f + h * v_cur
        else:
            prev_sample = sample_f + h * (
                w_cur * v_cur + w_prev * self._prev_model_output
            )

        self._prev_model_output = v_cur
        self._prev_h = h
        self._step_index += 1

        prev_sample = prev_sample.to(model_output.dtype)
        if not return_dict:
            return (prev_sample,)
        return FlowMatchEulerDiscreteSchedulerOutput(prev_sample=prev_sample)
