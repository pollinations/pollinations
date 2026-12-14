import { env, fetchMock, runInDurableObject } from "cloudflare:test";
import { PhotonImage } from "@cf-wasm/photon";
import { assert, beforeAll, describe, expect, test, vi } from "vitest";
import { slotKey } from "../../../shared/ip-slot.js";
import { ImageParamsSchema } from "../src/params.ts";
import primeHeaders from "./fixtures/image.pollinations.ai-prime.headers?raw";
// The Exif APP1 segments of VM images, marker included
import vmExifControl from "./fixtures/vm-exif-control.bin";
import vmExifLive from "./fixtures/vm-exif-live.bin";
import vmExifRedFox from "./fixtures/vm-exif-red-fox.bin";
import vmExifUnicode from "./fixtures/vm-exif-unicode.bin";
import {
    alarmOf,
    call,
    capturedHeaders,
    limitedIp,
    nextIp,
    recordingGen,
    storedAt,
} from "./helpers.ts";

// The paywall's facilitator is stubbed in pay.test.ts; nothing here may
// reach the network
beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
});

// The fixed gen responses are in vitest.config.ts
// The live free request whose headers prime.headers holds
const PRIME =
    "/prompt/weftbaseline-1791750449-a%20a%20small%20yellow%20flower?width=256&height=256&nologo=true";

/** The IP_SLOT alarm of an IP whose last generation ended: within the interval */
const released = async (ip: string) => {
    const alarm = await alarmOf(ip);
    return alarm !== null && alarm <= Date.now() + 45_000;
};

describe("parameters", () => {
    const parse = (query: Record<string, string | string[]>) =>
        ImageParamsSchema.parse(query);

    test("defaults, in the VM's key order", () => {
        const params = parse({});
        expect(params).toEqual({
            seed: 42,
            model: "sana",
            enhance: false,
            nologo: false,
            negative_prompt: "undefined",
            nofeed: false,
            safe: false,
            quality: "medium",
            image: [],
            transparent: false,
            width: 768,
            height: 768,
        });
        // As in the live error JSON: a side not given comes last
        expect(JSON.stringify(params)).toBe(
            '{"seed":42,"model":"sana","enhance":false,"nologo":false,"negative_prompt":"undefined","nofeed":false,"safe":false,"quality":"medium","image":[],"transparent":false,"width":768,"height":768}',
        );
    });

    test("sizes: the area is capped at 768² with the aspect ratio kept", () => {
        for (const [query, size] of [
            [{ width: "1920", height: "1080" }, [1024, 576]],
            [{ width: "512", height: "512" }, [512, 512]],
            [{ width: "2000" }, [1239, 475]],
            [{ width: "abc", height: "12.7" }, [768, 12]],
            [{ width: ["512", "600"] }, [512, 768]],
            [{ width: "0" }, [0, 768]],
        ] as const) {
            const { width, height } = parse(query as Record<string, string>);
            expect([width, height], JSON.stringify(query)).toEqual(size);
        }
    });

    test("seed: an integer, else 42, with no range clamp", () => {
        for (const [seed, expected] of [
            ["7", 7],
            ["-5", -5],
            ["3000000000", 3000000000],
            ["abc", 42],
            ["99999999999999999999", 42],
        ] as const) {
            expect(parse({ seed }).seed, seed).toBe(expected);
        }
    });

    test("safe, booleans and lists", () => {
        expect(parse({ safe: "TRUE" }).safe).toBe(true);
        expect(parse({ safe: "yes" }).safe).toBe(false);
        expect(parse({ private: "true" })).toMatchObject({ nofeed: true });
        expect(parse({ private: "true" })).not.toHaveProperty("private");
        expect(parse({ image: "a|b,c" }).image).toEqual(["a", "b,c"]);
        expect(parse({ image: "a,b" }).image).toEqual(["a", "b"]);
        expect(parse({ quality: "hd" }).quality).toBe("hd");
        expect(parse({ quality: "ultra" }).quality).toBe("medium");
        expect(parse({ guidance_scale: "1.5" }).guidance_scale).toBe(1.5);
    });

    test("models: aliases and unknown names become sana; three are kept and blocked", () => {
        for (const model of [
            undefined,
            "",
            "flux",
            "z-image",
            "turbo",
            "zimage",
            "gptimage",
            "dall-e",
        ]) {
            expect(parse(model === undefined ? {} : { model }).model).toBe(
                "sana",
            );
        }
        for (const model of ["kontext", "seedream", "nanobanana"]) {
            expect(parse({ model }).model).toBe(model);
        }
        // Their own default sizes
        expect(parse({ model: "kontext" })).toMatchObject({
            width: 1024,
            height: 1024,
        });
        expect(parse({ model: "seedream", width: "4096" })).toMatchObject({
            width: 4096,
            height: 1024,
        });
    });
});

test("a free GET answers the branded JPEG with the VM's headers and is stored", async () => {
    const { response, bytes } = await call(PRIME);

    expect(response.status).toBe(200);
    // Every header of the live response, Content-Length absent as there
    const headers = Object.fromEntries(response.headers);
    expect(headers).toEqual(Object.fromEntries(capturedHeaders(primeHeaders)));
    const image = PhotonImage.new_from_byteslice(bytes);
    expect([image.get_width(), image.get_height()]).toEqual([256, 256]);
    image.free();

    const hit = await call(PRIME);
    expect(hit.response.headers.get("x-cache")).toBe("HIT");
    expect(hit.bytes).toEqual(bytes);
});

test("the Exif segment follows the start marker and is the VM's, byte for byte", async () => {
    for (const [path, vm] of [
        // A live image of 2026-10-11
        [
            "/prompt/weftprobe-f-3236312293?width=256&height=256&seed=7&nologo=true",
            vmExifLive,
        ],
        // Images of the VM replica of 2026-10-12: libvips wrote non-ASCII
        // characters as GLib's ASCII ("café 😀" as "cafe ?")
        ["/prompt/p9r1-c101%20a%20red%20fox", vmExifRedFox],
        ["/prompt/p9r1-c115g%20caf%C3%A9%20%F0%9F%98%80", vmExifUnicode],
        ["/prompt/p9r1-c115b%0Aline%09tab%7Fdel%C2%85nel", vmExifControl],
    ] as const) {
        const { bytes } = await call(path);
        const segment = new Uint8Array(vm);
        expect([...bytes.subarray(0, 2)], path).toEqual([0xff, 0xd8]);
        expect(bytes.subarray(2, 2 + segment.length), path).toEqual(segment);
    }
});

test("gen gets the VM's request: bridge key, sana, at least a megapixel, the seed and safe as given", async () => {
    const gen = recordingGen();
    await call("/prompt/a%0A+b%09c?width=512&height=256&seed=-3&safe=true", {
        testEnv: gen.testEnv,
    });
    await call("/prompt/dflt", { testEnv: gen.testEnv });

    const [first, second] = gen.requests;
    expect(first.url).toBe(
        "https://gen.pollinations.ai/image/a%2Bbc?model=sana&width=1448&height=724&seed=-3&safe=true&private=true",
    );
    expect(first.headers.get("authorization")).toBe("Bearer test-gen-key");
    expect(first.headers.get("accept")).toBe("image/jpeg");
    expect(second.url).toBe(
        "https://gen.pollinations.ai/image/dflt?model=sana&width=1024&height=1024&seed=42&safe=false&private=true",
    );
});

test("gen gets the caller's IP and referrer: the query, then the headers", async () => {
    const gen = recordingGen();
    const ip = nextIp();
    const site = { referer: "https://site.example/page" };
    await call("/prompt/caller-query?referrer=my-app", {
        ip,
        headers: site,
        testEnv: gen.testEnv,
    });
    await call("/prompt/caller-header", {
        headers: site,
        testEnv: gen.testEnv,
    });
    await call("/prompt/caller-odd?referrer=caf%C3%A9", {
        testEnv: gen.testEnv,
    });

    const [query, header, odd] = gen.requests;
    expect(query.headers.get("cf-connecting-ip")).toBe(ip);
    expect(query.headers.get("referer")).toBe("my-app");
    expect(header.headers.get("referer")).toBe("https://site.example/page");
    // A value no header can carry is left out, and the generation still runs
    expect(odd.headers.get("referer")).toBeNull();
    expect(odd.headers.get("authorization")).toBe("Bearer test-gen-key");
});

test("a model that only runs on enter gets gen's 403 before the free limit, with no gen call", async () => {
    const gen = recordingGen();
    const ip = nextIp();
    for (const model of ["kontext", "seedream", "nanobanana"]) {
        const { response, text } = await call(
            `/prompt/migration-probe-blocked?model=${model}`,
            { ip, testEnv: gen.testEnv },
        );

        expect(response.status, model).toBe(403);
        const body = JSON.parse(text);
        expect(body.error.code, model).toBe("FORBIDDEN");
        expect(body.error.message, model).toBe(
            `${model} isn't part of the Classic API. Use it with a Pollinations API key at https://enter.pollinations.ai/?ref=image`,
        );
    }
    expect(gen.requests).toHaveLength(0);
    expect(await alarmOf(ip)).toBeNull();
});

test("a malformed % gets the VM's 500: urldecode's -1 failed its cache key", async () => {
    const gen = recordingGen();
    const { response, text } = await call("/prompt/bad%E0%A4-x", {
        testEnv: gen.testEnv,
    });

    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toMatchObject({
        error: "Internal Server Error",
        message: "prompt.replaceAll is not a function",
        debug: null,
        timingInfo: [],
        requestParameters: { prompt: -1 },
        queueInfo: null,
    });
    expect(gen.requests).toHaveLength(0);
});

const AT_CAPACITY =
    "The Classic API is at its limit right now. Retry after 10s, or get full access to every model with a Pollinations API key at https://enter.pollinations.ai/?ref=image";
const OUR_FAULT =
    "Something went wrong on our side. Please try again, or use every model with a Pollinations API key at https://enter.pollinations.ai/?ref=image";

test("gen's failures get gen's error body and are not stored: 503 when gen is busy, 500 when the fault is ours", async () => {
    for (const [prompt, status, code, message] of [
        ["gen:503", 503, "SERVICE_UNAVAILABLE", AT_CAPACITY],
        ["gen:429", 503, "SERVICE_UNAVAILABLE", AT_CAPACITY],
        ["gen:html", 500, "INTERNAL_ERROR", OUR_FAULT],
        ["gen:empty", 500, "INTERNAL_ERROR", OUR_FAULT],
    ] as const) {
        const { response, text } = await call(`/prompt/${prompt}?seed=1`);

        expect(response.status, prompt).toBe(status);
        expect(response.headers.get("retry-after"), prompt).toBe(
            status === 503 ? "10" : null,
        );
        const body = JSON.parse(text);
        expect(body, prompt).toEqual({
            status,
            success: false,
            error: {
                code,
                message,
                timestamp: body.error.timestamp,
                fixUrl: "https://enter.pollinations.ai/?ref=image",
            },
        });
        expect(await storedAt(`/prompt/${prompt}?seed=1`), prompt).toBeNull();
    }
});

test("an <img> gets the card for each failure and refusal, at its size, with the answer's status", async () => {
    const img = {
        accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    };
    for (const [path, status] of [
        ["/prompt/gen:503?width=640&height=360", 503],
        ["/prompt/gen:empty?width=640&height=360", 500],
        ["/prompt/gen:400?width=640&height=360", 400],
        ["/prompt/x?model=kontext&width=640&height=360", 403],
    ] as const) {
        const { response, bytes } = await call(path, { headers: img });

        expect(response.status, path).toBe(status);
        expect(response.headers.get("content-type"), path).toBe("image/jpeg");
        const card = PhotonImage.new_from_byteslice(bytes);
        expect([card.get_width(), card.get_height()], path).toEqual([640, 360]);
        card.free();
        expect(await storedAt(path), path).toBeNull();
    }
});

test("a card stays within 2048 px a side, whatever size the URL asks for", async () => {
    const img = { accept: "image/*" };
    for (const [query, size] of [
        ["width=-1000000000&height=1000000000", [1024, 2048]],
        ["width=0&height=0", [1024, 1024]],
        ["width=5000&height=100", [2048, 100]],
    ] as const) {
        const { bytes } = await call(`/prompt/gen:503?${query}`, {
            headers: img,
        });
        const card = PhotonImage.new_from_byteslice(bytes);
        expect([card.get_width(), card.get_height()], query).toEqual(size);
        card.free();
    }
});

test("a gen refusal the caller can fix gets gen's own answer, and is not stored", async () => {
    const { response, text } = await call("/prompt/gen:400?seed=1");

    expect(response.status).toBe(400);
    expect(JSON.parse(text)).toEqual({ error: "gen answered 400" });
    expect(await storedAt("/prompt/gen:400?seed=1")).toBeNull();
});

test("the VM's other routes: models, about, crossdomain, register, .well-known and 404s", async () => {
    const NO_STORE = {
        "content-type": "application/json",
        "cache-control":
            "no-store, no-cache, must-revalidate, proxy-revalidate",
        pragma: "no-cache",
        expires: "0",
    };
    const models = await call("/models");
    expect(models.text).toBe('["sana"]');
    expect(Object.fromEntries(models.response.headers)).toMatchObject({
        ...NO_STORE,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "x-powered-by": "Pollinations.AI",
    });
    expect(JSON.parse((await call("/about")).text)).toEqual([
        { name: "sana", tier: "seed", enhance: true, maxSideLength: 768 },
        { name: "kontext", tier: "nectar", enhance: true, maxSideLength: 1024 },
        {
            name: "seedream",
            tier: "nectar",
            enhance: false,
            maxSideLength: 4096,
        },
        {
            name: "nanobanana",
            tier: "nectar",
            enhance: false,
            maxSideLength: 2048,
        },
    ]);
    const xml = await call("/crossdomain.xml", { method: "POST" });
    expect(xml.response.headers.get("content-type")).toBe("application/xml");
    expect(xml.text).toContain(
        '<allow-access-from domain="*" secure="false"/>',
    );

    // Changed: no GPU server registers here any more
    const listed = await call("/register");
    expect([listed.response.status, listed.text]).toEqual([200, "[]"]);
    expect(Object.fromEntries(listed.response.headers)).toMatchObject(NO_STORE);
    const registered = await call("/register", {
        method: "POST",
        headers: { "x-backend-token": "anything" },
        body: '{"url":"http://gpu"}',
    });
    expect([registered.response.status, registered.text]).toEqual([
        403,
        '{"success":false,"message":"Unauthorized"}',
    ]);
    const other = await call("/register", { method: "PUT" });
    expect(other.text).toBe('{"success":false,"message":"Method not allowed"}');

    // preMiddleware's 404 for paths kept as they were; the acme token too
    for (const [path, method, shown] of [
        [
            "/.well-known/acme-challenge/w7JbAPtwFN_ntyNHudgKYyaZ7qiesTl4LgFa4fBr1DuEL_Hyd4O3hdIviSop1S3G",
            "GET",
            "/.well-known/acme-challenge/w7JbAPtwFN_ntyNHudgKYyaZ7qiesTl4LgFa4fBr1DuEL_Hyd4O3hdIviSop1S3G",
        ],
        ["/models/", "GET", "/models/"],
        // Changed: the public feed is gone
        ["/feed?past_results=20", "GET", "/feed"],
        // Changed: browsers ask for it, and it made an image for "favicon.ico"
        ["/favicon.ico", "GET", "/favicon.ico"],
        ["/delete/prompt/it's^", "GET", "/delete/prompt/it%27s%5E"],
    ]) {
        const { response, text } = await call(path, { method });
        expect(response.status, path).toBe(404);
        expect(JSON.parse(text), path).toEqual({
            error: "Not Found",
            message: "The requested endpoint was not found",
            path: shown,
        });
        expect(response.headers.get("content-type"), path).toBe(
            "application/json",
        );
    }
});

// Changed: anyone could delete any stored image, so the route is gone
test("DELETE /delete/prompt/:prompt answers the 404 and keeps the stored image", async () => {
    await call("/prompt/to%20keep");
    expect(await storedAt("/prompt/to%20keep")).not.toBeNull();

    const { response, text } = await call("/delete/prompt/to%20keep", {
        method: "DELETE",
    });

    expect(response.status).toBe(404);
    expect(JSON.parse(text)).toEqual({
        error: "Not Found",
        message: "The requested endpoint was not found",
        path: "/delete/prompt/to%20keep",
    });
    expect(await storedAt("/prompt/to%20keep")).not.toBeNull();
});

test("other paths generate as /prompt{path}, uncached and without X-Cache", async () => {
    const gen = recordingGen();
    for (const [path, prompt] of [
        ["/prompt/a/b", "a/b"],
        ["/", "random_prompt"],
        ["/promptless", "random_prompt"],
    ]) {
        const { response } = await call(path, { testEnv: gen.testEnv });
        expect(response.status, path).toBe(200);
        expect(response.headers.get("x-cache"), path).toBeNull();
        expect(response.headers.get("content-disposition"), path).toBe(
            `inline; filename="${prompt === "a/b" ? "ab" : prompt.replace(" ", "-").replace("_", "")}.jpg"`,
        );
        expect(gen.requests.at(-1).url, path).toContain(
            `/image/${encodeURIComponent(prompt)}?`,
        );
    }
});

test.each([
    ["/prompt/alias%20cat?seed=7&width=256", "/alias%20cat?width=256&seed=7"],
    ["/alias%20fox?seed=7&width=256", "/prompt/alias%20fox?width=256&seed=7"],
])("shares the cached image from %s with %s", async (first, repeat) => {
    const gen = recordingGen();
    const ip = nextIp();
    const initial = await call(first, { ip, testEnv: gen.testEnv });
    const hit = await call(repeat, { ip, testEnv: gen.testEnv });
    expect(initial.response.status).toBe(200);
    expect(initial.response.headers.get("x-cache")).toBe("MISS");
    expect(hit.response.status).toBe(200);
    expect(hit.response.headers.get("x-cache")).toBe("HIT");
    expect(hit.bytes).toEqual(initial.bytes);
    expect(gen.requests).toHaveLength(1);
});

test("a shorthand cache hit renews an aged image and a 30-day-old image misses", async () => {
    const path = "/prompt/cache%20retention";
    const gen = recordingGen();
    const options = { testEnv: gen.testEnv };
    const initial = await call(path, options);
    const original = await storedAt(path);
    assert(original);
    const day = 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, "now");
    try {
        await clock.withImplementation(
            () => original.uploaded.getTime() + 15 * day,
            async () => {
                const hit = await call("/cache%20retention", options);
                expect(hit.response.headers.get("x-cache")).toBe("HIT");
                expect(hit.bytes).toEqual(initial.bytes);
                expect(gen.requests).toHaveLength(1);
            },
        );
        const renewed = await storedAt(path);
        assert(renewed);
        expect(renewed.version).not.toBe(original.version);
        expect(renewed.customMetadata).toEqual(original.customMetadata);

        await clock.withImplementation(
            () => renewed.uploaded.getTime() + 30 * day,
            async () => {
                const miss = await call(path, options);
                expect(miss.response.headers.get("x-cache")).toBe("MISS");
                expect(gen.requests).toHaveLength(2);
            },
        );
    } finally {
        clock.mockRestore();
    }
});

test("the method is ignored: a free POST generates and is stored", async () => {
    const { response } = await call("/prompt/posted", { method: "POST" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(await storedAt("/prompt/posted")).not.toBeNull();
});

test("Content-Disposition keeps the VM's file name rule", async () => {
    for (const [path, name] of [
        [
            "/prompt/Hello,%20World!%20%E2%9C%A8%20--test--",
            "hello-world-test.jpg",
        ],
        ["/prompt/%E2%9C%A8!!", "generated-image.jpg"],
    ]) {
        const { response } = await call(path);
        expect(response.headers.get("content-disposition"), path).toBe(
            `inline; filename="${name}"`,
        );
    }
});

test("a HEAD miss is not stored, so the next GET returns the full image", async () => {
    const head = await call("/prompt/head%20then%20get", { method: "HEAD" });
    expect(head.response.status).toBe(200);
    expect(head.response.headers.get("content-type")).toBe("image/jpeg");
    expect(head.bytes.byteLength).toBe(0);
    expect(await storedAt("/prompt/head%20then%20get")).toBeNull();

    // The HEAD booked this IP's slot, as on the VM; another IP gets the image
    const get = await call("/prompt/head%20then%20get");
    expect(get.response.headers.get("x-cache")).toBe("MISS");
    expect(get.bytes.byteLength).toBeGreaterThan(1000);
    const hit = await call("/prompt/head%20then%20get");
    expect(hit.response.headers.get("x-cache")).toBe("HIT");
    expect(hit.bytes).toEqual(get.bytes);
});

test("the IP is released when the generation succeeds, fails or throws", async () => {
    const completed = nextIp();
    await call("/prompt/released%20after%20success", { ip: completed });
    expect(await released(completed)).toBe(true);

    const failed = nextIp();
    const failure = await call("/prompt/gen:503", { ip: failed });
    expect(failure.response.status).toBe(503);
    expect(await released(failed)).toBe(true);

    const threw = nextIp();
    const throwing = {
        ...env,
        GEN: {
            fetch: async () => {
                throw new Error("gen unreachable");
            },
        },
    };
    const thrown = await call("/prompt/gen%20throws", {
        ip: threw,
        testEnv: throwing,
    });
    expect(thrown.response.status).toBe(500);
    expect(JSON.parse(thrown.text).error.code).toBe("INTERNAL_ERROR");
    expect(await released(threw)).toBe(true);
});

test("without every WEFT_* value the paywall is off: a running generation gives a 429, spacing waits", async () => {
    const off = { ...env, WEFT_SELLER_API_KEY: undefined };
    const ip = await limitedIp();

    // An <img> gets the card of a running image
    const img = await call("/prompt/weft%20off%20img", {
        ip,
        testEnv: off,
        headers: { accept: "image/avif,image/webp,image/*,*/*;q=0.8" },
    });
    expect(img.response.status).toBe(429);
    expect(img.response.headers.get("content-type")).toBe("image/jpeg");

    const held = await call("/prompt/weft%20off", { ip, testEnv: off });

    expect(held.response.status).toBe(429);
    const body = JSON.parse(held.text);
    expect(body.error.code).toBe("RATE_LIMITED");
    expect(body.error.message).toBe(
        "Your previous image is still being made. The Classic API makes 1 image at a time per network. Wait for it to finish, or make images in parallel with a Pollinations API key at https://enter.pollinations.ai/?ref=image",
    );

    // The last free generation started 44.8 s ago and has ended
    const spaced = nextIp();
    await runInDurableObject(
        env.IP_SLOT.getByName(slotKey(spaced)),
        (_slot, state) => state.storage.setAlarm(Date.now() + 200),
    );
    const waited = await call("/prompt/weft%20off%20waits", {
        ip: spaced,
        testEnv: off,
    });
    expect(waited.response.status).toBe(200);
    expect(waited.response.headers.get("content-type")).toBe("image/jpeg");
});

test.each([
    ["GET", "application/json"],
    ["GET", "image/*"],
    ["HEAD", "application/json"],
])(
    "a limiter failure returns 503 without calling gen or releasing a slot (%s, %s)",
    async (method, accept) => {
        const gen = recordingGen();
        const calls: string[] = [];
        const failing = {
            getByName: () => ({
                take: async () => {
                    calls.push("take");
                    throw new Error("IpSlot RPC failed");
                },
                release: async () => calls.push("release"),
            }),
        };
        const path = `/prompt/limiter%20down%20${method}%20${encodeURIComponent(accept)}`;
        const { response, text } = await call(path, {
            method,
            headers: { accept },
            testEnv: { ...gen.testEnv, IP_SLOT: failing },
        });

        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("10");
        expect(gen.requests).toHaveLength(0);
        expect(calls).toEqual(["take"]);
        expect(await storedAt(path)).toBeNull();
        if (accept === "image/*") {
            expect(response.headers.get("content-type")).toBe("image/jpeg");
            expect(response.headers.get("cache-control")).toBe("no-store");
        } else if (method === "GET") {
            expect(JSON.parse(text)).toMatchObject({
                status: 503,
                error: { code: "SERVICE_UNAVAILABLE", message: AT_CAPACITY },
            });
        }
    },
);

test("an exception on a miss path is Hono's 500", async () => {
    // A side past 2^53 threw outside the VM's try (and crashed it)
    const huge = await call("/prompt/huge?width=9007199254740993");
    expect(huge.response.status).toBe(500);
    expect(huge.text).toBe("Internal Server Error");
});

test("a browser's /favicon.ico calls no gen and leaves the free image", async () => {
    const gen = recordingGen();
    const ip = nextIp();
    const { response } = await call("/favicon.ico", {
        ip,
        testEnv: gen.testEnv,
    });

    expect(response.status).toBe(404);
    expect(gen.requests).toHaveLength(0);
    expect(await alarmOf(ip)).toBeNull();
});

test("a browser gets the page of gen's failure in place of its JSON", async () => {
    const { response, text } = await call("/prompt/gen:503?seed=2", {
        headers: {
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("10");
    expect(response.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
    );
    expect(text).toContain("Busy right now");
    expect(text).toContain("Get unlimited images, free to start");
    expect(text).not.toContain("{{");
});

test("search engines get robots.txt and browsers on / get the website", async () => {
    const gen = recordingGen();
    const robots = await call("/robots.txt", { testEnv: gen.testEnv });
    expect(robots.response.status).toBe(200);
    expect(robots.text).toBe("User-agent: *\nAllow: /$\nDisallow: /\n");

    for (const [accept, mode] of [
        // Googlebot
        ["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"],
        // Chrome page load lists images as preferred as HTML
        [
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "navigate",
        ],
    ]) {
        const page = await call("/", {
            headers: { accept, ...(mode && { "sec-fetch-mode": mode }) },
            testEnv: gen.testEnv,
        });
        expect(page.response.status, accept).toBe(301);
        expect(page.response.headers.get("location")).toBe(
            "https://pollinations.ai/",
        );
        expect(page.response.headers.get("cache-control")).toBe("no-store");
        expect(page.response.headers.get("vary")).toContain("Accept");
    }
    expect(gen.requests).toHaveLength(0);
});

test("/ keeps its image for <img>, SDKs and HTML at q=0, uncached", async () => {
    for (const accept of [
        "image/avif,image/webp,image/*,*/*;q=0.8",
        "image/jpeg, text/html;q=0",
        "text/html;q=0, image/jpeg",
        "text/html;q=0.1, image/jpeg;q=1",
        // Java's HttpURLConnection default
        "text/html, image/gif, image/jpeg, *; q=.2, */*; q=.2",
    ]) {
        const { response } = await call("/", { headers: { accept } });
        expect(response.status, accept).not.toBe(301);
        expect(response.headers.get("cache-control"), accept).toBe("no-store");
        expect(response.headers.get("vary"), accept).toContain("Accept");
    }
});

test("only the exact /robots.txt is the robots file", async () => {
    const gen = recordingGen();
    await call("/robots.txt/cat", { testEnv: gen.testEnv });
    expect(gen.requests).toHaveLength(1);
});
