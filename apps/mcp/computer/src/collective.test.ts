import { describe, expect, it } from "vitest";
import { isCollectiveMemoryUrl } from "./collective.ts";

describe("isCollectiveMemoryUrl", () => {
    it("accepts the spellings GitHub accepts", () => {
        for (const url of [
            "https://github.com/pollinations/collective-memory",
            "https://github.com/pollinations/collective-memory.git",
            "https://github.com:443/pollinations/collective-memory",
            "https://www.github.com/pollinations/collective-memory",
            "https://github.com/pollinations/collective-memory/",
            "https://github.com/pollinations/collective-memory.git/",
            "https://GitHub.com/Pollinations/Collective-Memory",
        ]) {
            expect(isCollectiveMemoryUrl(url), url).toBe(true);
        }
    });

    it("rejects other repositories, hosts and lookalikes", () => {
        for (const url of [
            "https://github.com/pollinations/pollinations",
            "https://github.com/pollinations/collective-memory-evil",
            "https://github.com/pollinations/collective-memory/extra",
            "https://evil.example/pollinations/collective-memory",
            "http://github.com/pollinations/collective-memory",
            "not a url",
        ]) {
            expect(isCollectiveMemoryUrl(url), url).toBe(false);
        }
    });
});
