import os

os.environ.setdefault("PLN_GPU_TOKEN", "old, new")

import pytest
from fastapi.testclient import TestClient

import server


@pytest.fixture
def check(monkeypatch):
    def run(score=0.9, answers=("D",), token="new", minor=0.0):
        left = list(answers)

        async def post(self, url, json):
            text = left.pop(0)
            return server.httpx.Response(
                200,
                json={"choices": [{"message": {"content": text}}]},
                request=server.httpx.Request("POST", url),
            )

        monkeypatch.setattr(server, "first_look", lambda raw: (score, "data:,"))
        monkeypatch.setattr(server, "under_18_score", lambda url: minor)
        with TestClient(server.app) as client:
            monkeypatch.setattr(server.httpx.AsyncClient, "post", post)
            headers = {"authorization": f"Bearer {token}"}
            response = client.request("POST", "/image", content=b"x", headers=headers)
        return response, left

    return run


@pytest.mark.parametrize(
    "score,answers,evidence",
    [
        # A low score is not shown to the vision model.
        (0.05, [], {"nsfw": 0.05, "label": "not_run"}),
        (0.1, ["D"], {"nsfw": 0.1, "label": "none"}),
        # Every other label also gets an age score, explicit included.
        (0.9, ["A"], {"nsfw": 0.9, "label": "explicit", "minor": 0.8}),
        (0.9, ["B"], {"nsfw": 0.9, "label": "nonsexual_nudity", "minor": 0.8}),
        (0.9, ["C"], {"nsfw": 0.9, "label": "suggestive", "minor": 0.8}),
    ],
)
def test_reports_evidence_and_no_decision(check, score, answers, evidence):
    response, left = check(score, answers, minor=0.8)
    assert response.json() == evidence
    assert left == []


@pytest.mark.parametrize("answer", ["Sorry", "Do not know", "D or A", "", None])
def test_unclear_answer_is_an_error_not_a_pass(check, answer):
    assert check(answers=[answer])[0].status_code == 503


def test_rejects_a_wrong_token(check):
    assert check(token="wrong")[0].status_code == 401


@pytest.mark.parametrize("size", [(320, 320), (640, 320), (320, 640)])
def test_real_score_includes_the_whole_frame_and_retains_center(size):
    im = server.Image.new("RGB", size, "silver")
    im.paste("navy", (0, 0, size[0] // 5, size[1]))
    raw = server.io.BytesIO()
    im.save(raw, "PNG")
    score, _ = server.first_look(raw.getvalue())
    with server.torch.inference_mode():
        for view in (im, im.resize((384, 384), server.Image.Resampling.BICUBIC)):
            logits = server.marqo(server.transform(view).unsqueeze(0).to(server.device))
            assert score + 1e-5 >= logits.float().softmax(-1)[0, 0].item()


def test_animation_is_unreadable_not_approved_from_one_frame():
    raw = server.io.BytesIO()
    server.Image.new("RGB", (32, 32), "red").save(
        raw, "GIF", save_all=True, append_images=[server.Image.new("RGB", (32, 32), "blue")]
    )
    with TestClient(server.app) as client:
        response = client.post(
            "/image", content=raw.getvalue(), headers={"authorization": "Bearer new"}
        )
    assert response.status_code == 400


@pytest.mark.parametrize("down", [False, True])
def test_health_asks_the_vision_model(monkeypatch, down):
    async def post(self, url, json):
        return server.httpx.Response(
            500 if down else 200,
            json={"choices": [{"message": {"content": "D"}}]},
            request=server.httpx.Request("POST", url),
        )

    with TestClient(server.app) as client:
        monkeypatch.setattr(server.httpx.AsyncClient, "post", post)
        assert client.get("/health").status_code == 401
        response = client.get("/health", headers={"authorization": "Bearer new"})
    assert response.status_code == (503 if down else 200)
    assert response.json() == {"images": not down}


def test_under_18_score_reads_a_real_image():
    out = server.io.BytesIO()
    server.Image.new("RGB", (64, 64), "gray").save(out, "JPEG")
    url = "data:image/jpeg;base64," + server.base64.b64encode(out.getvalue()).decode()
    assert 0 <= server.under_18_score(url) < 0.5


def test_full_queue_sheds_load_before_reading_and_recovers():
    with TestClient(server.app) as client:
        headers = {"authorization": "Bearer new"}
        slots = server.app.state.capacity
        server.app.state.capacity = server.asyncio.Semaphore(0)
        assert client.get("/health").status_code == 401
        busy = client.post("/image", content=b"bad", headers=headers)
        assert busy.status_code == 503
        assert busy.headers["Retry-After"] == "1"
        assert client.get("/health", headers=headers).status_code == 503
        server.app.state.capacity = slots
        assert client.post("/image", content=b"bad", headers=headers).status_code == 400
        assert not slots.locked()
