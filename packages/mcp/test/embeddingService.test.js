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

test("createEmbeddings leaves audio format validation to Gen", () => {
    for (const format of ["mp3", "wav", "future-format"]) {
        const input = {
            type: "input_audio",
            input_audio: { data: "AA==", format },
        };
        assert.equal(schema.safeParse({ input }).success, true);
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

test("createEmbeddings validates dimensions", () => {
    for (const dimensions of [128, 256, 4096]) {
        assert.equal(
            schema.safeParse({ input: "hello", dimensions }).success,
            true,
        );
    }

    for (const dimensions of [127, 4097, 128.5, 0, -1]) {
        assert.equal(
            schema.safeParse({ input: "hello", dimensions }).success,
            false,
        );
    }
});

test("createEmbeddings validates configuration enums", () => {
    for (const task_type of [
        "SEMANTIC_SIMILARITY",
        "CLASSIFICATION",
        "CLUSTERING",
        "RETRIEVAL_DOCUMENT",
        "RETRIEVAL_QUERY",
        "CODE_RETRIEVAL_QUERY",
        "QUESTION_ANSWERING",
        "FACT_VERIFICATION",
    ]) {
        assert.equal(
            schema.safeParse({ input: "hello", task_type }).success,
            true,
        );
    }

    for (const input_type of ["query", "document"]) {
        assert.equal(
            schema.safeParse({ input: "hello", input_type }).success,
            true,
        );
    }

    for (const encoding_format of ["float", "base64"]) {
        assert.equal(
            schema.safeParse({ input: "hello", encoding_format }).success,
            true,
        );
    }

    for (const [field, value] of [
        ["task_type", "INVALID_TASK"],
        ["input_type", "invalid"],
        ["encoding_format", "json"],
    ]) {
        assert.equal(
            schema.safeParse({ input: "hello", [field]: value }).success,
            false,
        );
    }
});
