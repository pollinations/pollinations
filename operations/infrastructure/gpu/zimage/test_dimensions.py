import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import dimensions


class ZImageDimensionsTest(unittest.TestCase):
    def test_standard_1024_renders_at_768_for_lanczos_upscale(self):
        self.assertEqual(
            dimensions.calculate_generation_dimensions(1024, 1024),
            (768, 768, 1024, 1024, True),
        )

    def test_sizes_within_gen_cap_do_not_upscale(self):
        self.assertEqual(
            dimensions.calculate_generation_dimensions(512, 512),
            (512, 512, 512, 512, False),
        )
        self.assertEqual(
            dimensions.calculate_generation_dimensions(768, 768),
            (768, 768, 768, 768, False),
        )
        self.assertEqual(
            dimensions.calculate_generation_dimensions(256, 1024),
            (256, 1024, 256, 1024, False),
        )

    def test_native_rounding_near_gen_cap_is_clamped(self):
        # 640x921 fits MAX_GEN_PIXELS (589,440 <= 589,824), but snapping 921 -> 928
        # would push 640x928 (593,920) over MAX_GEN_PIXELS without post-snap clamping.
        gen_w, gen_h, final_w, final_h, upscale = (
            dimensions.calculate_generation_dimensions(640, 921)
        )
        self.assertEqual((gen_w, gen_h, final_w, final_h, upscale), (640, 912, 640, 912, False))
        self.assertLessEqual(gen_w * gen_h, dimensions.MAX_GEN_PIXELS)

    def test_all_sizes_respect_alignment_and_gen_pixel_cap(self):
        for requested in [
            (640, 921),
            (512, 512),
            (768, 768),
            (256, 1024),
            (1024, 1024),
            (1024, 1280),
            (1920, 1080),
            (512, 1280),
            (768, 1152),
            (1536, 1024),
            (2304, 1024),
        ]:
            gen_w, gen_h, final_w, final_h, _ = (
                dimensions.calculate_generation_dimensions(*requested)
            )
            self.assertEqual(gen_w % dimensions.DIM_MULTIPLE, 0)
            self.assertEqual(gen_h % dimensions.DIM_MULTIPLE, 0)
            self.assertGreaterEqual(gen_w, dimensions.MIN_GEN_DIM)
            self.assertGreaterEqual(gen_h, dimensions.MIN_GEN_DIM)
            self.assertLessEqual(gen_w * gen_h, dimensions.MAX_GEN_PIXELS)
            self.assertLessEqual(final_w * final_h, dimensions.MAX_FINAL_PIXELS)

    def test_portrait_768x1152_scales_to_gen_cap_and_preserves_target(self):
        gen_w, gen_h, final_w, final_h, upscale = (
            dimensions.calculate_generation_dimensions(768, 1152)
        )
        self.assertEqual((gen_w, gen_h), (624, 944))
        self.assertEqual((final_w, final_h), (768, 1152))
        self.assertTrue(upscale)

    def test_max_final_1536_renders_at_768(self):
        self.assertEqual(
            dimensions.calculate_generation_dimensions(1536, 1536),
            (768, 768, 1536, 1536, True),
        )

    def test_oversized_request_clamps_to_max_final_pixels(self):
        gen_w, gen_h, final_w, final_h, upscale = (
            dimensions.calculate_generation_dimensions(2048, 2048)
        )
        self.assertEqual((gen_w, gen_h, final_w, final_h, upscale), (768, 768, 1536, 1536, True))

    def test_oversized_rounding_and_extreme_aspect_stay_within_final_cap(self):
        for requested in [
            (4096, 600),
            (3000, 1000),
            (16000, 256),
            (256, 16000),
        ]:
            with self.subTest(requested=requested):
                gen_w, gen_h, final_w, final_h, upscale = (
                    dimensions.calculate_generation_dimensions(*requested)
                )
                self.assertTrue(upscale)
                self.assertGreaterEqual(final_w, dimensions.MIN_GEN_DIM)
                self.assertGreaterEqual(final_h, dimensions.MIN_GEN_DIM)
                self.assertLessEqual(final_w * final_h, dimensions.MAX_FINAL_PIXELS)
                self.assertEqual(gen_w % dimensions.DIM_MULTIPLE, 0)
                self.assertEqual(gen_h % dimensions.DIM_MULTIPLE, 0)
                self.assertGreaterEqual(gen_w, dimensions.MIN_GEN_DIM)
                self.assertGreaterEqual(gen_h, dimensions.MIN_GEN_DIM)
                self.assertLessEqual(gen_w * gen_h, dimensions.MAX_GEN_PIXELS)

    def test_all_upscaled_gen_sizes_respect_alignment_and_pixel_cap(self):
        for requested in [
            (1024, 1024),
            (1024, 1280),
            (1920, 1080),
            (512, 1280),
            (768, 1152),
            (1536, 1024),
        ]:
            gen_w, gen_h, final_w, final_h, upscale = (
                dimensions.calculate_generation_dimensions(*requested)
            )
            self.assertTrue(upscale)
            self.assertEqual((final_w, final_h), requested)
            self.assertEqual(gen_w % dimensions.DIM_MULTIPLE, 0)
            self.assertEqual(gen_h % dimensions.DIM_MULTIPLE, 0)
            self.assertGreaterEqual(gen_w, dimensions.MIN_GEN_DIM)
            self.assertGreaterEqual(gen_h, dimensions.MIN_GEN_DIM)
            self.assertLessEqual(gen_w * gen_h, dimensions.MAX_GEN_PIXELS)


if __name__ == "__main__":
    unittest.main()
