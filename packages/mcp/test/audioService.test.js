import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
    audioTools,
    changeVoice,
    isolateSpeech,
    separateStems,
    transcribeAudio,
} from "../src/services/audioService.js";

const SOURCE = "https://cdn.example.com/speech.mp3";
const CONTEXT = { http: { authInfo: { token: "sk_test" } } };

// Tools that fetch a source URL first check the key with gen.
const withKeyCheck = (fetcher) => async (input, init) =>
    String(input).endsWith("/account/key")
        ? Response.json({ valid: true })
        : fetcher(input, init);

test("generateAudio forwards the emotion/style instruction to the API", async (t) => {
    const [, , shape, generateAudio] = audioTools.find(
        ([name]) => name === "generateAudio",
    );
    const originalFetch = globalThis.fetch;
    let capturedUrl;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input) => {
        capturedUrl = new URL(String(input));
        return new Response(null, {
            headers: {
                "Content-Type": "audio/mpeg",
                Link: '<https://media.pollinations.ai/abc.mp3>; rel="enclosure"',
            },
        });
    });

    // The MCP server validates arguments against the tool schema first.
    const args = z.object(shape).parse({
        text: "hello",
        model: "gemini-tts",
        instructions: "speak warmly",
    });
    await generateAudio(args, CONTEXT);

    assert.equal(capturedUrl.searchParams.get("instructions"), "speak warmly");
});

test("transcribes public audio through the Pollinations API", async (t) => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === SOURCE) {
            // Workers throw on redirect: "error".
            assert.equal(init.redirect, "manual");
            return new Response(new Uint8Array([1, 2, 3]), {
                headers: {
                    "Content-Type": "audio/mpeg",
                    "Content-Length": "3",
                },
            });
        }
        if (url.endsWith("/v1/audio/transcriptions")) {
            assert.equal(init.headers.Authorization, "Bearer sk_test");
            assert.equal(init.body.get("model"), "gpt-transcribe");
            assert.equal(init.body.get("language"), "en");
            assert.equal(init.body.get("file").size, 3);
            return Response.json({
                text: "Hello from the recording.",
                usage: { type: "duration", seconds: 12.5 },
            });
        }
        throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await transcribeAudio(
        {
            source: SOURCE,
            model: "gpt-transcribe",
            language: "en",
        },
        CONTEXT,
    );

    assert.deepEqual(result.content[0], {
        type: "text",
        text: "Hello from the recording.",
    });
    // Preserve the gateway's metered duration as metadata, like generateText.
    assert.equal(result.content.length, 2);
    assert.equal(result.content[1].type, "text");
    assert.deepEqual(JSON.parse(result.content[1].text), {
        usage: { type: "duration", seconds: 12.5 },
    });
    assert.equal(calls.length, 2);
});

test("rejects private audio URLs before fetching", async (t) => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async () => {
        calls += 1;
        return new Response(new Uint8Array([1]));
    });

    for (const source of [
        "https://127.0.0.1/audio.mp3",
        "http://cdn.example.com/audio.mp3",
        "https://localhost./audio.mp3",
        "https://a.localhost./audio.mp3",
    ]) {
        await assert.rejects(
            transcribeAudio({ source }, CONTEXT),
            /public HTTPS URL/,
            source,
        );
    }
    assert.equal(calls, 0);
});

test("rejects redirecting audio URLs without following them", async (t) => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input) => {
        calls.push(String(input));
        return new Response(null, {
            status: 302,
            headers: { Location: "https://127.0.0.1/audio.mp3" },
        });
    });

    await assert.rejects(
        transcribeAudio({ source: SOURCE }, CONTEXT),
        /redirects/,
    );
    assert.deepEqual(calls, [SOURCE]);
});

test("refuses source audio over the tool's size limit before calling the gateway", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const MB = 1024 * 1024;
    const chunk = new Uint8Array(MB);
    const sources = {
        // Declared too large: refused from the header.
        "https://cdn.example.com/declared.mp3": () =>
            new Response(chunk, {
                headers: { "Content-Length": String(26 * MB) },
            }),
        // No length header: refused once the streamed bytes pass the cap.
        "https://cdn.example.com/streamed.mp3": () => {
            let sent = 0;
            return new Response(
                new ReadableStream({
                    pull(controller) {
                        sent += 1;
                        if (sent > 30) controller.close();
                        else controller.enqueue(chunk);
                    },
                }),
            );
        },
        "https://cdn.example.com/large.mp3": () =>
            new Response(chunk, {
                headers: { "Content-Length": String(51 * MB) },
            }),
    };
    const calls = [];
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        calls.push(url);
        assert.ok(init.signal instanceof AbortSignal);
        return sources[url]();
    });

    for (const source of [
        "https://cdn.example.com/declared.mp3",
        "https://cdn.example.com/streamed.mp3",
    ]) {
        await assert.rejects(
            transcribeAudio({ source }, CONTEXT),
            /25 MB or smaller/,
        );
    }
    await assert.rejects(
        isolateSpeech({ source: "https://cdn.example.com/large.mp3" }, CONTEXT),
        /50 MB or smaller/,
    );
    assert.deepEqual(calls, Object.keys(sources));
});

test("uploads the source audio bytes and MIME type intact", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    let uploaded;
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        if (url === SOURCE) {
            // One-byte views over larger buffers, as a network stream may deliver.
            let next = 1;
            return new Response(
                new ReadableStream({
                    pull(controller) {
                        if (next > 3) return controller.close();
                        const buffer = new Uint8Array(4096);
                        buffer[0] = next++;
                        controller.enqueue(buffer.subarray(0, 1));
                    },
                }),
                { headers: { "Content-Type": "audio/mpeg;\tcharset=UTF-8" } },
            );
        }
        uploaded = init.body.get("file");
        return Response.json({ text: "ok" });
    });

    await transcribeAudio({ source: SOURCE }, CONTEXT);

    assert.equal(uploaded.type, "audio/mpeg");
    assert.deepEqual(
        [...new Uint8Array(await uploaded.arrayBuffer())],
        [1, 2, 3],
    );
});

test("isolateSpeech posts the source audio and returns the gateway link", async (t) => {
    const [, , shape, run] = audioTools.find(
        ([name]) => name === "isolateSpeech",
    );
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === SOURCE) {
            assert.equal(init.redirect, "manual");
            return new Response(new Uint8Array([1, 2, 3]), {
                headers: { "Content-Type": "video/mp4" },
            });
        }
        assert.equal(
            url,
            "https://gen.pollinations.ai/v1/audio/voice-isolator",
        );
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer sk_test");
        return new Response(new Uint8Array([4, 5]), {
            headers: {
                "Content-Type": "audio/mpeg",
                Link: '<https://media.pollinations.ai/speech.mp3>; rel="enclosure"',
            },
        });
    });

    const args = z.object(shape).parse({
        source: SOURCE,
        model: "elevenlabs/voice-isolator",
    });
    const result = await run(args, CONTEXT);

    assert.equal(calls.length, 2);
    assert.equal(calls[1].init.body.get("file").size, 3);
    assert.equal(calls[1].init.body.get("model"), "elevenlabs/voice-isolator");
    assert.deepEqual(result.content[0], {
        type: "resource_link",
        uri: "https://media.pollinations.ai/speech.mp3",
        name: "Isolated speech",
        mimeType: "audio/mpeg",
    });
});

test("changeVoice sends the target voice and returns the gateway link", async (t) => {
    const [, , shape, run] = audioTools.find(
        ([name]) => name === "changeVoice",
    );
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === SOURCE) {
            return new Response(new Uint8Array([9]), {
                headers: { "Content-Type": "audio/mpeg" },
            });
        }
        assert.equal(url, "https://gen.pollinations.ai/v1/audio/voice-changer");
        return new Response(new Uint8Array([5, 6]), {
            headers: {
                "Content-Type": "audio/mpeg",
                Link: '<https://media.pollinations.ai/changed.mp3>; rel="enclosure"',
            },
        });
    });

    const args = z.object(shape).parse({
        source: SOURCE,
        voice: "alloy",
        response_format: "mp3",
    });
    const result = await run(args, CONTEXT);

    assert.equal(calls[1].init.body.get("voice"), "alloy");
    assert.equal(calls[1].init.body.get("response_format"), "mp3");
    assert.equal(
        result.content[0].uri,
        "https://media.pollinations.ai/changed.mp3",
    );
    assert.equal(result.content[0].name, "Voice-changed audio");
});

test("separateStems sends the stem variation and returns the ZIP link", async (t) => {
    const [, , shape, run] = audioTools.find(
        ([name]) => name === "separateStems",
    );
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === SOURCE) {
            return new Response(new Uint8Array([1, 2, 3]), {
                headers: { "Content-Type": "audio/mpeg" },
            });
        }
        assert.equal(
            url,
            "https://gen.pollinations.ai/alpha/audio/stem-separation",
        );
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer sk_test");
        return new Response(new Uint8Array([7, 8]), {
            headers: {
                "Content-Type": "application/zip",
                Link: '<https://media.pollinations.ai/stems>; rel="enclosure"',
            },
        });
    });

    const args = z.object(shape).parse({
        source: SOURCE,
        stem_variation_id: "two_stems_v1",
    });
    const result = await run(args, CONTEXT);

    assert.equal(calls[1].init.body.get("file").size, 3);
    assert.equal(calls[1].init.body.get("stem_variation_id"), "two_stems_v1");
    assert.equal(calls[1].init.body.get("model"), null);
    assert.deepEqual(result.content[0], {
        type: "resource_link",
        uri: "https://media.pollinations.ai/stems",
        name: "Separated stems",
        mimeType: "application/zip",
    });
    assert.throws(() =>
        z.object(shape).parse({ source: SOURCE, stem_variation_id: "four" }),
    );
});

test("speech transforms fail when the gateway returns no stored link", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input) => {
        if (String(input) === SOURCE) {
            return new Response(new Uint8Array([1]), {
                headers: { "Content-Type": "audio/mpeg" },
            });
        }
        // The server never downloads media, so a missing link is an error.
        return new Response(new Uint8Array([1, 2, 3]), {
            headers: { "Content-Type": "audio/mpeg" },
        });
    });

    await assert.rejects(
        isolateSpeech({ source: SOURCE }, CONTEXT),
        /no public file URL/,
    );
});

test("speech transforms require an API key", async () => {
    await assert.rejects(
        changeVoice({ source: SOURCE, voice: "alloy" }, {}),
        /API key|Authorization|token/i,
    );
    await assert.rejects(
        separateStems({ source: SOURCE }, {}),
        /API key|Authorization|token/i,
    );
});

test("transcribeAudio forwards response_format and returns srt as plain text", async (t) => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === SOURCE) {
            return new Response(new Uint8Array([1]), {
                headers: { "Content-Type": "audio/mpeg" },
            });
        }
        return new Response("1\n00:00:00,000 --> 00:00:01,000\nHello\n", {
            headers: { "Content-Type": "text/plain" },
        });
    });

    const result = await transcribeAudio(
        { source: SOURCE, response_format: "srt" },
        CONTEXT,
    );

    assert.equal(calls[1].init.body.get("response_format"), "srt");
    assert.match(result.content[0].text, /Hello/);
});

test("transcribeAudio returns diarized JSON whole", async (t) => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url === SOURCE) {
            return new Response(new Uint8Array([1]), {
                headers: { "Content-Type": "audio/mpeg" },
            });
        }
        // Gen's diarized shape, which always includes text as well.
        return Response.json({
            task: "transcribe",
            duration: 12.5,
            text: "hi there",
            segments: [{ speaker: "A", start: 0, end: 1.4, text: "hi there" }],
            usage: { type: "duration", seconds: 12.5 },
        });
    });

    const result = await transcribeAudio(
        {
            source: SOURCE,
            response_format: "diarized_json",
            speakers_expected: 2,
        },
        CONTEXT,
    );

    assert.equal(calls[1].init.body.get("response_format"), "diarized_json");
    assert.equal(calls[1].init.body.get("speakers_expected"), "2");
    // The segments and speakers survive; returning only `text` would drop them.
    assert.deepEqual(JSON.parse(result.content[0].text), {
        task: "transcribe",
        duration: 12.5,
        text: "hi there",
        segments: [{ speaker: "A", start: 0, end: 1.4, text: "hi there" }],
        usage: { type: "duration", seconds: 12.5 },
    });
});

test("generateAudio with async=true returns the job id instead of waiting", async (t) => {
    const [, , shape, generateAudio] = audioTools.find(
        ([name]) => name === "generateAudio",
    );
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    let seenPrefer;
    globalThis.fetch = withKeyCheck(async (_input, init) => {
        seenPrefer = init.headers.Prefer;
        return new Response(
            JSON.stringify({
                id: "job-abc",
                status: "pending",
                status_url: "u",
            }),
            {
                status: 202,
                headers: { "Content-Type": "application/json" },
            },
        );
    });
    const args = z.object(shape).parse({ text: "hello", async: true });
    const res = await generateAudio(args, CONTEXT);
    assert.equal(seenPrefer, "respond-async");
    assert.equal(res.content[0].type, "text");
    assert.match(res.content[0].text, /"status": "pending"/);
});

test("preserves the redirect diagnostic when source body cancellation fails", async (t) => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    let cancellations = 0;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = withKeyCheck(async (input) => {
        calls.push(String(input));
        return new Response(
            new ReadableStream({
                cancel() {
                    cancellations += 1;
                    throw new Error("Source body cancellation failed");
                },
            }),
            {
                status: 302,
                headers: { Location: "https://cdn.example.com/final.mp3" },
            },
        );
    });

    await assert.rejects(
        transcribeAudio({ source: SOURCE }, CONTEXT),
        /Source audio URL redirects/,
    );
    assert.deepEqual(calls, [SOURCE]);
    assert.equal(cancellations, 1);
});

test("generateAudio forwards the video reference for sound effects", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const urls = [];
    globalThis.fetch = withKeyCheck(async (input) => {
        urls.push(new URL(String(input)));
        return Response.json(
            { id: "job_1", status: "pending", status_url: "u" },
            { status: 202 },
        );
    });
    const [, , shape, generateAudio] = audioTools.find(
        ([name]) => name === "generateAudio",
    );
    const schema = z.object(shape);
    const reference = "https://example.com/clip.mp4?version=2";
    const params = {
        text: "Sound effects",
        model: "sonilo/sonilo-1.1-sfx",
        async: true,
    };
    await generateAudio(
        schema.parse({ ...params, reference_video: reference }),
        CONTEXT,
    );
    assert.equal(urls[0].searchParams.get("reference_video"), reference);
    await generateAudio(schema.parse(params), CONTEXT);
    assert.equal(urls[1].searchParams.has("reference_video"), false);
});

test("transcribeAudio preserves explicit sampling temperature", async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    const [, , shape, transcribe] = audioTools.find(
        ([name]) => name === "transcribeAudio",
    );
    const schema = z.object(shape);
    const temperatures = [];
    globalThis.fetch = withKeyCheck(async (input, init) => {
        if (String(input) === SOURCE) {
            return new Response(new Uint8Array([1, 2, 3]));
        }
        temperatures.push(init.body.get("temperature"));
        return Response.json({ text: "Hello" });
    });
    for (const temperature of [0, 0.5, 1, undefined]) {
        await transcribe(
            schema.parse({ source: SOURCE, temperature }),
            CONTEXT,
        );
    }
    assert.deepEqual(temperatures, ["0", "0.5", "1", null]);
    for (const temperature of [-0.1, 1.1]) {
        assert.equal(
            schema.safeParse({ source: SOURCE, temperature }).success,
            false,
        );
    }
});

test("fetches no source audio for an invalid key", async (t) => {
    const originalFetch = globalThis.fetch;
    const fetched = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (input) => {
        fetched.push(String(input));
        return new Response("Invalid API key", { status: 401 });
    };

    for (const tool of [transcribeAudio, isolateSpeech]) {
        await assert.rejects(tool({ source: SOURCE }, CONTEXT));
    }
    assert.ok(fetched.length === 2);
    assert.ok(fetched.every((url) => url.endsWith("/account/key")));
});
