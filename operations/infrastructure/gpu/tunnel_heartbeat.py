"""One connector health reporter per Vast worker, shared by its inference processes."""
import asyncio
import fcntl
import logging
import os
import time

import aiohttp

logger = logging.getLogger(__name__)


async def post_heartbeat(url, service_type, route=None):
    register_url = os.environ["REGISTER_URL"] if route else os.getenv("REGISTER_URL", "https://gen.pollinations.ai/register")
    token = os.environ["PLN_GPU_TOKEN"].split(",")[0]
    headers = {"Authorization": f"Bearer {token}"}
    # Gen drops a worker after 180s. A hung heartbeat must not consume that lease.
    payload = {"url": url, "type": service_type, **(route or {})}
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
        async with session.post(register_url, json=payload, headers=headers, allow_redirects=False) as resp:
            if 300 <= resp.status < 400:
                raise RuntimeError("Unexpected registration redirect")
            resp.raise_for_status()
            logger.info("Heartbeat sent: %s", url)


READY_URL = "http://127.0.0.1:20241/ready"


async def report_tunnel():
    direct_url = os.environ["GPU_DIRECT_URL"]
    service = os.environ["SERVICE_TYPE"]
    hostname = os.environ["PUBLIC_HOSTNAME"] if service == "sana" else os.environ["PUBLIC_IP"]
    url = f"https://{hostname}"

    # Three Uvicorn processes share one connector. The OS releases this lock
    # when the reporter exits so a surviving process can take over.
    with open(__file__, "rb") as lock:
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                await asyncio.sleep(1)

        healthy = None
        streak = 0
        renew_at = 0
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=1)) as session:
            while True:
                started = time.monotonic()
                try:
                    async with session.get(READY_URL, allow_redirects=False) as resp:
                        ready = resp.status == 200
                except (aiohttp.ClientError, TimeoutError):
                    ready = False

                streak = max(0, streak) + 1 if ready else min(0, streak) - 1
                if healthy != ready and (streak >= 3 or streak <= -2):
                    healthy = ready
                    renew_at = 0
                if healthy is not None and started >= renew_at:
                    try:
                        await post_heartbeat(url, service, {"directUrl": direct_url, "tunnelHealthy": healthy})
                        renew_at = started + 30
                    except Exception as e:
                        logger.error("Tunnel heartbeat failed: %s", e)
                        renew_at = time.monotonic() + 5
                await asyncio.sleep(max(0, started + 1 - time.monotonic()))
