import asyncio
import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from threads import run_to_completion


class RunToCompletionTest(unittest.TestCase):
    def test_cancelled_caller_holds_the_slot_until_the_render_ends(self):
        active = peak = 0
        lock = threading.Lock()

        def render():
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.2)
            with lock:
                active -= 1

        async def main():
            sem = asyncio.Semaphore(1)

            async def handler():
                async with sem:
                    await run_to_completion(render)

            first = asyncio.create_task(handler())
            await asyncio.sleep(0.05)
            second = asyncio.create_task(handler())
            first.cancel()
            await asyncio.sleep(0.01)
            first.cancel()
            await asyncio.gather(first, second, return_exceptions=True)
            return first

        first = asyncio.run(main())
        self.assertTrue(first.cancelled())
        self.assertEqual(peak, 1)

    def test_render_error_after_cancellation_reaches_the_caller(self):
        def render():
            time.sleep(0.1)
            raise RuntimeError("CUDA error: out of memory")

        async def main():
            task = asyncio.create_task(run_to_completion(render))
            await asyncio.sleep(0.02)
            task.cancel()
            with self.assertRaisesRegex(RuntimeError, "out of memory"):
                await task

        asyncio.run(main())


if __name__ == "__main__":
    unittest.main()
