import { getLogger } from "@logtape/logtape";
import { sendToTinybird } from "@shared/events.ts";
import type { TinybirdEvent } from "@shared/schemas/generation-event.ts";
import { createMockTinybird } from "@shared/test/mocks/tinybird.ts";
import { afterEach, expect, it, vi } from "vitest";

const log = getLogger(["test", "generation"]);
const url =
    "http://localhost:7181/v0/events?name=generation_event_v2&wait=true";
const event = {
    id: crypto.randomUUID(),
    startTime: new Date(1700000000123),
    tokenCountPromptImage: 0.25,
} as TinybirdEvent;

afterEach(() => {
    vi.restoreAllMocks();
});

it("returns the ingest receipt and finds only the same ID and start second", async () => {
    const tinybird = createMockTinybird();
    const handle = tinybird.handlerMap["localhost:7181"];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
        handle(new Request(input, init)),
    );
    const receipt = await sendToTinybird(event, url, "test", log);
    expect(await receipt?.json()).toEqual({
        successful_rows: 1,
        quarantined_rows: 0,
    });
    expect(tinybird.state.events[0].usagePromptImageUnits).toBe(0.25);
    expect(tinybird.state.events[0]).not.toHaveProperty(
        "tokenCountPromptImage",
    );
    const lookup = async (id: string, second: number) => {
        const response = await handle(
            new Request(
                `http://localhost:7181/v0/pipes/generation_event_recorded.json?event_id=${id}&start_time=${second}`,
            ),
        );
        return response.json();
    };
    expect(await lookup(event.id, 1700000000)).toEqual({
        data: [{ recorded: 1 }],
    });
    expect(await lookup(event.id, 1700000001)).toEqual({
        data: [{ recorded: 0 }],
    });
    expect(await lookup("other", 1700000000)).toEqual({
        data: [{ recorded: 0 }],
    });
});

it("distinguishes rejection from a missing response", async () => {
    vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockRejectedValueOnce(new Error("lost reply"));
    expect((await sendToTinybird(event, url, "test", log))?.status).toBe(403);
    expect(await sendToTinybird(event, url, "test", log)).toBeUndefined();
});
