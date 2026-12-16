FROM pytorch/pytorch:2.14.1-cuda12.6-cudnn9-runtime@sha256:1262abc856a428933c0477b4be87079173a0b087b7691c47fcb396b7b5775c56

ENV HF_HUB_CACHE=/workspace/hf-cache
ENV HF_XET_HIGH_PERFORMANCE=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3-venv libglib2.0-0 libgl1 build-essential \
    && rm -rf /var/lib/apt/lists/*

RUN python -m venv --system-site-packages /opt/klein
ENV PATH="/opt/klein/bin:${PATH}"

COPY requirements.txt /requirements.txt
RUN python -m pip install --no-cache-dir -r /requirements.txt

COPY handler.py /handler.py

CMD ["python", "-u", "/handler.py"]
