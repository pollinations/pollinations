import { expect, test } from "vitest";
import {
    readResponseBytes,
    readResponsePrefix,
    readResponseText,
} from "./response-bytes.ts";

function oversizedBody() {
    let cancelled = false;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(100));
        },
        cancel() {
            cancelled = true;
        },
    });
    return { body, cancelled: () => cancelled };
}

test("an oversized streamed body is cancelled before the error", async () => {
    const { body, cancelled } = oversizedBody();
    await expect(
        readResponseBytes(new Response(body), 10, (n) => new Error(`too ${n}`)),
    ).rejects.toThrow("too 100");
    expect(cancelled()).toBe(true);
});

test("an oversized declared body is cancelled before the error", async () => {
    const { body, cancelled } = oversizedBody();
    const response = new Response(body, {
        headers: { "content-length": "100" },
    });
    await expect(
        readResponseText(response, 10, (n) => new Error(`too ${n}`)),
    ).rejects.toThrow("too 100");
    expect(cancelled()).toBe(true);
});

test("a body within the limit is read as text", async () => {
    const response = new Response("hello");
    expect(
        await readResponseText(response, 10, () => new Error("too large")),
    ).toBe("hello");
});

test("a prefix read keeps the leading bytes and cancels the rest", async () => {
    let cancelled = false;
    const body = new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.enqueue(new Uint8Array([4, 5, 6]));
        },
        cancel() {
            cancelled = true;
        },
    });
    // A declared size beyond the prefix is not an error.
    const response = new Response(body, {
        headers: { "content-length": "100000000" },
    });
    expect(await readResponsePrefix(response, 4)).toEqual(
        new Uint8Array([1, 2, 3, 4]),
    );
    expect(cancelled).toBe(true);
});

test("a prefix read returns a short body whole", async () => {
    expect(
        await readResponsePrefix(new Response(new Uint8Array([7, 8])), 4),
    ).toEqual(new Uint8Array([7, 8]));
});
