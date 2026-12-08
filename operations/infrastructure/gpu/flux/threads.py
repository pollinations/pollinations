import asyncio


async def run_to_completion(fn, *args):
    """asyncio.to_thread that keeps waiting for the thread when cancelled.

    A cancelled caller must not release gpu_semaphore or pending_requests while
    its render still occupies the GPU, or the next request would run alongside
    it. A render error wins over the cancellation so CUDA failures still reach
    the restart handler.
    """
    task = asyncio.ensure_future(asyncio.to_thread(fn, *args))
    cancelled = False
    while not task.done():
        try:
            await asyncio.wait({task})
        except asyncio.CancelledError:
            cancelled = True
    result = task.result()
    if cancelled:
        raise asyncio.CancelledError
    return result
