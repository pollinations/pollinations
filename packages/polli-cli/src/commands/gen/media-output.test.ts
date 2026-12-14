import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { ExitSignal, setOutputMode } from "../../lib/output.js";
import { createAudioCommand } from "./audio.js";
import { createImageCommand } from "./image.js";
import { createModel3dCommand } from "./model3d.js";

const cwd = process.cwd();
let folder: string | undefined;

afterEach(() => {
    process.chdir(cwd);
    if (folder) rmSync(folder, { recursive: true });
    folder = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
    setOutputMode("human");
});

function setup(contentType: string) {
    folder = mkdtempSync(join(tmpdir(), "polli-media-output-"));
    process.chdir(folder);
    setKeyOverride("sk_test");
    setOutputMode("json");
    const stdout: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((value) => {
        stdout.push(String(value));
        return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const fetch = vi.fn(
        async () =>
            new Response(new Uint8Array([1, 2, 3]), {
                headers: { "Content-Type": contentType },
            }),
    );
    vi.stubGlobal("fetch", fetch);
    return { fetch, output: () => JSON.parse(stdout.join("")).path };
}

describe("generated media output collisions", () => {
    it.each([
        [createImageCommand, [], "image/jpeg", "image", "jpg"],
        [createAudioCommand, [], "audio/wav", "speech", "wav"],
        [createAudioCommand, ["--format", "wav"], "audio/wav", "speech", "wav"],
        [createModel3dCommand, [], "model/gltf-binary", "model", "glb"],
        [createModel3dCommand, [], "model/ply", "model", "ply"],
    ])(
        "saves beside a colliding default directory",
        async (command, options, type, stem, ext) => {
            const { fetch, output } = setup(type);
            mkdirSync(`${stem}.${ext}`);
            writeFileSync(`${stem}-1.${ext}`, "previous output");
            await command().parseAsync(["fox", ...options], { from: "user" });
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(output()).toBe(`${stem}-2.${ext}`);
            expect([...readFileSync(output())]).toEqual([1, 2, 3]);
            expect(readFileSync(`${stem}-1.${ext}`, "utf8")).toBe(
                "previous output",
            );
        },
    );

    it("does not block a GLB because the unused PLY path is a directory", async () => {
        const { fetch, output } = setup("model/gltf-binary");
        mkdirSync("model.ply");
        await createModel3dCommand().parseAsync(["fox"], { from: "user" });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(output()).toBe("model.glb");
    });

    it.each([createImageCommand, createAudioCommand, createModel3dCommand])(
        "still rejects an explicit --output directory before requesting generation",
        async (command) => {
            const { fetch } = setup("application/octet-stream");
            mkdirSync("chosen");
            await expect(
                command().parseAsync(["fox", "--output", "chosen"], {
                    from: "user",
                }),
            ).rejects.toThrow(ExitSignal);
            expect(fetch).not.toHaveBeenCalled();
        },
    );
});
