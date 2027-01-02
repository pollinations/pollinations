import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setKeyOverride } from "../../lib/config.js";
import { createTranscribeCommand } from "./transcribe.js";

afterEach(() => {
    vi.unstubAllGlobals();
    setKeyOverride(undefined);
});

it("sends the prompt and temperature", async () => {
    const file = join(tmpdir(), "polli-transcribe-test.mp3");
    writeFileSync(file, "audio");
    setKeyOverride("sk_test");
    let body: FormData | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        body = init.body as FormData;
        return Response.json({ text: "" });
    });
    const args = ["--prompt", "Pollinations", "--temperature", "0.2"];
    await createTranscribeCommand().parseAsync([file, ...args], {
        from: "user",
    });
    expect(body?.get("prompt")).toBe("Pollinations");
    expect(body?.get("temperature")).toBe("0.2");
});
