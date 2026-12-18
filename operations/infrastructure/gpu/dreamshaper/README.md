# DreamShaper-8 LCM Server

FastAPI worker serving `dreamshaper` (alias `sana`) — DreamShaper-8 with the
LCM-LoRA fused in, a TAESD tiny decoder, and 3 sampling steps at 512×512.
Replaces the retired SANA-Sprint worker.

## Why this config

Three things fail **silently** if changed — no exception, just bad images:

- **`LCMScheduler` is mandatory.** dreamshaper-8 ships `DEISMultistepScheduler`
  with `solver_order=2` and `timestep_spacing="leading"`. Running an LCM model
  on that produces washed-out mush.
- **`guidance_scale=0.0`.** LCM bakes guidance into the model. cfg 1.5 looks
  identical but enables classifier-free guidance, which runs a second
  unconditional pass per step and costs ~1.8× throughput for nothing.
- **`peft` is required.** diffusers ≥0.30 dropped the non-PEFT LoRA backend, so
  `fuse_lora()` fails without it.

## Step count

3 is the floor for usable output. Measured at 512×512, batch 1:

| Steps | Quality | RTX 3090 | RTX 3060 |
|---|---|---|---|
| 1 | unrecoverable mush | 13.80 img/s | 9.04 img/s |
| 2 | holds up on portraits, soft on scenes and flat-vector | 8.79 | 5.45 |
| **3** | **clean** | **6.18** | **3.88** |
| 4 | marginally crisper | 5.06 | 3.01 |

These are historical single-client measurements, not production capacity.
Historical demand reached **5.72 img/s peak hour**; the production deployment
uses two GPUs with three Uvicorn processes each. A single-client benchmark
previously overstated usable capacity and led to a growing production queue.

The September 26 RTX 3060 candidate on machine `35285` was qualified with
open-loop traffic through its named Cloudflare hostname: **207/210 successes
at 210 offered RPM**, three queue-full 503s, **1.107s p50 / 1.676s p95**,
and **203.14 successful RPM** including response completion time. This is a
measured single-worker sample, not a zero-error capacity guarantee. Public
fixed-seed output matched the local worker, and model plus four tunnel
connections recovered in 29 seconds after restart. Keep cross-worker retry
and both production replicas; do not infer that one card covers the fleet.

Bigger cards do not help at batch 1: an RTX 4090 measured 4.99 img/s at 3 steps
— *slower than the 3090* — because its shared 64-core EPYC host is CPU-dispatch
bound and the GPU never saturates. The 4090 only pulls ahead with micro-batching
(22.8 img/s at batch 16), which this worker does not do. Even batched, the 3060
is cheaper per image ($0.0033 vs $0.0044 per 1k).

## Optional GPU backup routes

Leave both route settings unset for normal operation. The backup uses the
same GPU and queue through the Cloudflare proxy. It can bypass a broken
tunnel while the host and Cloudflare are both reachable.

1. Use a dedicated test tunnel, test GPU token, isolated Gen Worker and KV.
   Configure a separate proxied hostname with Full (strict) TLS, an Origin
   Rule targeting the Vast port mapped to 8443 and per-hostname Authenticated
   Origin Pulls. Keep DNS credentials off the GPU.
2. Install [backup.nginx.conf](backup.nginx.conf) in the Nginx HTTP context.
   Substitute the backup hostname and provision its origin cert, private key
   and dedicated client CA separately. Verify Nginx starts after reboot.
   Expose only the TLS port. Check rejection without the client certificate
   or with the wrong backend token. Only POST /generate is proxied.
3. Set `GPU_DIRECT_URL=https://backup.example.invalid` on the GPU
   with the real hostname and set `REGISTER_URL` to the isolated HTTPS
   /register endpoint. Inference binds to 127.0.0.1. Point the test tunnel
   at http://127.0.0.1:8766. Enable heartbeats only after private checks.
4. In the isolated Gen environment set the JSON variable
   `GPU_BACKUP_ROUTES` to the exact origin pair, for example
   `{"https://tunnel.example.invalid":"https://backup.example.invalid"}`.
   Remove the pair or set the map to `{}` and redeploy Gen to return to
   tunnel-only routing, even for cached registrations. In production the
   change takes effect when the GitHub Actions deployment goes live.
   No shared environment enables it by default.

Flux, Z-Image and MOSS use the same settings. Deploy the shared
[`tunnel_heartbeat.py`](../tunnel_heartbeat.py) with each backend and keep
its relative link intact. Set the Nginx upstream and tunnel to that GPU's
own loopback port (Flux 8765, Z-Image and MOSS 10002 by default). Use a
separate hostname, certificate and origin port mapping for each worker.

Klein uses a private VPC binding outside the pool. Its opt-in setting is
`{"klein":"https://klein-backup.example.invalid"}` in the same Gen map.
Set `GPU_DIRECT_URL` on Klein to bind inference to localhost. Use port 8000
for its Nginx upstream and allow enough request body space for reference
images. A failed VPC request can retry once over HTTPS. Klein has no
heartbeat switch, so a stalled VPC call can still block that request.

For each registered worker, one reporter polls cloudflared's local /ready endpoint every second. Two
failures or three successes publish a change without waiting for renewal.
While the update propagates, Gen can retry once via the backup on a 530,
a tunnel 502 or a network failure. A 502 qualifies if it has
[Cloudflare error headers](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-error-headers/)
or the plain-text body `error code: 502`. A broken response can repeat GPU
work inside one generation job. A silent connection may stall until timeout.
429 and 503 never trigger a replay on the same GPU. A queue-full 503,
Cloudflare 1033 or network failure during fetch on either route can move
the request to another GPU. Each GPU is selected at most once. Two GPUs
with backups allow up to four HTTP attempts. A 429 stops pool retries.

Before rollout, test three clean stops and three silent drops of the isolated
TCP and UDP port 7844 relay at 120 requests/min. Keep the backup reachable.
For each five-minute cut, look for three consecutive 10-second windows with
at least 19 of 20 valid images each. Target 30 seconds to the later of the
first passing window's start and the first complete backup image. Report
stalls separately. Check the return to tunnel routing and the kill switch.

## Deployment

Registers into the gen registry pool as type `sana` via `/register` heartbeat
every 30s. Requests time out after 10s and failures retry after 5s, including
the first registration after startup. The public model is `dreamshaper`;
`sana` remains both its API alias and the internal pool key. There is **no
fallback** — if no worker is registered, the model is down.

Each of the three Uvicorn worker processes accepts at most two generation
requests: one running and one waiting. Additional requests receive `503 Queue
full`, which lets gen immediately retry the other registered DreamShaper Vast
worker instead of building an unbounded queue on one GPU. `QUEUE_LIMIT` is
per process, so the default deployment admits at most six in-flight requests
per GPU.

**Rollout order:** do not enable `QUEUE_LIMIT` on production workers until gen
production contains the cross-worker 503 retry. First sync `main` to
`production`, deploy gen through GitHub Actions, and verify the retry is live.
Only then rerun this setup on both DreamShaper workers. Reversing the order
turns saturation into user-visible 503 responses instead of failover.

Requires a **named** Cloudflare tunnel, not a quick tunnel (quick tunnels caused
outage #12254). Point the public hostname at `http://localhost:8766` and pass
the hostname so heartbeats advertise the stable URL rather than a raw IP:

Provision a Vast SSH instance with at least 30 GB of disk and configure the
startup hook at rent time:

```bash
vastai create instance <OFFER> \
  --image nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04 \
  --disk 30 --ssh --label dreamshaper-vast-NN \
  --onstart-cmd 'if [ -x /root/onstart.sh ]; then /root/onstart.sh; fi'
vastai attach ssh <INSTANCE> ~/.ssh/id_ed25519.pub

# Isolated canary: no production heartbeat and no tunnel by default.
PLN_GPU_TOKEN=... PUBLIC_HOSTNAME=dreamshaper-canary.example.com \
  GIT_BRANCH=main bash setup-vast.sh

# Public-path canary: dedicated canary tunnel, still no production heartbeat.
PLN_GPU_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... \
  PUBLIC_HOSTNAME=dreamshaper-canary.example.com TUNNEL_ENABLED=true \
  HEARTBEAT_ENABLED=false GIT_BRANCH=main bash setup-vast.sh

# Production only after the named promotion approval.
PLN_GPU_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... \
  PUBLIC_HOSTNAME=dreamshaper-vast-NN.example.com TUNNEL_ENABLED=true \
  HEARTBEAT_ENABLED=true GIT_BRANCH=main bash setup-vast.sh
```

Use the NVIDIA runtime image above. DreamShaper installs the pinned PyTorch
CUDA wheel and does not compile CUDA extensions, so the larger development
image is unnecessary. During the 2026-08-19 replacement, the previous Vast
development image repeatedly stalled before container creation while this
runtime image booted successfully. `setup-vast.sh` creates `/workspace` when
the image does not provide it.

Env: `MODEL_ID`, `LCM_LORA`, `TINY_VAE`, `NUM_INFERENCE_STEPS`,
`GUIDANCE_SCALE`, `MAX_DIM` (768), `MAX_PIXELS` (512²), `PORT` (8766),
`REGISTER_URL`, `SERVICE_TYPE` (`sana`), `HEARTBEAT_ENABLED`,
`TUNNEL_ENABLED`, `WORKERS` (3), and `QUEUE_LIMIT` (2 per worker process).

Vast executes `/root/onstart.sh`, not `/workspace/onstart.sh`, after a container
restart. The startup script terminates the detached supervisor and every
Python process in the dedicated DreamShaper venv before clearing port 8766 and
relaunching Uvicorn. Killing only the listener is insufficient: spawned
workers and the resource tracker can survive their parent and cause an
`Address already in use` loop.

For replacement drains, verify the **running processes**, not only the saved
`HEARTBEAT_ENABLED=false` setting. Older deployed startup scripts may lack
the cleanup above and leave a Python process heartbeating with its old
environment. Stop that stale supervisor/process tree, restore the old endpoint
with registration disabled, and wait until its URL disappears from `/register`
before destruction. The registry excludes heartbeats after 180 seconds; its
KV entry has a 240-second TTL. Keep the replacement registered throughout.

Before destroying the old GPU, verify final API outcomes as well as backend
logs. In Tinybird, filter `model_requested IN ('dreamshaper', 'sana')` and
`is_final`; `resolved_model_requested` currently contains the canonical
`lykon/dreamshaper-8-lcm`, not those public slugs. An empty query is not evidence
of zero failures. Compare completed before/after windows, separate client
4xxs from final 5xxs, and include representative bursts: the September 26
replacement passed a 210-RPM canary yet later shed user requests during a
484-request/minute fleet burst. Backend 200s alone are not a retirement gate.

**Ordering matters when replacing sana.** Before this change `sana` was reached
through a hardcoded backend URL that bypassed the registry pool. Deploy and
verify workers are registered *first*, then merge the routing change — merging
first drops all traffic on the floor.

## API

Same request/response contract as the sana worker.

### POST /generate

Requires header `x-backend-token: $PLN_GPU_TOKEN`; returns 403 otherwise.

```json
{
  "prompts": ["a cat wearing sunglasses"],
  "width": 512,
  "height": 512,
  "steps": 3,
  "seed": 42
}
```

Dimensions are clamped to `MAX_DIM` and `MAX_PIXELS` and rounded to /32, so a
1024×1024 request comes back 512×512.

`steps` is accepted but **ignored** — same as the sana worker. The gen worker
hardcodes `steps: 4` in every request body, and honouring that would drop a
3090 to 5.06 img/s, below the peak-hour rate this deployment is sized for.
Step count is set by `NUM_INFERENCE_STEPS` on the worker.

Response is a single-element array with base64 JPEG:

```json
[{"image": "<base64>", "has_nsfw_concept": false, "concept": [],
  "width": 512, "height": 512, "seed": 42, "prompt": "..."}]
```

### GET /health

```json
{"status": "healthy", "model": "Lykon/dreamshaper-8",
 "lora": "latent-consistency/lcm-lora-sdv1-5", "steps": 3, "guidance": 0.0}
```

> Build with 💖 for Pollinations.ai
