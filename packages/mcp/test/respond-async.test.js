import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { audioTools } from "../src/services/audioService.js";
import { imageTools } from "../src/services/imageService.js";
import { jobTools } from "../src/services/jobService.js";
import { model3dTools } from "../src/services/model3dService.js";

const CONTEXT = { http: { authInfo: { token: "sk_test" } } };
const JOB_ID = "a".repeat(64);
const MEDIA_URL = `https://media.pollinations.ai/${JOB_ID}`;

/** Stub fetch with one handler per URL pattern, capturing every call. */
function stubFetch(t, routes) {
    const original = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = original;
    });
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, init });
        for (const [pattern, respond] of routes) {
            if (url.includes(pattern)) return respond(t);
        }
        throw new Error(`Unexpected URL: ${url}`);
    };
    return calls;
}

const jobSubmitted = () =>
    Response.json(
        {
            id: JOB_ID,
            status: "pending",
            status_url: `https://gen.pollinations.ai/v1/jobs/${JOB_ID}`,
        },
        { status: 202 },
    );

const jobSucceeded = () =>
    Response.json({
        id: JOB_ID,
        status: "succeeded",
        created_at: 1,
        completed_at: 2,
        result_url: `https://gen.pollinations.ai/v1/jobs/${JOB_ID}/result`,
    });

const jobFailed = () =>
    Response.json({
        id: JOB_ID,
        status: "failed",
        error: { httpStatus: 500, message: "Provider is down" },
    });

const jobResult = () =>
    new Response(new Uint8Array([1, 2, 3]), {
        headers: {
            "Content-Type": "image/jpeg",
            Link: `<${MEDIA_URL}>; rel="enclosure"`,
        },
    });

function tool(tools, name) {
    const entry = tools.find(([toolName]) => toolName === name);
    assert.ok(entry, `${name} must be registered`);
    return entry;
}

const [, , imageShape, generateImage] = tool(imageTools, "generateImage");
const [, , videoShape, generateVideo] = tool(imageTools, "generateVideo");
const [, , shape3d, generate3D] = tool(model3dTools, "generate3D");
const [, , audioShape, generateAudio] = tool(audioTools, "generateAudio");
const [, , jobShape, getMediaJob] = tool(jobTools, "getMediaJob");

test("generateVideo with respond_async returns the job id, not the video", async (t) => {
    const calls = stubFetch(t, [
        ["/video/models", () => Response.json([{ name: "veo" }])],
        ["/video/", jobSubmitted],
    ]);
    const args = z.object(videoShape).parse({
        prompt: "a paper boat on a river",
        respond_async: true,
    });
    const result = await generateVideo(args, CONTEXT);

    assert.equal(calls[1].init.headers.Prefer, "respond-async");
    assert.deepEqual(JSON.parse(result.content[0].text), {
        id: JOB_ID,
        status: "pending",
        status_url: `https://gen.pollinations.ai/v1/jobs/${JOB_ID}`,
        next: "Poll this job with getMediaJob; it returns the stored media link once the status is succeeded.",
    });
    // The job id arrives before any media exists, so no result was fetched.
    assert.equal(calls.length, 2);
});

test("generateVideo with respond_async still returns a cached video at once", async (t) => {
    const calls = stubFetch(t, [
        ["/video/models", () => Response.json([{ name: "veo" }])],
        ["/video/", jobResult],
    ]);
    const result = await generateVideo(
        z.object(videoShape).parse({
            prompt: "a paper boat on a river",
            respond_async: true,
        }),
        CONTEXT,
    );

    // A cached result answers the prefer-async request with HTTP 200.
    assert.equal(calls[1].init.headers.Prefer, "respond-async");
    assert.deepEqual(result.content[0], {
        type: "resource_link",
        uri: MEDIA_URL,
        name: "Generated video",
        mimeType: "image/jpeg",
    });
});

test("generateImage with respond_async keeps the flag out of the request body", async (t) => {
    const calls = stubFetch(t, [["/v1/images/generations", jobSubmitted]]);
    const result = await generateImage(
        z.object(imageShape).parse({
            prompt: "a red cube",
            respond_async: true,
        }),
        CONTEXT,
    );

    assert.equal(calls[0].init.headers.Prefer, "respond-async");
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.prompt, "a red cube");
    assert.equal("respond_async" in body, false);
    assert.equal(JSON.parse(result.content[0].text).id, JOB_ID);
});

test("generate3D and generateAudio accept respond_async", async (t) => {
    const threeD = stubFetch(t, [["/3d/", jobSubmitted]]);
    await generate3D(
        z.object(shape3d).parse({ prompt: "a chair", respond_async: true }),
        CONTEXT,
    );
    assert.equal(threeD[0].init.headers.Prefer, "respond-async");
    assert.match(
        threeD[0].url,
        /^https:\/\/gen\.pollinations\.ai\/3d\/a%20chair/,
    );
    assert.doesNotMatch(threeD[0].url, /respond_async/);

    const audio = stubFetch(t, [["/audio/", jobSubmitted]]);
    await generateAudio(
        z.object(audioShape).parse({
            text: "hello there",
            respond_async: true,
        }),
        CONTEXT,
    );
    assert.equal(audio[0].init.headers.Prefer, "respond-async");
    assert.doesNotMatch(audio[0].url, /respond_async/);
});

test("getMediaJob returns the stored media link of a succeeded job", async (t) => {
    const calls = stubFetch(t, [
        // The result URL contains the status URL, so match the longer one first.
        [`/v1/jobs/${JOB_ID}/result`, jobResult],
        [`/v1/jobs/${JOB_ID}`, jobSucceeded],
    ]);
    const result = await getMediaJob(
        z.object(jobShape).parse({ id: JOB_ID }),
        CONTEXT,
    );

    assert.deepEqual(result.content[0], {
        type: "resource_link",
        uri: MEDIA_URL,
        name: "Generated media",
        mimeType: "image/jpeg",
    });
    assert.equal(JSON.parse(result.content[1].text).status, "succeeded");
    assert.equal(calls.length, 2);
});

test("getMediaJob with wait polls until the job is done", async (t) => {
    let polls = 0;
    const calls = stubFetch(t, [
        // The result URL contains the status URL, so match the longer one first.
        [`/v1/jobs/${JOB_ID}/result`, jobResult],
        [
            `/v1/jobs/${JOB_ID}`,
            () => {
                polls += 1;
                // The gateway sends Retry-After while a job is pending.
                const pending = polls < 2;
                return pending
                    ? Response.json(
                          { id: JOB_ID, status: "pending" },
                          { headers: { "Retry-After": "0.001" } },
                      )
                    : jobSucceeded();
            },
        ],
    ]);
    const result = await getMediaJob(
        z.object(jobShape).parse({ id: JOB_ID, wait: true }),
        CONTEXT,
    );

    assert.equal(polls, 2);
    assert.equal(result.content[0].uri, MEDIA_URL);
    assert.equal(calls.length, 3);
});

test("getMediaJob passes a failed job through without fetching a result", async (t) => {
    const calls = stubFetch(t, [[`/v1/jobs/${JOB_ID}`, jobFailed]]);
    const result = await getMediaJob(
        z.object(jobShape).parse({ id: JOB_ID, wait: true }),
        CONTEXT,
    );

    assert.equal(result.content.length, 1);
    assert.deepEqual(JSON.parse(result.content[0].text), {
        id: JOB_ID,
        status: "failed",
        error: { httpStatus: 500, message: "Provider is down" },
    });
    assert.equal(calls.length, 1);
});

test("getMediaJob requires an API key", async () => {
    await assert.rejects(
        getMediaJob(z.object(jobShape).parse({ id: JOB_ID }), {}),
        /API key|Authorization|token/i,
    );
});
