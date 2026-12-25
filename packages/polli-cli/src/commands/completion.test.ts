import { afterEach, expect, it, vi } from "vitest";
import { setOutputMode } from "../lib/output.js";
import { completionCommand } from "./completion.js";

const MODELS = [
    { name: "openai/gpt-5", category: "text" },
    { name: "black-forest-labs/flux", category: "image" },
    { name: "weird name", category: "text" },
];

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setOutputMode("human");
});

function stubModels() {
    vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(Response.json(MODELS)),
    );
    return vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
}

it("prints bash completion with live model names", async () => {
    const write = stubModels();
    await completionCommand.parseAsync(["bash"], { from: "user" });
    const out = String(write.mock.calls[0][0]);
    expect(out).toContain("_polli_models_text=");
    expect(out).toContain("openai/gpt-5");
    expect(out).toContain("_polli_models_image=");
    expect(out).toContain("black-forest-labs/flux");
    expect(out).toContain("complete -F _polli polli");
    // Names with spaces would break word lists; they are dropped.
    expect(out).not.toContain("weird name");
});

it("prints zsh completion", async () => {
    const write = stubModels();
    await completionCommand.parseAsync(["zsh"], { from: "user" });
    const out = String(write.mock.calls[0][0]);
    expect(out).toContain("#compdef polli");
    expect(out).toContain("_polli_models_text=( openai/gpt-5 )");
    expect(out).toContain('_describe "command" commands');
});

it("prints fish completion", async () => {
    const write = stubModels();
    await completionCommand.parseAsync(["fish"], { from: "user" });
    const out = String(write.mock.calls[0][0]);
    expect(out).toContain("complete -c polli -n '__fish_use_subcommand'");
    expect(out).toContain(
        "__fish_seen_subcommand_from gen text; and __fish_seen_subcommand_from --model' -x -a 'openai/gpt-5'",
    );
});

it("still prints a script when the model list cannot be fetched", async () => {
    vi.stubGlobal(
        "fetch",
        vi.fn().mockRejectedValue(new Error("offline")),
    );
    const write = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
    await completionCommand.parseAsync(["bash"], { from: "user" });
    const out = String(write.mock.calls[0][0]);
    expect(out).toContain("complete -F _polli polli");
    expect(out).toContain('_polli_models_text=""');
});
