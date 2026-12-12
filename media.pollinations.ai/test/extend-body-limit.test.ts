import { createExecutionContext, env, SELF } from "cloudflare:test";
import { describe, expect, test } from "vitest";

const BASE = "https://media.pollinations.ai";

describe("POST /media/:id/extend body gate", () => {
    test("an unauthenticated caller cannot make the worker buffer a large JSON body", async () => {
        const body = JSON.stringify({ storedAt: "x".repeat(16 * 1024 * 1024) });
        const res = await SELF.fetch(`${BASE}/media/abc/extend`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
        });
        // Before the fix: 400 from the JSON validator (the whole body was
        // parsed) with no key. After: 413 from the body limit, still no key.
        console.log(
            "extend(no key, 16 MiB):",
            res.status,
            (await res.text()).slice(0, 100),
        );
        expect(res.status).toBe(413);
    });

    test("the extend route still parses a small body after the limit", async () => {
        const res = await SELF.fetch(`${BASE}/media/abc/extend`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ storedAt: "not-a-date" }),
        });
        // Reaches the validator (no key yet); proves small bodies still parse.
        expect(res.status).toBe(400);
        expect(await res.text()).toContain("storedAt");
    });
});
