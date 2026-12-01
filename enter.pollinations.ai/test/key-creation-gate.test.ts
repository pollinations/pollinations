import { createExecutionContext, env } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import type { KeyCreationGate } from "../src/durable-objects/key-creation-gate.ts";
import worker from "../src/index.ts";

const gate = (
    env as typeof env & {
        TEST_KEY_CREATION_GATE: DurableObjectNamespace<KeyCreationGate>;
    }
).TEST_KEY_CREATION_GATE;

test("admits at most ten from one caller and twenty across callers", async () => {
    const stub = gate.getByName(crypto.randomUUID());
    const sameCaller = await Promise.all(
        Array.from({ length: 15 }, () => stub.admit("same-caller")),
    );
    expect(sameCaller.filter(Boolean)).toHaveLength(10);

    const otherCallers = await Promise.all(
        Array.from({ length: 15 }, (_, i) => stub.admit(`caller-${i}`)),
    );
    expect(otherCallers.filter(Boolean)).toHaveLength(10);
});

test("global rejection reaches neither account authentication nor D1", async () => {
    const stub = gate.getByName("api-key-creation");
    for (let i = 0; i < 20; i++) {
        expect(await stub.admit(`caller-${i}`)).toBe(true);
    }

    const prepare = vi.fn(() => {
        throw new Error("Rejected requests must not reach D1");
    });
    const res = await worker.fetch(
        new Request("https://enter.pollinations.ai/api/account/keys", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        }),
        {
            ...env,
            DB: { prepare } as unknown as D1Database,
            KEY_CREATION_GATE: gate,
        },
        createExecutionContext(),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("10");
    expect(prepare).not.toHaveBeenCalled();
});
