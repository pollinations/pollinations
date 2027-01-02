#!/bin/bash
# Provision Stage-2 System One Decision Worker (baselabs/elephant-1 via OneJev/qev)
# on a 24 GB Vast.ai GPU instance (RTX 3090 / RTX 4090 / RTX PRO 4000).
#
# Base image required by baselabs/elephant-1/setup.sh:
#   pytorch/pytorch:2.8.0-cuda12.8-cudnn9-devel
#
# Installs baselabs/elephant-1's pinned OneJev runtime + serve.patch and exposes
# the authenticated /v1/systemone gateway on 0.0.0.0:8000 behind Workers VPC
# MODERATION_DECISION_VPC (or localhost over SSH when TUNNEL_ENABLED=false).
#
# Usage:
#   PLN_GPU_TOKEN=... \
#   CLOUDFLARED_TUNNEL_TOKEN=... \
#   bash setup-vast.sh

set -e

WORK_DIR="${WORK_DIR:-/workspace/pollinations}"
GIT_BRANCH="${GIT_BRANCH:-main}"
VENV="${VENV:-/workspace/moderation-decision-venv}"
CACHE_DIR="${CACHE_DIR:-/workspace/hf-cache}"
MODEL_ID="${DECISION_MODEL_ID:-baselabs/elephant-1}"
MODEL_DIR="${MODEL_DIR:-/workspace/models/elephant-1}"
RUNTIME_DIR="${RUNTIME_DIR:-/workspace/onejev-runtime}"
DECISION_BACKEND="${DECISION_BACKEND:-qev_local}"
TUNNEL_ENABLED="${TUNNEL_ENABLED:-false}"
TUNNEL_TOKEN_FILE="/root/.cloudflared_token"
TUNNEL_ENABLED_FILE="/root/.cloudflared_tunnel_enabled"
CLOUDFLARED_METRICS="127.0.0.1:20241"

if [ -z "${PLN_GPU_TOKEN:-}" ]; then
    echo "Usage: PLN_GPU_TOKEN=... bash setup-vast.sh" >&2
    exit 1
fi

if [ "$TUNNEL_ENABLED" = true ] && \
    [ -z "${CLOUDFLARED_TUNNEL_TOKEN:-}" ] && \
    [ ! -s "$TUNNEL_TOKEN_FILE" ]; then
    echo "TUNNEL_ENABLED=true requires CLOUDFLARED_TUNNEL_TOKEN" >&2
    exit 1
fi

apt-get update -qq
apt-get install -y -qq curl git screen python3-venv

if [ -n "${SKIP_CLONE:-}" ]; then
    :
elif [ -d "$WORK_DIR/.git" ]; then
    git -C "$WORK_DIR" fetch --depth 1 origin "$GIT_BRANCH"
    git -C "$WORK_DIR" checkout FETCH_HEAD
else
    git clone --depth 1 --branch "$GIT_BRANCH" \
        https://github.com/pollinations/pollinations.git "$WORK_DIR"
fi

bash "$WORK_DIR/operations/infrastructure/gpu/install-cloudflared.sh"

SERVICE_DIR="$WORK_DIR/operations/infrastructure/gpu/moderation-decision"
mkdir -p "$CACHE_DIR" "$MODEL_DIR" "$RUNTIME_DIR"

if [ ! -d "$VENV" ]; then
    python3 -m venv --system-site-packages "$VENV"
fi
"$VENV/bin/pip" install --upgrade -q pip
"$VENV/bin/pip" install -q --resume-retries 20 --timeout 60 --retries 10 \
    -r "$SERVICE_DIR/requirements.txt"

# Download baselabs/elephant-1 weights + official OneJev/qev setup.sh + serve.patch.
export HF_HUB_CACHE="$CACHE_DIR"
export HF_XET_HIGH_PERFORMANCE=1
"$VENV/bin/hf" download "$MODEL_ID" --local-dir "$MODEL_DIR"
if [ -f "$MODEL_DIR/setup.sh" ]; then
    # Run inside the venv so OneJev/qev installs against the container's CUDA PyTorch.
    (
        # shellcheck disable=SC1091
        source "$VENV/bin/activate"
        bash "$MODEL_DIR/setup.sh" "$RUNTIME_DIR"
    )
fi

printf '%s' "$PLN_GPU_TOKEN" > /root/.pln_gpu_token
if [ -n "${CLOUDFLARED_TUNNEL_TOKEN:-}" ]; then
    printf '%s' "$CLOUDFLARED_TUNNEL_TOKEN" > "$TUNNEL_TOKEN_FILE"
fi
chmod 600 /root/.pln_gpu_token
if [ -f "$TUNNEL_TOKEN_FILE" ]; then
    chmod 600 "$TUNNEL_TOKEN_FILE"
fi
unset PLN_GPU_TOKEN CLOUDFLARED_TUNNEL_TOKEN

if [ "$TUNNEL_ENABLED" = true ]; then
    touch "$TUNNEL_ENABLED_FILE"
else
    rm -f "$TUNNEL_ENABLED_FILE"
fi

cat > /root/run-moderation-decision.sh <<EOF
#!/bin/bash
export PLN_GPU_TOKEN="\$(cat /root/.pln_gpu_token)"
export HF_HUB_CACHE="$CACHE_DIR"
export HF_XET_HIGH_PERFORMANCE=1
export PYTORCH_CUDA_ALLOC_CONF="${PYTORCH_CUDA_ALLOC_CONF:-expandable_segments:True}"
export DECISION_BACKEND="$DECISION_BACKEND"
export DECISION_MODEL_ID="$MODEL_DIR"
export DECISION_MODEL_LABEL="${DECISION_MODEL_LABEL:-elephant-1}"
export DECISION_QUANTIZE="${DECISION_QUANTIZE:-auto}"
export DECISION_HEAD_DTYPE="${DECISION_HEAD_DTYPE:-auto}"
export DECISION_CUDA_GRAPHS="${DECISION_CUDA_GRAPHS:-false}"
export UPSTREAM_BASE_URL="${UPSTREAM_BASE_URL:-http://127.0.0.1:8001}"
export QUEUE_LIMIT="${QUEUE_LIMIT:-32}"
export MAX_CONCURRENT="${MAX_CONCURRENT:-16}"
cd "$SERVICE_DIR"
exec "$VENV/bin/python" -u server.py
EOF

install -m 700 "$WORK_DIR/operations/infrastructure/gpu/watch-tunnel.sh" /root/watch-tunnel.sh

cat > /root/onstart.sh <<'EOF'
#!/bin/bash
screen -S moderation-decision -X quit 2>/dev/null || true
screen -S cloudflared -X quit 2>/dev/null || true
screen -S cloudflared-watchdog -X quit 2>/dev/null || true
screen -dmS moderation-decision bash -c 'while true; do /root/run-moderation-decision.sh >> /root/moderation-decision.log 2>&1; sleep 5; done'

if [ ! -f /root/.cloudflared_tunnel_enabled ]; then
    echo "Production tunnel disabled; verify moderation-decision locally before promotion"
    exit 0
fi

if [ ! -s /root/.cloudflared_token ]; then
    echo "Production tunnel enabled but token file is missing" >> /root/cloudflared.log
    exit 1
fi

screen -dmS cloudflared bash -c 'until curl -fsS --max-time 3 http://127.0.0.1:8000/health >/dev/null; do echo "Waiting for moderation-decision health before joining tunnel" >> /root/cloudflared.log; sleep 3; done; while true; do cloudflared tunnel --no-autoupdate --protocol quic --metrics 127.0.0.1:20241 run --token-file /root/.cloudflared_token >> /root/cloudflared.log 2>&1; sleep 5; done'
screen -dmS cloudflared-watchdog bash /root/watch-tunnel.sh 127.0.0.1:20241 /root/cloudflared.log 2
EOF
chmod 700 /root/run-moderation-decision.sh /root/onstart.sh

TUNNEL_LOG_START=0
if [ -f /root/cloudflared.log ]; then
    TUNNEL_LOG_START=$(wc -l < /root/cloudflared.log)
fi
/root/onstart.sh

echo "moderation-decision is starting. Follow logs with: tail -f /root/moderation-decision.log"
if [ "$TUNNEL_ENABLED" = true ]; then
    tunnel_ready=false
    reject_tunnel() {
        screen -S cloudflared -X quit 2>/dev/null || true
        screen -S cloudflared-watchdog -X quit 2>/dev/null || true
        rm -f "$TUNNEL_ENABLED_FILE"
        echo "$1" >&2
        echo "Tunnel stopped and disabled; do not promote this host" >&2
        exit 1
    }

    for _ in $(seq 1 30); do
        current_log=$(tail -n "+$((TUNNEL_LOG_START + 1))" /root/cloudflared.log 2>/dev/null || true)
        if printf '%s\n' "$current_log" | grep -Eq 'UDP Connectivity.*FAIL'; then
            reject_tunnel "Workers VPC requires QUIC, but the UDP/7844 precheck failed"
        fi

        metrics=$(curl -fsS --max-time 2 "http://$CLOUDFLARED_METRICS/metrics" 2>/dev/null || true)
        connections=$(printf '%s\n' "$metrics" | awk '$1 == "cloudflared_tunnel_ha_connections" {print $2; exit}')
        request_errors=$(printf '%s\n' "$metrics" | awk '$1 == "cloudflared_tunnel_request_errors" {print $2; exit}')
        if [ "$connections" = "4" ] && [ "${request_errors:-0}" = "0" ]; then
            tunnel_ready=true
            break
        fi
        sleep 2
    done

    if [ "$tunnel_ready" != true ]; then
        reject_tunnel "moderation-decision tunnel did not reach four healthy QUIC connections within 60 seconds"
    fi
    echo "moderation-decision QUIC preflight passed: four connections, zero request errors."
else
    echo "Production tunnel disabled pending direct tests and human approval."
fi
