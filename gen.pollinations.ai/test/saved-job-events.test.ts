import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
    vi.restoreAllMocks();
});

it.each(["lost reply", "quarantine", "accepted", "rejected"])(
    "settles a saved event after %s without repeating an uncertain insert",
    async (outcome) => {
        const id = crypto.randomUUID();
        const key = `after:${id}`;
        const stub = env.GENERATION_COORDINATOR.getByName(id);
        const event = { id, startTime: new Date(1700000000123) };
        let posts = 0;
        const lookups: URL[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(
            async (input, init) => {
                const req = new Request(input, init);
                const url = new URL(req.url);
                if (req.method === "POST") {
                    posts++;
                    if (posts === 1) {
                        if (outcome === "lost reply")
                            throw new Error("lost reply");
                        if (outcome === "quarantine")
                            return Response.json({
                                successful_rows: 0,
                                quarantined_rows: 1,
                            });
                        return new Response(null, {
                            status: outcome === "accepted" ? 202 : 403,
                        });
                    }
                    return Response.json({
                        successful_rows: 1,
                        quarantined_rows: 0,
                    });
                }
                lookups.push(url);
                if (lookups.length === 1)
                    return new Response(null, { status: 503 });
                return Response.json({
                    data: [{ recorded: Number(lookups.length > 2) }],
                });
            },
        );
        await runInDurableObject(stub, async (coordinator, state) => {
            const storage = state.storage;
            await storage.put(key, { event, since: Date.now() });
            await coordinator.alarm();
            expect(await storage.getAlarm()).not.toBeNull();
            expect(await storage.get(key)).toBeDefined();
            await coordinator.alarm();
            expect(lookups).toHaveLength(0);
            if (outcome === "rejected") {
                expect(posts).toBe(2);
            } else {
                const saved = await storage.get<object>(key);
                await storage.put(key, {
                    ...saved,
                    sentAt: Date.now() - 300001,
                });
                for (let i = 0; i < 3; i++) {
                    expect(await storage.get(key)).toBeDefined();
                    await coordinator.alarm();
                }
                expect(lookups).toHaveLength(3);
                expect(lookups[0].searchParams.get("event_id")).toBe(id);
                expect(lookups[0].searchParams.get("start_time")).toBe(
                    "1700000000",
                );
                expect(posts).toBe(1);
            }
            expect(await storage.get(key)).toBeUndefined();
            await storage.deleteAlarm();
        });
    },
);
