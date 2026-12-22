#!/bin/bash
# Serves both Qwen models and the checker on one 16 GB GPU, restarting any that
# dies. check.env exports PLN_GPU_TOKEN. Tested with vllm/vllm-openai:v0.35.0-x86_64.
export HF_HOME=/root/hf
cd /root/terms-check || exit 1
source /root/check.env

serve() {
    while true; do
        setsid vllm serve "$@" --host 127.0.0.1 &
        wait $!
        # A crash can leave the engine behind, still holding the GPU's memory.
        kill -9 -- -$!
        sleep 3
    done
}

# Both fit in 16 GB only with fixed cache sizes; sharing by percentage fails when
# they start together. Answers are 1-2 tokens, so compiled graphs gain nothing.
serve Qwen/Qwen3-VL-4B-Instruct --port 8001 \
    --revision ebb281ec70b05090aa6165b016eac8ec08e71b17 \
    --max-model-len 2048 --limit-mm-per-prompt '{"image":1}' \
    --max-num-seqs 8 --enforce-eager \
    --gpu-memory-utilization 0.6 --kv-cache-memory-bytes 1G >> /root/vlm.log 2>&1 &

serve Qwen/Qwen3Guard-Gen-0.6B --port 8003 \
    --revision fada3b2f655b89601929198343c94cd2f64d93cc \
    --max-model-len 4608 --max-num-seqs 16 --enforce-eager \
    --gpu-memory-utilization 0.2 --kv-cache-memory-bytes 2G >> /root/guard.log 2>&1 &

while true; do
    /root/venv/bin/python -m uvicorn server:app \
        --host 127.0.0.1 --port 8002 --log-level warning
    sleep 2
done >> /root/check.log 2>&1 &
