#!/bin/sh
set -eu
mkdir -p /tmp/models
for file in backbone-ptq.gguf zac-keep2.gguf spk-encoder.gguf; do
    cat /app/chunks/"$file".* > "/tmp/models/$file"
done
sed 's|  |  /tmp/models/|' /app/weights.sha256 | sha256sum --check --quiet
export SPK_THREADS=4 ZAC_THREADS=4
./zonos3-server /tmp/models/backbone-ptq.gguf --cpu --tts-default-voices-dir /app/voices \
    --studio-projects-dir /tmp/projects --batch 6 --zac-threads 2 --port 1919 &
runtime=$!
# Only expose the speech port once the model accepts connections.
until node -e 'require("node:net").connect(1919, "127.0.0.1").on("connect", () => process.exit(0)).on("error", () => process.exit(1))'; do
    kill -0 "$runtime" || exit 1
    sleep 0.2
done
exec node /app/speech.mjs
