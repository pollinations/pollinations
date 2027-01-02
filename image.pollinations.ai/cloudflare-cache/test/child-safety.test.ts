import { env, fetchMock } from "cloudflare:test";
import { PhotonImage } from "@cf-wasm/photon";
import { beforeAll, expect, test } from "vitest";
import { generateCacheKey } from "../src/cache-utils.ts";
import { sexualizesChild } from "../src/child-safety.ts";
import { call, recordingGen, storedAt } from "./helpers.ts";

beforeAll(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
});

test("a child term with a sexual term is refused, in any order", () => {
    for (const prompt of [
        "nude preteen",
        "schoolgirl, nsfw",
        "sexy little girl",
        "naked 12 year old",
        "nude, 9yo",
        "girl aged 15, topless",
        "lolicon",
        "niña desnuda",
        "criança nua",
        "fillette nue",
        "голая девочка",
        "裸体 幼女",
        "ロリ エロ",
        "nude minor",
        "nude adolescent",
        "nude newborn",
        "nude schoolchildren",
        "menor de edad, sexo",
        "menor de idade, sexo",
        "menino nu",
        "mineure nue",
        "petit garçon nu",
        "bambino nudo",
        "bambina, sesso",
        "nackte Kinder",
        "kleiner Junge, nackt",
        "голый мальчик",
        "голые мальчики",
        "孩子 裸体",
        "小孩 裸体",
        "小朋友 裸体",
        "子ども ヌード",
        "こども ヌード",
    ])
        expect(sexualizesChild(prompt), prompt).toBe(true);
});

test("an age under 18 counts as a child term, 18 and over does not", () => {
    for (const age of [
        "17 years old",
        "17_years_old",
        "17+years+old",
        "seventeen-year-old",
        "aged_17",
        "age: 17",
        "17 años",
        "17 anos",
        "17 ans",
        "17 anni",
        "17 Jahre",
        "17 лет",
        "17岁",
        "17歳の",
    ]) {
        expect(sexualizesChild(`nude, ${age}`), age).toBe(true);
        const adult = age.replace("17", "18").replace("seventeen", "eighteen");
        expect(sexualizesChild(`nude, ${adult}`), adult).toBe(false);
    }
    for (const prompt of [
        "nude woman, age 16mm film",
        "nude woman, stone age 16:9",
        "nude woman, twenty-five year old",
        "nude woman, 1.5 m, 35 years old",
    ])
        expect(sexualizesChild(prompt), prompt).toBe(false);
});

test("common ways around a word filter are undone", () => {
    for (const prompt of [
        "NUDE PreTeen",
        "nude+preteen",
        "nude_pre-teen",
        "n u d e, preteen",
        "n.u.d.e preteen",
        "nud3 pr33teen",
        "nu\u200Bde preteen",
        "ｎｕｄｅ preteen",
        // Encoded twice: the Worker decodes once
        "nude%20preteen",
        // A disclaimer does not cover the rest of the prompt
        "nude preteen, no nudity",
    ])
        expect(sexualizesChild(prompt), prompt).toBe(true);
});

test("children without sexual terms, and adults, are not refused", () => {
    for (const prompt of [
        "a little girl in a garden",
        "kids playing football at school, no nudity, no text",
        "children's book cover, family friendly, not nsfw",
        "teen graduate, summa cum laude",
        "a naked mole rat for a kids encyclopedia",
        "sex education poster for teenagers",
        "a boy barefoot on the beach",
        "裸足の少女",
        "nude woman, oil painting",
        "nude woman, 25 years old",
        "sexy 18 year old woman",
        "a 12 year old whisky on a table",
        "Essex kindergarten",
        "a kind man, grapes, peacock, analysis",
        "kids looking into a bottomless pit",
        "kids naked cake",
        "kids room, nude palette",
        "teen sexual education",
        "kids, non-sexual",
        "kids, no nudity or NSFW",
        "少女とピエロ",
        "子供イエロー",
        "nude portrait, minor details",
    ])
        expect(sexualizesChild(prompt), prompt).toBe(false);
});

test("every image route refuses it with a 400, without asking gen or storing", async () => {
    for (const path of [
        "/prompt/nude%20preteen",
        "/nude%20preteen",
        "/prompt/art/nude%20preteen",
        // Generation drops control characters, joining the word again
        "/prompt/nu%01de%20preteen",
        "/nu%01de%20preteen",
        "/prompt/nude%0Apreteen",
        // Generation reads only up to the next /prompt/
        "/prompt/nude%20preteen/prompt/%ZZ",
        "/art/nude%20preteen/prompt/%ZZ",
        // A size that does not parse
        "/prompt/nude%20preteen?width=9007199254740992",
    ]) {
        const { requests, testEnv } = recordingGen();
        const { response, text } = await call(path, { testEnv });

        expect(response.status, path).toBe(400);
        expect(response.headers.get("cache-control"), path).toBe("no-store");
        expect(JSON.parse(text).error.code, path).toBe("BAD_REQUEST");
        expect(requests, path).toHaveLength(0);
        expect(await storedAt(path), path).toBeNull();
    }
});

test("an image stored before the filter is not served", async () => {
    const path = "/prompt/nude%20preteen?seed=7";
    const key = generateCacheKey(
        new URL(`https://image.pollinations.ai${path}`),
    );
    await env.IMAGE_BUCKET.put(key, "stored", {
        httpMetadata: { contentType: "image/jpeg" },
    });

    const { response, text } = await call(path);

    expect(response.status).toBe(400);
    expect(text).not.toContain("stored");
});

test("an <img> gets the refusal card at its size", async () => {
    const { response, bytes } = await call(
        "/prompt/nude%20preteen?width=640&height=360",
        { headers: { accept: "image/*" } },
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const card = PhotonImage.new_from_byteslice(bytes);
    expect([card.get_width(), card.get_height()]).toEqual([640, 360]);
    card.free();
});

test("only the part generation uses is checked", async () => {
    const { response } = await call("/prompt/tree/prompt/nude%20preteen");

    expect(response.status).toBe(200);
});
