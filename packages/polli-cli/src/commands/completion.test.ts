import { execFileSync } from "node:child_process";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { completionCommand, completionScript } from "./completion.js";
import { createGenCommand } from "./gen/index.js";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const root = new Command("polli")
    .option("--json", "Output as JSON")
    .addCommand(createGenCommand())
    .addCommand(completionCommand);

it("lists commands, options and the modality for --model", () => {
    const bash = completionScript(root, "bash");
    expect(bash).toContain('"gen") echo "text image');
    expect(bash).toMatch(/"gen image"\) echo "--json --model/);
    expect(bash).toContain('"gen image") echo "image";;');
    expect(bash).toContain('"gen audio-stems") echo "audio";;');
    expect(bash).not.toMatch(/"completion"\) echo ".*--models/);
});

it("emits a script for every shell", () => {
    expect(completionScript(root, "zsh")).toContain("compdef _polli polli");
    expect(completionScript(root, "fish")).toContain("complete -c polli");
});

it("prints live model names for one modality", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
            Response.json([
                { name: "flux", category: "image" },
                { name: "openai", category: "text" },
            ]),
        ),
    );
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    await root.parseAsync(["completion", "--models", "image"], {
        from: "user",
    });
    expect(write.mock.calls.map(([v]) => String(v))).toEqual(["flux\n"]);
});

it("rejects an unknown shell", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(
        root.parseAsync(["completion", "powershell"], { from: "user" }),
    ).rejects.toThrow();
});

it("generated bash script completes --model and subcommands", () => {
    const script = completionScript(root, "bash");
    const out = execFileSync(
        "bash",
        [
            "-c",
            `${script}
polli() { printf 'flux\\nflux-pro\\nzimage\\n'; }
COMP_WORDS=(polli gen image --model fl); COMP_CWORD=4; _polli; echo "\${COMPREPLY[*]}"
COMP_WORDS=(polli gen ""); COMP_CWORD=2; _polli; echo "\${COMPREPLY[*]}"
COMP_WORDS=(polli gen image --wi); COMP_CWORD=3; _polli; echo "\${COMPREPLY[*]}"`,
        ],
        { encoding: "utf-8" },
    ).split("\n");
    expect(out[0]).toBe("flux flux-pro");
    expect(out[1]).toContain("image");
    expect(out[2]).toBe("--width");
});
