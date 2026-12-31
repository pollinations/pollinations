# GPU Instances

Last updated: 2026-12-30

## Capacity Summary

| Model | Workers | GPUs | Provider | Cost/hr | Status |
|-------|---------|------|----------|---------|--------|
| Flux (FP4) | 1 | RTX PRO 4000 Blackwell | Vast.ai + DeepInfra fallback | $0.214444/hr Vast fixed cost | **ACTIVE — one production GPU with metered spillover** |
| Z-Image | 1 | RTX 5090 | Vast.ai | $0.696759/hr all-in | **ACTIVE — one production with Fal spillover, no tunnel backup yet** |
| Klein 4B | 1 | RTX 3090 | Vast.ai | $0.150000/hr all-in | **ACTIVE — Vast production** |
| DreamShaper 8 LCM (`dreamshaper`, alias `sana`) | 2 | 2 × RTX 3060 | Vast.ai | $0.157537/hr all-in | **ACTIVE — two production GPUs, bounded queues** |
| MOSS-Image (`openmoss/moss-image`) | 1 | RTX 3090 | Vast.ai | $0.280593/hr all-in | **ACTIVE — tunnel backup, no second provider** |
| ZONOS 3 Mini | 0 GPUs | CPU | Cloudflare Containers | Metered | Private `pollinations-zonos`, sleeps after 5 minutes idle, no GPU fallback |
| LTX-2 + ACE-Step | 0 active routes | GH200 (historical) | Lambda Labs | Verify provider account | **RETIRED from production** |

The six production Vast workers cost **$1.499333/hr ($1,079.52 per 720 hours)**,
excluding bandwidth, Cloudflare Containers and metered fallbacks.

### 2026-12-22 — Z-Image Nevada replacement

The Texas host of `66684848` went offline at 13:25 UTC, which took down its
tunnel and backup route together. Nevada `67334682` took over the same
`zimage-r18c.myceli.ai` tunnel at 15:12 UTC. In between Fal served 1,098
images, with one final 5xx. Texas never came back and was destroyed.

- **Backup route is down.** `zimage-backup-r18c.myceli.ai` still points at
  the destroyed host. Nevada needs its own DNS record, Origin Rule port and
  certificate first.
- Fixed cost rose by $73.95 per 720 hours. See the Z-Image section for tests.
- A Taiwan RTX 5090 (machine `154969`) was rejected during setup.
  PyPI ran at 0.04–0.09 MB/s against an advertised 471 Mbps. Measure PyPI and
  Hugging Face speed on a new host before running setup.

### 2026-12-18 — Tunnel backups on all six Vast workers

Gen can reach the same GPU through a second Cloudflare path if its tunnel fails.
See [production routes](../../../gen.pollinations.ai/wrangler.toml) for the
hostname pairs. A host failure or a
broader Cloudflare outage can affect both paths.

- Verified traffic on each replacement before draining and removing its
  predecessor. At 23:40 UTC Gen recorded HTTP 204 for all six authenticated
  backup probes. Fixed spend fell by $12.47 per 720 hours. Flux and Klein kept
  their existing GPUs.
- Each replacement delivered 16/16 images during a test tunnel cut and
  recovery before production registration. The first backup image arrived
  in 5.0–6.1 s. The first image over the restored tunnel arrived in 5.2–9.8 s.
  All four passed authentication, image comparison, overload
  recovery and a reboot with unchanged port mappings. Check the mapped
  port against the Origin Rule after a stop/start or host change.
- On the four replacements, keep `/root/onstart.sh` and `/root/fleet-start`
  in sync. Both must start `/etc/gpu-backup/start`. The first Korean reboot
  restored the model and tunnel but missed the proxy until we fixed the launcher.

### 2026-12-16 — ZONOS 3 Mini on Cloudflare

- Retire the Quebec RTX 3060 (`61140764`, machine `29155`) after production
  speech and binding checks pass. This removes $0.064444/hr ($46.40 per 720 hours).
- Cloudflare produced both Alloy MP3 and reference-voice PCM in production.
  CI tests both formats inside the image before publishing it, then checks
  the live service binding when Gen deploys. The image test does not check
  Cloudflare placement.

### 2026-11-16 — DreamShaper Austria replacement

Vast instance `60915225` (machine `44854`, Austria, RTX 3060 12 GB, 35 GiB
disk) replaces Korea instance `51216212`. Korea lost its heartbeat at 00:11
UTC and resumed after container restarts. The host logs available to us
confirmed the restarts. The stop reason remains unknown.

Austria reuses the named tunnel and registry URL
`dreamshaper-canary-51216212.myceli.ai`. The contract expires **2027-01-31
22:55 UTC**. The slot costs **$0.096204/hr** including storage, an increase of
**$27.67 per 720 hours**. Together the two DreamShaper replicas cost
**$0.208981/hr ($150.47/720h)**.

The isolated load test completed **420/420 at 210 RPM**, **759/780 at 260
RPM**, and **264/330 at 330 RPM**. All rejections were queue-full 503s.
All 30 outbound checks reached Gen. After the Vast reboot, all three model
processes restarted, and the fixed-seed image matched after 26 seconds.

Korea's connector drained at **11:23:38 UTC**. Austria kept four tunnel
connections and handled authenticated renders and live traffic on the existing
hostname. In the next three minutes, Gen recorded **1 final 503 in 979
requests (0.10%)** and successful-request p95 of **2.982s**. The nine-minute
baseline had **1 final 503 in 3,365 requests (0.03%)** and p95 of **2.827s**.
Vast confirmed Korea instance `51216212` and its local storage were removed
by **11:30:43 UTC**. Both production replicas had fresh heartbeats, and an
authenticated Gen image request returned 200 after retirement.

### 2026-11-11 — DreamShaper US network-fault replacement

Human-approved instance `60143951` (machine `68274`, Nevada, US, RTX 4070
12 GB, 35 GB disk) replaced `52741049`, whose outbound network failures
repeatedly expired its Gen registry entry. The old instance drained before
its destruction at 10:16 CET (09:16 UTC); Vast confirmed no retained compute
or storage.
Korea `51216212` was the other production DreamShaper replica at that cutover.
The replacement contract expires **2026-12-26 03:46:47 CET (02:46:47 UTC)**.

The replacement reuses `dreamshaper-isolated-60134609.pollinations.ai`; its
numeric suffix identifies a deleted predecessor, not the current instance.
Its production label is `dreamshaper-vast-02-production`. The slot increased
from **$0.081481/hr to $0.112778/hr** including storage, or **+$22.53/720h**.
Both DreamShaper GPUs total **$0.170556/hr ($122.80/720h)**.

Qualification passed 12 regression tests, authenticated direct/public image
checks, dimensions, fixed-seed parity, child recovery, full-container recovery
of all three model processes, and 34 periodic outbound probes. Public load
passed **630/630 at 210 RPM** and **385/385 at 385 RPM** (0.979s p95). One
valid 275-RPM run shed **11/275** requests with queue-full 503s; a later
275-RPM run passed without a configuration change. These are backend admission
measurements, not a zero-error guarantee. `WORKERS=3` and `QUEUE_LIMIT=2`
remain unchanged. An authenticated Gen image passed after retirement.

In the first ten minutes after drain (10:16–10:26 CET), final 5xx fell from
**105/8,506 (1.234%)** in the 30-minute pre-promotion baseline to
**4/2,888 (0.139%)**. Successful-request p95 improved from **2.872s to 2.248s**
at comparable traffic (283.5 versus 288.8 requests/minute). This short window
is early evidence of improvement, not a long-term availability guarantee.

[PR #19478](https://github.com/pollinations/pollinations/pull/19478), deployed
through [promotion #19483](https://github.com/pollinations/pollinations/pull/19483),
adds a 10-second heartbeat timeout, working five-second retries, and an
infra-watch alert using Gen's shared registry reader. Both GPUs run the fix.

### 2026-10-27 — cloudflared security upgrade

All five workers moved to `cloudflared` 2026.10.3, which stops trusting the
weak-key eMudhra intermediates. Each host first ran a temporary replica of its
own tunnel, so new requests kept flowing while the main connector restarted.
Flux and Z-Image had been running the older `cloudflared` bundled with the
Vast base image, which comes first on `PATH`; `/opt/instance-tools/bin/cloudflared`
now points at the packaged `/usr/bin/cloudflared`. Every `setup-vast.sh` now runs
`install-cloudflared.sh`, which enforces 2026.10.2 or newer.

### 2026-09-26 — DreamShaper expiry replacement

Human-approved instance `52741049` (machine `35285`, US, RTX 3060 12 GB)
replaced `47789794` (Romania, RTX 4070), ahead of the old contract's
September 30 07:00 UTC expiry. The slot falls from **$0.093889/hr to
$0.081481/hr all-in**, or **$67.60 to $58.67 per 30 days**, saving
**$8.93/month in Vast credits**. The two DreamShaper GPUs total
**$100.27/30d**. No additional credit-purchase discount is applied.

The new instance retains its dedicated hostname
`dreamshaper-canary-35285.myceli.ai` in the `sana` registry pool; despite the
hostname, it is production and is labeled `dreamshaper-vast-02-production`.
Its current contract expires **2027-03-30 21:46:49 UTC**. The South Korea
replica `51216212`, model configuration, prices, and fallback policy are
unchanged.

Qualification covered authentication rejection, invalid input, normal/wide
dimensions and oversized clamping, fixed-seed parity, six-request admission
and queue shedding, and a full-container reboot. A 210-RPM public-path test
completed **207/210 images**, with three expected queue-full responses,
**1.107s p50 / 1.676s p95**, and **203.14 successful RPM**. Model plus four
QUIC connections recovered in 29 seconds after a supervised restart, followed
by a successful public render with the same fixed-seed hash. These are backend
measurements, not a claim of zero end-user errors at arbitrary load.

The old host's historical startup script left stale Python processes running
with heartbeats enabled after its saved flag changed. Those processes were
stopped and the old endpoint restored with heartbeats disabled. Its registry
entry then expired, leaving exactly the intended two DreamShaper hostnames.
Production verification counted **945 successful generations and 25 queue-full
503 responses** on the new worker, with no runtime errors. At least 346 of
those successes occurred after the old hostname expired. These are worker
outcomes (including legacy traffic); retryable 503s are not a measured final
API failure rate. Both registered DreamShaper hostnames remained healthy.
**Final API verification found a regression after destruction.** An initial
Tinybird query incorrectly filtered `resolved_model_requested` by public
slugs and returned no rows; the actual resolved identifier is
`lykon/dreamshaper-8-lcm`. The corrected query used `model_requested IN
('dreamshaper', 'sana')`, production `is_final` rows, and UTC windows:

| September 26 window | Final requests | Successes | Final 5xx | Client 4xx | 5xx / non-4xx | Success p95 |
|---|---:|---:|---:|---:|---:|---:|
| 13:00–13:08, before | 2,617 | 2,372 | 6 | 239 | 0.25% | 1.268s |
| 13:08–13:16, transition | 2,719 | 2,333 | 153 | 233 | 6.15% | 1.501s |
| 13:16–13:23, replacement pair | 2,274 | 2,142 | 109 | 23 | 4.84% | 2.169s |

The transition failures were 502s during the restart/drain period; the 109
post-cutover failures were terminal 503s, not successfully retried attempts.
At 13:20, a 484-request minute had 89 final failures. Both workers shed queued
requests, and the new GPU was observed at 100% utilization. This supports a
burst-capacity shortfall, although these short windows are not load-matched.
The old instance was already destroyed before this corrected final-event
check; there is no retained rollback GPU. **Do not treat the $8.93/month saving
as an acceptable completed service improvement. Restore capacity with a
separately approved candidate and verify final API outcomes before retiring
another worker.** No additional GPU was rented in this follow-up.

Retired instance `47789794` was destroyed and disappeared from the complete
Vast instance list, leaving five running, production-labeled GPUs and no
retained compute or storage for the replaced instance. The replacement uses
the current `operations/infrastructure/gpu/dreamshaper` runtime; no registry
model entry, application deployment, or secret rotation was needed at cutover.

### 2026-09-26 — Z-Image RTX 5090 replacement

Human-approved candidate `52731560` (machine `53578`, Florida, US) replaced
`51212460` (machine `19569`, South Korea). Its **$0.540889/hr all-in** rate
reduces this slot from **$448.00 to $389.44 per 30 days**, saving **$58.56 in
Vast credits**. No additional credit-purchase discount is applied here.

The candidate passed isolated functional, queue, fixed-seed parity, sustained
load, and full-container reboot checks. It then joined the existing production
tunnel with explicit connector-token replacement approval. Production
verification observed **38 successful generations and zero backend errors**
after promotion, including successful traffic after the old connector drained.
Shared-hostname health and production heartbeats remained healthy.

Retired instance `51212460` was destroyed and disappeared from the full Vast
instance list, leaving no retained compute or storage for that instance. The
replacement is labeled `zimage-vast-01-production`. Queue limit 3, model price,
Fal fallback, registry hostname, and other GPU workers are unchanged. Measured
capacity was **65.6 RPM**, not the older 75 RPM target; see the Z-Image section
and README for qualification details.

The DreamShaper September 30 expiry was handled by the replacement above.

### 2026-09-16 — DreamShaper RTX 3060 replacement (cost optimization)

Instance `49063196` (RTX 3060, Mexico, $0.075556/hr) was healthy and not
expiring — this was an opportunistic price swap, not an incident response.
A live offer scan found a South Korea RTX 3060 (machine `130717`,
reliability 0.9953) at roughly 36% less. Replacement instance `51216212`
was rented with the correct image (`nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04`
— using the wrong image on the first attempt stalled the container, exactly
as this doc already warns about below; destroyed and re-rented correctly)
and came up at **$0.057778/hr all-in**, saving **$0.017778/hr / ~$12.80 per
30-day month** on this replica.

Unlike Z-Image, each DreamShaper worker uses its own dedicated Cloudflare
Tunnel rather than a shared one, so this replacement needed a **new** Tunnel
(`dreamshaper-canary-51216212`, hostname `dreamshaper-canary-51216212.myceli.ai`,
routed to `http://localhost:8766`) created via the Cloudflare API. Tunnel
creation and connector-token retrieval worked with the available Cloudflare
account access; the DNS CNAME to `<tunnel-id>.cfargotunnel.com` required
`Zone.DNS:Edit`, which that access does not include, so the record was added
manually via the dashboard. After the CNAME went live, the worker registered
in `/register` as the third `sana` pool member and served real attributed
production traffic (11/11 requests observed) before the old Mexico instance
was destroyed.

A same-day Z-Image cost-optimization attempt (separate from the outage
replacement above) was abandoned: four of five candidate RTX 5090 offers
across Asia (Japan, two mainland China hosts, Vietnam) stalled mid-setup
with established-but-idle connections — a live host-quality problem, not a
configuration issue. The production Z-Image instance was left as documented
above rather than risk it on an unreliable host.

### 2026-09-16 incident — Z-Image outage and replacement

Production instance `46003779` (RTX 5090, California, US, $0.351111/hr) went
down around 2026-09-14 03:26 UTC — the host lost the container (same failure
class documented below for `49145048`) and, unlike a normal stop, the host
had reclaimed the GPU slot by the time this was investigated: `vastai start`
returned "Required resources are currently unavailable" and the machine's
GPU reappeared as a fresh offer to other renters. The instance was
unrecoverable. Vast account credit was not the cause ($3,330 balance at the
time).

For roughly two days, all Z-Image traffic ran through the Fal fallback with
zero user-facing errors (monitor showed 100% success, 0 5xx), but with no
primary GPU redundancy and at full fallback price instead of the Vast rate.
The stopped instance also continued billing storage-only
(~$0.044/hr) for a GPU it could no longer serve from.

Replacement instance `51212460` (RTX 5090, South Korea, $0.622222/hr
all-in, reliability 0.9985) was rented, validated in isolation (auth
rejection returned 403, 512x512/1024x1024 generation passed, oversized
dimensions returned 422, fixed-seed output was byte-identical, a 4-request
burst admitted 3 and shed the 4th with a 503 in 20ms confirming
`QUEUE_LIMIT=3`, and a killed process recovered in ~10s once weights were
cached), then joined the existing shared `pollinations-zimage-vast-myceli-20260719`
Cloudflare Tunnel (hostname `zimage-vast.myceli.ai`) using the tunnel's
existing connector token retrieved read-only via the Cloudflare API — no new
tunnel or secret was created. All four QUIC connections registered, the
worker appeared in `/register`, and real attributed production traffic (9/9
requests observed) returned 200 before the dead instance was destroyed.

That replacement was priced above the outgoing instance's original rate
($0.622/hr vs $0.351/hr) because live RTX 5090 offers meeting the fleet's
verified/reliability/bandwidth bar had moved up to a ~$0.54–0.66/hr market
range at rental time; $0.351/hr reflected a deal from whenever the retired
instance was originally provisioned, not the market at that time. It was a
temporary rate until the cheaper September 26 replacement documented above.

The Vast API on 2026-09-03 confirmed that all five instances are in both
`actual_status=running` and `intended_status=running`. The surviving Flux
hostname passed public health and direct generation and is the sole `flux`
registry entry. The other model endpoints were last fully verified on
2026-09-02: the registry contained the shared Z-Image hostname and both
DreamShaper hostnames, while Klein remained reachable through the `KLEIN_VPC`
Workers VPC binding instead of the heartbeat registry.

The old `zimage-vast-canary` dashboard label on retired instance `46003779`
did not mean it was an unused spare: it served production until its September
outage. Vast labels do not control routing; instance IDs, registered hostnames,
and the Klein VPC tunnel are authoritative.

## Provider: Vast.ai — DreamShaper 8 LCM

Replaced SANA-Sprint on the GH200 (PR #12900). Model slug is `dreamshaper` with
`sana` kept as an alias; the **registry pool key is still `sana`** because
`/register` rejects unknown types, so a worker cannot join a pool that only
exists after the routing change deploys.

| Worker | Vast instance | Machine / region | GPU | All-in rate | Status |
|--------|---------------|------------------|-----|-------------|--------|
| dreamshaper-vast-01 | 66683550 | 15374 / Ontario, CA | RTX 3060 | $0.067815/hr | ACTIVE — `ds-west-r18b.myceli.ai` |
| dreamshaper-vast-02 | 66681719 | 16357 / South Korea, KR | RTX 3060 | $0.089722/hr | ACTIVE — `ds-east-r18.myceli.ai` |

The Korean worker replaced `60143951` after serving 420/420 requests
at 210/min (p95 0.36–0.41 s). Ontario replaced `60915225` after an initial
209/210 with p95 5.63 s and then 840/840 at p95 0.34–0.38 s across both
routes, including a retest after reboot. A final remote check returned one
503 in 105 requests. A run from Ontario through Cloudflare served 210/210
at p95 0.41 s, with one 5.42 s response. Both workers use 35 GB disks.

During the second drain (23:39:30–23:46 UTC), Tinybird recorded 1,693
successful DreamShaper requests and five final 503s (0.29% of those
responses). Neither route adds GPU capacity. The pool can still fill up.

Config: `Lykon/dreamshaper-8` + fused `lcm-lora-sdv1-5`, `LCMScheduler`, TAESD
tiny decoder, guidance 0.0, 3 steps, 512x512, `WORKERS=3`. Code in
`operations/infrastructure/gpu/dreamshaper/`; Vast runs `/root/onstart.sh`
after container start to restore the worker and named tunnel.

Each Uvicorn process admits one running and one waiting request
(`QUEUE_LIMIT=2`). Once that bounded queue is full, the worker returns 503 and
gen retries the other registered DreamShaper hostname. With three processes,
each GPU admits at most six in-flight requests instead of accumulating an
unbounded local backlog.

Instance `49063196` replaced `48108043` on 2026-08-29 and reduced the slot from
`$0.103000/hr` to `$0.075556/hr`, saving **$0.027444/hr** or **$19.76 per
30-day month** in Vast credits. The Mexico host had Vast reliability
`0.9968025` when promoted and preserves machine and regional diversity from
the Romania replica.

Qualification passed authentication rejection, a public Cloudflare health
check and 512x512 render, restart recovery, queue shedding, and sustained
load. The RTX 3060 served 60/60 requests at concurrency 3 and sustained
**4.42 img/s**. During cutover it served 265 attributed production requests;
the final one-minute fleet window after the old host drained recorded 270
successful requests, one client 4xx, zero 5xx, and **0.98s p95** latency. The
old instance was removed from the registry before destruction, and Vast then
reported only the two intended DreamShaper instances with no retained storage
for `48108043`.

Instance `48108043` had previously replaced `46607014` on 2026-08-19, reducing
that slot from `$0.150000/hr` to `$0.103000/hr` before its own replacement.

The canary exposed two reusable deployment requirements. Prefer the smaller
`nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04` image; the previous Vast
development image repeatedly stalled before container creation. Also, killing
only the port listener is insufficient for multi-worker Uvicorn: detached
supervisors, spawned workers, and the resource tracker can survive and race the
replacement process. `setup-vast.sh` now terminates the dedicated supervisor
and every Python process in the DreamShaper venv before port cleanup.

**Run several uvicorn workers per card.** A single process plateaued at
**~4.3 img/s with the GPU only 26-45% busy** — the ceiling is the Python path
(global lock, JPEG + base64 per response), not the GPU or the step count.
Dropping 3 steps to 2 changed nothing, which proved it. With `WORKERS=3`, the
validated RTX 4070 sustained the expected 200 RPM per-worker load with zero
errors. The model is small enough for three copies on its 12 GB card.

The two-card pool uses cross-worker 503 retry for short bursts.
**Never size this from a single-client benchmark** —
the first rollout did, sized one card at 6.18 img/s, and produced a latency
climb to 57s in production before emergency capacity was restored.

Two traps that fail silently:

- gen hardcodes `steps: 4` into every self-hosted request body, so the worker
  **ignores caller-supplied steps**. Honouring them overrides the 3-step config.
- Without `PUBLIC_HOSTNAME` the worker registers its raw Vast `IP:port`, which
  the gen Worker cannot fetch — while the heartbeat still reports healthy. This
  happened during rollout; always confirm the registered URL is the hostname.

## Provider: Vast.ai — MOSS-Image (RTX 3090)

| Worker | Vast instance | Machine / region | GPU | All-in rate | Status |
|--------|---------------|------------------|-----|-------------|--------|
| moss-vast-01 | 66682549 | 65601 / Czechia, CZ | RTX 3090 24 GB, 70 GB disk | $0.280593/hr | ACTIVE — `moss-r18.myceli.ai` |

Instance `66682549` replaced `66043260` and saved $13.71 per 720 hours.
It served 21/21 square images (p95 3.17 s) and 35/35 mixed sizes (p95
2.56 s). The first backup image arrived 5.3 s into the tunnel cut.
The `moss` heartbeat pool uses a distinct hostname per worker on local
port 10002. Queue limit 8, 2,097,152-pixel cap and $0.004/image are unchanged.

**Previous replacement (2026-12-15)**

On 2026-12-15, `66043260` replaced the Czech RTX 4090 `65299486` (machine
`144763`). The fixed cost fell from $308.00 to $215.73 per 720 hours,
saving **$92.27 in Vast credits per 30 days**. Vast instance `65128172` in Oregon
and its disk were removed. Storage charges have ended.

- [MOSS setup and benchmarks](moss/README.md) at `c1fddb1329` (#22926).
  INT8-ConvRot transformer, W4A8 GPTQ text encoder and unmerged 4-step LoRA.
  Queue limit 8 and 2,097,152-pixel cap.
- No alternate provider. `fal-ai/moss-image` returned 410.

The canary passed direct and tunneled fixed-seed comparisons at 512², 1024²
and 768×1152 (RMS 0), including after reboot. Four tunnel connections
recovered automatically. Replays of the busiest minute and five minutes
using observed sizes and timing with synthetic prompts completed 35/35 and
71/71 requests. Repeating the one-minute burst entirely at 1024² served
33/35 and returned two 503s.

The old tunnel briefly returned 502 during a drain attempt. We restored it,
paused the old heartbeat and kept the worker available until its registry
entry expired. Gen then delivered 1024² and 512² JPEGs from the 3090 alone.
All 14 final MOSS requests from 16:41:20 to 16:50 UTC returned 200 with no
fallback. Vast confirmed removal of the replaced instance and no retained
volume. Both direct and proxy SSH denied the temporary key after cleanup.

## Vast replacement operations

The repository skill
[`manage-vast-gpu-fleet`](../../../.claude/skills/manage-vast-gpu-fleet/SKILL.md)
is the source of truth for scheduled offer scouting, candidate qualification,
isolated canaries, the human promotion gate, cutover, instance cleanup, and the
post-cutover documentation PR.

## Provider: Vast.ai — Flux (RTX PRO 4000 Blackwell, FP4)

One GPU instance is fronted by a named Cloudflare Tunnel. The gen worker first
dispatches to the registered `flux` pool through `callSelfHostedServer`. Gen can
retry a tunnel failure through the authenticated proxy on the same GPU. Eligible
failures spill to the hidden `flux-deepinfra` fallback at $0.0005 per successful
image.

| Worker | Vast instance | Machine / region | GPU | All-in rate | Status |
|--------|---------------|------------------|-----|-------------|--------|
| flux-vast-04 | 68957006 | 154077 / Alberta, CA | RTX PRO 4000 Blackwell 24 GB | $0.214444/hr | ACTIVE — registered hostname `flux-vast-04.pollinations.ai` |

On 2026-12-30, `68957006` replaced `47389078` (machine `59339`, France).
The new worker costs $154.40 per 720 hours and saves $11.20 per 720 hours
compared with the former $0.23/hr worker. The queue limit remains 5.
The backup `flux-backup-68957006.myceli.ai` uses Cloudflare port override
37853, Full (strict) TLS and a dedicated per-hostname client certificate.
The Flux launcher starts Nginx independently of the primary tunnel.

- [Gen route change](https://github.com/pollinations/pollinations/pull/24667)
  and [production promotion](https://github.com/pollinations/pollinations/pull/24668)
  were deployed before the drain.
- During 303 seconds with the old worker drained, Flux completed 35 generations
  with no worker errors. All four authenticated 512×512 Gen tests matched
  the new worker's log. Authenticated backup health returned HTTP 204.
- Vast confirmed destruction of `47389078` at 22:31:29 UTC. The contract
  disappeared from inventory. Another 512×512 Gen test reached `68957006`.

Instance `49145048` had replaced maintenance-bound instance `47259458` before its
scheduled 2026-08-30 downtime. The Illinois host is machine `140800`, had Vast
reliability `0.9965586` at the 2026-09-02 audit, and costs **$156.00 per
30-day month** in Vast credits. It saves **$0.013333/hr**, or **$9.60 per
30-day month**, compared with the replaced slot while running.

On 2026-09-03, `49145048` stopped after its host lost the Docker daemon. Its
public tunnel returned HTTP 530 and the worker expired from the production
registry, leaving `47389078` as the sole Vast backend. The stopped contract was
retaining 60 GB of storage at $0.016667/hr but no longer served traffic, so it
was destroyed after confirming the remaining worker's registry heartbeat,
public health, and a valid direct 512x512 generation.

During the preceding 24 hours, DeepInfra completed 1,243 of 12,729 successful
Flux requests (9.77%) for $0.6215 of tracked provider cost and $2.486 of
customer charges. The provider usage API independently reported the same
$0.0005/image rate, with 1,034 images and $0.52 posted when checked; its usage
feed lagged Tinybird. Spillover was concentrated in one burst and produced 62
terminal 5xx responses with 45.4-second p95 latency over the full day. The last
six hours had 106 fallback successes, $0.053 cost, and zero fallback 5xx.
Running one Vast worker plus DeepInfra is therefore the current cost-first
topology; the fallback remains a safety net rather than a latency-equivalent
replacement GPU.

Instance `47259458` had previously replaced `47018211`. The retired Quebec
host was machine `102863`, cost `$0.230000/hr`, and saved **$0.057778/hr**, or
**$41.60 per 30-day month**, compared with that earlier slot.

Qualification on the replacement passed authentication rejection, 512x512,
1024x1024, 1024x768, and 768x1024 generation, four-request burst handling,
model restart recovery in 12 seconds, and shared-tunnel production routing.
Direct generation took 1.30s at 512x512, 1.95s at 1024x1024, and 1.42s for
both wide and tall tests. The worker served **116/116 attributed production
requests** with zero 4xx/5xx, OOM, CUDA, or traceback errors before the old
instance was destroyed. Fixed-seed byte output varied on both the candidate and
the replaced production worker, so it was recorded as existing Nunchaku
behavior rather than a host regression.

The replacement reconfirmed a queue caveat: the synchronous inference call
blocked the FastAPI event loop, so `QUEUE_LIMIT=3` did not guarantee fast 503
shedding under concurrent load. In early December 2026, "queue full" 503s sent
10–15% of successful Flux images (up to ~20% at peak hours) to DeepInfra. The
threaded server with `QUEUE_LIMIT=5` was rolled out to `flux-vast-04` on
2026-12-07. There is no Replicate fallback.

A previous post-promotion audit found that `47259458` still had
`HEARTBEAT_ENABLED=false` even though its named tunnel was healthy. That made
the second paid worker invisible to normal Flux dispatch and left
`46491202` carrying the pool alone. The flag was corrected, the worker was
restarted, both Flux hostnames appeared in `/register`, and real production
requests reached `flux-vast-06`. Always finish a promotion by checking the
exact new hostname in `/register` and an attributed request in that worker's
`/tmp/flux.log`; a healthy tunnel alone is insufficient.

> Instance IDs/IPs/ports change on recreate — check `vastai show instances`.
> CRITICAL: workers MUST be behind a named Cloudflare tunnel created in the
> authoritative Pollinations account. The gen Worker cannot fetch a Vast
> raw-IP/non-standard-port origin, and a successful registry heartbeat alone
> does not prove the data path works. Historical external fallbacks could hide
> either failure. The current external fallback reduces outage impact but does
> not prove that the Vast data path is healthy.

**The quick-tunnel warning above is not theoretical — it caused the #12254
outage.** flux-vast-03 was left on a `trycloudflare.com` quick tunnel (free,
rate-limited, no SLA). Under production load it degraded until a static `/docs`
fetch took 15–39s while the worker itself served a 1024×1024 image in 3.9s on
localhost. Requests exceeded the CloudFront timeout, so users saw indefinite
hangs, not errors — and the worker kept heartbeating green the whole time.
Never point production at a quick tunnel; use a named tunnel.

Instance `46491202` replaced maintenance-bound instance `44731147`, which was
destroyed after cutover. The California host is machine `138472` with Vast
reliability `0.99476` at the 2026-08-09 audit. Qualification passed 512x512 and
1024x1024 generation,
four concurrent requests, authentication rejection, 17-second restart
recovery, and an external Cloudflare generation in 3.46 seconds. After the old
connector drained, the new worker served 47 production generations with zero
backend errors before final verification.

This host exposed two provisioning edge cases now handled by `setup-vast.sh`:
Hugging Face Xet connections repeatedly stopped advancing and Cloudflare Tunnel
SRV lookups failed through the host resolver. Standard HTTP completed the model
download, while the local DNS-over-HTTPS fallback established four named-tunnel
connections.

**Provision a new instance** (see `flux/setup-vast.sh` header for all env):
```bash
vastai search offers 'gpu_name=RTX_5090 num_gpus=1 verified=true rentable=true reliability>0.99 duration>=30 inet_down>=500 cpu_cores>=8 disk_space>=60' --order dph_total
vastai create instance <OFFER> --image "vastai/base-image:cuda-13.0.2-cudnn-devel-ubuntu24.04-py312" --disk 60 --ssh --direct --env '-p 8765:8765'
vastai attach ssh <INSTANCE> "$(cat ~/.ssh/id_ed25519.pub)"
# Isolated canary: heartbeat and production tunnel are disabled by default.
PLN_GPU_TOKEN=... HF_TOKEN=... PUBLIC_HOSTNAME=flux-vast-NN.pollinations.ai \
GIT_BRANCH=main bash setup-vast.sh
# After verification and explicit human approval, rerun with the scoped tunnel
# token plus HEARTBEAT_ENABLED=true and TUNNEL_ENABLED=true.
PLN_GPU_TOKEN=... HF_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... \
PUBLIC_HOSTNAME=flux-vast-NN.pollinations.ai HEARTBEAT_ENABLED=true \
TUNNEL_ENABLED=true GIT_BRANCH=main bash setup-vast.sh
```
Gotchas (all hit in practice): rent hosts with `duration>=30`; verify
`intended_status=running` after create (GPU can be taken between create/start);
some hosts have broken direct SSH (use the `ssh_host:ssh_port` proxy); some
drop bulk CDN downloads mid-transfer (setup-vast.sh passes pip
`--resume-retries` so downloads resume instead of restarting); Hugging Face Xet
can hang with established but idle connections (standard HTTP is the Vast
default); some hosts drop Cloudflare Tunnel SRV responses (setup starts a local
DNS-over-HTTPS resolver only on affected hosts); hosts with
driver < 580 hit CUDA Error 804 with the cuda-13 image (GeForce can't use
forward-compat libs — setup-vast.sh disables them so the host driver is used);
machine-to-machine rsync between vast instances is NOT reliable (hosts kill
bulk SSH streams, the vast agent rewrites authorized_keys); racing 2 candidate
instances and destroying the loser is cheap (~$0.40/hr each).

**Health / restart:**
```bash
curl -s https://<named-tunnel-hostname>/docs -o /dev/null -w "%{http_code}\n"   # control-plane only
curl -s https://gen.pollinations.ai/register -H "Authorization: Bearer $PLN_GPU_TOKEN"  # registry
# on the instance: screen -r flux / screen -r cloudflared; logs /tmp/flux.log /tmp/cloudflared.log
# Vast runs /root/onstart.sh after a container restart to restore both services
POLLINATIONS_API_KEY=... bash operations/infrastructure/gpu/flux/verify-vast.sh  # required before cutover
```

**Key behavior:** FP4 nunchaku, 4 steps, full 1024x1024
(`MAX_PIXELS=1048576`). Inference runs in a worker thread with
`QUEUE_LIMIT=5` (one running, four waiting); excess requests get a 503 in
about 0.25s and spill to DeepInfra. The single production worker must remain
healthy.

`flux-vast-04` predates the repository move: it runs from
`/workspace/pollinations/image.pollinations.ai/nunchaku` (shallow checkout at
`9512c2f` with hand-copied `server.py`, `dimensions.py` and `threads.py`), not
from `operations/infrastructure/gpu/flux`. Update it by copying those files and
restarting the server; a `git checkout` would remove the running files.

**2026-12-07 rollout:** copied `server.py` and `threads.py` from `main`
(the previous `server.py` matched the pre-threading repo version), set
`QUEUE_LIMIT=5` in `.env.flux`, and restarted the server. Backups are
`server.py.bak-20261207` and `.env.flux.bak-20261207`. The server was healthy
again after about 32 seconds; the 15 requests in that window succeeded on
DeepInfra. A local burst of six while production traffic was live admitted
four and returned 503 to two in 0.24–0.29s, with production holding the
remaining slot. Bad-token requests got 403 and the hostname stayed in
`/register`. In the first 50 minutes the worker served 471 images with six 503s
(two from the burst test) and no CUDA or traceback errors. In the last 15
minutes of that window, no Flux image used DeepInfra, including a
22-per-minute spike, and Vast p50 was 2.6–3.0s. Roll back by restoring both
backups and restarting. A temporary SSH key
(`vast_flux_rollout`, Vast key id `2337347`) was attached for the rollout and
detached afterwards; it no longer logs in.

## Provider: Vast.ai — Z-Image Turbo (RTX 5090)

Z-Image uses one remotely managed Cloudflare Tunnel. The registry sees one
stable backend URL; when multiple Vast connectors are present, Cloudflare
balances requests across them.

| Worker | Vast instance | Machine / region | Reliability | All-in rate | Status |
|--------|---------------|------------------|-------------|-------------|--------|
| zimage-vast-02 | 67334682 | 55862 / Nevada, US | 0.996585 at qualification | $0.696759/hr | ACTIVE — `zimage-r18c.myceli.ai` |

The Nevada worker uses 65 GB of disk and its contract ends **2027-02-05**.
[Config D](zimage/README.md) runs with `COMPILE_TRANSFORMER=true` and
`QUEUE_LIMIT=5`. Validation on 2026-12-22:

- Fixed-seed output was identical on repeat, after a reboot and through the
  tunnel at 512×512, 1024×1024, 768×1152, 1536×1536 and 1920×1080.
- Concurrency 4 through the tunnel completed 33/33 in 33 s: **0.99 img/s**,
  4.16 s p50 and 4.25 s p95. This was a short run, not a sustained-load test.
- A burst of eight admitted five and returned 503 to three. A wrong token
  returned 403 and an oversized image 422. A reboot recovered in 25 s.

**2026-12-14 — Config D rollout ([#22686](https://github.com/pollinations/pollinations/pull/22686))**

- Installed `server.py`, `dimensions.py`, `schedule.py` and `scheduler.py` from
  `50109186ad`. The supervised model process recovered in 21 seconds at
  16:40:50 UTC. The existing tunnel retained four connections.
- Fixed-seed 1024×1024 pixels matched locally and through the tunnel.
  1536×1536 and 1920×1080 passed. Invalid credentials returned 403 and
  oversized dimensions returned 422.
- A six-request 512×512 burst admitted five and returned 503 in 82 ms to
  the sixth. Production telemetry confirmed a successful fal fallback with
  a single caller charge. The temporary SSH key was detached and access denied.
- The rollback directory on the retired Florida instance is no longer available.

**Replacement validation (2026-09-26):**

- Source commit `9ec81c20172b64558deeb55c245eecda01051dc8` had identical
  Z-Image code to the outgoing worker; checkpoint revision
  `f332072aa78be7aecdf3ee76d5c247082da564a6` and runtime dependencies matched.
- Isolated local and dedicated-tunnel checks passed authentication (403),
  oversized dimensions (422), maximum 1536x1536 generation, and fixed-seed
  pixel parity at 512x512, 1024x1024, and 768x1152.
- Concurrency 3 completed 134/134 mixed-size generations in 122.502 seconds:
  **1.094 img/s / 65.6 RPM**, 2.737s p50, 2.752s p95, and 2.859s p99. This
  measured capacity was accepted explicitly; it does not establish 75 RPM.
- An eight-request burst admitted three and shed five with expected queue-full
  503s; public-path rejections took at most 61ms. No CUDA/OOM/traceback errors.
- Full container reboot restored local health in approximately eight seconds
  and four tunnel connections in fourteen seconds; post-reboot parity passed.
- Promotion retained `zimage-vast.myceli.ai` and its existing tunnel. The old
  connector's screen restart loop initially reconnected after SIGTERM; its
  supervisor was then paused and the connector drained completely. Successful
  sole-worker traffic was verified before destroying `51212460`.

**Outage and replacement (2026-09-16):** instance `46003779` (the prior
`zimage-vast-canary`, California, $0.351111/hr) went down around 2026-09-14
03:26 UTC and its host reclaimed the GPU slot before the outage was noticed
— `vastai start` returned "Required resources are currently unavailable"
and the same machine reappeared as a fresh offer to other renters, so the
instance could not be restarted. For roughly two days, all Z-Image traffic
ran on the Fal fallback (monitor showed 100% success, 0 5xx, so no user
impact) with zero Vast redundancy. Replacement instance `51212460` (South
Korea, reliability 0.9985) passed isolated validation — auth rejection
(403), 512x512/1024x1024 generation, oversized-dimension rejection (422),
byte-identical fixed-seed output, `QUEUE_LIMIT=3` burst shedding (3
admitted, 4th shed with 503 in 20ms), and restart recovery (~10s once
weights were cached) — then joined the existing shared
`pollinations-zimage-vast-myceli-20260719` tunnel
(`zimage-vast.myceli.ai`) using the tunnel's existing connector token. All
four QUIC connections registered, the worker appeared in `/register`, and 9
attributed production requests returned 200 before `46003779` was
destroyed. That instance was priced above the old one ($0.622/hr vs
$0.351/hr) because live RTX 5090 offers meeting the fleet's bar had moved to
a ~$0.54–0.66/hr market range at rental time. It was replaced by `52731560`
on September 26.

**Single-worker cutover validation (2026-08-11):**

- Production instance `46003779` moved from the retired
  `image.pollinations.ai/z-image` checkout to
  `operations/infrastructure/gpu/zimage` at commit `59f757c`.
- Authentication rejection, 512x512, 1536x1536, and oversized-dimension tests
  returned the expected 403, 200, 200, and 422 responses. The valid generations
  completed in 3.97 and 2.53 seconds.
- A four-request burst produced three images and shed the fourth with HTTP 503
  in 15 milliseconds, confirming `QUEUE_LIMIT=3` before Fal spillover.
- A supervised restart restored health in 54 seconds and completed a generation
  in 2.17 seconds. The worker then re-established four QUIC tunnel connections,
  passed a 1024x1024 shared-tunnel generation, and served an attributed real
  production request with HTTP 200 while the retired connector was drained.
- The migration exposed a DNS fallback edge case: disabling the tunnel stopped
  the local DNS helper while `resolv.conf` still pointed to localhost.
  `setup-vast.sh` now restores the provider resolver for isolated starts.

Instance `47267292` had replaced `46598648` on 2026-08-09, saving
`$0.029630/hr` while it was active. The replaced instance was destroyed
immediately after production verification.

**Replacement validation (2026-08-09):**

- The isolated candidate passed authentication rejection, 512x512,
  1024x1024, 768x1152, and 1536x1536 generation, fixed-seed byte parity, and
  the 2,359,296-pixel limit.
- A 63.8-second concurrency-4 run completed 65 images with zero errors at
  **1.019 img/s**, 3.92-second p50, and 4.01-second p95 latency.
- Cached restart restored health in 25 seconds and produced a valid 1024x1024
  image while the production tunnel remained disabled.
- After joining the shared tunnel, the worker served real production traffic
  with zero 5xx, OOM, traceback, or tunnel errors. With the replaced connector
  drained, 8/8 attributed images passed at 3.89-second p50 and 5.30-second max.
- After `46598648` was destroyed, shared health passed 5/5 and 4/4 attributed
  1024x1024 images passed at 2.02-second p50 with zero 5xx or tunnel errors.
- The host's Hugging Face Xet and standard-HTTP cold downloads both suffered
  transient connection failures. Disabling Xet and resuming partial standard-
  HTTP downloads completed the 32.8 GB cache; subsequent starts were fast.

**Replacement validation (2026-08-02):**

- Vast reliability was `0.998151`; the replacement preserved a separate
  machine and moved the replica from South Korea to Estonia.
- A supervised restart restored local health in 14 seconds, external health in
  16 seconds, and all four Cloudflare Tunnel connections.
- Authentication rejection, 512x512, 1024x1024, and 768x1152 generation
  passed; fixed-seed output was byte-identical through the local and external
  routes.
- Sustained qualification completed 135 images in 123.5 seconds with zero
  errors and 3.75-second p95 latency.
- Production verification observed 14 real requests on the replacement: 10
  successful images, four expected 422 validation responses, zero 5xx, zero
  tunnel request failures, and zero GPU/server errors. Five shared-hostname
  health probes also passed after the old instance was destroyed.
- The Estonia host intermittently logged DNS refresh timeouts, but its four
  QUIC connections stayed registered and recovered cleanly after restart.

**Canary validation (2026-07-27):**

- Full reboot restored the model and four Cloudflare Tunnel connections.
- Concurrency 4 for 120 seconds: 102/102 successful, 0.826 images/second,
  4.69s p50, 5.73s p95, and 6.11s p99.
- 512×512, 1024×1024, and 768×1152 outputs passed; fixed-seed output was
  byte-identical.
- Production soak added five successful requests with no 5xx, OOM, traceback,
  or tunnel errors.
- After draining and stopping `45311852`, the retained workers served another
  27 successful requests with zero 5xx or current-hour tunnel errors; five
  shared-hostname health probes also passed.
- Requests above 2,359,296 pixels return HTTP 422.

**Deployment behavior:**

- `HEARTBEAT_ENABLED=false` disables registry registration, not traffic through
  a shared named tunnel. Keep the `tunnel-enabled` marker absent for local-only
  validation.
- `/root/onstart.sh` starts the model first and waits for local `/health` before
  joining the production tunnel.
- Some Vast hosts drop Cloudflare's required SRV DNS responses. The setup
  detects this and conditionally starts a local DNS-over-HTTPS resolver before
  cloudflared; inspect `/root/tunnel-dns.log` on affected hosts.
- Normal PyPI delivered the verified PyTorch 2.9.1 CUDA 12.8 Blackwell wheel
  much faster than the dedicated PyTorch index on the canary.
- See `zimage/README.md`, `zimage/setup-vast.sh`, and
  `zimage/verify-vast.sh` for provisioning and verification.

## Provider: Vast.ai — FLUX.2 Klein 4B (RTX 3090)

Production Klein runs on a dedicated Nevada RTX 3090. The gen Worker reaches
port 8000 through a remotely managed Cloudflare Tunnel bound as the private
`KLEIN_VPC` Workers VPC network. Gen can retry a VPC tunnel failure through
the authenticated Cloudflare proxy on the same GPU.

| Worker | Vast instance | Machine / region | GPU | Listed rate | Tunnel | Status |
|--------|---------------|------------------|-----|-------------|--------|--------|
| klein-vast-01 | 47353224 | 51654 / Nevada, US | RTX 3090 24GB | $0.150000/hr including 60GB disk | `c340d8d9-c1f3-4a13-8115-38b59faac3d5` | Active; 4 HA connections |

Instance `47353224` replaced network-defective instance `47259457` on
2026-08-10. The host has Vast reliability `0.997827` and costs
**$0.002222/hr**, or **$1.60 per 30-day month**, more than the retired slot.

On 2026-12-16, we upgraded `/workspace/klein-venv` on `47353224` to PyTorch
2.14.1 with CUDA 12.6. The container still ships PyTorch 2.5.1 with CUDA 12.1.
Use `/workspace/klein-venv/bin/python` to check the running versions. The
previous environment is in `/workspace/klein-venv-before-23085` for rollback.
Avoid rerunning `setup-vast.sh` on this container. Its base Python fails the
CUDA check. Use the image below when reprovisioning.

**Provisioning:** for a fresh canary, choose a host supporting CUDA 12.6 and run
`operations/infrastructure/gpu/klein/setup-vast.sh` with
`pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime`. The model is public and does not
require `HF_TOKEN`. Pre-create a remotely managed tunnel with catch-all service
`http://localhost:8000`, then pass only its scoped token to the Vast host.

```bash
vastai create instance <OFFER> \
  --image pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime \
  --disk 60 --ssh --direct --label klein-vast-01 \
  --env '-p 8000:8000' --cancel-unavail
vastai attach ssh <INSTANCE> "$(cat ~/.ssh/id_ed25519.pub)"

PLN_GPU_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... TUNNEL_ENABLED=false \
  bash operations/infrastructure/gpu/klein/setup-vast.sh
```

The setup defaults to an isolated canary. After direct tests and explicit
human approval, rerun setup so it enables the stored scoped tunnel token and
enforces the Workers VPC QUIC qualification:

```bash
PLN_GPU_TOKEN=... TUNNEL_ENABLED=true \
  bash operations/infrastructure/gpu/klein/setup-vast.sh
```

Do not manually create `/root/.cloudflared_tunnel_enabled`; doing so bypasses
the UDP precheck and four-connection gate.

**Routing and rollback:** when `KLEIN_VPC` exists, the Klein handler uses
`http://127.0.0.1:8000/generate` through the binding. `KLEIN_URL` remains the
RunPod URL in production secrets but is ignored while the VPC binding exists.
There is no automatic runtime fallback for Klein. To roll back, remove the
production `KLEIN_VPC` binding and redeploy the gen Worker; it will immediately
resume using `KLEIN_URL`.

Workers VPC tunnel replicas provide high availability, not balanced canary
traffic: requests select the nearest replica. For an end-to-end replacement
test, keep the old GPU server healthy, pause only its `cloudflared` connector,
verify real traffic on the new worker, then restore the old connector until
human promotion approval. See Cloudflare's
[Workers VPC tunnel documentation](https://developers.cloudflare.com/workers-vpc/configuration/tunnel/).

Workers VPC requires QUIC over UDP/7844; HTTP/2 is not a valid transport for
this binding. `setup-vast.sh` therefore pins `--protocol quic`, requires
`cloudflared` 2026.10.2 or newer (startup connectivity prechecks need 2026.5.2), and fails
qualification if the UDP precheck fails or the tunnel does not establish four
healthy connections with zero request errors. A host that briefly registers
four connections after a failed UDP precheck is still disqualified.

**Health and restart:** Vast runs `/root/onstart.sh` on container startup. It
supervises `klein` and `cloudflared` screen sessions with restart loops. A
watchdog also restarts a live-but-degraded connector if fewer than two HA
connections remain for 30 seconds; otherwise one surviving connection can keep
the process alive while the missing replicas never recover. Tokens are mode-600
files and cloudflared uses `--token-file`, keeping its token out of process
listings.

```bash
vastai show instance 47353224 --raw
# On the host:
screen -ls
tail -f /root/klein.log
tail -f /root/cloudflared.log
curl -s http://127.0.0.1:8000/health
```

**Network replacement qualification (2026-08-10):**

- Cloudflare connectivity passed UDP/QUIC and TCP/HTTP/2 on port 7844 against
  both tunnel regions. The connector established four QUIC connections and
  recorded zero reconnects or tunnel request errors during a 30-minute soak.
- Authentication rejection and invalid-image handling returned the expected
  403 and 400 responses. Direct 512x512 and 1024x1024 generation completed in
  1.32s and 3.33s; a reference edit completed in 1.58s.
- Three concurrent 512x512 requests completed successfully in three seconds
  wall time. Cached restart restored health in 10 seconds while the production
  tunnel remained disabled.
- After joining Workers VPC, 21 production requests completed successfully with
  zero 5xx, OOM, CUDA, backend, or tunnel failures. The final 15-minute
  production P50/P95 was 7.32s/10.54s; after the old connector was removed, a
  sole-backend 1024x1024 request completed in 6.52s end to end.
- During the comparison, retired host `47259457` logged 90 additional tunnel
  dial or termination failures while its local model remained healthy. It was
  destroyed immediately after the human-approved cutover.

**Tunnel recovery incident (2026-08-11):** instance `47353224` lost all four
QUIC connections during a transient Vast network failure while the local model
remained healthy. One connection eventually returned, but `cloudflared` stayed
alive and did not restore the other replicas, causing ten gateway 502s. A clean
connector restart restored the supported QUIC path and production traffic. The
runtime watchdog now restarts this live-but-degraded state automatically.

**Previous replacement qualification (2026-08-09):**

- Authentication rejection, invalid-image handling, and the 2,359,296-pixel
  limit returned the expected 403, 400, and 422 responses.
- 512x512, 1024x1024, and 1536x1536 generation passed in 3.02s, 3.57s, and
  8.41s respectively with no OOM.
- Single-reference and two-reference edits passed in 3.89s and 7.07s.
- Three concurrent 512x512 requests all succeeded; a full restart restored
  health in 42 seconds and the first post-restart image completed in 2.56s.
- The tunnel health gate prevented routing during model load. Seven attributed
  production requests completed with zero 4xx/5xx, OOM, or traceback errors;
  three were forced through the new worker by pausing only the old connector.

**Post-cutover incident (2026-08-09):** the replacement's startup log reported
failed UDP connectivity even though four QUIC connections initially
registered. Production latency later rose from roughly 6–9 seconds to
70–100 seconds, then all four connections cycled between 12:44 and 12:45 UTC.
Eight gateway 5xx responses (`destination_not_found` / handshake timeout)
occurred while the local model remained healthy and generated a direct 512x512
image in 1.21 seconds. This is a tunnel/host-network failure, not a GPU error.

Future Klein canaries must keep all four QUIC connections healthy for at least
30 minutes, show no tunnel reconnects or 5xx, and keep the attributed Workers
VPC path below 15 seconds p95 before promotion. Local health, direct inference,
or a momentary four-connection count is insufficient.

**Original cutover results (2026-07-14):**

- 512x512 generation: 2.83s; single-reference edit: 2.97s.
- Two-reference edit: 3.36s and both inputs influenced the output.
- 1024x1024 generation: 4.63s.
- Three concurrent 512x512 requests all returned valid images.
- Real 850x1100 production requests completed in 2.37–2.39s.
- Cloudflare showed 4 healthy connections and 0 origin proxy errors.
- Final soak verification observed `provider=vast`, `model_used=klein`,
  successful production traffic, and zero 5xx; the Vast backend had accepted
  521 requests with no recent 5xx.

The successful canary sequence is: local health, authenticated generation,
single-reference edit, multi-reference edit, 1024x1024 render, concurrent
requests, VPC-bound probe, then real `gen.pollinations.ai` traffic. A direct
origin health check alone does not prove the Workers VPC data path.

## Provider: RunPod

Manage via `runpodctl` CLI or GraphQL API at `api.runpod.io/graphql`.
Job invocation at `api.runpod.ai/v2/{endpoint}/run` (note: different domain).

```bash
runpodctl pod list             # list pods
runpodctl pod get <id>         # pod details
```

### Historical/manual Klein 4B rollback configuration

> RunPod state was not available during the 2026-08-09 Vast audit. Do not infer
> that this pod is running from this document: check `runpodctl pod list` and
> the `KLEIN_URL` value before relying on it or attributing cost to it.

- **GPU**: 1x RTX A5000 (24GB) | **Cost**: $0.27/hr via API ($0.29/hr in UI)
- **SSH**: full SSH using `SSH_RUNPOD_KLEIN` from SOPS; current runtime port changes on recreate/start
- **HTTP**: `https://jmrbmje2fyuy46-8000.proxy.runpod.net`
- **Service**: FLUX.2 Klein 4B manual rollback; not in the active production route
- **Auth**: `x-backend-token` header with `PLN_GPU_TOKEN`
- **Code**: `/workspace/handler.py` (mirrors `operations/infrastructure/gpu/klein/handler.py`)
- **Logs**: `/workspace/klein.log`
- **Restart**: `bash /workspace/restart.sh` (in-pod)

**Rollback health check:**
```bash
curl -s https://jmrbmje2fyuy46-8000.proxy.runpod.net/health
```

If this pod is running, it costs $0.27/hr in addition to Vast. Production does
not call it while the `KLEIN_VPC` binding exists; it is only a manual
restart-and-redeploy rollback path.

**Shutdown checklist:** stop the pod; do not terminate it. Then confirm Klein
still reports `provider=vast`, a successful request reaches instance `47259457`,
and the production status window remains free of 5xx. To roll back, restart the
pod, verify its health endpoint, remove `KLEIN_VPC`, and deploy gen through CI.

### Historical Z-Image pods

Flux left RunPod on 2026-07-02 (pod hsl3ksl31lvrcc terminated; flux now on
Vast.ai, see above). Z-Image production moved to Vast in July 2026. Historical
RunPod IDs were `icagz5lxdzotdx`, `ua39ysr9i86nil`, and `owngt7t59jexy8`.
Confirm their current state with `runpodctl pod list` before any cleanup; these
IDs are not the active Z-Image production route.

**Registry check (all workers):**
```bash
curl -s https://gen.pollinations.ai/register -H "Authorization: Bearer $PLN_GPU_TOKEN" | python3 -m json.tool
```

## Provider: Lambda Labs

### Historical LTX-2.3 Video + ACE-Step Music + Sana (GH200)

LTX-2 and ACE-Step are retired from production. DreamShaper replaced the
legacy Sana route. Confirm the Lambda instance is terminated in the provider
account before assuming there is no remaining Lambda charge.

- **Host**: `192.222.51.105`
- **SSH**: `ssh -i <SSH_LAMBDA_SANA_LTX2_ACESTEP from SOPS> ubuntu@192.222.51.105`
- **LTX-2**: port 8765, health at `/health`
- **ACE-Step**: port 8189, systemd `acestep.service`
- **Sana**: port 8766, systemd `sana.service`, ~0.165s/img

## Provider: EC2 (AWS)

The legacy `enter-services` box (`image-pollinations.service` port 16384 /
`text-pollinations.service` port 16385) and its staging twin are
decommissioned — image and text generation run inside the `gen.pollinations.ai`
Cloudflare Worker.

The community monitoring and Discord bot host was decommissioned. Open WebUI
uses Azure PostgreSQL. CatGPT and Opposite Prompt run on the
[Azure bot sandbox](../../../apps/discord-bots/family/README.md).
[Infra Watch](../../monitoring/infra-watch/) handles community alerts and the
[leaderboard workflow](../../../.github/workflows/monitor-community-leaderboards.yml)
posts the daily boards.

## Heartbeat Registration

GPU workers send heartbeats to the gen worker registry:
- **URL**: `https://gen.pollinations.ai/register`
- **Check registered**: `curl -s https://gen.pollinations.ai/register -H "Authorization: Bearer $PLN_GPU_TOKEN"`

## SSH Keys

The SSH keys below are in `enter.pollinations.ai/secrets/dev.vars.json`.
Extract only the required key into a private temporary file and remove it
after use. Keep SSH keys out of Enter's production Worker.

| SOPS key | Provider | Instances |
|----------|----------|-----------|
| `SSH_RUNPOD_KLEIN` | RunPod | Klein rollback pod (`jmrbmje2fyuy46`) + Z-Image pods |
| `SSH_LAMBDA_SANA_LTX2_ACESTEP` | Lambda Labs | GH200 (LTX-2, ACE-Step, Sana) |

The Klein RunPod rollback uses `SSH_RUNPOD_KLEIN` from SOPS. Get the current
public SSH host/port from RunPod runtime ports; the port changes when the pod is
recreated or restarted. (`SSH_RUNPOD_FLUX_ZIMAGE` belonged to the terminated
`hsl3ksl31lvrcc` pod and does not auth against the current pods.)

Non-SOPS keys:

| Key | Provider | Location |
|-----|----------|----------|
| `~/.ssh/id_ed25519` | Vast.ai | Check instance-specific access and the current proxy host/port with `vastai show instance` |
