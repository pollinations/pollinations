import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import schedule

try:
    from scheduler import AB2FlowMatchScheduler

    _HAS_SCHEDULER_DEPS = True
except ImportError:
    AB2FlowMatchScheduler = None
    _HAS_SCHEDULER_DEPS = False


class ZImageScheduleTest(unittest.TestCase):
    def test_shifted_tangent_sigmas_endpoints_shift_and_monotonicity(self):
        sigmas = schedule.make_shifted_tangent_sigmas(6, shift=3.0, slope=1.6)
        self.assertEqual(len(sigmas), 7)
        self.assertEqual(sigmas[0], 1.0)
        self.assertEqual(sigmas[-1], 0.0)
        # Midpoint t=0.5 has u=0.5; shift=3.0 lifts sigma from 0.5 to 0.75.
        self.assertAlmostEqual(sigmas[3], 0.75)
        for left, right in zip(sigmas, sigmas[1:]):
            self.assertGreater(left, right)

    def test_shifted_tangent_rejects_non_positive_steps(self):
        with self.assertRaises(ValueError):
            schedule.make_shifted_tangent_sigmas(0)

    def test_ab2_coefficients_euler_on_first_and_last_steps(self):
        self.assertEqual(schedule.ab2_coefficients(-0.1, None, 0.9), (1.0, 0.0))
        self.assertEqual(schedule.ab2_coefficients(-0.1, -0.2, 0.0), (1.0, 0.0))

    def test_ab2_coefficients_second_order_interior_step(self):
        w_cur, w_prev = schedule.ab2_coefficients(-0.2, -0.1, 0.5)
        self.assertAlmostEqual(w_cur, 2.0)
        self.assertAlmostEqual(w_prev, -1.0)

    def test_server_configures_neutral_scheduler_shift(self):
        server_source = (Path(__file__).parent / "server.py").read_text(encoding="utf-8")
        self.assertRegex(
            server_source,
            re.compile(r"AB2FlowMatchScheduler\(\s*shift\s*=\s*1\.0\s*\)"),
        )

    @unittest.skipUnless(_HAS_SCHEDULER_DEPS, "requires torch and diffusers")
    def test_scheduler_preserves_custom_sigmas_without_double_shift(self):
        expected = schedule.make_shifted_tangent_sigmas(schedule.DEFAULT_STEPS)
        scheduler = AB2FlowMatchScheduler(shift=1.0)
        scheduler.set_timesteps(sigmas=expected[:-1])
        actual = [float(s) for s in scheduler.sigmas]
        self.assertEqual(len(actual), len(expected))
        for got, want in zip(actual, expected):
            self.assertAlmostEqual(got, want, places=5)


if __name__ == "__main__":
    unittest.main()
