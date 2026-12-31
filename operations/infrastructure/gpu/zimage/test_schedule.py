import re
import unittest
from pathlib import Path

try:
    from diffusers import FlowMatchEulerDiscreteScheduler

    _HAS_SCHEDULER_DEPS = True
except ImportError:
    FlowMatchEulerDiscreteScheduler = None
    _HAS_SCHEDULER_DEPS = False


class ZImageScheduleTest(unittest.TestCase):
    def test_server_configures_seven_step_euler_scheduler(self):
        server_source = (Path(__file__).parent / "server.py").read_text(encoding="utf-8")
        self.assertRegex(server_source, re.compile(r"DEFAULT_STEPS\s*=\s*7\b"))
        self.assertRegex(server_source, re.compile(r"DEFAULT_SHIFT\s*=\s*3\.5\b"))
        self.assertRegex(
            server_source,
            re.compile(r"FlowMatchEulerDiscreteScheduler\(\s*shift\s*=\s*DEFAULT_SHIFT\s*\)"),
        )
        self.assertNotIn("AB2FlowMatchScheduler", server_source)
        self.assertNotIn("sigmas=", server_source)

    @unittest.skipUnless(_HAS_SCHEDULER_DEPS, "requires torch and diffusers")
    def test_euler_scheduler_produces_monotonic_seven_step_sigmas(self):
        scheduler = FlowMatchEulerDiscreteScheduler(shift=3.5)
        scheduler.set_timesteps(7)
        sigmas = [float(s) for s in scheduler.sigmas]
        self.assertEqual(len(sigmas), 8)
        self.assertEqual(sigmas[0], 1.0)
        self.assertEqual(sigmas[-1], 0.0)
        for left, right in zip(sigmas, sigmas[1:]):
            self.assertGreater(left, right)


if __name__ == "__main__":
    unittest.main()
