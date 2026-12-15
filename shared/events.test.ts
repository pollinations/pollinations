import type { Logger } from "@logtape/logtape";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendToTinybird } from "./events.ts";
import type { TinybirdEvent } from "./schemas/generation-event.ts";

const fakeEvent = {
    timestamp: "2026-12-12T00:00:00.000Z",
    eventType: "generate.text",
} as TinybirdEvent;

const makeLog = () => ({ error: vi.fn(), warn: vi.fn() }) as unknown as Logger;

describe("sendToTinybird", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("sends the event with a fetch deadline and no redirect following", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(new Response("ok"));

        await sendToTinybird(
            fakeEvent,
            "https://tinybird.test/v0/events?name=generation_event_v2",
            "test_tinybird_token",
            makeLog(),
        );

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        const [url, init] = fetchSpy.mock.calls[0] as unknown as [
            string,
            RequestInit,
        ];
        expect(url).toBe(
            "https://tinybird.test/v0/events?name=generation_event_v2",
        );
        // The ingest fetch carries a credential and is env-configured: it
        // must be deadlined and must never follow redirects (Workers fetch
        // supports "manual", which surfaces the 3xx as a non-ok response).
        expect(init.redirect).toBe("manual");
        expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it("cancels the unused success body so the socket is released", async () => {
        let cancelled = false;
        const stream = new ReadableStream({
            start() {},
            cancel() {
                cancelled = true;
            },
        });
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(stream, { status: 200 }),
        );

        await sendToTinybird(
            fakeEvent,
            "https://tinybird.test/v0/events?name=generation_event_v2",
            "test_tinybird_token",
            makeLog(),
        );

        await vi.waitFor(() => expect(cancelled).toBe(true));
    });

    it("reads small non-OK bodies verbatim into the log", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response("invalid token", { status: 401 }),
        );
        const log = makeLog();

        await sendToTinybird(
            fakeEvent,
            "https://tinybird.test/v0/events?name=generation_event_v2",
            "test_tinybird_token",
            log,
        );

        const call = log.error.mock.calls.find(([template]) =>
            String(template).includes("Tinybird API error"),
        );
        expect(call).toBeDefined();
        expect(call?.[1]).toMatchObject({
            status: 401,
            error: "invalid token",
        });
    });

    it("caps the logged error body instead of buffering it unbounded", async () => {
        const huge = "x".repeat(64 * 1024);
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(huge, { status: 500 }),
        );
        const log = makeLog();

        await sendToTinybird(
            fakeEvent,
            "https://tinybird.test/v0/events?name=generation_event_v2",
            "test_tinybird_token",
            log,
        );

        const call = log.error.mock.calls.find(([template]) =>
            String(template).includes("Tinybird API error"),
        );
        expect(call).toBeDefined();
        const logged = (call?.[1] as { error: string } | undefined)?.error;
        // The over-cap read fails closed to a marker; the 64 KiB body is
        // never fully buffered into worker memory.
        expect(logged).toBe("(unreadable error body)");
        expect(logged.length).toBeLessThanOrEqual(16 * 1024);
    });
});
