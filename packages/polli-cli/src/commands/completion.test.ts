import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { complete, completionCommand } from "./completion.js";
import { createGenCommand } from "./gen/index.js";
import { modelsCommand } from "./models.js";

const root = new Command("polli")
    .option("--json", "Output as JSON")
    .option("--key <key>", "Override stored API key")
    .addCommand(createGenCommand())
    .addCommand(modelsCommand)
    .addCommand(completionCommand);

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it.each([
    [["mo"], ["models"]],
    [["gen", "im"], ["image"]],
    [["gen", "image", "--wi"], ["--width"]],
    [["gen", "image", "a cat", "--js"], ["--json"]],
    [["models", "--type", "te"], ["text"]],
    [["models", "--source=c"], ["--source=community"]],
    [["completion", "z"], ["zsh"]],
    // An option's value is not a command, and a free-form one has no suggestions.
    [["--json", "gen", "image", "--width", ""], []],
])("completes %j", async (words, expected) => {
    expect(await complete(root, words)).toEqual(expected);
});

it("completes --model with live models of the command's modality", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
            Response.json([
                { name: "acme/flux:turbo", category: "image" },
                { name: "acme/chat", category: "text" },
            ]),
        ),
    );
    expect(await complete(root, ["gen", "image", "--model", ""])).toEqual([
        "acme/flux:turbo",
    ]);
    expect(await complete(root, ["gen", "text", "--model=ac"])).toEqual([
        "--model=acme/chat",
    ]);
});

it("lists models with the key given on the command line", async () => {
    const fetchMock = vi.fn(async () => Response.json([]));
    vi.stubGlobal("fetch", fetchMock);
    await complete(root, ["--key", "sk_abc", "gen", "image", "--model", ""]);
    await complete(root, ["gen", "image", "--key=sk_def", "--model", ""]);
    const auth = (i: number) =>
        (fetchMock.mock.calls[i] as unknown as [string, RequestInit])[1]
            .headers as Record<string, string>;
    expect(auth(0).Authorization).toBe("Bearer sk_abc");
    expect(auth(1).Authorization).toBe("Bearer sk_def");
});

it("knows the modality of every gen command with --model", async () => {
    const categories = "text decision embedding image video 3d audio".split(
        " ",
    );
    vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
            Response.json(categories.map((c) => ({ name: c, category: c }))),
        ),
    );
    const gen = root.commands.find((c) => c.name() === "gen") as Command;
    for (const command of gen.commands) {
        const words = ["gen", command.name(), "--model", ""];
        expect(await complete(root, words), command.name()).toHaveLength(1);
    }
});

it.each(["bash", "zsh", "fish"])("prints the %s script", async (shell) => {
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    await root.parseAsync(["completion", shell], { from: "user" });
    expect(String(write.mock.calls[0][0])).toContain(
        `polli completion ${shell} -- `,
    );
});
