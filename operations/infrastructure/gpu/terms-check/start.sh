#!/bin/bash
# Serves Qwen3-VL and the checker on one 16 GB GPU, restarting either if it
# dies. check.env exports PLN_GPU_TOKEN. Tested with vllm/vllm-openai:v0.35.0-x86_64.
export HF_HOME=/root/hf
set -eu
source /root/check.env
: "${PLN_GPU_TOKEN:?Checker credential required}"

serve() {
    while true; do
        env -u PLN_GPU_TOKEN setsid vllm serve "$@" --host 127.0.0.1 &
        pid=$!
        wait "$pid" || true
        # A crash can leave the engine behind, still holding the GPU's memory.
        kill -9 -- -"$pid" 2>/dev/null || true
        sleep 3
    done
}

# Answers are one token, so compiled graphs gain nothing. The fixed cache size
# leaves room for Marqo and SigLIP2 in the checker process.
serve Qwen/Qwen3-VL-4B-Instruct --port 8001 \
    --revision ebb281ec70b05090aa6165b016eac8ec08e71b17 \
    --max-model-len 2048 --limit-mm-per-prompt '{"image":1}' \
    --max-num-seqs 8 --enforce-eager \
    --gpu-memory-utilization 0.6 --kv-cache-memory-bytes 1G >> /root/vlm.log 2>&1 &

while true; do
    /root/venv/bin/python -m uvicorn server:app \
        --host 127.0.0.1 --port 8002 --app-dir /root/terms-check --log-level warning || true
    sleep 2
done >> /root/check.log 2>&1 &
