import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { embeddingTools } from "../src/services/embeddingService.js";

const [, , inputSchema] = embeddingTools.find(
    ([name]) => name === "createEmbeddings",
);
const schema = z.object(inputSchema);

test("createEmbeddings rejects empty inputs before contacting Gen", () => {
    for (const input of [
        "",
        [],
        [""],
        ["valid", ""],
        { type: "text", text: "" },
    ]) {
        assert.equal(schema.safeParse({ input }).success, false);
    }
    assert.equal(
        schema.safeParse({ input: "valid", model: "" }).success,
        false,
    );
});

test("createEmbeddings accepts only supported audio container names", () => {
    for (const format of [
        "mp3",
        "mpeg",
        "wav",
        "x-wav",
        "aiff",
        "aac",
        "ogg",
        "oga",
        "flac",
        "mp4",
        "m4a",
        "webm",
        "opus",
        "unknown",
        "",
    ]) {
        const input = {
            type: "input_audio",
            input_audio: { data: "AA==", format },
        };
        assert.equal(
            schema.safeParse({ input }).success,
            format !== "unknown" && format !== "",
        );
    }
});

test("createEmbeddings retains valid text and multimodal inputs", () => {
    for (const input of [
        "hello",
        ["hello", "world"],
        Array(32).fill("hello"),
        { type: "text", text: "hello" },
        [
            { type: "text", text: "hello" },
            {
                type: "image_url",
                image_url: { url: "https://example.test/a.png" },
            },
        ],
    ]) {
        assert.equal(schema.safeParse({ input }).success, true);
    }
    assert.equal(
        schema.safeParse({ input: Array(33).fill("hello") }).success,
        false,
    );
});
