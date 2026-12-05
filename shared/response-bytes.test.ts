import { expect, test } from "vitest";
import { readResponseBytes, readResponseText } from "./response-bytes.ts";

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
