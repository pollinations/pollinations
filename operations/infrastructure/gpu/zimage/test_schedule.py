import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import schedule


class ZImageScheduleTest(unittest.TestCase):
    def test_bong_tangent_sigmas_endpoints_and_monotonicity(self):
        sigmas = schedule.make_bong_tangent_sigmas(6, shift=3.0, slope=1.6)
        self.assertEqual(len(sigmas), 7)
        self.assertEqual(sigmas[0], 1.0)
        self.assertEqual(sigmas[-1], 0.0)
        for left, right in zip(sigmas, sigmas[1:]):
            self.assertGreater(left, right)

    def test_bong_tangent_rejects_non_positive_steps(self):
        with self.assertRaises(ValueError):
            schedule.make_bong_tangent_sigmas(0)

    def test_res2m_ab2_coefficients_euler_on_first_and_last_steps(self):
        self.assertEqual(schedule.res2m_ab2_coefficients(-0.1, None, 0.9), (1.0, 0.0))
        self.assertEqual(schedule.res2m_ab2_coefficients(-0.1, -0.2, 0.0), (1.0, 0.0))

    def test_res2m_ab2_coefficients_second_order_interior_step(self):
        w_cur, w_prev = schedule.res2m_ab2_coefficients(-0.2, -0.1, 0.5)
        self.assertAlmostEqual(w_cur, 2.0)
        self.assertAlmostEqual(w_prev, -1.0)


if __name__ == "__main__":
    unittest.main()
