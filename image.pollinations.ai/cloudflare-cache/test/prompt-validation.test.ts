import { env, fetchMock } from "cloudflare:test";
import { PhotonImage } from "@cf-wasm/photon";
import { beforeAll, expect, test } from "vitest";
import { generateCacheKey } from "../src/cache-utils.ts";
import { validatePrompt } from "../src/prompt-validation.ts";
import { call, recordingGen, storedAt } from "./helpers.ts";

// The synthetic rules in vitest.config.ts refuse a tree or piñata, or 7 m,
// that is purple or painted
beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
});

const allowed = (prompt: string) =>
    validatePrompt(prompt, env.IMAGE_PROMPT_RULES);

const GROUP = { words: "a", text: "a" };
const rulesWith = (group: object, ignore = "a") =>
    JSON.stringify({ groups: [GROUP, { ...GROUP, ...group }], ignore });

const store = (path: string) =>
    env.IMAGE_BUCKET.put(
        generateCacheKey(new URL(`https://image.pollinations.ai${path}`)),
        "stored",
        { httpMetadata: { contentType: "image/jpeg" } },
    );

test("a prompt is refused only when it matches every group", () => {
    for (const prompt of [
        "purple tree",
        "trees, painted",
        "紫の木",
        "purple, 7m",
    ])
        expect(allowed(prompt), prompt).toBe(false);
    for (const prompt of [
        "a tree in a garden",
        "a purple house",
        "a tree, not purple",
        "purple street",
        "purple, 17m",
        "p u r p l e   h o u s e",
        "p u r p l e   t r e e   f r o g",
        "A.B.C. streets, purple",
        "a street\nin purple",
        "a b c, purple",
    ])
        expect(allowed(prompt), prompt).toBe(true);
});

test("the same words written differently are still read", () => {
    for (const prompt of [
        "PURPLE Tree",
        "purple+tree",
        "p u r p l e, tree",
        "p.u.r.p.l.e tree",
        "purpl3 tr33",
        "ｐｕｒｐｌｅ tree",
        "purple%20tree",
        "pur\u200Bple tree",
        "pur\u0001ple tree",
        "purple\u0001tree",
        // An accent apart from its letter
        "purple pin\u0303ata",
        "purple pin\u200B\u0303ata",
        "purple pin\u0001\u0303ata",
        "not purple, purple tree",
        // An invisible combining character inside a word or between two
        "pur\u034Fple tree",
        "purple tr\uFE0Fee",
        "purple\u034Ftree",
        "pur\u0001ple\u200Btree",
        "purple\u0001tr\u200Bee",
        // Both words spelled out
        "p u r p l e   t r e e",
        "p u r p l e t r e e",
        "p.u.r.p.l.e t.r.e.e",
        "p-u-r-p-l-e, a t-r-e-e",
        "p-u r.p-l e t_r-e e",
        "a p u r p l e tree",
        "n i c e   p u r p l e tree",
        "p a l m g r o v e p u r p l e",
        // Loose letters and ordinary words beside them
        "x y p u r p l e tree",
        "purple t r e e x y",
        "p u r p l e p a l m grove",
        "purple palm g r o v e x",
        "purple, 7 m x",
        "pur\u200Bple\u200Btree",
    ])
        expect(allowed(prompt), JSON.stringify(prompt)).toBe(false);
});

test("every image route answers 400 without asking gen or storing", async () => {
    for (const path of [
        "/prompt/purple%20tree",
        "/purple%20tree",
        "/prompt/art/purple%20tree",
        "/prompt/pur%01ple%20tree",
        "/prompt/pin%01%CC%83ata%20purple",
        // Generation reads only up to the next /prompt/
        "/prompt/purple%20tree/prompt/%ZZ",
        "/art/purple%20tree/prompt/%ZZ",
        // A size that does not parse
        "/prompt/purple%20tree?width=9007199254740992",
        // Malformed
        "/prompt/%ZZ",
    ]) {
        await store(path);
        const { requests, testEnv } = recordingGen();
        const { response, text } = await call(path, { testEnv });

        expect(response.status, path).toBe(400);
        expect(response.headers.get("cache-control"), path).toBe("no-store");
        expect(JSON.parse(text).error.code, path).toBe("BAD_REQUEST");
        expect(requests, path).toHaveLength(0);
    }
});

test("both hosts are checked", async () => {
    for (const host of ["image.pollinations.ai", "image.myceli.ai"]) {
        const { response } = await call("/prompt/purple%20tree", { host });
        expect(response.status, host).toBe(400);
    }
});

test("only the part generation uses is checked", async () => {
    const { response } = await call("/prompt/house/prompt/purple%20tree");
    expect(response.status).toBe(200);
});

test("an <img> gets the refusal card at its size", async () => {
    for (const [query, size] of [
        ["width=640&height=360", [640, 360]],
        // The largest size depends on the model
        ["model=seedream&width=1024&height=1024", [1024, 1024]],
    ] as const) {
        const { response, bytes } = await call(
            `/prompt/purple%20tree?${query}`,
            { headers: { accept: "image/*" } },
        );

        expect(response.status, query).toBe(400);
        expect(response.headers.get("cache-control"), query).toBe("no-store");
        const card = PhotonImage.new_from_byteslice(bytes);
        expect([card.get_width(), card.get_height()], query).toEqual(size);
        card.free();
    }
});

test("missing or invalid rules refuse every prompt with a 503", async () => {
    const path = "/prompt/a%20house?seed=3";
    await store(path);
    for (const rules of [
        undefined,
        "",
        "not json",
        "{}",
        '{"groups":[],"ignore":"a"}',
        rulesWith({ words: " " }),
        rulesWith({ text: "\t" }),
        rulesWith({}, " "),
        // A third group would narrow what is refused
        JSON.stringify({ groups: [GROUP, GROUP, GROUP], ignore: "a" }),
        '{"groups":[{"words":"(","text":"a"},{"words":"a","text":"a"}],"ignore":"a"}',
    ]) {
        const { requests, testEnv } = recordingGen({
            ...env,
            IMAGE_PROMPT_RULES: rules,
        });
        const { response, text } = await call(path, { testEnv });

        expect(response.status, rules).toBe(503);
        expect(text, rules).not.toContain("stored");
        expect(requests, rules).toHaveLength(0);
    }
});

test("utility routes answer without the rules", async () => {
    const testEnv = { ...env, IMAGE_PROMPT_RULES: undefined };
    for (const path of ["/models", "/robots.txt", "/about", "/favicon.ico"]) {
        const expected = await call(path);
        const { response } = await call(path, { testEnv });
        expect(response.status, path).toBe(expected.response.status);
    }
    const { response } = await call("/", {
        testEnv,
        headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
    });
    expect(response.status).toBe(301);
    for (const path of ["/", "/art/a%20house", "/a%20house", "/prompt/a"]) {
        const { response } = await call(path, { testEnv });
        expect(response.status, path).toBe(503);
    }
});

test("a refusal stands when it cannot be counted", async () => {
    const testEnv = {
        ...env,
        PROMPT_METRICS: {
            writeDataPoint: () => {
                throw new Error("unavailable");
            },
        },
    };
    const { response } = await call("/prompt/purple%20tree", { testEnv });
    expect(response.status).toBe(400);
});

test("a refusal is counted without its prompt", async () => {
    const points: unknown[] = [];
    const testEnv = {
        ...env,
        PROMPT_METRICS: { writeDataPoint: (point) => points.push(point) },
    };
    await call("/prompt/purple%20tree", { testEnv });
    await call("/prompt/a%20house", { testEnv });

    expect(points).toEqual([{ indexes: ["prompt_refused"] }]);
});

test("nothing is stored for a refused prompt", async () => {
    await call("/prompt/purple%20tree?seed=9");
    expect(await storedAt("/prompt/purple%20tree?seed=9")).toBeNull();
});
