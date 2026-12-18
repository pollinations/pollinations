#!/bin/bash
# With GPU_DIRECT_URL, recheck Vast's public IP and VAST_TCP_PORT_8443
# after each restart against DNS and the Origin Rule. See ../dreamshaper/README.md.
# Provision MOSS-Image-SFT (INT8-ConvRot + 4-step LoRA) on a single-GPU Vast.ai SSH instance.
#
# Vast instances are root-owned containers without systemd. This script uses a
# CUDA 12.8+ PyTorch runtime and supervises the model server and a remotely
# managed Cloudflare Tunnel in screen restart loops.
#
# Production registration is disabled by default. Keep the tunnel stopped for
# local-only validation.
#
# Usage:
#   PLN_GPU_TOKEN=... \
#   CLOUDFLARED_TUNNEL_TOKEN=... \
#   PUBLIC_HOSTNAME=moss-vast.example.com \
#   bash setup-vast.sh

set -euo pipefail

GIT_BRANCH="${GIT_BRANCH:-main}"
WORK_DIR="${WORK_DIR:-/workspace/pollinations}"
VENV="${VENV:-/workspace/moss-venv}"
MODEL_CACHE="${MODEL_CACHE:-/workspace/moss-cache}"
SERVICE_TYPE="${SERVICE_TYPE:-moss}"
PORT="${PORT:-10002}"
HEARTBEAT_ENABLED="${HEARTBEAT_ENABLED:-false}"
if [ -n "${GPU_DIRECT_URL:-}" ]; then
    : "${REGISTER_URL:?Set the explicit HTTPS registry for backup routing}"
    if [[ "$REGISTER_URL" != https://* || "$GPU_DIRECT_URL" != https://* ]]; then
        echo "Backup routing requires HTTPS" >&2
        exit 1
    fi
fi
REGISTER_URL="${REGISTER_URL:-https://gen.pollinations.ai/register}"
HF_HUB_DISABLE_XET="${HF_HUB_DISABLE_XET:-1}"
QUEUE_LIMIT="${QUEUE_LIMIT:-8}"
TEXT_ENCODER_QUANT="${TEXT_ENCODER_QUANT:-w4a8_gptq}"
COMPILE_TRANSFORMER="${COMPILE_TRANSFORMER:-true}"
MAX_SEQUENCE_LENGTH="${MAX_SEQUENCE_LENGTH:-1024}"
MAX_PIXELS="${MAX_PIXELS:-2097152}"
case "${SKIP_TUNNEL:-false}" in
    1|true|TRUE|yes|YES) SKIP_TUNNEL=true ;;
    *) SKIP_TUNNEL=false ;;
esac
SUDO=""
[ "$(id -u)" != "0" ] && SUDO="sudo"

log() { echo "[setup-vast] $1"; }

if [ -z "${PLN_GPU_TOKEN:-}" ]; then
    echo "PLN_GPU_TOKEN must be set" >&2
    exit 1
fi

if [ "$SKIP_TUNNEL" != "true" ] && { [ -z "${CLOUDFLARED_TUNNEL_TOKEN:-}" ] || [ -z "${PUBLIC_HOSTNAME:-}" ]; }; then
    echo "Usage: PLN_GPU_TOKEN=... CLOUDFLARED_TUNNEL_TOKEN=... PUBLIC_HOSTNAME=moss-vast.example.com bash setup-vast.sh" >&2
    exit 1
fi

PUBLIC_HOSTNAME="${PUBLIC_HOSTNAME:-localhost}"
case "$PUBLIC_HOSTNAME" in
    *[!A-Za-z0-9.-]*)
        echo "PUBLIC_HOSTNAME must be a hostname without a scheme or path" >&2
        exit 1
        ;;
esac

log "Installing system packages"
$SUDO apt-get update -qq
$SUDO apt-get install -y -qq curl dnsutils git screen build-essential

# CUDA forward-compat libraries can fail on GeForce when the host driver is
# older than the container toolkit.
if find /usr/local -maxdepth 3 -path '/usr/local/cuda-*/compat/libcuda.so*' -print -quit 2>/dev/null | grep -q .; then
    log "Disabling CUDA forward-compat libraries"
    mkdir -p /root/cuda-compat-disabled
    find /usr/local -maxdepth 3 -path '/usr/local/cuda-*/compat/libcuda.so*' \
        -exec mv -t /root/cuda-compat-disabled/ {} +
    $SUDO ldconfig
fi

TUNNEL_TOKEN_FILE="$HOME/.cloudflared/tunnel-token"
TUNNEL_ENABLED_FILE="$HOME/.cloudflared/tunnel-enabled"
TUNNEL_DNS_FALLBACK_MARKER="$HOME/.cloudflared/use-local-doh"
TUNNEL_RESOLV_BACKUP="/etc/resolv.conf.vast-original"
TUNNEL_SRV_NAME="_v2-origintunneld._tcp.argotunnel.com"

if [ "$SKIP_TUNNEL" != "true" ]; then
    install -d -m 700 "$HOME/.cloudflared"
    printf '%s' "$CLOUDFLARED_TUNNEL_TOKEN" > "$TUNNEL_TOKEN_FILE"
    chmod 600 "$TUNNEL_TOKEN_FILE"
    unset CLOUDFLARED_TUNNEL_TOKEN

    if [ -f "$TUNNEL_DNS_FALLBACK_MARKER" ]; then
        log "Reusing the local DoH fallback selected on this host"
    elif ! dig +time=3 +tries=1 +short SRV "$TUNNEL_SRV_NAME" | grep -q 'argotunnel.com'; then
        log "Vast DNS does not return Cloudflare Tunnel SRV records; enabling local DoH"
        [ -s "$TUNNEL_RESOLV_BACKUP" ] || cp /etc/resolv.conf "$TUNNEL_RESOLV_BACKUP"
        touch "$TUNNEL_DNS_FALLBACK_MARKER"
    fi
fi

mkdir -p "$(dirname "$WORK_DIR")"
if [ -n "${SKIP_CLONE:-}" ]; then
    log "Using existing files in $WORK_DIR"
elif [ -d "$WORK_DIR/.git" ]; then
    log "Updating repository to $GIT_BRANCH"
    git -C "$WORK_DIR" fetch --depth 1 origin "$GIT_BRANCH"
    git -C "$WORK_DIR" checkout FETCH_HEAD
else
    log "Cloning repository branch $GIT_BRANCH"
    git clone --depth 1 --branch "$GIT_BRANCH" \
        https://github.com/pollinations/pollinations.git "$WORK_DIR"
fi

if [ "$SKIP_TUNNEL" != "true" ]; then
    bash "$WORK_DIR/operations/infrastructure/gpu/install-cloudflared.sh"
fi

MOSS_DIR="$WORK_DIR/operations/infrastructure/gpu/moss"
mkdir -p "$MODEL_CACHE"

PYTHON_BIN="${PYTHON_BIN:-}"
if [ -z "$PYTHON_BIN" ]; then
    if [ -x /opt/conda/bin/python ]; then
        PYTHON_BIN=/opt/conda/bin/python
    elif command -v python3.12 >/dev/null 2>&1; then
        PYTHON_BIN="$(command -v python3.12)"
    else
        PYTHON_BIN="$(command -v python3)"
    fi
fi

if [ ! -d "$VENV" ]; then
    log "Creating Python environment using $PYTHON_BIN"
    if "$PYTHON_BIN" -c "import torch; assert torch.cuda.is_available()" >/dev/null 2>&1; then
        "$PYTHON_BIN" -m venv --system-site-packages "$VENV"
    else
        "$PYTHON_BIN" -m venv "$VENV"
    fi
fi

PIP_FLAGS="--resume-retries 20 --timeout 60 --retries 10"
"$VENV/bin/pip" install --upgrade -q pip
if ! "$VENV/bin/python" -c "import torch; assert tuple(int(x) for x in torch.__version__.split('.')[:2]) >= (2, 8)" >/dev/null 2>&1; then
    log "Installing PyTorch 2.8.0 cu128"
    "$VENV/bin/pip" install -q $PIP_FLAGS torch==2.8.0 torchvision==0.23.0
fi

log "Installing MOSS-Image dependencies"
if [ -f "$MOSS_DIR/constraints-vast.txt" ]; then
    "$VENV/bin/pip" install -q $PIP_FLAGS \
        -r "$MOSS_DIR/requirements.txt" \
        -c "$MOSS_DIR/constraints-vast.txt"
else
    "$VENV/bin/pip" install -q $PIP_FLAGS -r "$MOSS_DIR/requirements.txt"
fi

if ! "$VENV/bin/python" -c "import causal_conv1d" >/dev/null 2>&1; then
    log "Installing causal-conv1d prebuilt wheel"
    PY_TAG="$("$VENV/bin/python" -c 'import sys; print(f"cp{sys.version_info.major}{sys.version_info.minor}")')"
    CAUSAL_URL="https://github.com/Dao-AILab/causal-conv1d/releases/download/v1.7.0/causal_conv1d-1.7.0%2Bcu12torch2.8cxx11abiTRUE-${PY_TAG}-${PY_TAG}-linux_x86_64.whl"
    if ! "$VENV/bin/pip" install -q $PIP_FLAGS --no-deps "$CAUSAL_URL"; then
        "$VENV/bin/pip" install -q $PIP_FLAGS packaging ninja setuptools wheel
        "$VENV/bin/pip" install -q $PIP_FLAGS --no-build-isolation --no-deps causal-conv1d
    fi
fi

log "Verifying CUDA and comfy_kitchen availability"
"$VENV/bin/python" - <<'PY'
import comfy_kitchen
import torch

assert torch.cuda.is_available(), "CUDA is not available"
print(
    "CUDA OK:",
    torch.__version__,
    torch.version.cuda,
    torch.cuda.get_device_name(0),
    "comfy_kitchen=",
    getattr(comfy_kitchen, "__version__", "installed"),
)
PY

log "Pre-downloading MOSS-Image assets (text_encoder=$TEXT_ENCODER_QUANT)"
ASSETS_OK=false
for attempt in $(seq 1 10); do
    if HF_HUB_DISABLE_XET="$HF_HUB_DISABLE_XET" HF_HUB_CACHE="$MODEL_CACHE/hub" \
        PYTHONPATH="$MOSS_DIR" \
        "$VENV/bin/python" - "$MODEL_CACHE" "$TEXT_ENCODER_QUANT" <<'PY'
import sys
from moss_loader import download_moss_assets

base_dir, te_path, lora_path = download_moss_assets(sys.argv[1], sys.argv[2])
print("Downloaded:", base_dir, te_path, lora_path)
PY
    then
        ASSETS_OK=true
        break
    fi
    log "MOSS asset download attempt $attempt failed; retrying"
    sleep 5
done
if [ "$ASSETS_OK" != true ]; then
    echo "MOSS asset download failed after 10 attempts" >&2
    exit 1
fi

ENV_FILE="$MOSS_DIR/.env.moss"
log "Writing runtime environment to $ENV_FILE"
{
    printf 'export PLN_GPU_TOKEN=%q\n' "$PLN_GPU_TOKEN"
    printf 'export PORT=%q\n' "$PORT"
    printf 'export PUBLIC_PORT=443\n'
    printf 'export PUBLIC_IP=%q\n' "$PUBLIC_HOSTNAME"
    printf 'export SERVICE_TYPE=%q\n' "$SERVICE_TYPE"
    printf 'export HEARTBEAT_ENABLED=%q\n' "$HEARTBEAT_ENABLED"
    printf 'export GPU_DIRECT_URL=%q\n' "${GPU_DIRECT_URL:-}"
    printf 'export REGISTER_URL=%q\n' "$REGISTER_URL"
    printf 'export VENV=%q\n' "$VENV"
    printf 'export MODEL_CACHE=%q\n' "$MODEL_CACHE"
    printf 'export HF_HUB_CACHE=%q\n' "$MODEL_CACHE/hub"
    printf 'export HF_HUB_DISABLE_XET=%q\n' "$HF_HUB_DISABLE_XET"
    printf 'export QUEUE_LIMIT=%q\n' "$QUEUE_LIMIT"
    printf 'export TEXT_ENCODER_QUANT=%q\n' "$TEXT_ENCODER_QUANT"
    printf 'export COMPILE_TRANSFORMER=%q\n' "$COMPILE_TRANSFORMER"
    printf 'export MAX_SEQUENCE_LENGTH=%q\n' "$MAX_SEQUENCE_LENGTH"
    printf 'export MAX_PIXELS=%q\n' "$MAX_PIXELS"
    printf 'export PYTORCH_CUDA_ALLOC_CONF=%q\n' "expandable_segments:True"
    printf 'export CUDA_VISIBLE_DEVICES=0\n'
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"
unset PLN_GPU_TOKEN

cat > /root/run-moss.sh <<EOF
#!/bin/bash
set -a
source "$ENV_FILE"
set +a
cd "$MOSS_DIR"
exec "$VENV/bin/python" -u server.py
EOF
chmod 700 /root/run-moss.sh

if [ "$SKIP_TUNNEL" != "true" ]; then
    install -m 700 "$WORK_DIR/operations/infrastructure/gpu/watch-tunnel.sh" /root/watch-tunnel.sh
fi

cat > /root/onstart.sh <<EOF
#!/bin/bash
set -euo pipefail

screen -S moss -X quit 2>/dev/null || true
screen -S cloudflared -X quit 2>/dev/null || true
screen -S cloudflared-watchdog -X quit 2>/dev/null || true
screen -S tunnel-dns -X quit 2>/dev/null || true

if [ -f "$TUNNEL_DNS_FALLBACK_MARKER" ] && [ -s "$TUNNEL_RESOLV_BACKUP" ]; then
    cp "$TUNNEL_RESOLV_BACKUP" /etc/resolv.conf
fi

screen -dmS moss bash -c 'while true; do /root/run-moss.sh >> /root/moss.log 2>&1; sleep 5; done'

if [ "$SKIP_TUNNEL" = "true" ] || [ ! -f "$TUNNEL_ENABLED_FILE" ]; then
    echo "Production tunnel is disabled; create $TUNNEL_ENABLED_FILE after local validation"
    exit 0
fi

if [ -f "$TUNNEL_DNS_FALLBACK_MARKER" ]; then
    screen -dmS tunnel-dns bash -c 'while true; do cloudflared proxy-dns --address 127.0.0.1 --port 53 --upstream https://cloudflare-dns.com/dns-query --bootstrap https://162.159.36.1/dns-query --bootstrap https://162.159.46.1/dns-query >> /root/tunnel-dns.log 2>&1; sleep 5; done'

    tunnel_dns_ready=false
    for _ in \$(seq 1 20); do
        if dig @127.0.0.1 +time=2 +tries=1 +short SRV "$TUNNEL_SRV_NAME" | grep -q 'argotunnel.com'; then
            {
                printf 'nameserver 127.0.0.1\n'
                grep -v '^nameserver ' "$TUNNEL_RESOLV_BACKUP" || true
            } > /etc/resolv.conf
            tunnel_dns_ready=true
            break
        fi
        sleep 1
    done

    if [ "\$tunnel_dns_ready" != true ]; then
        echo "Local DoH did not become ready; leaving the production tunnel stopped" >> /root/tunnel-dns.log
        exit 1
    fi
fi

screen -dmS cloudflared bash -c 'until curl -fsS --max-time 3 http://127.0.0.1:$PORT/health >/dev/null; do echo "Waiting for MOSS health before joining the production tunnel" >> /root/cloudflared.log; sleep 5; done; while true; do cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:20241 run --token-file "$TUNNEL_TOKEN_FILE" >> /root/cloudflared.log 2>&1; sleep 5; done'
screen -dmS cloudflared-watchdog bash /root/watch-tunnel.sh 127.0.0.1:20241 /root/cloudflared.log
EOF
chmod 700 /root/onstart.sh

/root/onstart.sh

log "MOSS-Image is starting with heartbeat=$HEARTBEAT_ENABLED register=$REGISTER_URL (text_encoder=$TEXT_ENCODER_QUANT)"
log "Model logs: tail -f /root/moss.log"
