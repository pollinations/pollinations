import { afterEach, describe, expect, it, vi } from "vitest";
import { connectRealtime, realtimeUrl } from "./realtime.js";

/** The parts of a WebSocket the helper uses, driven by the test. */
class FakeSocket extends EventTarget {
    static last: FakeSocket | null = null;
    readyState = 0;
    sent: string[] = [];
    constructor(public url: string) {
        super();
        FakeSocket.last = this;
    }
    send(data: string) {
        this.sent.push(data);
    }
    close(code = 1000, reason = "") {
        this.readyState = 3;
        this.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
    }
    open() {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
    }
    receive(event: unknown) {
        this.dispatchEvent(
            Object.assign(new Event("message"), {
                data: JSON.stringify(event),
            }),
        );
    }
}

function socket(): FakeSocket {
    if (!FakeSocket.last) throw new Error("No socket was opened");
    return FakeSocket.last;
}

afterEach(() => {
    vi.unstubAllGlobals();
    FakeSocket.last = null;
});

describe("realtimeUrl", () => {
    it("puts the model and the key in the query string", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                model: "openai/gpt-realtime-2.1",
            }),
        );
        expect(url.protocol).toBe("wss:");
        expect(url.host).toBe("gen.pollinations.ai");
        expect(url.pathname).toBe("/v1/realtime");
        expect(url.searchParams.get("model")).toBe("openai/gpt-realtime-2.1");
        expect(url.searchParams.get("key")).toBe("sk_test");
    });

    it("keeps the path of a custom base URL", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                baseUrl: "http://localhost:8788",
            }),
        );
        expect(url.protocol).toBe("ws:");
        expect(url.pathname).toBe("/v1/realtime");
    });

    it("keeps the path prefix of a base URL", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                baseUrl: "https://proxy.example.com/api/",
            }),
        );
        expect(url.pathname).toBe("/api/v1/realtime");
    });

    it("normalizes multiple trailing slashes on a proxy base URL", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                baseUrl: "https://proxy.example.com/api///",
            }),
        );
        expect(url.pathname).toBe("/api/v1/realtime");
    });

    it("preserves interior slashes in the proxy path", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                baseUrl: "https://proxy.example.com/edge//api/",
            }),
        );
        expect(url.pathname).toBe("/edge//api/v1/realtime");
    });

    it("normalizes a root slash on a custom base URL", () => {
        const url = new URL(
            realtimeUrl({
                apiKey: "sk_test",
                baseUrl: "https://proxy.example.com/",
            }),
        );
        expect(url.pathname).toBe("/v1/realtime");
    });

    it("refuses keys the gateway cannot authenticate in a query string", () => {
        expect(() => realtimeUrl({ apiKey: "pk_app" })).toThrow(/sk_/);
        expect(() => realtimeUrl({ apiKey: "sess_token" })).toThrow(/sk_/);
    });

    it("falls back to the key in the environment", () => {
        process.env.POLLINATIONS_API_KEY = "sk_env";
        try {
            expect(new URL(realtimeUrl({})).searchParams.get("key")).toBe(
                "sk_env",
            );
        } finally {
            delete process.env.POLLINATIONS_API_KEY;
        }
    });
});

describe("connectRealtime", () => {
    it("sends the session config as the first event", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const connected = connectRealtime({
            apiKey: "sk_test",
            session: { type: "realtime", instructions: "Be concise." },
        });
        socket().open();
        const session = await connected;

        expect(socket().sent).toEqual([
            JSON.stringify({
                type: "session.update",
                session: { type: "realtime", instructions: "Be concise." },
            }),
        ]);
        session.close();
    });

    it("passes server events to the listeners of their type and to all", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const connected = connectRealtime({ apiKey: "sk_test" });
        socket().open();
        const session = await connected;

        const typed: unknown[] = [];
        const all: unknown[] = [];
        session.on("response.done", (event) => typed.push(event));
        session.on("*", (event) => all.push(event));
        socket().receive({ type: "response.done", response: { id: "r1" } });
        socket().receive({ type: "error", error: { message: "no" } });

        expect(typed).toEqual([
            { type: "response.done", response: { id: "r1" } },
        ]);
        expect(all).toHaveLength(2);

        const off = session.on("response.done", () => {
            throw new Error("The listener should be removed");
        });
        off();
        session.close();
    });

    it("ignores JSON frames without an event type", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const connected = connectRealtime({ apiKey: "sk_test" });
        socket().open();
        const session = await connected;
        const events: unknown[] = [];
        session.on("*", (event) => events.push(event));
        for (const invalid of [null, false, 0, "event", {}, { type: 3 }]) {
            socket().receive(invalid);
        }
        socket().receive({ type: "response.done" });
        expect(events).toEqual([{ type: "response.done" }]);
        session.close();
    });

    it("rejects and closes when the initial session update cannot be sent", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const connected = connectRealtime({
            apiKey: "sk_test",
            session: { type: "realtime" },
        });
        const error = new Error("send failed");
        vi.spyOn(socket(), "send").mockImplementation(() => {
            throw error;
        });
        socket().open();
        await expect(connected).rejects.toBe(error);
        expect(socket().readyState).toBe(3);
    });

    it("rejects and closes when the initial session is not serializable", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const config: Record<string, unknown> = {};
        config.self = config;
        const connected = connectRealtime({
            apiKey: "sk_test",
            session: config,
        });
        socket().open();
        await expect(connected).rejects.toThrow(/circular/i);
        expect(socket().readyState).toBe(3);
    });

    it("rejects when the socket closes before opening", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const connected = connectRealtime({ apiKey: "sk_test" });
        socket().close(1006, "");
        await expect(connected).rejects.toMatchObject({
            code: "REALTIME_CONNECT_FAILED",
            message: expect.stringContaining("key budget, and account balance"),
        });
    });

    it("closes the socket when the signal is aborted", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const controller = new AbortController();
        const connected = connectRealtime({
            apiKey: "sk_test",
            signal: controller.signal,
        });
        socket().open();
        const session = await connected;
        controller.abort();
        await expect(session.closed).resolves.toEqual({
            code: 1000,
            reason: "",
        });
    });

    it("rejects with the abort reason when the signal aborts while connecting", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const controller = new AbortController();
        const connected = connectRealtime({
            apiKey: "sk_test",
            signal: controller.signal,
        });
        controller.abort();
        await expect(connected).rejects.toThrow(/aborted/);
    });

    it("refuses to send on a closed session", async () => {
        vi.stubGlobal("WebSocket", FakeSocket);
        const connected = connectRealtime({ apiKey: "sk_test" });
        socket().open();
        const session = await connected;
        session.close();
        expect(() => session.send({ type: "response.create" })).toThrow(
            /not open/,
        );
    });
});
