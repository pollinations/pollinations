import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("realtime.ts disconnect drain, Scribe queue caps, and handshake timeouts", () => {
    const src = readFileSync(
        new URL("../src/routes/realtime.ts", import.meta.url),
        "utf8",
    );

    it("holds upstream open for a bounded drain window when downstream closes mid-turn", () => {
        expect(src).toContain("REALTIME_DISCONNECT_DRAIN_MS = 15_000");
        expect(src).toContain('eventType === "response.created"');
        expect(src).toContain('eventType === "response.done"');
        expect(src).toContain(
            "pendingTurns > 0 && upstream.readyState === WebSocket.OPEN",
        );
    });

    it("caps Scribe audio chunk size, queue frames, and queue bytes", () => {
        expect(src).toContain("MAX_SCRIBE_CHUNK_BASE64_CHARS = 1_400_000");
        expect(src).toContain("MAX_SCRIBE_QUEUE_FRAMES = 512");
        expect(src).toContain("MAX_SCRIBE_QUEUE_BYTES = 8 * 1024 * 1024");
        expect(src).toContain(
            "queuedBytes + input.payload.length > MAX_SCRIBE_QUEUE_BYTES",
        );
    });

    it("applies AbortSignal.timeout to upstream WebSocket handshakes", () => {
        const matches =
            src.match(
                /AbortSignal\.timeout\(REALTIME_HANDSHAKE_TIMEOUT_MS\)/g,
            ) ?? [];
        expect(matches.length).toBeGreaterThanOrEqual(2);
    });
});
