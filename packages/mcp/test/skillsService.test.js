import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSkillSource } from "../src/services/skillsService.js";

const CONTEXT = { http: { authInfo: { token: "sk_test" } } };
const SKILL_MD = `---
name: polli
description: Use the Pollinations CLI.
allowed-tools: "Bash(polli *)"
---

# polli
`;
const INDEX = {
    $schema: "https://schemas.agentskills.io/discovery/0.2/schema.json",
    skills: [
        {
            name: "polli",
            type: "skill-md",
            description: "Use the Pollinations CLI.",
            url: "/.well-known/agent-skills/polli/SKILL.md",
        },
    ],
};

function stubFetch(t, { index = INDEX, skill = SKILL_MD } = {}) {
    const originalFetch = globalThis.fetch;
    const calls = [];
    t.after(() => {
        globalThis.fetch = originalFetch;
    });
    globalThis.fetch = async (input, init = {}) => {
        const url = new URL(String(input));
        calls.push({ url, init });
        if (url.pathname.endsWith("index.json")) return Response.json(index);
        if (url.pathname === "/.well-known/agent-skills/polli/SKILL.md") {
            return new Response(skill, {
                status: 200,
                headers: { "content-type": "text/markdown" },
            });
        }
        return new Response("not found", { status: 404 });
    };
    return calls;
}

test("list publishes every indexed skill as a skill:// entry", async (t) => {
    const calls = stubFetch(t);
    const source = createSkillSource();

    const { skills } = await source.list({}, CONTEXT);

    assert.equal(skills.length, 1);
    const [skill] = skills;
    assert.equal(skill.uri, "skill://polli/SKILL.md");
    assert.equal(skill.frontmatter.name, "polli");
    assert.equal(skill.frontmatter.description, "Use the Pollinations CLI.");
    assert.equal(skill.frontmatter["allowed-tools"], "Bash(polli *)");
    assert.equal(skill.resources.length, 1);
    assert.equal(skill.resources[0].uri, "skill://polli/SKILL.md");
    assert.equal(skill.resources[0].size, Buffer.byteLength(SKILL_MD));
    assert.equal(
        skill.resources[0].digest,
        `sha256:${createHash("sha256").update(SKILL_MD).digest("hex")}`,
    );
    assert.equal(calls[0].url.pathname, "/.well-known/agent-skills/index.json");
    assert.equal(calls[0].init.headers.Authorization, "Bearer sk_test");
    assert.equal(
        calls[1].url.pathname,
        "/.well-known/agent-skills/polli/SKILL.md",
    );
});

test("get returns the entry for a skill URI and nothing for an unknown one", async (t) => {
    stubFetch(t);
    const source = createSkillSource();

    const skill = await source.get("skill://polli/SKILL.md", CONTEXT);

    assert.equal(skill.uri, "skill://polli/SKILL.md");
    assert.equal(
        await source.get("skill://missing/SKILL.md", CONTEXT),
        undefined,
    );
    assert.equal(
        await source.get("https://example.com/SKILL.md", CONTEXT),
        undefined,
    );
});

test("read returns the skill bytes with a markdown mime type", async (t) => {
    stubFetch(t);
    const source = createSkillSource();

    const file = await source.read("skill://polli/SKILL.md", CONTEXT);

    assert.equal(file.mimeType, "text/markdown");
    assert.equal(new TextDecoder().decode(file.bytes), SKILL_MD);
    assert.equal(
        await source.read("skill://missing/SKILL.md", CONTEXT),
        undefined,
    );
});

test("listResources lists every published skill as a resource", async (t) => {
    stubFetch(t);
    const source = createSkillSource();

    const resources = await source.listResources(CONTEXT);

    assert.deepEqual(resources, [
        {
            uri: "skill://polli/SKILL.md",
            name: "polli",
            title: "polli",
            description: "Use the Pollinations CLI.",
            mimeType: "text/markdown",
        },
    ]);
});
