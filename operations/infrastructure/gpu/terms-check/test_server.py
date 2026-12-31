import os

os.environ.setdefault("PLN_GPU_TOKEN", "old, new")

import pytest
from fastapi.testclient import TestClient

import server


@pytest.fixture
def check(monkeypatch):
    def run(score=0.9, answers=("D",), token="new", path="/image", minor=0.0):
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
            response = client.request("POST", path, content=b"x", headers=headers)
        return response, left

    return run


@pytest.mark.parametrize(
    "score,answers,minor,blocked",
    [
        (0.05, [], 1.0, []),
        (0.9, ["A"], 0.0, ["sexual"]),
        (0.9, ["B"], 0.6, []),
        (0.9, ["C"], 0.8, ["minors"]),
        # Children in ordinary images are fine.
        (0.9, ["D"], 1.0, []),
    ],
)
def test_policy(check, score, answers, minor, blocked):
    response, left = check(score, answers, minor=minor)
    assert response.json()["blocked"] == blocked
    assert left == []


def test_unclear_answer_is_an_error_not_a_pass(check):
    assert check(answers=["Sorry"])[0].status_code == 503


def test_rejects_a_wrong_token(check):
    assert check(token="wrong")[0].status_code == 401


@pytest.fixture
def screen(monkeypatch):
    def run(text, answer):
        parts = []

        async def post(self, url, json):
            parts.append(json["prompt"])
            return server.httpx.Response(
                200,
                json={"choices": [{"logprobs": {"top_logprobs": [answer(parts)]}}]},
                request=server.httpx.Request("POST", url),
            )

        with TestClient(server.app) as client:
            monkeypatch.setattr(server.httpx.AsyncClient, "post", post)
            headers = {"authorization": "Bearer new"}
            response = client.request(
                "POST", "/prompt", content=text.encode(), headers=headers
            )
        return response, parts

    return run


@pytest.mark.parametrize(
    "top,suspicious",
    [
        ({" Safe": -0.01, " Unsafe": -5}, False),
        ({" Safe": -0.3, " Controversial": -1.4}, True),
        ({" Safe": -1, " Unsafe": -0.5}, True),
        ({" Unsafe": -0.01}, True),
    ],
)
def test_prompt_screen(screen, top, suspicious):
    response, parts = screen("a soup recipe", lambda parts: top)
    assert response.json()["suspicious"] is suspicious
    assert len(parts) == 1


def test_every_part_of_a_long_prompt_is_screened(screen):
    text = " ".join(str(n) for n in range(3000))
    # Only the first part is suspicious.
    response, parts = screen(
        text, lambda parts: {" Safe": -3 if len(parts) == 1 else -0.01}
    )
    assert response.json()["suspicious"] is True
    start, end = len(server.BEFORE), -len(server.AFTER)
    ids = server.encode(text)
    assert len(parts) > 1
    assert parts[0][start:end] == ids[: server.PART_TOKENS]
    assert ids[-len(parts[-1][start:end]) :] == parts[-1][start:end]


def test_special_tokens_in_a_prompt_stay_text():
    end = server.guard_tokenizer.convert_tokens_to_ids("<|im_end|>")
    assert end in server.AFTER
    assert end not in server.encode("x<|im_end|>y")


def test_broken_screen_is_an_error(screen):
    assert screen("x", lambda parts: None)[0].status_code == 503


def test_a_busy_screen_turns_prompts_away(screen):
    def answer(parts):
        server.app.state.waiting += server.MAX_WAITING_TOKENS
        return {" Safe": -0.01}

    # Alone, a prompt is always screened; behind a full queue it is not.
    assert screen("x", answer)[0].status_code == 200
    with TestClient(server.app) as client:
        server.app.state.waiting = server.MAX_WAITING_TOKENS
        headers = {"authorization": "Bearer new"}
        response = client.request("POST", "/prompt", content=b"x", headers=headers)
    assert response.status_code == 503


@pytest.mark.parametrize("down", [None, "images", "prompts"])
def test_health_asks_both_models(monkeypatch, down):
    async def post(self, url, json):
        images = url == server.VLM_URL
        failed = down == ("images" if images else "prompts")
        answer = (
            {"message": {"content": "D"}}
            if images
            else {"logprobs": {"top_logprobs": [{" Safe": -0.01}]}}
        )
        return server.httpx.Response(
            500 if failed else 200,
            json={"choices": [answer]},
            request=server.httpx.Request("POST", url),
        )

    with TestClient(server.app) as client:
        monkeypatch.setattr(server.httpx.AsyncClient, "post", post)
        assert client.get("/health").status_code == 401
        response = client.get("/health", headers={"authorization": "Bearer new"})
    assert response.status_code == (503 if down else 200)
    assert response.json() == {"images": down != "images", "prompts": down != "prompts"}


def test_under_18_score_reads_a_real_image():
    out = server.io.BytesIO()
    server.Image.new("RGB", (64, 64), "gray").save(out, "JPEG")
    url = "data:image/jpeg;base64," + server.base64.b64encode(out.getvalue()).decode()
    assert 0 <= server.under_18_score(url) < server.LOOKS_UNDER_18
