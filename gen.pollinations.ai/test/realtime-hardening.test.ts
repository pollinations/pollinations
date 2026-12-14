import { describe, expect, it } from "vitest";
import {
    MAX_SCRIBE_CHUNK_BASE64_CHARS,
    MAX_SCRIBE_QUEUE_BYTES,
    MAX_SCRIBE_QUEUE_FRAMES,
    REALTIME_DISCONNECT_DRAIN_MS,
    REALTIME_HANDSHAKE_TIMEOUT_MS,
} from "../src/routes/realtime.ts";

describe("realtime.ts disconnect drain, Scribe queue caps, and handshake timeouts", () => {
    it("configures a bounded disconnect drain window and handshake timeout", () => {
        expect(REALTIME_DISCONNECT_DRAIN_MS).toBe(15_000);
        expect(REALTIME_HANDSHAKE_TIMEOUT_MS).toBe(10_000);
    });

    it("caps Scribe audio chunk size, queue frames, and queue bytes", () => {
        expect(MAX_SCRIBE_CHUNK_BASE64_CHARS).toBe(1_400_000);
        expect(MAX_SCRIBE_QUEUE_FRAMES).toBe(512);
        expect(MAX_SCRIBE_QUEUE_BYTES).toBe(8 * 1024 * 1024);
    });
});
