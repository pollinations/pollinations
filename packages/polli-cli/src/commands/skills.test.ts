import { afterEach, expect, it, vi } from "vitest";
import { setOutputMode } from "../lib/output.js";
import { skillsCommand } from "./skills.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setOutputMode("human");
});

const INDEX = {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [
        {
            name: "polli",
            type: "skill-md",
            description: "Use the polli CLI.",
            url: "/.well-known/agent-skills/polli/SKILL.md",
            digest: "sha256:abc123",
        },
    ],
};

it("lists the published Agent Skills with their full URLs", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(INDEX));
    vi.stubGlobal("fetch", fetch);
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    setOutputMode("json");

    await skillsCommand.parseAsync([], { from: "user" });

    expect(String(fetch.mock.calls[0][0])).toMatch(
        /^\S+\/\.well-known\/agent-skills\/index\.json$/,
    );
    const rows = JSON.parse(String(write.mock.calls[0][0]));
    expect(rows[0].name).toBe("polli");
    expect(rows[0].digest).toBe("sha256:abc123");
    expect(rows[0].url).toMatch(
        /^https:\/\/gen\.pollinations\.ai\/\.well-known\/agent-skills\/polli\/SKILL\.md$/,
    );
});

it("prints one skill by name", async () => {
    const fetch = vi.fn(async (url: string) =>
        String(url).endsWith("index.json")
            ? Response.json(INDEX)
            : new Response("# polli\nUse the CLI.", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);

    await skillsCommand.parseAsync(["polli"], { from: "user" });

    expect(String(fetch.mock.calls[1][0])).toMatch(
        /agent-skills\/polli\/SKILL\.md$/,
    );
    expect(String(write.mock.calls[0][0])).toContain("Use the CLI.");
});

it("fails when the skill name is unknown", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(INDEX));
    vi.stubGlobal("fetch", fetch);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await expect(
        skillsCommand.parseAsync(["nope"], { from: "user" }),
    ).rejects.toThrow("exit 1");
});
